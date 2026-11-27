"""30 分钟 K 线抓取（新浪源）。

为什么不用日线同一个接口
------------------------
东财 `push2his` 的 klt=30 实测硬上限 **256 根**，且带 beg/end 区间一律返回空
（试过 2010/2023/2024/2025 四个年份区间，全是 0 根）。256 根 ≈ 32 个交易日，
画不出结构，更谈不上给日线做下钻。

新浪 `CN_MarketDataService.getKLineData` 能给 **1023 根**（约 128 个交易日），
datalen 传更大会直接返回 null，这也是硬上限。所以 30 分钟视图注定只有
「最近半年」——这个限制必须写在界面上，不能让用户以为能看全历史。

口径
----
新浪返回的是**前复权**数据。前复权的意义就是消除除权日的假跳空，
所以结构判定（分型/笔/中枢只比较相对高低）直接可用。

但它的价格基准与日线的「后复权 + 末值对齐缩放」不同，实测茅台 2026-04-30
两者差 2.3%。处理方式是整段乘一个常数 `displayScale = 日线末根展示价 / 30min 末根价`：

  - 结构：等比缩放不改变任何高低关系，判定完全不变；
  - 展示：末根与日线严丝合缝，越早偏差越大（前复权与后复权的累积差）；
  - 日界：整段单比例，不会在日期交界处引入假跳空（逐日分别缩放才会）。

时间编码
--------
`date` 列在 CHANBAR 里是 int32。30 分钟需要分钟精度，直接存 YYYYMMDDHHMM
是 12 位（2e11），装不下。改为 `YYYYMMDD * 100 + 槽位`，槽位 0..7 对应
A 股 30 分钟 K 线的 8 个收盘时刻：

    10:00 10:30 11:00 11:30 13:30 14:00 14:30 15:00

2026110907 = 2,026,110,907，在 int32 上限 2,147,483,647 之内（可用到 2038 年前）。
由于 ddate 是差分编码，只有首根存绝对值，后面存小差值，实际占用更低。

前端靠 header.timeUnit === 'min30' 识别并按 slots 还原时间戳。
"""
from __future__ import annotations

import json
import time
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

from .barfmt import read_cb_gz, write_cb_gz
from .config import OUT_DIR, PRICE_SCALE, RETRY, TIMEOUT, USER_AGENT
from .eastmoney import normalize_code

CST = timezone(timedelta(hours=8))

# A 股 30 分钟 K 线的收盘时刻（区间结束时刻，与行情软件一致）
SLOTS = ["10:00", "10:30", "11:00", "11:30", "13:30", "14:00", "14:30", "15:00"]
SLOT_INDEX = {t: i for i, t in enumerate(SLOTS)}

SINA_URL = ("https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData"
            "?symbol={sym}&scale=30&ma=no&datalen=1023")
SINA_REFERER = "https://finance.sina.com.cn/"
MAX_BARS = 1023


def to_sina_symbol(code: str) -> str:
    """600519.SH -> sh600519；000001.SZ -> sz000001；830799.BJ -> bj830799。"""
    code = normalize_code(code)
    num, suffix = code.split(".", 1)
    return f"{suffix.lower()}{num}"


