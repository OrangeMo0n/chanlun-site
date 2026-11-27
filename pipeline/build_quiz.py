"""生成内置题库（300 题客观题）。

核心口径：**每一题都在截断序列上重算结构**，不用全量结构去回答截断图的问题。
这是本文件唯一不可让步的设计约束 —— 用全量结构回答「当前处于什么走势」，
在随机截断点上有 45%–61% 的概率与图上画的不是同一套结构（实测见
tools/measure_question_lag.py）。教学产品里这种错会让学生按图做题必错。

因此题目自带一份「当时算出来的结构快照」，前端只画这份快照，
题目、选项、答案、解释全部由它推出，四者不可能互相矛盾。

题型与判据（全部可机械判定，不依赖主观）：
  trend  走势类型  最近两个笔中枢的区间关系：不重叠且抬高=上涨，对称=下跌，重叠=盘整
  level  级别      高亮中枢由 3 笔还是 3 段重叠构成 -> 次级别 / 本级别
  point  买卖点    一类来自背驰、二类不破一类极值、三类站中枢区间外
  zs     中枢区间  ZG = min(前三笔高点)，干扰项取 ZD / 区间最高 / 区间最低
  bi     笔        顶底之间至少 1 根独立 K 线，不足即为「不构成笔」
  fx     分型      顶分型要求高低点同时更高，只满足一半就是「都不是」
  div    背驰      新极值 + 面积比 < 0.8 两条同时成立，再看是否被同一中枢覆盖

用法：
    python -m pipeline.build_quiz                 # 生成 300 题
    python -m pipeline.build_quiz --total 30      # 小样本调试
"""
from __future__ import annotations

import argparse
import json
import pathlib
import random
import sys
import time

from .barfmt import read_cb_gz
from .chan.beichi import DEFAULT_RATIO, find_divergences
from .chan.indicator import area, macd
from .chan.morphology import build_bi, find_fractals, merge_inclusive
from .chan.points import build_points
from .chan.segment import MIN_BI, build_segs
from .chan.zhongshu import build_zhongshu
from .config import PRICE_SCALE

ROOT = pathlib.Path(__file__).resolve().parents[1]
DATA = ROOT / "data/out"
QUIZ = DATA / "quiz"

# 窗口宽度按周期给：日线 300 根约 14 个月，能装下 5–7 个笔中枢；
# 月线 120 根约 10 年，再宽就超出老股票的上市时长。
PERIOD_WIN = {"day": 300, "week": 200, "month": 120}
PERIOD_MIN_BARS = {"day": 900, "week": 260, "month": 130}
# 级别命名：本级别 = 当前周期的级别，次级别 = 低一个周期
PERIOD_LEVEL = {
    "day": ("日线", "30分钟", "周线"),
    "week": ("周线", "日线", "月线"),
    "month": ("月线", "周线", "季线"),
}
PERIOD_DATE_FMT = {"day": "日", "week": "周", "month": "月"}

TYPES = ["trend", "level", "point", "zs", "bi", "fx", "div"]
TYPE_CN = {
    "trend": "走势类型", "level": "级别判断", "point": "买卖点",
    "zs": "中枢区间", "bi": "笔的判定", "fx": "分型识别", "div": "背驰判断",
}

# 目标配比（总数 300）
MIX = {"trend": 60, "level": 50, "point": 50, "zs": 40, "bi": 40, "fx": 30, "div": 30}
# 周期配比
PERIOD_MIX = {"day": 200, "week": 50, "month": 50}

MAX_PER_STOCK = 3          # 单只股票最多出几题，避免题库集中在少数几只
MARGIN = 3                 # 题目目标至少离窗口右端 3 根，避免问到还在走的单元
CTX = 60                   # 目标左侧至少留 60 根上下文
# 这几类题的「语义答案」天然偏斜（盘整占 52%、次级别中枢远多于本级别、
# 背驰里「不构成」占多数），不设上限的话学生固定选一项就能拿一半分。
# 其余题型的备选项是数字或分布本来就均匀，不设上限。
CAPPED = {"trend", "level", "point", "div"}


# ---------------------------------------------------------------- 基础

def load_bars(code: str, period: str) -> tuple[list[dict], float]:
    hdr, col = read_cb_gz(DATA / f"kline/{period}/{code}.cb.gz")
    n = hdr["count"]
    bars = [{"date": col["date"][i], "open": col["open"][i], "high": col["high"][i],
             "low": col["low"][i], "close": col["close"][i],
             "volume": col["volume"][i]} for i in range(n)]
    return bars, float(hdr["displayScale"])


def prefix_struct(bars: list[dict]) -> dict:
    """在 bars（已是截断序列）上重算全部结构。"""
    merged = merge_inclusive(bars)
    fractals = find_fractals(merged, bars)
    bis = build_bi(fractals)
    segs = build_segs(bis)
    zs = build_zhongshu(bis, bars)
    zs_seg = build_zhongshu(segs, bars)
    _, _, hist = macd(bars)
    divs = find_divergences(bis, hist, DEFAULT_RATIO, zs)
    pts = build_points(bis, zs, divs)
    return {"merged": merged, "fractals": fractals, "bis": bis, "segs": segs,
            "zs": zs, "zsseg": zs_seg, "hist": hist, "divs": divs, "pts": pts}


