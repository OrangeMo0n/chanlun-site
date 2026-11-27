"""同花顺分钟线抓取（3 年滚动窗口 + 5 分钟当日滚动）。

为什么再开一个源
----------------
新浪 30 分钟硬上限 1023 根（≈128 交易日），区间套「向下钻」只能覆盖日线
最后 128 根，日线有 6038 根，88% 的段永远钻不下去。

同花顺 `d.10jqka.com.cn/v6/line/` 按年分页，实测可拿到 **2023-10-24 至今**
≈ 5900 根（3 年滚动窗口），是目前免费源里最长的一家。

周期码（实测，不是猜的）
------------------------
    01  日线（按年页，2001 起全历史；last 给最近 140 根）
    11  周线（last 直接给全量 1271 根）
    21  月线
    30  5 分钟（仅 last 140 根；年份页 2024/2025/2026 全 404）
    41  30 分钟（按年页：2023 起，可翻到当年）
    51  60 分钟（按年页，同样 3 年）
    61  1 分钟（当年，约 2 个月）
    71  日线备选（仅 3 年，243 根/年）

复权：必须自己算
----------------
同花顺给的是**不复权真实价**，而本项目日线是东财后复权（`self-hfq`，历史固定）。
两者不是差一个常数：实测茅台 2023-10-24 比值 7.4084、2026-09-07 比值 7.3911，
差 0.23% —— 那是两次分红累积出来的。整段乘一个常数会把这个差算进历史段，
在除权日留下假跳空，进而造出假分型、假笔。

做法是逐日因子：

    factor_d = 日线后复权收盘(d) / 同花顺当日真实收盘(d)

`真实收盘` 取该日 15:00 那根（集合竞价收盘）；没有 15:00 时取当日最后一根。
因子只作用在同一天自己的 8 根上，跨日不插值 —— 除权日因子跳变，价格连续。
日线缺失的交易日直接丢弃（宁可少一根，不可造一根）。

窗口会滑动
----------
同花顺只保留最近 3 年。今天不落盘，半年后 2023 那段就没了。所以这个源的定位是
「一次回填 + 永久自存 + 每日增量」，增量只取 last 页（140 根）与本地合并去重。
"""
from __future__ import annotations

import json
import re
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone

from .barfmt import read_cb_gz, write_cb_gz
from .config import OUT_DIR, PRICE_SCALE, RETRY, TIMEOUT, USER_AGENT
from .eastmoney import normalize_code

CST = timezone(timedelta(hours=8))

_URL = "https://d.10jqka.com.cn/v6/line/{sym}/{period}/{page}.js"
_HEADERS = {
    "User-Agent": USER_AGENT,
    "Referer": "https://quote.10jqka.com.cn/",
    "Accept": "*/*",
    "Accept-Language": "zh-CN,zh;q=0.9",
}
# quotebridge_v6_line_hs_600519_41_2026({...})
_JSONP = re.compile(r"\((.*)\)\s*;?\s*$", re.S)

# 周期名 -> 同花顺周期码
PERIOD_CODE = {"min30": "41", "min60": "51", "min5": "30"}
# 周期名 -> 每年根数上限（用于估算与校验，不参与逻辑）
BACKFILL_YEARS = 4

SLOTS_30 = ["10:00", "10:30", "11:00", "11:30", "13:30", "14:00", "14:30", "15:00"]


def _gen_slots(sh: int, sm: int, eh: int, em: int, step: int) -> list[str]:
    out: list[str] = []
    t, end = sh * 60 + sm, eh * 60 + em
    while t <= end:
        out.append(f"{t // 60:02d}:{t % 60:02d}")
        t += step
    return out


# 5 分钟：09:35..11:30 与 13:05..15:00，各 24 根，共 48 根/日
SLOTS_5 = _gen_slots(9, 35, 11, 30, 5) + _gen_slots(13, 5, 15, 0, 5)

