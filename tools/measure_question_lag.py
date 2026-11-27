"""题库能否实时生成：量化「截断重算」与「全量事后口径」的差异。

这是题库能不能实时生成的唯一硬前提。如果两者差异大，随机截断出题就会出现
「图上画的是 A、答案按 B 判」，学员按图做题必错，而且是系统性的错。

做法：在截断点 N 只喂 bars[:N+1] 重算一次结构（= 学员看到的那张图），
再与全量数据算完后回看同一位置的结果逐项比对。

⚠️ 比对必须**连长度一起比**。第一版只按索引比到 min(len) 就收工，漏掉了
「截断点处少了一个单元」这种情况，把线段的差异低估了一个量级。

用法：
    python tools/measure_question_lag.py            # 余量扫描 + lag 分布
    python tools/measure_question_lag.py 600519.SH   # 指定股票
"""
from __future__ import annotations

import argparse
import json
import pathlib
import random
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

from pipeline.barfmt import read_cb_gz
from pipeline.chan.morphology import build_bi, find_fractals, merge_inclusive
from pipeline.chan.segment import build_segs
from pipeline.chan.zhongshu import build_zhongshu

DATA = pathlib.Path(__file__).resolve().parents[1] / "data/out"
MARGINS = [0, 10, 20, 30, 45, 60, 90, 120, 180]

SIG = {
    "笔": ("bis", lambda x: (x["b0"], x["b1"], x["dir"], x["p0"], x["p1"])),
    "线段": ("segs", lambda x: (x["b0"], x["b1"], x["dir"], x["p0"], x["p1"])),
    "笔中枢": ("zs", lambda x: (x["b0"], x["b1"], x["zd"], x["zg"])),
}


def load_bars(code: str, period: str = "day") -> list[dict]:
    hdr, col = read_cb_gz(DATA / f"kline/{period}/{code}.cb.gz")
    n = hdr["count"]
    return [{"date": col["date"][i], "open": col["open"][i], "high": col["high"][i],
             "low": col["low"][i], "close": col["close"][i],
             "volume": col["volume"][i]} for i in range(n)]


def struct(bars: list[dict]) -> dict:
    fx = find_fractals(merge_inclusive(bars))
    bis = build_bi(fx)
    return {"fx": fx, "bis": bis, "segs": build_segs(bis),
            "zs": build_zhongshu(bis, bars)}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("codes", nargs="*")
    ap.add_argument("--cuts", type=int, default=26, help="每只股票取多少个截断点")
    ap.add_argument("--period", default="day")
    ap.add_argument("--seed", type=int, default=7)
    a = ap.parse_args()

    codes = a.codes
    if not codes:
        syms = json.loads((DATA / "meta/symbols.json").read_text("utf-8"))
        random.seed(a.seed)
        codes = [x["code"] for x in random.sample(syms, 10)]

    rnd = random.Random(a.seed)
    cases: list[tuple[int, dict, dict]] = []

    for code in codes:
        try:
            bars = load_bars(code, a.period)
        except FileNotFoundError:
            continue
        n = len(bars)
        if n < 600:
            continue
        full = struct(bars)
        for N in sorted(rnd.sample(range(300, n - 30), min(a.cuts, max(1, n - 330)))):
            cases.append((N, struct(bars[:N + 1]), full))

    if not cases:
        print("没有可用样本")
        return 1

    print(f"股票 {len(codes)} 只 · 截断点 {len(cases)} 个 · 周期 {a.period}\n")
    print("【余量扫描】判定依据冻结在 N-M 之前，与全量事后口径的不一致率")
    print("余量(根)  " + "".join(f"{k:>10}" for k in SIG))
    for M in MARGINS:
        row = []
        for _, (key, sig) in SIG.items():
            bad = 0
            for N, sub, full in cases:
                cut = N - M
                s = [sig(x) for x in sub[key] if x["b1"] <= cut]
                f = [sig(x) for x in full[key] if x["b1"] <= cut]
                if s != f:
                    bad += 1
            row.append(bad / len(cases) * 100)
        print(f"{M:>6}    " + "".join(f"{v:>9.1f}%" for v in row))

    # lag 分布：自截断点往回退多少根，结构就与事后完全一致
    print("\n【lag 分布】单个截断点需要的最小回退根数")
    for label, (key, sig) in SIG.items():
        lags = []
        for N, sub, full in cases:
            s = [sig(x) for x in sub[key]]
            f = [sig(x) for x in full[key] if x["b1"] <= N]
            m = min(len(s), len(f))
            worst = -1
            for k in range(m):
                if s[k] != f[k]:
                    worst = k
            if len(s) != len(f):
                worst = max(worst, m - 1)
            lags.append(0 if worst < 0 else max(0, N - f[worst][1]))
        lags.sort()
        q = lambda p: lags[min(len(lags) - 1, int(len(lags) * p))]
        print(f"  {label:<6} 中位 {q(.5):>4} · 90分位 {q(.9):>4} · "
              f"95分位 {q(.95):>4} · 最大 {lags[-1]:>4}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