def fmt_price(dsp: float, v: int) -> float:
    return round(v / PRICE_SCALE * dsp, 2)


def fmt_date(d: int, period: str) -> str:
    s = str(d)
    if period == "month":
        return s[:4] + "-" + s[4:6]
    return s[:4] + "-" + s[4:6] + "-" + s[6:8]


def pct(v: float) -> str:
    return f"{v * 100:.0f}%"


# ---------------------------------------------------------------- 窗口

def snap_window(bis: list[dict], N: int, win: int) -> int | None:
    """把窗口左端吸附到某一笔的起点。

    不吸附就得裁剪跨窗口边界的那一笔，要么改几何（画出来价格是错的），
    要么丢掉（左边空一截）。吸附之后所有笔都完整落在窗口内，两种问题都不存在。
    """
    target = N - win + 1
    for b in bis:
        if b["b0"] >= target and b["b0"] <= N - CTX - 40:
            return b["b0"]
    return None


def clip_struct(st: dict, w0: int, N: int, dsp: float) -> dict:
    """把结构快照裁到窗口内，bar 索引改为窗口相对坐标。"""
    W = N - w0

    def cb(x):
        x0, x1 = x["b0"] - w0, x["b1"] - w0
        if x0 < 0 or x1 > W:
            return None
        return [x0, x1, x["dir"], fmt_price(dsp, x["p0"]), fmt_price(dsp, x["p1"])]

    def cz(x):
        x0, x1 = x["b0"] - w0, x["b1"] - w0
        if x0 < 0 or x1 > W:
            return None
        return [x0, x1, fmt_price(dsp, x["zd"]), fmt_price(dsp, x["zg"]), x["n"]]

    return {
        "bis": [v for v in (cb(b) for b in st["bis"]) if v],
        "segs": [v for v in (cb(s) for s in st["segs"]) if v],
        "zhongshus": [v for v in (cz(z) for z in st["zs"]) if v],
        "zhongshusSeg": [v for v in (cz(z) for z in st["zsseg"]) if v],
        "fractals": [[f["bar"] - w0, f["type"], fmt_price(dsp, f["price"]),
                      f.get("strength", 0.0)]
                     for f in st["fractals"] if w0 <= f["bar"] <= N],
        "points": [[p["bar"] - w0, p["side"], p["kind"], fmt_price(dsp, p["price"]),
                    p["ratio"]] for p in st["pts"] if w0 <= p["bar"] <= N],
    }


# ---------------------------------------------------------------- 出题

def q_trend(st, bars, w0, N, dsp, period):
    zs = [z for z in st["zs"] if z["b1"] <= N - MARGIN and z["b0"] >= w0 + CTX]
    if len(zs) < 2:
        return None
    a, b = zs[-2], zs[-1]
    if b["zd"] > a["zg"]:
        ans, word = 0, "上涨"
    elif b["zg"] < a["zd"]:
        ans, word = 1, "下跌"
    else:
        ans, word = 2, "盘整"

    pa, pb = fmt_price(dsp, a["zg"]), fmt_price(dsp, b["zd"])
    grid = lambda z: f"{fmt_price(dsp, z['zd'])} – {fmt_price(dsp, z['zg'])}"
    span = lambda z: f"{fmt_date(bars[z['b0']]['date'], period)} 至 {fmt_date(bars[z['b1']]['date'], period)}"

    if ans == 0:
        judge = (f"后一个中枢的最低点 {pb} 高于前一个中枢的最高点 {pa}，"
                 "两个中枢的区间完全不重叠，且后一个整体抬高 —— 上涨趋势。")
    elif ans == 1:
        judge = (f"后一个中枢的最高点 {pb} 低于前一个中枢的最低点 {pa}，"
                 "两个中枢的区间完全不重叠，且后一个整体下移 —— 下跌趋势。")
    else:
        judge = (f"后一个中枢的价格带 {grid(b)} 与前一个中枢的 {grid(a)} 有重叠，"
                 "两个中枢没有形成明确的抬升或下移 —— 按本项目口径判为盘整。")

    return {
        "stem": "这段走势属于哪一种类型？",
        "options": ["上涨趋势", "下跌趋势", "盘整"],
        "answer": ans,
        "show": {"bi": True, "seg": False, "zs": False, "zsseg": False, "fx": False, "bs": False},
        "reveal": {"bi": True, "seg": True, "zs": True, "zsseg": False, "fx": False, "bs": False},
        "band": None,
        "explain": [
            {"t": "h", "v": "判定依据：最近两个笔中枢的区间关系"},
            {"t": "kv", "k": f"前一个中枢（{span(a)}）", "v": grid(a)},
            {"t": "kv", "k": f"后一个中枢（{span(b)}）", "v": grid(b)},
            {"t": "p", "v": judge},
            {"t": "note", "v": "中枢的区间在形成时就由前三笔固定下来，之后延伸不再改变，"
                               "所以这个比较在任何时点得到的结论都一致。"},
            {"t": "note", "v": "注意：这里比较的是<b>笔中枢</b>，它严格说是次级别中枢。"
                               "判断更大级别的走势，要看线段中枢或切到更高周期。"},
        ],
    }


