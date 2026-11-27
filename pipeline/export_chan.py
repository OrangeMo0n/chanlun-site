"""导出缠论结构 JSON（并补齐周/月线 K 线）。

用法：
    python -m pipeline.export_chan 600519.SH                 # 单只，全部周期
    python -m pipeline.export_chan 600519.SH --periods day    # 只算日线
    python -m pipeline.export_chan --all --periods day        # 全市场
    python -m pipeline.export_chan 600519.SH --verify          # 只打印校验信息

产物：
    data/out/kline/{period}/{code}.cb.gz    周/月线由此生成（日线已存在则跳过）
    data/out/chan/{period}/{code}.json      结构 JSON
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

from .barfmt import read_cb_gz, write_cb_gz
from .chan.build import build_structure, write_structure
from .config import OUT_DIR
from .resample import resample

KLINE_DIR = OUT_DIR / "kline"
CHAN_DIR = OUT_DIR / "chan"


def load_day(code: str) -> tuple[dict, list[dict]]:
    p = KLINE_DIR / "day" / f"{code}.cb.gz"
    if not p.exists():
        raise FileNotFoundError(f"缺少日线文件：{p}")
    header, cols = read_cb_gz(p)
    n = header["count"]
    bars = [{"date": cols["date"][i], "open": cols["open"][i],
             "high": cols["high"][i], "low": cols["low"][i],
             "close": cols["close"][i], "volume": cols["volume"][i]}
            for i in range(n)]
    return header, bars


def ensure_period_kline(code: str, header: dict, day_bars: list[dict],
                        period: str) -> tuple[dict, list[dict], bool]:
    """返回 (header, bars, 是否新写入)。周/月线由日线聚合，已存在则复用。"""
    if period == "day":
        return header, day_bars, False

    if period == "min30":
        # 30 分钟不是从日线聚合出来的，由 ths.py 单独抓（同花顺源，3 年滚动）。
        # 这里只读，不生成：合成分钟线等于造假数据。
        p = KLINE_DIR / "min30" / f"{code}.cb.gz"
        if not p.exists():
            raise FileNotFoundError(f"缺少 30 分钟数据：{p}（先跑 pipeline.fetch_all_ths --period min30）")
        h, cols = read_cb_gz(p)
        n = h["count"]
        bars = [{"date": cols["date"][i], "open": cols["open"][i],
                 "high": cols["high"][i], "low": cols["low"][i],
                 "close": cols["close"][i], "volume": cols["volume"][i]}
                for i in range(n)]
        return h, bars, False

    bars = resample(day_bars, period)
    p = KLINE_DIR / period / f"{code}.cb.gz"

    h = dict(header)
    h["period"] = period
    h["aggFrom"] = "day"
    h["firstDate"] = bars[0]["date"] if bars else 0
    h["lastDate"] = bars[-1]["date"] if bars else 0
    write_cb_gz(p, h, bars)
    h["count"] = len(bars)
    return h, bars, True


def export_one(code: str, periods: list[str], verify: bool = False) -> dict:
    header, day_bars = load_day(code)
    dsp = header.get("displayScale") or 1.0
    report = {"code": code, "name": header.get("name", ""), "periods": {}}

    for period in periods:
        t0 = time.time()
        h, bars, _ = ensure_period_kline(code, header, day_bars, period)
        # 缩放比例取该周期自己的：min30 来自新浪前复权，与日线的后复权缩放不同源，
        # 用日线的值会让 30 分钟图的价格整体偏离
        obj = build_structure(bars, h.get("displayScale") or dsp, code, period)
        size = write_structure(CHAN_DIR / period / f"{code}.json", obj)
        st = obj["stats"]
        report["periods"][period] = {
            "bars": len(bars), "bis": st["bis"], "segs": st["segs"],
            "zhongshus": st["zhongshus"], "fractals": st["fractals"],
            "zhongshusSeg": st.get("zhongshusSeg", 0),
            "points": st.get("points", 0),
            "divergences": st.get("divergences", 0),
            "kb": round(size / 1024, 1),
            "ms": int((time.time() - t0) * 1000),
        }
        if verify:
            print(f"  {period:<5} {len(bars):>5} 根 | 分型 {st['fractals']:>5} | "
                  f"笔 {st['bis']:>4} | 线段 {st['segs']:>3} | "
                  f"笔中枢 {st['zhongshus']:>3} | 段中枢 {st.get('zhongshusSeg', 0):>3} | "
                  f"背驰 {st.get('divergences', 0):>3} | 买卖点 {st.get('points', 0):>3} | "
                  f"{size / 1024:>6.1f} KB | {report['periods'][period]['ms']} ms")
    return report


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="导出缠论结构")
    ap.add_argument("codes", nargs="*", help="股票代码，如 600519.SH")
    ap.add_argument("--all", action="store_true", help="全市场（读 symbols.json）")
    ap.add_argument("--periods", default="day,week,month",
                    help="day,week,month,min30（min30 需先跑 fetch_all_ths）")
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--verify", action="store_true", help="打印每周期统计")
    args = ap.parse_args(argv)

    periods = [p.strip() for p in args.periods.split(",") if p.strip()]
    codes = list(args.codes)
    if args.all:
        sym = json.loads((OUT_DIR / "meta" / "symbols.json").read_text("utf-8"))
        codes = [s["code"] for s in sym]
    if args.limit:
        codes = codes[:args.limit]
    if not codes:
        ap.error("需要给出代码或 --all")

    t0 = time.time()
    ok = fail = 0
    failures = []
    for i, code in enumerate(codes, 1):
        try:
            if args.verify:
                print(f"[{i}/{len(codes)}] {code}")
            export_one(code, periods, args.verify)
            ok += 1
        except Exception as e:
            fail += 1
            failures.append((code, str(e)[:120]))
            print(f"[FAIL] {code}: {e}", file=sys.stderr)
        if args.all and i % 200 == 0:
            print(f"  进度 {i}/{len(codes)}  用时 {time.time() - t0:.0f}s",
                  file=sys.stderr)

    print(f"完成 {ok} 只，失败 {fail} 只，用时 {time.time() - t0:.1f}s")
    if failures:
        for c, e in failures[:10]:
            print(f"  {c}: {e}")
    return 0 if fail == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
