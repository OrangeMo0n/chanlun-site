"""MACD（12/26/9）：背驰判定的量化基础。

全程用定点整数价格（×100）计算，不转浮点价格。理由：
EMA 是线性运算，等比缩放不改变 DIF/DEA/柱 的形状，也不改变面积**比值**
（背驰只看比值）。用定点整数可以避免「换一个复权基准，某个背驰点消失」。
EMA 内部当然会产生浮点，但同一个输入必得同一个输出，可复现。

为什么不复用 klinecharts 内置的 MACD：内置指标只用于显示，拿不到逐根数值，
而背驰要对任意笔区间求柱面积和，必须自己算一份。
"""
from __future__ import annotations

DEFAULT_FAST = 12
DEFAULT_SLOW = 26
DEFAULT_SIGNAL = 9


def ema(values: list[float], n: int) -> list[float]:
    if not values:
        return []
    k = 2.0 / (n + 1.0)
    out = [float(values[0])]
    for v in values[1:]:
        out.append(v * k + out[-1] * (1.0 - k))
    return out


def macd(bars: list[dict], fast: int = DEFAULT_FAST, slow: int = DEFAULT_SLOW,
         signal: int = DEFAULT_SIGNAL) -> tuple[list[float], list[float], list[float]]:
    """返回 (dif, dea, hist)，长度与 bars 一致。

    hist = 2 × (DIF - DEA)，即常见的 MACD 柱（红绿柱）。
    用 2 倍是 A 股软件惯例，比值判定不受影响，取 1 倍结果也一样。
    """
    closes = [b["close"] for b in bars]
    ef = ema(closes, fast)
    es = ema(closes, slow)
    dif = [a - b for a, b in zip(ef, es)]
    dea = ema(dif, signal)
    hist = [2.0 * (d - e) for d, e in zip(dif, dea)]
    return dif, dea, hist


def area(hist: list[float], b0: int, b1: int, direction: int) -> float:
    """[b0, b1] 内与方向同号的柱面积绝对值之和。

    只累加同向柱：一段上涨笔里往往夹着几根绿柱（回调），那些不属于
    「这段上涨的力度」，算进去会让背驰判定失真。
    """
    if not hist:
        return 0.0
    lo = max(0, b0)
    hi = min(b1, len(hist) - 1)
    if hi < lo:
        return 0.0
    s = 0.0
    if direction > 0:
        for k in range(lo, hi + 1):
            h = hist[k]
            if h > 0:
                s += h
    else:
        for k in range(lo, hi + 1):
            h = hist[k]
            if h < 0:
                s -= h
    return s


def peak(hist: list[float], b0: int, b1: int, direction: int) -> float:
    """区间内同向柱的峰值。辅助指标：面积可能被区间长度带偏，峰值不会。"""
    if not hist:
        return 0.0
    lo = max(0, b0)
    hi = min(b1, len(hist) - 1)
    best = 0.0
    for k in range(lo, hi + 1):
        h = hist[k] * (1 if direction > 0 else -1)
        if h > best:
            best = h
    return best
