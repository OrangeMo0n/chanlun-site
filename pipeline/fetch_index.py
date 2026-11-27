"""抓取常用指数（日/周/月全历史），写入与股票相同的目录结构。

指数与股票共用 kline/{period}/{code}.cb.gz，代码天然不冲突
（上证指数 000001.SH vs 平安银行 000001.SZ）。指数无复权概念，
header.adjust="none"、displayScale=1（展示价=真实价）。

    python -m pipeline.fetch_index                # 全部清单
    python -m pipeline.fetch_index 000001.SH     # 指定几只

东财 secid 规则：沪市指数=1.，深市/北交所指数=0.。
"""
from __future__ import annotations

import argparse
import json
import sys
import time
import urllib.request
from datetime import datetime, timezone, timedelta
from pathlib import Path

from pipeline.barfmt import read_cb_gz, write_cb_gz
from pipeline.config import OUT_DIR, PRICE_SCALE

CST = timezone(timedelta(hours=8))
_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"
_KLT = {"day": 101, "week": 102, "month": 103}

# 常见宽基/规模指数（教学用）。需要更多直接往里加。
INDEXES: dict[str, str] = {
    "000001.SH": "上证指数",
    "000002.SH": "A股指数",
    "000016.SH": "上证50",
    "000300.SH": "沪深300",
    "000688.SH": "科创50",
    "000905.SH": "中证500",
    "000852.SH": "中证1000",
    "399001.SZ": "深证成指",
    "399005.SZ": "中小100",
    "399006.SZ": "创业板指",
    "399102.SZ": "创业板综",
    "899050.BJ": "北证50",
}


def _secid(code: str) -> str:
    num, suf = code.split(".")
    return ("1." if suf == "SH" else "0.") + num


def _fetch_klines(code: str, period: str, end: str = "20500101") -> list[dict]:
    """东财指数 K 线（不复权），返回标准 bar dict 列表。end=YYYYMMDD（含）。"""
    url = (
        "https://push2his.eastmoney.com/api/qt/stock/kline/get"
        f"?secid={_secid(code)}"
        "&fields1=f1,f2,f3,f4,f5&fields2=f51,f52,f53,f54,f55,f56,f57"
        f"&klt={_KLT[period]}&fqt=0&beg=0&end={end}&lmt=100000"
    )
    req = urllib.request.Request(url, headers={"User-Agent": _UA})
    with urllib.request.urlopen(req, timeout=25) as r:
        d = json.loads(r.read().decode())
    data = d.get("data") or {}
    kl = data.get("klines") or []
    bars = []
    for row in kl:
        f = row.split(",")  # date,open,close,high,low,volume,amount
        o, c, h, l = (round(float(f[i]) * PRICE_SCALE) for i in (1, 2, 3, 4))
        # 东财指数 volume 单位=手；周/月线是日线累加，活跃月可达 1.3e10 手，
        # 超 int32 → 统一缩成「百手」存储（header.volumeUnit="百手"）
        bars.append({"date": int(f[0].replace("-", "")),
                     "open": o, "close": c, "high": h, "low": l,
                     "volume": int(float(f[5])) // 100})
    return bars


def _validate(code: str, bars: list[dict]) -> None:
    prev = 0
    for b in bars:
        if b["open"] <= 0 or b["close"] <= 0 or b["high"] < b["low"]:
            raise ValueError(f"{code} 非法 bar: {b}")
        if b["date"] <= prev:
            raise ValueError(f"{code} 日期非递增: {b['date']}")
        prev = b["date"]


def build_index(code: str, periods=("day", "week", "month")) -> dict:
    from .config import end_date_int

    name = INDEXES.get(code, "")
    out = {"code": code, "name": name}
    # 盘中防护：收盘确认前裁到昨天，绝不写盘中价
    end = str(end_date_int(datetime.now(CST)))
    for period in periods:
        bars = _fetch_klines(code, period, end)
        if not bars:
            out[period] = "空"
            continue
        _validate(code, bars)
        header = {
            "code": code,
            "name": name,
            "period": period,
            "adjust": "none",
            "showAdjust": "none",
            "volumeUnit": "百手",
            "source": "eastmoney",
            "scale": PRICE_SCALE,
            "firstDate": bars[0]["date"],
            "lastDate": bars[-1]["date"],
            "hfqLastClose": bars[-1]["close"],
            "rawLastClose": bars[-1]["close"],
            "displayScale": 1.0,
            "cumFactor": 1,
            "divEvents": [],
            "builtAt": datetime.now(CST).isoformat(timespec="seconds"),
        }
        path = OUT_DIR / "kline" / period / f"{code}.cb.gz"
        stat = write_cb_gz(path, header, bars)
        h2, c2 = read_cb_gz(path)
        ok = h2["count"] == len(bars) and c2["date"][-1] == bars[-1]["date"]
        out[period] = f"{len(bars)} 根 {bars[0]['date']}→{bars[-1]['date']} {stat['gz_bytes']//1024}KB {'OK' if ok else '回读FAIL'}"
        time.sleep(0.3)
    return out


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("codes", nargs="*", help="指数代码，如 000001.SH；缺省=全部清单")
    args = ap.parse_args()
    targets = args.codes or list(INDEXES)
    bad = []
    for code in targets:
        try:
            r = build_index(code)
            print(f"[OK] {code} {r['name']}: " +
                  " | ".join(f"{p}={r.get(p)}" for p in ("day", "week", "month")))
        except Exception as e:  # noqa: BLE001
            bad.append(code)
            print(f"[FAIL] {code}: {type(e).__name__}: {e}")
    if bad:
        print(f"失败 {len(bad)} 只: {bad}")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
