"""把形态学结果导出为前端可直读的结构 JSON。

字段用位置数组而非对象，是为了在 5,900 只 × 3 周期上把体积压到一半。
字段顺序写在 SCHEMA 里，前后端各有一份常量，改动时必须同步。

价格口径：全部转成「展示价」（后复权价 × displayScale），与 K 线图上的
价格轴完全一致，前端拿到即可画，不需要再做任何换算。

两套中枢（这是级别问题，不是画法偏好）：
  中枢的严格定义是「三个连续次级别走势类型重叠」，所以构成单元不同，
  中枢所属级别就不同。
    zhongshus    = 三笔重叠  -> 严格说是「次级别」中枢（日线图上即 30 分钟级别）
    zhongshusSeg = 三段重叠  -> 「本级别」中枢（日线图上即日线级别）
  笔中枢数量多、跨度短（日线约 45 根），用于找买卖点；段中枢数量少、
  跨度长（日线约 240 根），用于判断级别、背驰与区间套。两者都要。
  实测月线上段中枢经常为 0（段数不足 3），前端需按「本级别中枢未形成」处理。
"""
from __future__ import annotations

import json
from pathlib import Path

from ..config import PRICE_SCALE
from .beichi import DEFAULT_RATIO, find_divergences
from .indicator import macd
from .morphology import build_bi, find_fractals, merge_inclusive
from .points import build_points
from .segment import build_segs
from .trend import classify_trend
from .zhongshu import build_zhongshu

CHAN_VERSION = "chan-v1"

SCHEMA = {
    # strength 分型力度（覆盖度口径）：顶分型 K3 收盘跌破 K1 最低为正（阴吞，
    # 强）；底分型 K3 收盘升破 K1 最高为正（阳吞，强）。-1<s<0 收盘仍在 K1
    # 区间内（多为中继）。归一值，与展示缩放无关。笔的构建不使用它。
    "fractals": ["bar", "type", "price", "strength"],   # type 1=顶 -1=底
    "bis": ["bar0", "bar1", "dir", "p0", "p1"],     # dir 1=上升 -1=下降
    "zhongshus": ["bar0", "bar1", "zd", "zg", "n"],  # 笔中枢，n=笔数
    "zhongshusSeg": ["bar0", "bar1", "zd", "zg", "n"],  # 段中枢，n=段数
    "segs": ["bar0", "bar1", "dir", "p0", "p1"],    # 与 bis 同构，画法一致
    # side 1=买 -1=卖；kind 1/2/3=第几类；ratio=MACD 面积比×100（非背驰点为 0）
    # ref 指向该点的成因：一类/二类 = 笔索引，三类 = 笔中枢索引
    "points": ["bar", "side", "kind", "price", "ratio", "ref"],
    # 全部背驰（不只是已转成买卖点的）：供解释层与将来的背驰图层使用
    # trend 1=趋势背驰（两笔之间夹中枢） 0=盘整背驰
    "divergences": ["i", "j", "side", "ratio", "peakRatio", "trend"],
    # 走势类型：每个级别一行 [type, dir, state, z0, z1]
    #   type  1=趋势 0=盘整 -1=无法判定（中枢未形成）
    #   dir   1=上升 -1=下降 0=不分方向（盘整按进入段方向标注）
    #   state 1=最后中枢仍在延伸 0=中枢已结束 -1=无中枢
    #   z0/z1 参与判定的最后两个中枢在 zhongshus / zhongshusSeg 里的下标
    "trendBi": ["type", "dir", "state", "z0", "z1"],
    "trendSeg": ["type", "dir", "state", "z0", "z1"],
    # 每根笔的合并 K 线索引区间 [m0, m1]，与 bis 同下标对齐。
    # 含两端分型合计 m1-m0+3 根合并 K 线（口径：≥5 根）。图上画的是原始
    # K 线，合并不可见，解释层用它回答「这笔为什么看着短」。
    "biMerged": ["m0", "m1"],
}