SLOTS = {"min30": SLOTS_30, "min5": SLOTS_5}


class NotFound(Exception):
    """该股票该年没有数据（同花顺返回 404），不是错误，直接跳过。"""


class RateLimiter:
    """全局令牌桶：多线程共享一个发射速率，避免各线程各自 sleep 叠加超速。

    实测同花顺阈值（本机）：8 req/s 稳定、12 req/s 开始出 10% 的 502、
    24 并发直接全拒。默认 8，留一倍余量。
    """

    def __init__(self, rate: float = 8.0) -> None:
        self.rate = rate
        self._lock = threading.Lock()
        self._next = 0.0

    def wait(self) -> None:
        with self._lock:
            now = time.time()
            slot = self._next if self._next > now else now
            self._next = slot + 1.0 / self.rate
        delay = slot - time.time()
        if delay > 0:
            time.sleep(delay)


_limiter = RateLimiter(8.0)


def set_rate(rate: float) -> None:
    _limiter.rate = max(0.5, rate)


def ths_symbol(code: str) -> str:
    """600519.SH -> hs_600519。同花顺沪深统一用 hs_ 前缀，北交所暂不支持。"""
    num = normalize_code(code).split(".", 1)[0]
    return f"hs_{num}"


def fetch_raw(sym: str, period: str, page: str) -> list[list[str]]:
    """抓一页，返回按逗号切好的原始行。404 抛 NotFound，其余重试。"""
    url = _URL.format(sym=sym, period=PERIOD_CODE[period], page=page)
    last: Exception | None = None
    for attempt in range(5):
        _limiter.wait()
        try:
            req = urllib.request.Request(url, headers=_HEADERS)
            with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
                blob = resp.read().decode("utf-8", errors="replace")
            m = _JSONP.search(blob.strip())
            if not m:
                raise RuntimeError(f"非 JSONP 响应：{blob[:60]!r}")
            obj = json.loads(m.group(1))
            data = obj.get("data") or ""
            rows = [r.split(",") for r in data.split(";") if r]
            # 200 但空 body 有两种：真没数据（退市/停牌），和 CDN 缓存抖动。
            # 抽样实测：失败清单里 58% 的股票重试一次就有 140 根，
            # 所以空响应也要重试，不能直接当成「无数据」。
            if not rows and attempt < 2:
                last = RuntimeError("空响应")
                time.sleep(1.0)
                continue
            return rows
        except urllib.error.HTTPError as exc:
            if exc.code == 404:
                raise NotFound(url) from exc
            last = exc
        except Exception as exc:  # noqa: BLE001
            last = exc
        # 502/504 是本源的常态抖动（实测 8 req/s 时约 1 只/百只），退避要够长
        time.sleep(0.6 * (attempt + 1) ** 1.5)
    raise RuntimeError(f"{sym} {period} p{page} 抓取失败：{last}")


def _rows_to_bars(rows: list[list[str]], slots: list[str]) -> tuple[list[dict], dict]:
    """原始行 -> 未复权的 bar（价格仍是 float 元）。"""
    index = {t: i for i, t in enumerate(slots)}
    bars: list[dict] = []
    unknown: set[str] = set()
    bad = 0
    for r in rows:
        if len(r) < 6:
            bad += 1
            continue
        stamp = r[0]
        if len(stamp) < 12:
            bad += 1
            continue
        ymd = int(stamp[:8])
        hhmm = stamp[8:12]
        slot = index.get(f"{hhmm[:2]}:{hhmm[2:]}")
        if slot is None:
            unknown.add(hhmm)
            continue
        try:
            o, h, l, c = (float(r[1]), float(r[2]), float(r[3]), float(r[4]))
            vol = int(float(r[5] or 0))
        except ValueError:
            bad += 1
            continue
        bars.append({"ymd": ymd, "hhmm": hhmm, "slot": slot,
                     "open": o, "high": h, "low": l, "close": c, "volume": vol})
    meta = {"rawCount": len(rows), "unknownSlots": sorted(unknown), "badRows": bad}
    return bars, meta


