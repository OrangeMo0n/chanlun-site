"""走势类型判定（chan-v1）。

缠论原文口径：任何一段已完成的走势，要么是趋势（至少两个依次同向、
区间不重叠的中枢），要么是盘整（仅一个中枢）。落到本引擎的数据上：

  趋势  取最近两个中枢 A、B：
          B.ZD > A.ZG  后中枢区间整体在上 → 上升趋势
          B.ZG < A.ZD  后中枢区间整体在下 → 下降趋势
        区间有重叠则不构成趋势（严格口径：中枢必须整体上移/下移）。
  盘整  只有一个中枢，或最近两个中枢区间有重叠。方向取「进入最后中枢
        那一段的方向」（build_zhongshu 里的 dir 字段）：向上进入叫
        上升盘整（上涨中的盘整），向下进入叫下降盘整。这是主流教学
        口径的延伸，缠论原文对盘整不分方向，这里为了状态栏能显示
        四种标签而做的标注，解释层会说明这一点。

状态（当前走势是「活」的还是「已经走出来」）：
  open   最后一个中枢吞到了最后一个单元（笔/段）——中枢仍在延伸，
         当前价格还在中枢震荡里，走势类型是进行时。
  ended  最后一个中枢之后还有未被并入的单元——中枢已经结束，当前
         处于离开之后的走势里（可能正在酝酿下一个中枢）。

为什么用中枢比较而不是价格高低点：
  「创新高/新低」只是趋势的表现，定义上趋势的成立条件是中枢的依次
  同向移动。用价格高低点判定会在单边急涨里全部判成趋势、在宽幅
  震荡里误判，而中枢口径与买卖点（三类点）的判定基础完全一致，
  解释层可以串起来讲。
"""
from __future__ import annotations

# type 编码（导出为位置数组用）：1=趋势 0=盘整 -1=无法判定
# state 编码：1=中枢延伸中(open) 0=中枢已结束(ended) -1=无中枢
TREND, RANGE, NA = 1, 0, -1
OPEN, ENDED = 1, 0


def classify_trend(zs: list[dict], n_units: int) -> dict:
    """从中枢序列判定当前走势类型。

    zs      build_zhongshu 的输出（含 i0/i1/zd/zg/dir）
    n_units 该级别的单元总数（笔级=笔数，段级=段数）

    返回 {type, dir, state, z0, z1}，z0/z1 是参与判定的中枢在
    zhongshus / zhongshusSeg 数组里的下标（-1 表示无）。
    """
    if not zs:
        return {"type": NA, "dir": 0, "state": -1, "z0": -1, "z1": -1}

    z1 = zs[-1]
    state = OPEN if z1["i1"] >= n_units - 1 else ENDED

    if len(zs) == 1:
        return {"type": RANGE, "dir": z1["dir"], "state": state,
                "z0": -1, "z1": len(zs) - 1}

    z0 = zs[-2]
    if z1["zd"] > z0["zg"]:        # 后中枢整体在上 → 上升趋势
        return {"type": TREND, "dir": 1, "state": state,
                "z0": len(zs) - 2, "z1": len(zs) - 1}
    if z1["zg"] < z0["zd"]:        # 后中枢整体在下 → 下降趋势
        return {"type": TREND, "dir": -1, "state": state,
                "z0": len(zs) - 2, "z1": len(zs) - 1}
    # 区间重叠：不是趋势。方向用进入最后中枢那一笔/段的方向。
    return {"type": RANGE, "dir": z1["dir"], "state": state,
            "z0": len(zs) - 2, "z1": len(zs) - 1}


def summarize_trend(t: dict) -> str:
    if t["type"] == NA:
        return "走势类型无法判定（中枢未形成）"
    kind = "趋势" if t["type"] == TREND else "盘整"
    d = {1: "上升", -1: "下降", 0: ""}[t["dir"]]
    s = "（中枢延伸中）" if t["state"] == OPEN else "（中枢已结束）"
    return f"{d}{kind}{s}"