PARAMS = {
    "bi": "old",          # 老笔
    "biMinGap": 1,
    "zs": "bi",           # 笔中枢（次级别中枢）
    "zsSeg": "seg",       # 线段中枢（本级别中枢）
    "seg": "pivot-confirm",  # 笔级极值 + 两侧确认 + 端点精修
    "segConfirm": 1,   # 极值两侧各一笔确认
    "bs": "macd-area",    # 三类买卖点：笔级别
    "bsRatio": DEFAULT_RATIO,   # 面积比阈值，<它才算背驰
    "macd": "12,26,9",
}


def _disp(v: int, dsp: float) -> float:
    return round(v / PRICE_SCALE * dsp, 2)


def build_structure(bars: list[dict], display_scale: float,
                    code: str, period: str) -> dict:
    """bars 为绝对定点的后复权 K 线；display_scale 由 header 提供。"""
    merged = merge_inclusive(bars)
    fractals = find_fractals(merged, bars)
    bis = build_bi(fractals)
    segs = build_segs(bis)
    zs = build_zhongshu(bis, bars)
    zs_seg = build_zhongshu(segs, bars)

    # 背驰与买卖点：MACD 必须在**原始** K 线上算，不能用包含合并后的序列
    # ——合并会改变每根 K 的时序位置，柱子对不上真实日期，面积也就错了。
    _, _, hist = macd(bars)
    divs = find_divergences(bis, hist, DEFAULT_RATIO, zs)
    pts = build_points(bis, zs, divs)

    # 走势类型：笔级（次级别）与段级（本级别）各判一次。判据见 trend.py。
    trend_bi = classify_trend(zs, len(bis))
    trend_seg = classify_trend(zs_seg, len(segs))

    return {
        "v": CHAN_VERSION,
        "code": code,
        "period": period,
        "schema": SCHEMA,
        "params": PARAMS,
        "dsp": round(display_scale, 8),
        "barsCount": len(bars),
        "firstDate": bars[0]["date"] if bars else 0,
        "lastDate": bars[-1]["date"] if bars else 0,
        "stats": {
            "merged": len(merged),
            "fractals": len(fractals),
            "bis": len(bis),
            "segs": len(segs),
            "zhongshus": len(zs),
            "zhongshusSeg": len(zs_seg),
            "divergences": len(divs),
            "points": len(pts),
        },
        "fractals": [[f["bar"], f["type"], _disp(f["price"], display_scale),
                      f.get("strength", 0.0)]
                     for f in fractals],
        "bis": [[b["b0"], b["b1"], b["dir"],
                 _disp(b["p0"], display_scale), _disp(b["p1"], display_scale)]
                for b in bis],
        "segs": [[s["b0"], s["b1"], s["dir"],
                  _disp(s["p0"], display_scale), _disp(s["p1"], display_scale)]
                 for s in segs],
        "zhongshus": [[z["b0"], z["b1"], _disp(z["zd"], display_scale),
                       _disp(z["zg"], display_scale), z["n"]] for z in zs],
        "zhongshusSeg": [[z["b0"], z["b1"], _disp(z["zd"], display_scale),
                          _disp(z["zg"], display_scale), z["n"]] for z in zs_seg],
        "points": [[p["bar"], p["side"], p["kind"],
                    _disp(p["price"], display_scale), p["ratio"],
                    p.get("ref", -1)] for p in pts],
        # 背驰全量导出。前端解释层要用 i/j 两笔的区间与面积比讲清「为什么这里
        # 背驰」，只给买卖点的 ratio 无法展示对比对象。整份通常几十条，
        # 体积可以忽略。
        "divergences": [[d["i"], d["j"], d["side"], int(d["ratio"] * 100),
                         int(d["peakRatio"] * 100),
                         1 if d["kind"] == "trend" else 0] for d in divs],
        "trendBi": [trend_bi["type"], trend_bi["dir"], trend_bi["state"],
                    trend_bi["z0"], trend_bi["z1"]],
        "trendSeg": [trend_seg["type"], trend_seg["dir"], trend_seg["state"],
                     trend_seg["z0"], trend_seg["z1"]],
        "biMerged": [[b["m0"], b["m1"]] for b in bis],
    }


def write_structure(path: Path, obj: dict) -> int:
    path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
    path.write_text(text, encoding="utf-8")
    return len(text.encode("utf-8"))