def day_reference(code: str) -> tuple[dict[int, float], dict, float]:
    """日线后复权收盘（元）与 header，用作复权基准。"""
    p = OUT_DIR / "kline" / "day" / f"{code}.cb.gz"
    if not p.exists():
        raise FileNotFoundError(f"缺少日线基准：{p}")
    header, cols = read_cb_gz(p)
    n = header["count"]
    ref = {cols["date"][i]: cols["close"][i] / PRICE_SCALE for i in range(n)}
    return ref, header, header.get("displayScale") or 1.0


def apply_daily_factor(bars: list[dict], day_hfq: dict[int, float]) -> tuple[list[dict], dict]:
    """逐日因子复权：把不复权真实价搬到日线的后复权坐标系。

    返回 (已定点化的 bars, 统计)。日线缺失的交易日整日丢弃。
    """
    by_day: dict[int, list[dict]] = {}
    for b in bars:
        by_day.setdefault(b["ymd"], []).append(b)

    out: list[dict] = []
    dropped_days: list[int] = []
    factors: list[float] = []
    for ymd in sorted(by_day):
        day_bars = by_day[ymd]
        ref = day_hfq.get(ymd)
        if not ref:
            dropped_days.append(ymd)
            continue
        real = next((x["close"] for x in reversed(day_bars) if x["hhmm"] == "1500"),
                    day_bars[-1]["close"])
        if real <= 0:
            dropped_days.append(ymd)
            continue
        f = ref / real
        factors.append(f)
        for x in day_bars:
            out.append({
                "date": ymd * 100 + x["slot"],
                "open": round(x["open"] * f * PRICE_SCALE),
                "high": round(x["high"] * f * PRICE_SCALE),
                "low": round(x["low"] * f * PRICE_SCALE),
                "close": round(x["close"] * f * PRICE_SCALE),
                # 同花顺给的是「股」，日线（东财）给的是「手」，统一到手。
                # 不除这 100 的话，包钢/永泰这类低价高量股的 30 分钟成交量会超过
                # int32 上限（21.47 亿），array('i') 直接抛 "int too large to convert"。
                "volume": x["volume"] // 100,
            })
    out.sort(key=lambda b: b["date"])
    # 年度页在边界日会互相重叠（2023 页与 2024 页都带 12-29 那几根），
    # 拼接后同一时间戳会出现两次。按 date 去重，后者覆盖前者。
    dedup: dict[int, dict] = {}
    for b in out:
        dedup[b["date"]] = b
    if len(dedup) != len(out):
        stat_note = len(out) - len(dedup)
        out = [dedup[k] for k in sorted(dedup)]
    else:
        stat_note = 0
    stat = {
        "droppedNoDay": len(dropped_days),
        "droppedNoDaySample": dropped_days[:5],
        "dedupBars": stat_note,
        "factorFirst": round(factors[0], 6) if factors else None,
        "factorLast": round(factors[-1], 6) if factors else None,
        "factorSpread": round(max(factors) / min(factors) - 1, 6) if factors else None,
    }
    return out, stat


def validate(bars: list[dict]) -> list[str]:
    """结构判定的三条前提 + 严格递增。"""
    bad: list[str] = []
    for i, b in enumerate(bars):
        if b["high"] < b["low"]:
            bad.append(f"#{i} high<low")
        if not (b["low"] <= b["open"] <= b["high"]):
            bad.append(f"#{i} open 越界")
        if not (b["low"] <= b["close"] <= b["high"]):
            bad.append(f"#{i} close 越界")
        if i and b["date"] <= bars[i - 1]["date"]:
            bad.append(f"#{i} date 非严格递增 {bars[i-1]['date']} -> {b['date']}")
        if len(bad) > 8:
            break
    return bad


