"""灵敏度检验：线段中枢的 ZG/ZD 该用「段端点」还是「段内 K 线真极值」。

现网 _range_of 取 min/max(段两端点价)。但线段存在 6.7% 的残差——
段内 K 线可能刺穿端点。用端点价算中枢会得出偏窄的价格带，
进而少判/错判重叠。这里量化两种口径的中枢数量差异。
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

CODES = ["600519.SH", "000001.SZ", "000002.SZ", "601398.SH"]


def load_bars(period: str, code: str) -> list[dict]:
    hdr, col = read_cb_gz(ROOT / "data/out/kline" / period / f"{code}.cb.gz")
    n = hdr["count"]
    return [{"date": col["date"][i], "open": col["open"][i], "high": col["high"][i],
             "low": col["low"][i], "close": col["close"][i],
             "volume": col["volume"][i]} for i in range(n)]


def widen(segs: list[dict], bars: list[dict]) -> list[dict]:
    """把每段的 p0/p1 换成段内 K 线真实最低/最高，其余字段不动。"""
    out = []
    for s in segs:
        lo_k = max(0, s["b0"])
        hi_k = min(s["b1"], len(bars) - 1)
        lo = min(bars[k]["low"] for k in range(lo_k, hi_k + 1))
        hi = max(bars[k]["high"] for k in range(lo_k, hi_k + 1))
        out.append({**s, "p0": lo, "p1": hi})
    return out


def diff(zs: list[dict]) -> float:
    """两套中枢的总面积差占比，衡量价格带宽度变化。"""
    return sum((z["zg"] - z["zd"]) * (z["b1"] - z["b0"] + 1) for z in zs)


def main() -> None:
    print(f"{'股票':11s} {'K线':>6s} {'段':>4s} "
          f"{'端点口径':>18s} {'K线极值口径':>18s} {'面积变化':>9s}")
    print("-" * 78)
    for code in CODES:
        bars = load_bars("day", code)
        bis = build_bi(find_fractals(merge_inclusive(bars)))
        segs = build_segs(bis)
        zs_a = build_zhongshu(segs, bars)
        zs_b = build_zhongshu(widen(segs, bars), bars)
        area_a, area_b = diff(zs_a), diff(zs_b)
        chg = (area_b / area_a - 1) * 100 if area_a else 0.0
        print(f"{code:11s} {len(bars):6d} {len(segs):4d} "
              f"{len(zs_a):6d} 个 / 带均 {_w(zs_a):7.0f} "
              f"{len(zs_b):6d} 个 / 带均 {_w(zs_b):7.0f} {chg:+8.1f}%")


def _w(zs: list[dict]) -> float:
    if not zs:
        return 0.0
    return sum(z["zg"] - z["zd"] for z in zs) / len(zs)


if __name__ == "__main__":
    main()