def q_level(st, bars, w0, N, dsp, period):
    pool = []
    for z in st["zs"]:
        if z["b1"] <= N - MARGIN and z["b0"] >= w0 + CTX and z["n"] >= 3:
            pool.append(("bi", z))
    for z in st["zsseg"]:
        if z["b1"] <= N - MARGIN and z["b0"] >= w0 + CTX and z["n"] >= 3:
            pool.append(("seg", z))
    if not pool:
        return None
    kind, z = random.choice(pool)

    cur, sub, big = PERIOD_LEVEL[period]
    ans = 1 if kind == "bi" else 0
    # 中枢的 n 按笔口径统计；b1 被裁到「最后一根触及价格带」的 K 线，
    # 所以不能再按「完整落在 [b0,b1] 内」去数笔——那样会数出比 n 小的值，
    # 题面出现「延伸 4 笔、覆盖 3 笔」的自相矛盾。
    n_unit = z["n"]

    if kind == "bi":
        judge = (f"这个矩形的价格带由<b>连续 3 笔</b>的重叠部分确定（之后延伸至共 {n_unit} 笔）。"
                 f"三笔重叠构成的是<b>次级别</b>中枢：{cur}图上的笔，"
                 f"对应{sub}级别的一段走势。")
    else:
        judge = (f"这个矩形的价格带由<b>连续 3 段线段</b>的重叠部分确定（之后延伸至共 {n_unit} 段）。"
                 f"三段重叠构成的是<b>本级别</b>中枢：{cur}图上的线段，"
                 f"就是{cur}级别本身的走势。")

    return {
        "stem": "图中这个中枢属于哪个级别？",
        "options": [f"本级别（{cur}级别中枢）", f"次级别（{sub}级别中枢）",
                    f"更大一级（{big}级别中枢）"],
        "answer": ans,
        "show": {"bi": True, "seg": True, "zs": True, "zsseg": False, "fx": False, "bs": False},
        "reveal": {"bi": True, "seg": True, "zs": True, "zsseg": True, "fx": False, "bs": False},
        "band": [z["b0"] - w0, z["b1"] - w0],
        "explain": [
            {"t": "h", "v": "判定依据：构成中枢的单元是什么"},
            {"t": "kv", "k": "中枢价格带", "v": f"{fmt_price(dsp, z['zd'])} – {fmt_price(dsp, z['zg'])}"},
            {"t": "kv", "k": "中枢跨度",
             "v": f"{fmt_date(bars[z['b0']]['date'], period)} 至 "
                  f"{fmt_date(bars[z['b1']]['date'], period)}（共 {n_unit} "
                  f"{'笔' if kind == 'bi' else '段'}）"},
            {"t": "p", "v": judge},
            {"t": "note", "v": "这是本项目的核心口径，也是最容易搞混的地方：中枢的定义是"
                               "「三个连续<b>次级别走势类型</b>重叠」，不是「三笔」。"
                               "笔是线段的次级别，所以笔中枢是次级别中枢；"
                               "线段才是当前级别的走势类型，段中枢才是本级别中枢。"},
        ],
    }