def collect_rows(code: str, period: str, mode: str) -> tuple[list[list[str]], dict]:
    """按模式取原始行。backfill 走年份页，incremental 只取 last 页。"""
    sym = ths_symbol(code)
    pages: list[str] = []
    if mode == "incremental":
        pages = ["last"]
    elif period == "min5":
        # 5 分钟（周期码 30）没有年份页：2024/2025/2026 全是 404，只有 last 页
        # 给 140 根（≈3 个交易日）。所以 5 分钟不存在「回填」，
        # 历史只能靠每天增量一点点攒起来。
        pages = ["last"]
    else:
        now_year = datetime.now(CST).year
        pages = [str(y) for y in range(now_year, now_year - BACKFILL_YEARS, -1)]

    all_rows: list[list[str]] = []
    hit_pages: list[str] = []
    missing_pages: list[str] = []
    failed_pages: list[str] = []
    for page in pages:
        try:
            rows = fetch_raw(sym, period, page)
        except NotFound:
            missing_pages.append(page)
            continue
        except RuntimeError:
            # 单页 502 不该拖垮整只：其余年份照样落盘，缺的那年下次 --resume 补。
            failed_pages.append(page)
            continue
        if rows:
            all_rows.extend(rows)
            hit_pages.append(page)
    if not hit_pages and failed_pages:
        raise RuntimeError(f"{sym} {period} 全部页抓取失败：{failed_pages}")
    return all_rows, {"pages": hit_pages, "missingPages": missing_pages,
                      "failedPages": failed_pages}


def merge_existing(path, new_bars: list[dict]) -> list[dict]:
    """增量合并：同一时间戳以新数据为准，其余保留。

    只合并**同一坐标系**的数据。历史上 min30 目录里是新浪前复权（adjust=qfq，
    价格量级差 7 倍），与本源的日线后复权混在一起会在接缝处出现 86% 的假跳变，
    进而造出假分型。所以旧 header 的复权口径不符时，直接以新数据为准。

    后复权的历史值是固定的（`self-hfq`），同口径下旧数据不需要重算，
    直接按 date 合并即可。
    """
    if not path.exists():
        return new_bars
    header, cols = read_cb_gz(path)
    if header.get("adjust") != "hfq-daily":
        return new_bars
    # 成交量单位变更（股 -> 手）期间写的文件不能直接合并，否则同一列混两种单位
    if header.get("volumeUnit") != "手":
        return new_bars

    n = header["count"]
    merged = {cols["date"][i]: {
        "date": cols["date"][i], "open": cols["open"][i], "high": cols["high"][i],
        "low": cols["low"][i], "close": cols["close"][i], "volume": cols["volume"][i],
    } for i in range(n)}
    for b in new_bars:
        merged[b["date"]] = b
    return [merged[k] for k in sorted(merged)]


