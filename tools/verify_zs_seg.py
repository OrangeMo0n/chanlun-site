"""段中枢定义自洽性校验（定点层，不信导出后的展示价）。

定义要求：一个中枢必须被「至少三个连续同级别单位」重叠。落到数据上：
  1) ZG > ZD（定点整数比较，非退化区间）
  2) b0 <= b1 且落在 K 线范围内
  3) 中枢跨度内至少有 3 段与 [ZD, ZG] 有价格交集
  4) 价格带不越出这些段自身的价格范围

第 3 条是真正的定义校验——它能把「用错口径」或「段索引错位」直接暴露出来。

为什么在定点层校验：导出时价格要乘 displayScale 再四舍五入到 2 位小数，
极端窄的中枢（如五粮液 2000 年那一段，定点差 8 个单位）会被压成
「ZD == ZG」的假象。实测 143 个段中枢里有 1 个属于此情况，结构本身没错。
这类中枢在图上会退化成一条线，前端按最小 1.5px 高度画出来，不做丢弃。

用法：python tools/verify_zs_seg.py [代码...]
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from pipeline.barfmt import read_cb_gz
from pipeline.chan.morphology import build_bi, find_fractals, merge_inclusive
from pipeline.chan.segment import build_segs
from pipeline.chan.zhongshu import build_zhongshu

CODES = ["600519.SH", "000001.SZ", "000002.SZ", "300750.SZ", "601398.SH", "000858.SZ"]
PERIODS = ["day", "week", "month"]


def load_bars(period: str, code: str) -> list[dict]:
    hdr, col = read_cb_gz(ROOT / "data/out/kline" / period / f"{code}.cb.gz")
    n = hdr["count"]
    return [{"date": col["date"][i], "open": col["open"][i], "high": col["high"][i],
             "low": col["low"][i], "close": col["close"][i],
             "volume": col["volume"][i]} for i in range(n)]


def check_period(code: str, period: str) -> tuple[int, int, int, list[str]]:
    """返回 (段中枢数, 展示层退化数, 段数, 失败项)。"""
    kp = ROOT / "data/out/kline" / period / f"{code}.cb.gz"
    jp = ROOT / "data/out/chan" / period / f"{code}.json"
    if not (kp.exists() and jp.exists()):
        return 0, 0, 0, [f"{code} {period}: 数据缺失"]

    bars = load_bars(period, code)
    bis = build_bi(find_fractals(merge_inclusive(bars)))
    segs = build_segs(bis)
    zs = build_zhongshu(segs, bars)

    d = json.loads(jp.read_text("utf-8"))
    jzs = d.get("zhongshusSeg") or []
    disp = d.get("dsp", 1.0)
    jsegs = d.get("segs") or []

    bad: list[str] = []
    if len(jzs) != len(zs):
        bad.append(f"{code} {period}: 段中枢数量 重算 {len(zs)} != 导出 {len(jzs)}")
    if len(jsegs) != len(segs):
        bad.append(f"{code} {period}: 线段数量 重算 {len(segs)} != 导出 {len(jsegs)}")

    degenerate = 0
    for i, z in enumerate(zs):
        tag = f"{code} {period} 段中枢#{i}[{z['b0']},{z['b1']}]"
        if z["zg"] <= z["zd"]:
            bad.append(f"{tag} 定点层 ZG<=ZD ({z['zg']},{z['zd']})")
            continue
        if not (0 <= z["b0"] <= z["b1"] < len(bars)):
            bad.append(f"{tag} 下标越界 bars={len(bars)}")
            continue
        if z["n"] < 3:
            bad.append(f"{tag} 段数 {z['n']} < 3")

        inside = [s for s in segs if s["b1"] >= z["b0"] and s["b0"] <= z["b1"]]
        hit = [s for s in inside
               if max(s["p0"], s["p1"]) >= z["zd"] and min(s["p0"], s["p1"]) <= z["zg"]]
        if len(hit) < 3:
            bad.append(f"{tag} 只有 {len(hit)} 段与价格带重叠（要求>=3）")
        if hit:
            lo = min(min(s["p0"], s["p1"]) for s in hit)
            hi = max(max(s["p0"], s["p1"]) for s in hit)
            if z["zd"] < lo or z["zg"] > hi:
                bad.append(f"{tag} 价格带越界 [{z['zd']},{z['zg']}] 超出 [{lo},{hi}]")

        # 导出保真：展示价 = 定点/100*dsp，允许半个末位（0.005）的舍入误差
        if i < len(jzs):
            j = jzs[i]
            meta = [j[0], j[1], j[4]]
            want = [z["b0"], z["b1"], z["n"]]
            if meta != want:
                bad.append(f"{tag} 元数据 {meta} != 重算 {want}")
            for got, raw in ((j[2], z["zd"]), (j[3], z["zg"])):
                exp = raw / 100 * disp
                if abs(got - exp) > 0.0051:
                    bad.append(f"{tag} 展示价 {got} 偏离 {exp:.4f}")

        # 展示精度下 ZG/ZD 是否重合（图上退化为一条线，属可接受）
        if round(z["zd"] / 100 * disp, 2) == round(z["zg"] / 100 * disp, 2):
            degenerate += 1

    return len(zs), degenerate, len(segs), bad


def main() -> int:
    codes = sys.argv[1:] or CODES
    total = deg = allbad = 0
    for code in codes:
        row = []
        for period in PERIODS:
            n_zs, n_deg, n_seg, bad = check_period(code, period)
            total += n_zs
            deg += n_deg
            allbad += len(bad)
            row.append(f"{period}={n_zs}" + (f"(窄{n_deg})" if n_deg else ""))
            for b in bad:
                print("  FAIL " + b)
        print(f"{code:11s} 段中枢 " + " ".join(row))
    print(f"\n合计 {total} 个段中枢，异常 {allbad} 处，展示层退化 {deg} 个"
          + ("—— 全部通过" if allbad == 0 else " —— 存在失败项"))
    return 0 if allbad == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
