"""量化对比：笔中枢 vs 线段中枢（数量 / 跨度 / K 线覆盖率）。

用途：判断教学站默认该用哪一套中枢，以及线段中枢样本是否够用。
运行：python tools/measure_zs_scope.py
"""
from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from pipeline.barfmt import read_cb_gz
from pipeline.chan.morphology import build_bi, find_fractals, merge_inclusive
from pipeline.chan.segment import build_segs
from pipeline.chan.zhongshu import build_zhongshu

CODES = ["600519.SH", "000001.SZ", "000002.SZ",
         "300750.SZ", "601398.SH", "000858.SZ"]
PERIODS = ["day", "week", "month"]


def load_bars(period: str, code: str) -> list[dict]:
    hdr, col = read_cb_gz(ROOT / "data/out/kline" / period / f"{code}.cb.gz")
    n = hdr["count"]
    return [{"date": col["date"][i], "open": col["open"][i], "high": col["high"][i],
             "low": col["low"][i], "close": col["close"][i],
             "volume": col["volume"][i]} for i in range(n)]


def coverage(zs: list[dict], total: int) -> float:
    if not zs or not total:
        return 0.0
    hit = bytearray(total)
    for z in zs:
        for k in range(max(0, z["b0"]), min(z["b1"], total - 1) + 1):
            hit[k] = 1
    return sum(hit) / total


def stat(name: str, zs: list[dict], unit: str, total: int) -> str:
    if not zs:
        return f"{name:6s} 0 个"
    ns = [z["n"] for z in zs]
    spans = [z["b1"] - z["b0"] + 1 for z in zs]
    return (f"{name:6s} {len(zs):4d} 个 | 平均 {sum(ns)/len(ns):5.1f} {unit} | "
            f"最长 {max(ns):4d} {unit} | 平均跨度 {sum(spans)/len(spans):6.0f} 根 | "
            f"覆盖 {coverage(zs, total)*100:5.1f}%")


def main() -> None:
    print(f"{'股票':11s} {'周期':5s} {'K线':>6s} {'笔':>5s} {'段':>4s}  "
          f"{'中枢类型':8s} 明细")
    print("-" * 118)
    for period in PERIODS:
        for code in CODES:
            p = ROOT / "data/out/kline" / period / f"{code}.cb.gz"
            if not p.exists():
                continue
            bars = load_bars(period, code)
            merged = merge_inclusive(bars)
            bis = build_bi(find_fractals(merged))
            segs = build_segs(bis)
            zs_bi = build_zhongshu(bis, bars)
            zs_seg = build_zhongshu(segs, bars)
            head = f"{code:11s} {period:5s} {len(bars):6d} {len(bis):5d} {len(segs):4d}"
            print(f"{head}  {'笔中枢':8s} {stat('', zs_bi, '笔', len(bars)).strip()}")
            print(f"{'':27s}  {'段中枢':8s} {stat('', zs_seg, '段', len(bars)).strip()}")


if __name__ == "__main__":
    main()