def fetch_min30(code: str) -> tuple[list[dict], dict]:
    """抓 30 分钟原始（前复权）K 线。返回 (bars, meta)，价格已定点 x100。"""
    sym = to_sina_symbol(code)
    url = SINA_URL.format(sym=sym)
    last_err = None
    for attempt in range(RETRY):
        try:
            req = urllib.request.Request(url, headers={
                "User-Agent": USER_AGENT, "Referer": SINA_REFERER, "Accept": "*/*"})
            with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
            break
        except Exception as exc:  # noqa: BLE001
            last_err = exc
            time.sleep(0.4 * (attempt + 1))
    else:
        raise RuntimeError(f"{code} 抓取失败：{last_err}")

    txt = raw.strip()
    if not txt or txt in ("null", "[]") or not txt.startswith("["):
        raise RuntimeError(f"{code} 返回空（停牌/退市/代码无效）：{txt[:80]}")
    rows = json.loads(txt)

    bars: list[dict] = []
    unknown_slot: set[str] = set()
    for r in rows:
        stamp = str(r.get("day") or "")
        # 2026-11-09 15:00:00
        if len(stamp) < 16:
            continue
        ymd = int(stamp[0:4]) * 10000 + int(stamp[5:7]) * 100 + int(stamp[8:10])
        hhmm = stamp[11:16]
        slot = SLOT_INDEX.get(hhmm)
        if slot is None:
            unknown_slot.add(hhmm)
            continue
        bars.append({
            "date": ymd * 100 + slot,
            "open": round(float(r["open"]) * PRICE_SCALE),
            "high": round(float(r["high"]) * PRICE_SCALE),
            "low": round(float(r["low"]) * PRICE_SCALE),
            "close": round(float(r["close"]) * PRICE_SCALE),
            "volume": int(float(r.get("volume") or 0)),
        })

    if not bars:
        raise RuntimeError(f"{code} 解析后为空")

    meta = {
        "rawCount": len(rows),
        "dropped": len(rows) - len(bars),
        "unknownSlots": sorted(unknown_slot),
    }
    return bars, meta


def day_display_close(code: str) -> tuple[float, dict] | tuple[None, dict]:
    """日线末根的「展示价」（不复权视角），用来给 30 分钟定 displayScale。"""
    p = OUT_DIR / "kline" / "day" / f"{code}.cb.gz"
    if not p.exists():
        return None, {}
    header, cols = read_cb_gz(p)
    n = header["count"]
    if not n:
        return None, header
    price = cols["close"][-1] / header["scale"] * (header.get("displayScale") or 1.0)
    return price, header


def validate(bars: list[dict]) -> list[str]:
    """返回问题列表。只查结构判定的三条前提，不查价格合理性。"""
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


def build_one(code: str, verbose: bool = False) -> dict:
    code = normalize_code(code)
    t0 = datetime.now(CST)
    bars, meta = fetch_min30(code)
    problems = validate(bars)
    if problems:
        raise RuntimeError(f"{code} 数据异常：" + "; ".join(problems[:3]))

    ref, day_header = day_display_close(code)
    last_sina = bars[-1]["close"] / PRICE_SCALE
    # 日线缺失基准时退化为 1（结构不受影响，只是价格量级与日线不一致）
    dsp = round(ref / last_sina, 8) if ref else 1.0

    dates = [b["date"] for b in bars]
    header = {
        "code": code,
        "name": (day_header or {}).get("name", ""),
        "period": "min30",
        "timeUnit": "min30",
        "slots": SLOTS,
        "adjust": "qfq",
        "showAdjust": "qfq-scaled",
        "source": "sina",
        "scale": PRICE_SCALE,
        "count": len(bars),
        "firstDate": dates[0],
        "lastDate": dates[-1],
        "firstDay": dates[0] // 100,
        "lastDay": dates[-1] // 100,
        "displayScale": dsp,
        "refDayClose": ref,
        "sinaLastClose": last_sina,
        "rawCount": meta["rawCount"],
        "droppedBars": meta["dropped"],
        "unknownSlots": meta["unknownSlots"],
        "limit": MAX_BARS,
        "note": "sina 30min 上限 1023 根，只覆盖最近约 128 个交易日",
        "builtAt": t0.isoformat(timespec="seconds"),
    }

    path = OUT_DIR / "kline" / "min30" / f"{code}.cb.gz"
    stat = write_cb_gz(path, header, bars)

    # 读回自检：日期编码最容易被写坏，必须验证还原一致
    h2, c2 = read_cb_gz(path)
    ok = (h2["count"] == len(bars) and c2["date"][0] == dates[0]
          and c2["date"][-1] == dates[-1] and c2["close"][-1] == bars[-1]["close"])
    if not ok:
        raise RuntimeError(f"{code} 读回不一致")

    if verbose:
        print(f"  {code} {len(bars)} 根 {dates[0]//100}..{dates[-1]//100} "
              f"| {stat['gz_bytes']/1024:.1f} KB | dsp={dsp:.6f}")
    return {"code": code, "count": len(bars), **stat, "ok": True}