def build_period(code: str, period: str, mode: str = "backfill") -> dict:
    """抓取 -> 复权 -> 校验 -> 合并 -> 写盘 -> 读回自检。"""
    code = normalize_code(code)
    if period not in SLOTS:
        raise ValueError(f"不支持的周期：{period}（可选 {list(SLOTS)}）")

    raw_rows, page_meta = collect_rows(code, period, mode)
    if not raw_rows:
        raise RuntimeError(f"{code} {period} 无任何数据")

    bars, meta = _rows_to_bars(raw_rows, SLOTS[period])
    if not bars:
        raise RuntimeError(f"{code} {period} 解析后为空")

    day_hfq, day_header, dsp = day_reference(code)
    scaled, fstat = apply_daily_factor(bars, day_hfq)
    if not scaled:
        raise RuntimeError(f"{code} {period} 复权后为空（日线基准完全对不上）")

    path = OUT_DIR / "kline" / period / f"{code}.cb.gz"
    old_count = 0
    if path.exists():
        try:
            old_count = read_cb_gz(path)[0]["count"]
        except Exception:  # noqa: BLE001  旧文件坏了就当没有
            old_count = 0
    merged = merge_existing(path, scaled)
    problems = validate(merged)
    if problems:
        raise RuntimeError(f"{code} {period} 数据异常：" + "; ".join(problems[:3]))

    dates = [b["date"] for b in merged]
    header = {
        "code": code,
        "name": day_header.get("name", ""),
        "period": period,
        "timeUnit": period,
        "slots": SLOTS[period],
        "adjust": "hfq-daily",
        "showAdjust": "hfq-scaled",
        "source": "10jqka",
        "scale": PRICE_SCALE,
        "volumeUnit": "手",
        "count": len(merged),
        "firstDate": dates[0],
        "lastDate": dates[-1],
        "firstDay": dates[0] // 100,
        "lastDay": dates[-1] // 100,
        "displayScale": dsp,
        "window": "3 年滚动",
        "windowNote": "同花顺按年分页，仅保留最近 3 年；增量取 last 页与本地合并，本地存档不回退",
        "pages": page_meta["pages"],
        "missingPages": page_meta["missingPages"],
        "failedPages": page_meta.get("failedPages", []),
        "mode": mode,
        "rawCount": meta["rawCount"],
        "unknownSlots": meta["unknownSlots"],
        "badRows": meta["badRows"],
        **fstat,
        "builtAt": datetime.now(CST).isoformat(timespec="seconds"),
    }
    stat = write_cb_gz(path, header, merged)

    # 读回自检：日期编码与复权最容易被写坏
    h2, c2 = read_cb_gz(path)
    if not (h2["count"] == len(merged) and c2["date"][0] == dates[0]
            and c2["date"][-1] == dates[-1] and c2["close"][-1] == merged[-1]["close"]):
        raise RuntimeError(f"{code} {period} 读回不一致")

    return {"code": code, "period": period, "count": len(merged),
            "oldCount": old_count, "added": len(merged) - old_count, **stat,
            "firstDay": dates[0] // 100, "lastDay": dates[-1] // 100, "ok": True}


def spot_check(code: str, period: str = "min30") -> dict:
    """与日线逐日对齐抽检：取 N 个交易日，比较当日 15:00 收盘与日线展示价。"""
    path = OUT_DIR / "kline" / period / f"{code}.cb.gz"
    header, cols = read_cb_gz(path)
    day_hfq, day_header, dsp = day_reference(code)
    day_show = {d: v * dsp for d, v in day_hfq.items()}

    n = header["count"]
    step = max(1, n // 40)
    diffs: list[float] = []
    for i in range(n - 1, -1, -step):
        d = cols["date"][i]
        if d % 100 != len(SLOTS.get(period, SLOTS_30)) - 1:
            continue
        ymd = d // 100
        ref = day_show.get(ymd)
        if not ref:
            continue
        got = cols["close"][i] / PRICE_SCALE * dsp
        diffs.append(abs(got / ref - 1))
    return {"samples": len(diffs),
            "maxDiffPct": round(max(diffs) * 100, 4) if diffs else None}


def _main() -> None:
    import argparse

    ap = argparse.ArgumentParser(description="同花顺分钟线抓取（30 分钟 3 年 / 5 分钟滚动）")
    ap.add_argument("--code", required=True, help="600519.SH")
    ap.add_argument("--period", default="min30", choices=list(SLOTS))
    ap.add_argument("--mode", default="backfill", choices=["backfill", "incremental"])
    ap.add_argument("--rate", type=float, default=8.0)
    args = ap.parse_args()

    set_rate(args.rate)
    t0 = time.time()
    r = build_period(args.code, args.period, args.mode)
    chk = spot_check(args.code, args.period)
    print(json.dumps({**r, **chk, "seconds": round(time.time() - t0, 2)},
                     ensure_ascii=False, indent=1))


if __name__ == "__main__":
    _main()
