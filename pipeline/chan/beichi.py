"""背驰判定（面积法）。

口径（与 docs/00 §5.1 一致）：
  同向的相邻两个单元 A、B（笔或段，中间隔一个反向单元），同时满足
    1) B 的价格创出 A 之外的新极值（下跌创新低 / 上涨创新高）
    2) area(B) / area(A) < 0.8        —— MACD 同向柱面积萎缩
  则 B 的终点构成背驰点。B 为下跌 → 底背驰（买），B 为上涨 → 顶背驰（卖）。

为什么必须两个条件同时成立：
  只看价格新低，会把「越跌越猛」的主跌段全标成买点；
  只看面积萎缩，会把所有横盘缩量都标成背驰。二者缺一不可。

趋势背驰 vs 盘整背驰：
  判据是 **A、B 两个端点是否仍被同一个中枢覆盖**。
    都在同一中枢的 bar 区间内 -> 中枢震荡里的背驰，即**盘整**背驰；
    有一端跑出该中枢           -> 离开中枢后创新极值且力度衰竭，即**趋势**背驰。
  早期版本写的是「中枢区间与 [i, j] 有交集」，这个条件近乎恒真：中枢在笔
  序列上是连续铺满的，任意相邻两笔总能碰到某个中枢，实测茅台 81 个背驰里
  81 个被判成趋势背驰，分类完全失效。改成端点覆盖后为 23/81，才有区分度。

已知局限（写在代码里而不是藏起来）：
  - 面积对比的是整段同向柱之和，长笔天然面积大。极端情况下「短而急」与
    「长而缓」的量级差会被长度掩盖，所以同时输出峰值比供交叉验证。
  - MACD 参数固定 12/26/9，未做多参数投票。
"""
from __future__ import annotations

from .indicator import area, peak

DEFAULT_RATIO = 0.8
# 面积比的分母保护：A 段面积太小（几乎贴 0 轴）时比值会剧烈放大，
# 这类「背驰」全是噪声，直接跳过。
MIN_AREA = 1e-9
# 比值下限。实测出现过分母正常、分子几乎为 0 的样本（面积比 < 0.005），
# 成因是笔太短、MACD 柱在该区间内几乎全是反向柱，这种「背驰」没有意义。
# 真实背驰的比值通常落在 0.15–0.75，低于 0.08 一律视为数据噪声。
MIN_RATIO_FLOOR = 0.08


def find_divergences(units: list[dict], hist: list[float],
                     ratio_th: float = DEFAULT_RATIO,
                     zhongshus: list[dict] | None = None) -> list[dict]:
    """units 为笔或段序列（需含 dir/p0/p1/b0/b1）。

    返回 [{i, j, side, ratio, peakRatio, kind}]，按 j 升序：
      i, j        两个同向单元的索引（j == i + 2）
      side        1 = 底背驰（看买）  -1 = 顶背驰（看卖）
      ratio       面积比 area(j)/area(i)，越小背驰越强
      peakRatio   峰值比，辅助验证
      kind        'trend' 趋势背驰 / 'consolidation' 盘整背驰
    """
    out: list[dict] = []
    n = len(units)
    if n < 3 or not hist:
        return out

    zs_spans = [(z.get("b0", -1), z.get("b1", -1)) for z in (zhongshus or [])]

    for i in range(n - 2):
        j = i + 2
        a, b = units[i], units[j]
        d = a["dir"]
        if b["dir"] != d:
            continue

        new_ext = b["p1"] > a["p1"] if d > 0 else b["p1"] < a["p1"]
        if not new_ext:
            continue

        ar_a = area(hist, a["b0"], a["b1"], d)
        ar_b = area(hist, b["b0"], b["b1"], d)
        if ar_a <= MIN_AREA or ar_b <= MIN_AREA:
            continue
        r = ar_b / ar_a
        if r >= ratio_th or r < MIN_RATIO_FLOOR:
            continue

        pk_a = peak(hist, a["b0"], a["b1"], d)
        pk_b = peak(hist, b["b0"], b["b1"], d)
        pk_r = pk_b / pk_a if pk_a > MIN_AREA else 0.0

        # A、B 两个笔端点是否都被同一个中枢的 K 线区间覆盖 —— 见文件头说明
        inside = any(lo <= a["b1"] and hi >= b["b1"] for lo, hi in zs_spans)
        kind = "consolidation" if inside else "trend"

        out.append({
            "i": i, "j": j,
            "side": -d,          # 下跌背驰 -> 买点
            "ratio": r,
            "peakRatio": pk_r,
            "kind": kind,
        })
    return out


def summarize(divs: list[dict]) -> str:
    if not divs:
        return "背驰 0"
    trend = sum(1 for d in divs if d["kind"] == "trend")
    buys = sum(1 for d in divs if d["side"] > 0)
    avg = sum(d["ratio"] for d in divs) / len(divs)
    return (f"背驰 {len(divs)}（趋势 {trend}/盘整 {len(divs) - trend}）"
            f" | 买 {buys}/卖 {len(divs) - buys} | 平均面积比 {avg:.2f}")
