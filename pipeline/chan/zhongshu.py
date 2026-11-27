"""中枢构建（chan-v1：笔中枢）。

定义（缠论原文口径）：
  连续三笔的价格区间若存在公共部分，该公共部分即为中枢，记
      ZG = min(三笔的高点)   中枢上沿
      ZD = max(三笔的低点)   中枢下沿
  ZG > ZD 才成立。

延伸：中枢形成后，后续笔只要与 [ZD, ZG] 仍有重叠，就并入当前中枢
（中枢延伸），ZG/ZD 不再改变。出现第一根与中枢区间完全不重叠的笔时，
该中枢结束，下一笔开始寻找新中枢。

注意事项：
  - 中枢区间固定取前三笔，这是主流实现口径；若随延伸动态调整，
    ZG/ZD 会漂移，同一段行情在不同时间算出不同结果，不适合教学。
  - 笔的「价格区间」用 min/max(p0, p1)，而不是只看端点，这样对
    包含式笔也成立。
"""
from __future__ import annotations


def _range_of(bi: dict) -> tuple[int, int]:
    return (min(bi["p0"], bi["p1"]), max(bi["p0"], bi["p1"]))


def build_zhongshu(bis: list[dict], bars: list[dict],
                   min_bi: int = 3) -> list[dict]:
    """从笔序列构建中枢。

    返回 [{b0, b1, n, zd, zg, dir}]，价格均为定点整数（与笔同口径）
      b0/b1  中枢覆盖的原始 K 线序号区间
      n      中枢包含的笔数
      dir    进入中枢那一笔的方向（1=向上进入，-1=向下进入）

    关于 b1（右边界）的裁剪：
      纯按「笔」判定时，离开中枢的那一笔（从区间内冲到区间外）会被并入中枢，
      矩形就会覆盖整段突破行情。看图时非常反直觉 —— 中枢本该是一个价格带，
      不该把突破段也框进去。所以这里把右边界裁到「价格最后一次触及
      [ZD, ZG] 的那根 K 线」。中枢的笔数 n 仍按笔口径统计，不参与裁剪。
    """
    out: list[dict] = []
    n = len(bis)
    i = 0
    while i + min_bi - 1 < n:
        seg = bis[i:i + min_bi]
        zg = min(_range_of(b)[1] for b in seg)
        zd = max(_range_of(b)[0] for b in seg)
        if zg <= zd:
            i += 1
            continue

        j = i + min_bi
        while j < n:
            lo, hi = _range_of(bis[j])
            # 与中枢区间有交集即延伸；完全脱离（整笔在区间之上或之下）则结束
            if hi >= zd and lo <= zg:
                j += 1
            else:
                break

        start_b = bis[i]["b0"]
        end_b = bis[j - 1]["b1"]
        last = None
        for k in range(start_b, min(end_b, len(bars) - 1) + 1):
            b = bars[k]
            if b["high"] >= zd and b["low"] <= zg:
                last = k
        if last is None:
            last = bis[i + min_bi - 1]["b1"]

        out.append({
            "b0": start_b,
            "b1": max(last, start_b),
            "n": j - i,
            "zd": zd,
            "zg": zg,
            "dir": bis[i]["dir"],
            # 笔/段索引区间（闭区间）。b0/b1 是 K 线序号，做买卖点要用
            # 「中枢之后第一笔」这种按单元的定位，必须另给一套索引。
            "i0": i,
            "i1": j - 1,
        })
        i = j
    return out


def summarize_zs(zs: list[dict]) -> str:
    if not zs:
        return "中枢 0"
    spans = [z["b1"] - z["b0"] for z in zs]
    ns = [z["n"] for z in zs]
    return (f"中枢 {len(zs)} | 平均跨度 {sum(spans) / len(spans):.0f} 根 | "
            f"平均 {sum(ns) / len(ns):.1f} 笔 | 最多 {max(ns)} 笔")