def q_point(st, bars, w0, N, dsp, period):
    pool = [p for p in st["pts"] if w0 + CTX <= p["bar"] <= N - MARGIN]
    if not pool:
        return None
    p = pool[len(pool) // 2]
    kind, side, ref = p["kind"], p["side"], p.get("ref", -1)
    side_cn = "买" if side > 0 else "卖"
    ans = kind - 1

    lines = [{"t": "h", "v": f"判定依据：{'一二三'[kind - 1]}类{side_cn}点的定义"}]
    if kind == 1:
        dv = next((d for d in st["divs"] if d["j"] == ref), None)
        if dv:
            a, b = st["bis"][dv["i"]], st["bis"][dv["j"]]
            lines += [
                {"t": "kv", "k": "对比的两笔",
                 "v": f"{fmt_date(bars[a['b0']]['date'], period)}→{fmt_date(bars[a['b1']]['date'], period)}"
                      f"（{fmt_price(dsp, a['p0'])}→{fmt_price(dsp, a['p1'])}）"},
                {"t": "kv", "k": "本笔",
                 "v": f"{fmt_date(bars[b['b0']]['date'], period)}→{fmt_date(bars[b['b1']]['date'], period)}"
                      f"（{fmt_price(dsp, b['p0'])}→{fmt_price(dsp, b['p1'])}）"},
                {"t": "kv", "k": "MACD 同向柱面积比", "v": f"{dv['ratio']:.2f}（阈值 0.80）"},
                {"t": "p", "v": f"本笔价格创出新{'低' if side > 0 else '高'}，"
                                f"但 MACD 同向柱面积只有前一笔的 {dv['ratio']:.2f}，低于 0.80 —— "
                                f"力度衰竭，构成{'底' if side > 0 else '顶'}背驰。"},
                {"t": "p", "v": ("两笔端点不在同一个中枢内，属<b>趋势背驰</b>，可靠性最强。"
                                 if dv["kind"] == "trend" else
                                 "两笔端点仍在同一个中枢的覆盖范围内，属<b>盘整背驰</b>，可靠性弱于趋势背驰。")},
            ]
    elif kind == 2:
        lines += [
            {"t": "p", "v": "二类点是「一类点的确认」：一类点出现后价格第一次回调，"
                            f"回落不破一类点的极值。图中这个位置是回调的终点，"
                            f"低点{'高于' if side > 0 else '低于'}此前一类{side_cn}点的极值，所以成立。"},
            {"t": "note", "v": "二类点的信息量弱于一类点：它只是把一类点再确认一次，"
                               "位置往往紧挨着一类点，实战里单独看它的意义不大。"},
        ]
    else:
        z = st["zs"][ref] if 0 <= ref < len(st["zs"]) else None
        if z:
            gate = fmt_price(dsp, z["zg"] if side > 0 else z["zd"])
            here = fmt_price(dsp, p["price"])
            lines += [
                {"t": "kv", "k": "被突破的中枢", "v": f"{fmt_price(dsp, z['zd'])} – {fmt_price(dsp, z['zg'])}"},
                {"t": "kv", "k": "回抽的端点", "v": f"{here}（中枢{'上' if side > 0 else '下'}沿 {gate}）"},
                {"t": "p", "v": f"价格{'向上' if side > 0 else '向下'}离开中枢后回抽，"
                                f"回抽的端点 {here} {'仍高于' if side > 0 else '仍低于'}"
                                f"中枢{'上' if side > 0 else '下'}沿 {gate}，"
                                f"没有回到中枢区间内 —— 突破被回抽确认，构成三{side_cn}。"},
                {"t": "note", "v": "三类点的关键是「回抽不回中枢」。如果回抽又回到区间里，"
                                   "那只是中枢延伸，不构成三类点。"},
            ]

    return {
        "stem": f"虚线标记的位置是一个{side_cn}点。按缠论定义，它属于第几类{side_cn}点？",
        "options": [f"一类{side_cn}点", f"二类{side_cn}点", f"三类{side_cn}点"],
        "answer": ans,
        "show": {"bi": True, "seg": False, "zs": True, "zsseg": False, "fx": False, "bs": False},
        "reveal": {"bi": True, "seg": False, "zs": True, "zsseg": False, "fx": False, "bs": True},
        "band": None,
        "mark": p["bar"] - w0,
        "markSide": side,
        "explain": lines,
    }


def q_zs(st, bars, w0, N, dsp, period):
    """中枢区间题。

    这里刻意扫全窗口、挑**价格带最宽**的那个中枢，而不是随机挑一个：
    三个高点常常只差一两分钱，价格带窄的时候四个选项在图上根本分不开，
    题目会退化成「凭像素读价」。先挑最宽的，再校验选项间距，命中率从
    44% 提到九成以上，也顺带保证了图最好看。
    """
    # 候选排序看的是「正确答案与最强干扰项的间距」：ZG 对的是三笔最高点，
    # ZD 对的是三笔最低点。这两个间距决定了题目能不能靠定义答对、而不是靠目测。
    pool = []
    for z in st["zs"]:
        if z["n"] < 3 or z["b1"] > N - MARGIN or z["b0"] < w0 + CTX:
            continue
        seg = st["bis"][z["i0"]:z["i0"] + 3]
        if len(seg) < 3:
            continue
        hi = max(max(b["p0"], b["p1"]) for b in seg)
        lo = min(min(b["p0"], b["p1"]) for b in seg)
        pool.append((z, min(hi - z["zg"], z["zd"] - lo), seg))
    pool.sort(key=lambda x: -x[1])

    for z, _w, seg in pool:
        zg, zd = fmt_price(dsp, z["zg"]), fmt_price(dsp, z["zd"])
        hi = max(max(b["p0"], b["p1"]) for b in seg)
        lo = min(min(b["p0"], b["p1"]) for b in seg)
        opts = [zg, zd, fmt_price(dsp, hi), fmt_price(dsp, lo)]
        if len(set(opts)) < 4 or zg <= zd:
            continue
        # 四个选项在图上必须真的能区分，否则这题考的是目测而不是定义
        sv = sorted(opts)
        if min(sv[k + 1] - sv[k] for k in range(3)) < zg * 0.006:
            continue
        break
    else:
        return None

    rows = []
    for k, b in enumerate(seg):
        rows.append({"t": "kv", "k": f"第 {k + 1} 笔（{fmt_date(bars[b['b0']]['date'], period)}"
                                    f"→{fmt_date(bars[b['b1']]['date'], period)}）",
                     "v": f"{fmt_price(dsp, min(b['p0'], b['p1']))} – {fmt_price(dsp, max(b['p0'], b['p1']))}"})

    return {
        "stem": "阴影区间内这三笔形成了中枢，它的上沿 ZG 是多少？",
        "options": [f"{v:.2f}" for v in opts],
        "answer": 0,
        "show": {"bi": True, "seg": False, "zs": False, "zsseg": False, "fx": False, "bs": False},
        "reveal": {"bi": True, "seg": False, "zs": True, "zsseg": False, "fx": False, "bs": False},
        "band": [z["b0"] - w0, z["b1"] - w0],
        "explain": [
            {"t": "h", "v": "判定依据：ZG = min(前三笔的高点)"},
            *rows,
            {"t": "p", "v": f"三笔高点的最小值 = <b>ZG {zg}</b>（中枢上沿）；"
                            f"三笔低点的最大值 = ZD {zd}（中枢下沿）。"},
            {"t": "p", "v": f"另外两个选项是常见误选：{fmt_price(dsp, hi)} 是这三笔的最高点，"
                            f"{fmt_price(dsp, lo)} 是这三笔的最低点 —— 它们都只是区间极值，"
                            "不是重叠区的边界。"},
            {"t": "note", "v": "中枢取的是<b>公共重叠</b>部分，所以是「高点取最小、低点取最大」，"
                               "不是取极值。这一点搞反，画出来的中枢会大一整圈。"},
        ],
    }


def q_bi(st, bars, w0, N, dsp, period):
    """正例：真笔；负例：顶底之间不足 1 根独立 K 线。"""
    fx = st["fractals"]
    pos, neg = [], []
    biset = {(b["b0"], b["b1"]) for b in st["bis"]}
    for k in range(len(fx) - 1):
        a, b = fx[k], fx[k + 1]
        if a["bar"] < w0 + CTX or b["bar"] > N - MARGIN:
            continue
        gap = b["m"] - a["m"] - 1
        if gap < 1:
            neg.append((a, b))
        elif (a["bar"], b["bar"]) in biset:
            pos.append((a, b))
    if not pos and not neg:
        return None
    use_neg = bool(neg) and (not pos or random.random() < 0.3)
    a, b = (neg[len(neg) // 2] if use_neg else pos[len(pos) // 2])

    ta = "顶" if a["type"] == 1 else "底"
    tb = "顶" if b["type"] == 1 else "底"
    if use_neg:
        ans = 2
        judge = (f"两个分型之间只隔着 {b['m'] - a['m'] - 1} 根独立 K 线。"
                 "成笔要求顶底之间<b>至少 1 根独立 K 线</b>（合并后索引差 ≥ 2），"
                 "这里不满足，所以<b>不构成笔</b>。")
    else:
        ans = 0 if b["type"] == 1 else 1
        judge = (f"这是一个{ta}分型接{tb}分型，方向{'向上' if ans == 0 else '向下'}；"
                 f"两者之间隔着 {b['m'] - a['m'] - 1} 根独立 K 线，满足「至少 1 根」的要求；"
                 f"且{'顶高于底' if ans == 0 else '底低于顶'}，所以构成一笔。")

    return {
        "stem": "阴影区间的两端是两个分型。这一段构成一笔吗？若构成，方向是什么？",
        "options": ["向上笔", "向下笔", "不构成笔"],
        "answer": ans,
        "show": {"bi": False, "seg": False, "zs": False, "zsseg": False, "fx": False, "bs": False},
        "reveal": {"bi": True, "seg": False, "zs": False, "zsseg": False, "fx": True, "bs": False},
        "band": [a["bar"] - w0, b["bar"] - w0],
        "explain": [
            {"t": "h", "v": "判定依据：方向 + 间隔 + 价格关系"},
            {"t": "kv", "k": f"左端（{fmt_date(bars[a['bar']]['date'], period)}）",
             "v": f"{ta}分型 {fmt_price(dsp, a['price'])}"},
            {"t": "kv", "k": f"右端（{fmt_date(bars[b['bar']]['date'], period)}）",
             "v": f"{tb}分型 {fmt_price(dsp, b['price'])}"},
            {"t": "kv", "k": "中间的独立 K 线", "v": f"{b['m'] - a['m'] - 1} 根（要求 ≥ 1）"},
            {"t": "p", "v": judge},
            {"t": "note", "v": "「独立 K 线」是包含合并<b>之后</b>的根数，不是原始 K 线根数。"
                               "原始图上数出 3 根，合并后可能只剩 1 根，这也是假笔最常见的来源。"},
        ],
    }


def q_fx(st, bars, w0, N, dsp, period):
    merged = st["merged"]
    one2one = [m["i0"] == m["i1"] for m in merged]
    fmap = {f["m"]: f for f in st["fractals"]}

    pos, neg = [], []
    for m in range(1, len(merged) - 1):
        bar = merged[m]["i0"]
        if bar < w0 + CTX or bar > N - MARGIN:
            continue
        if not (one2one[m - 1] and one2one[m] and one2one[m + 1]):
            continue          # 有包含关系时，图上「三根」与合并后不是一一对应，会歧义
        a, mid, c = merged[m - 1], merged[m], merged[m + 1]
        if m in fmap:
            pos.append(m)
        else:
            # 负例必须是「外包线」：一个方向更极端、另一个方向也更极端。
            # 判据写成严格越过左右两根，解析里那句「比左右两根都低/都高」才成立；
            # 若只越过较近的一根，同样是「都不是」，但解释文案会与事实不符。
            top_only = mid["hi"] > a["hi"] and mid["hi"] > c["hi"]
            bot_only = mid["lo"] < a["lo"] and mid["lo"] < c["lo"]
            if top_only and mid["lo"] < min(a["lo"], c["lo"]):
                neg.append((m, "top"))
            elif bot_only and mid["hi"] > max(a["hi"], c["hi"]):
                neg.append((m, "bot"))
    if not pos:
        return None
    use_neg = bool(neg) and random.random() < 0.35
    if use_neg:
        m, which = neg[len(neg) // 2]
        ans = 2
        a, mid, c = merged[m - 1], merged[m], merged[m + 1]
        if which == "top":
            judge = (f"中间这根的高点 {fmt_price(dsp, mid['hi'])} 确实是三根里最高的，"
                     f"但它的低点 {fmt_price(dsp, mid['lo'])} 比左右两根都低 —— "
                     "顶分型要求<b>高点更高、低点也更高</b>，只满足一半，所以不是分型。")
        else:
            judge = (f"中间这根的低点 {fmt_price(dsp, mid['lo'])} 确实是三根里最低的，"
                     f"但它的高点 {fmt_price(dsp, mid['hi'])} 比左右两根都高 —— "
                     "底分型要求<b>低点更低、高点也更低</b>，只满足一半，所以不是分型。")
    else:
        m = pos[len(pos) // 2]
        f = fmap[m]
        ans = 0 if f["type"] == 1 else 1
        a, mid, c = merged[m - 1], merged[m], merged[m + 1]
        if ans == 0:
            judge = (f"中间这根高点 {fmt_price(dsp, mid['hi'])} 高于左右两根，"
                     f"低点 {fmt_price(dsp, mid['lo'])} 也高于左右两根 —— 顶分型。")
        else:
            judge = (f"中间这根低点 {fmt_price(dsp, mid['lo'])} 低于左右两根，"
                     f"高点 {fmt_price(dsp, mid['hi'])} 也低于左右两根 —— 底分型。")

    a, mid, c = merged[m - 1], merged[m], merged[m + 1]
    return {
        "stem": "阴影里这三根 K 线，中间那根是什么分型？",
        "options": ["顶分型", "底分型", "都不是（不满足分型定义）"],
        "answer": ans,
        "show": {"bi": False, "seg": False, "zs": False, "zsseg": False, "fx": False, "bs": False},
        "reveal": {"bi": True, "seg": False, "zs": False, "zsseg": False, "fx": True, "bs": False},
        "band": [a["i0"] - w0, c["i1"] - w0],
        "explain": [
            {"t": "h", "v": "判定依据：中间根与左右两根的高低点关系"},
            {"t": "kv", "k": "三根高点",
             "v": f"{fmt_price(dsp, a['hi'])} / {fmt_price(dsp, mid['hi'])} / {fmt_price(dsp, c['hi'])}"},
            {"t": "kv", "k": "三根低点",
             "v": f"{fmt_price(dsp, a['lo'])} / {fmt_price(dsp, mid['lo'])} / {fmt_price(dsp, c['lo'])}"},
            {"t": "p", "v": judge},
            {"t": "note", "v": "分型必须<b>高低点同时</b>满足。只看高点就把「外包线」判成顶分型，"
                               "是初学最常见的错。这三根在做包含处理前后是一一对应的，"
                               "所以图上数出的根数就是算法用的根数。"},
        ],
    }


def q_div(st, bars, w0, N, dsp, period):
    bis, hist = st["bis"], st["hist"]
    pool = []
    for d in st["divs"]:
        a, b = bis[d["i"]], bis[d["j"]]
        if a["b0"] >= w0 + CTX and b["b1"] <= N - MARGIN:
            pool.append((d["i"], d["j"], "trend" if d["kind"] == "trend" else "cons"))
    negatives = []
    for i in range(len(bis) - 2):
        a, b = bis[i], bis[i + 2]
        if a["b0"] < w0 + CTX or b["b1"] > N - MARGIN:
            continue
        if a["dir"] != b["dir"]:
            continue
        if (i, i + 2) in [(x[0], x[1]) for x in pool]:
            continue
        ar_a = area(hist, a["b0"], a["b1"], a["dir"])
        ar_b = area(hist, b["b0"], b["b1"], b["dir"])
        if ar_a <= 0 or ar_b <= 0:
            continue
        negatives.append((i, i + 2, ar_b / ar_a))
    if not pool and not negatives:
        return None

    use_neg = bool(negatives) and (not pool or random.random() < 0.35)
    if use_neg:
        i, j, r = negatives[len(negatives) // 2]
    else:
        i, j, kind = pool[len(pool) // 2]
        a, b = bis[i], bis[j]
        r = area(hist, b["b0"], b["b1"], b["dir"]) / max(area(hist, a["b0"], a["b1"], a["dir"]), 1e-9)
        r = round(r, 2)

    a, b = bis[i], bis[j]
    ar_a = area(hist, a["b0"], a["b1"], a["dir"])
    ar_b = area(hist, b["b0"], b["b1"], b["dir"])
    up = b["dir"] > 0
    new_ext = b["p1"] > a["p1"] if up else b["p1"] < a["p1"]
    r = round(ar_b / ar_a, 2)

    if not new_ext:
        ans = 2
        judge = (f"本笔终点 {fmt_price(dsp, b['p1'])} 并没有{'突破' if up else '跌破'}前一笔的 "
                 f"{fmt_price(dsp, a['p1'])}，价格没有创出新{'高' if up else '低'}。"
                 "背驰的定义要求<b>先创新极值</b>，这一条不满足，所以不构成背驰。")
    elif r >= DEFAULT_RATIO:
        ans = 2
        judge = (f"价格虽然创出新{'高' if up else '低'}，但 MACD 同向柱面积比是 {r:.2f}，"
                 f"不低于 {DEFAULT_RATIO:.2f} 的阈值 —— 力度没有衰竭，"
                 "这是<b>加速</b>而不是背驰。")
    else:
        kind = next((x[2] for x in pool if x[0] == i and x[1] == j), "cons")
        ans = 0 if kind == "trend" else 1
        judge = (f"价格创出新{'高' if up else '低'}（{fmt_price(dsp, a['p1'])} → "
                 f"{fmt_price(dsp, b['p1'])}），而 MACD 同向柱面积只有前一笔的 {r:.2f}，"
                 "低于 0.80 —— 新极值 + 力度衰竭，两条同时成立，构成背驰。"
                 + ("两笔端点不在同一个中枢内，属<b>趋势背驰</b>。" if kind == "trend"
                    else "两笔端点仍在同一个中枢的覆盖范围内，属<b>盘整背驰</b>，可靠性弱于趋势背驰。"))

    return {
        "stem": (f"图中标注的两笔同向（{'上涨' if up else '下跌'}）。"
                 f"前一笔的 MACD 同向柱面积为 {ar_a:.0f}，本笔为 {ar_b:.0f}（同一口径的相对单位）。"
                 f"本笔是否构成背驰？"),
        "options": ["构成趋势背驰", "构成盘整背驰", "不构成背驰"],
        "answer": ans,
        "show": {"bi": True, "seg": False, "zs": True, "zsseg": False, "fx": False, "bs": False},
        "reveal": {"bi": True, "seg": False, "zs": True, "zsseg": False, "fx": False, "bs": False},
        "band": [a["b0"] - w0, b["b1"] - w0],
        "meta": {"ratio": r, "newExt": bool(new_ext),
                 "kind": ("trend" if ans == 0 else "cons" if ans == 1 else "none")},
        "explain": [
            {"t": "h", "v": "判定依据：两个条件必须同时成立"},
            {"t": "kv", "k": "条件一 · 创新极值",
             "v": f"前笔终点 {fmt_price(dsp, a['p1'])} → 本笔终点 {fmt_price(dsp, b['p1'])}"
                  f"（{'是' if new_ext else '否'}）"},
            {"t": "kv", "k": "条件二 · 面积比",
             "v": f"{ar_b:.0f} / {ar_a:.0f} = {r:.2f}（要求 < {DEFAULT_RATIO:.2f}）"},
            {"t": "p", "v": judge},
            {"t": "note", "v": "只看价格新低会把「越跌越猛」的主跌段全标成买点；只看面积萎缩会把所有"
                               "横盘缩量都标成背驰。两个条件缺一不可，这正是面积法相对单纯看价格的价值。"},
        ],
    }


BUILDERS = {"trend": q_trend, "level": q_level, "point": q_point, "zs": q_zs,
            "bi": q_bi, "fx": q_fx, "div": q_div}


# ---------------------------------------------------------------- 主流程

def quotas(total: int) -> dict[tuple[str, str], int]:
    """把 (周期, 题型) 的配额按两级比例摊开，并把舍入误差补给最大项。"""
    n_period = {p: round(total * r / sum(PERIOD_MIX.values())) for p, r in PERIOD_MIX.items()}
    diff = total - sum(n_period.values())
    if diff:
        biggest = max(n_period, key=n_period.get)
        n_period[biggest] += diff

    out = {}
    for p, np_ in n_period.items():
        raw = {t: np_ * MIX[t] / sum(MIX.values()) for t in TYPES}
        base = {t: int(raw[t]) for t in TYPES}
        rem = np_ - sum(base.values())
        for t in sorted(TYPES, key=lambda k: raw[k] - base[k], reverse=True)[:max(rem, 0)]:
            base[t] += 1
        for t, v in base.items():
            out[(p, t)] = v
    return out


def est_len(sym: dict, period: str) -> int:
    """按日线根数估算某周期的根数。

    symbols.json 里的 bars 是<b>日线</b>根数，直接拿它筛周/月线会选出只有
    90 根月线的次新股，随后 randrange 直接抛错。用交易日换算即可，出错也
    只影响抽样效率，不影响题目正确性（真正的长度在 load_bars 后再核一次）。
    """
    if period == "day":
        return sym["bars"]
    return int(sym["bars"] / (5 if period == "week" else 21))


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--total", type=int, default=300)
    ap.add_argument("--seed", type=int, default=20261109)
    ap.add_argument("--out", default=str(QUIZ))
    a = ap.parse_args()

    random.seed(a.seed)
    outdir = pathlib.Path(a.out)
    (outdir / "q").mkdir(parents=True, exist_ok=True)

    syms = json.loads((DATA / "meta/symbols.json").read_text("utf-8"))
    by_period = {p: [s for s in syms
                     if s["bars"] >= PERIOD_MIN_BARS[p]
                     and est_len(s, p) >= PERIOD_WIN[p] + 80]
                 for p in PERIOD_WIN}
    quota = quotas(a.total)
    print(f"目标 {a.total} 题 · 配额 {sum(quota.values())} · "
          + " ".join(f"{p}={len(by_period[p])}只" for p in by_period))

    # 先按周期分桶，避免「日线股票多就先抽完」导致周期配比失真
    plan = []
    for (period, t), n in quota.items():
        plan += [(period, t)] * n
    random.shuffle(plan)

    used: dict[str, int] = {}
    made: dict[tuple[str, str], list[dict]] = {}
    ans_used: dict[tuple[str, str], dict[int, int]] = {}
    stats = {t: 0 for t in TYPES}
    attempts = 0
    max_attempts = a.total * 150
    t0 = time.time()
    cache: dict[tuple[str, str, int], dict] = {}
    bars_cache: dict[tuple[str, str], tuple] = {}
    stall = 0
    last_ok = 0

    def get_bars(code: str, period: str):
        key = (code, period)
        if key not in bars_cache:
            if len(bars_cache) > 40:
                bars_cache.pop(next(iter(bars_cache)))
            bars_cache[key] = load_bars(code, period)
        return bars_cache[key]

    def attempt(period: str, qtype: str):
        """试出这一题的候选；任何一步不满足就返回 None。"""
        pool = by_period[period]
        sym = random.choice(pool)
        code = sym["code"]
        if used.get(code, 0) >= MAX_PER_STOCK:
            return None
        try:
            bars, dsp = get_bars(code, period)
        except FileNotFoundError:
            return None
        win = PERIOD_WIN[period]
        if len(bars) < win + 62 + CTX:
            return None
        N = random.randrange(win + 60, len(bars) - 2)
        key = (code, period, N)
        if key not in cache:
            if len(cache) > 80:
                cache.pop(next(iter(cache)))
            st0 = prefix_struct(bars[:N + 1])
            cache[key] = (st0, snap_window(st0["bis"], N, win))
        st, w0 = cache[key]
        if w0 is None:
            return None

        q = BUILDERS[qtype](st, bars, w0, N, dsp, period)
        if not q:
            return None
        snap = clip_struct(st, w0, N, dsp)
        # 展示价按两位小数舍入后，极窄中枢的 ZG 与 ZD 会压成同一个数
        # （实测全市场约 0.7%）。图形退化成一条线，题目就不可解，直接弃掉换一题。
        if any(z[3] <= z[2] for z in snap["zhongshus"] + snap["zhongshusSeg"]):
            return None
        if not snap["bis"]:
            return None

        # 答案不能集中在同一项上。否则「走势类型」51% 的答案都是盘整，
        # 学生全选盘整就能拿一半分，题型就失去区分度。
        # 这里统计的是**打乱前**的索引 —— 各题型选项顺序是固定的，
        # 所以打乱前的索引就是语义上的答案类别。
        # 只对「语义答案会偏斜」的题型设上限。中枢区间的四个选项是四个不同
        # 数字、每题目都会打乱，不存在「全选某一项」这种策略，设上限会把
        # 它的产量锁死在配额的一半（实测 40 题只出 18 题）。
        bucket = ans_used.setdefault((period, qtype), {})
        if qtype in CAPPED:
            cap = max(2, int(round(quota[(period, qtype)] * 0.5)))
            if bucket.get(q["answer"], 0) >= cap:
                return None
        bucket[q["answer"]] = bucket.get(q["answer"], 0) + 1

        # 选项整体打乱，答案索引随之移动
        order = list(range(len(q["options"])))
        random.shuffle(order)
        q["options"] = [q["options"][i] for i in order]
        q["answer"] = order.index(q["answer"])
        q.update({
            "id": "tmp", "type": qtype, "typeCn": TYPE_CN[qtype],
            "code": code, "name": sym["name"], "period": period,
            "w0": w0, "w1": N, "struct": snap,
        })
        return q

    while plan and attempts < max_attempts:
        attempts += 1
        period, qtype = plan[0]
        q = attempt(period, qtype)
        if q is None:
            # 队首连续失败就轮转到队尾，否则某个题型配额用尽后会原地死循环，
            # 其它题型全部饿死（实测 300 题只出到 61 题）。
            stall += 1
            if stall >= 40:
                plan.append(plan.pop(0))
                stall = 0
            # 全局连续失败兜底：所有题型都出不来了就收工，别烧完 max_attempts
            if attempts - last_ok > 3000:
                print(f"连续 {attempts - last_ok} 次失败，剩余 {len(plan)} 题放不出来，提前结束")
                break
            continue

        bucket = ans_used.setdefault((period, qtype), {})
        made.setdefault((period, qtype), []).append(q)
        used[q["code"]] = used.get(q["code"], 0) + 1
        stats[qtype] += 1
        plan.pop(0)
        stall = 0
        last_ok = attempts
        if stats[qtype] % 10 == 0:
            print(f"  … {sum(stats.values())}/{a.total} · 尝试 {attempts}", flush=True)

    # 落盘：一题一个文件，索引里只放轻量元数据
    index = []
    n = 0
    for (period, qtype), qs in sorted(made.items()):
        for q in qs:
            n += 1
            q["id"] = f"q{n:04d}"
            q["seq"] = n
            (outdir / "q" / f"{q['id']}.json").write_text(
                json.dumps(q, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
            index.append({
                "id": q["id"], "seq": n, "type": qtype, "typeCn": q["typeCn"],
                "code": q["code"], "name": q["name"], "period": period,
                "stem": q["stem"],
            })

    (outdir / "index.json").write_text(
        json.dumps({"v": 1, "total": len(index), "items": index},
                   ensure_ascii=False, separators=(",", ":")), encoding="utf-8")

    print(f"\n生成 {n} 题 · 尝试 {attempts} 次 · {time.time() - t0:.1f}s")
    print("题型分布： " + "  ".join(f"{TYPE_CN[t]} {stats[t]}" for t in TYPES))
    miss = [(p, t, quota[(p, t)] - len(made.get((p, t), []))) for (p, t) in quota
            if quota[(p, t)] > len(made.get((p, t), []))]
    if miss:
        print("未达配额：" + "  ".join(f"{p}/{TYPE_CN[t]} 缺 {d}" for p, t, d in miss))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
