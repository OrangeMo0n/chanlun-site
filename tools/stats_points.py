"""买卖点事后有效性统计（不是回测，只回答「标得准不准」）。

买点看未来 N 根的收盘收益，卖点看未来 N 根的**负**收益（跌了记为正）。
用收盘收益而不是最大偏移：最大偏移恒为正，卖点那栏会永远「赚钱」，
看不出方向——这个坑踩过一次，别再改回去。

关键指标：
  均/中      平均 / 中位收益。中位数抗单点极值，6,000 根里一根涨停就能把均值带偏
  胜率       收益 > 0 的比例
  基准       同期任取一根 K 线的同口径均值与胜率。买卖点打不过基准，
             说明只是「在上涨趋势里随机撒点」，没有任何信息量

用法：python tools/stats_points.py [代码...]
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from pipeline.barfmt import read_cb_gz

CODES = ["600519.SH", "000001.SZ", "000002.SZ", "300750.SZ", "601398.SH", "000858.SZ"]
HORIZONS = (5, 10, 20)


def load_bars(period: str, code: str) -> list[dict]:
    hdr, col = read_cb_gz(ROOT / "data/out/kline" / period / f"{code}.cb.gz")
    n = hdr["count"]
    return [{"high": col["high"][i], "low": col["low"][i],
             "close": col["close"][i]} for i in range(n)]


def ret(bars: list[dict], i: int, k: int, side: int) -> float | None:
    """买点(side=1)取正收益，卖点(side=-1)取负收益——两者都是「越大越好」。"""
    j = i + k
    if i < 0 or j >= len(bars):
        return None
    c0, c1 = bars[i]["close"], bars[j]["close"]
    if c0 <= 0:
        return None
    r = (c1 - c0) / c0
    return r if side > 0 else -r


def pct(vs: list[float], q: float) -> float:
    if not vs:
        return 0.0
    s = sorted(vs)
    return s[min(len(s) - 1, int(len(s) * q))]


def baseline(bars: list[dict], k: int, side: int) -> tuple[float, float]:
    """基准：等距抽样 400 根，同口径均值与胜率。"""
    vs: list[float] = []
    step = max(1, (len(bars) - k - 1) // 400 or 1)
    for i in range(0, len(bars) - k - 1, step):
        v = ret(bars, i, k, side)
        if v is not None:
            vs.append(v)
    if not vs:
        return 0.0, 0.0
    return sum(vs) / len(vs), sum(1 for v in vs if v > 0) / len(vs)


def report(code: str, period: str) -> None:
    p = ROOT / "data/out/chan" / period / f"{code}.json"
    if not p.exists():
        return
    d = json.loads(p.read_text("utf-8"))
    pts = d.get("points") or []
    if not pts:
        return
    bars = load_bars(period, code)

    print(f"\n{code} {period}  {len(bars)} 根  {len(pts)} 个买卖点")
    for kind in (1, 2, 3):
        for side, label in ((1, "买"), (-1, "卖")):
            sel = [(p[0], p[2]) for p in pts if p[2] == kind and p[1] == side]
            if not sel:
                continue
            cells = []
            for k in HORIZONS:
                vs = [v for i, _ in sel if (v := ret(bars, i, k, side)) is not None]
                if not vs:
                    cells.append(f"{k}日 n/a")
                    continue
                avg = sum(vs) / len(vs)
                med = pct(vs, 0.5)
                win = sum(1 for v in vs if v > 0) / len(vs)
                b_avg, b_win = baseline(bars, k, side)
                edge = avg - b_avg
                cells.append(f"{k}日 均{avg*100:+5.1f}% 中{med*100:+5.1f}% "
                             f"胜{win*100:4.0f}% 超额{edge*100:+5.1f}%")
            print(f"  {kind}类{label} {len(sel):>3} 个 | " + " | ".join(cells))


def main() -> None:
    codes = sys.argv[1:] or CODES
    for code in codes:
        for period in ("day",):
            report(code, period)


if __name__ == "__main__":
    main()
