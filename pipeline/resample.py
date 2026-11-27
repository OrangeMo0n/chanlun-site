"""日线聚合为周线 / 月线。

为什么可以直接聚合后复权数据：
  后复权是「原始价 × 单调递增因子」，同一周内因子只在除权日跳变一次，
  而除权日本身就是一根 K 线，取 open/high/low/close 的并集与因子相乘
  的结果，与「先聚合原始价、再统一复权」完全等价。前提是因子单调，
  这一点在 M0 已用「非除权日收益率一致」验证过。

所以本模块不碰复权，只做 OHLC 归并，风险最低。
"""
from __future__ import annotations

from datetime import date


def _key(d: int, period: str) -> int:
    y, m, dd = d // 10000, d // 100 % 100, d % 100
    if period == "month":
        return y * 100 + m
    # 周线用 ISO 周（跨年周不会插到错误位置）
    iso = date(y, m, dd).isocalendar()
    return iso[0] * 100 + iso[1]


def resample(bars: list[dict], period: str) -> list[dict]:
    """把日线 bars 聚合为周/月线。period='day' 时原样返回。

    每根输出取组内：first.open / max.high / min.low / last.close /
    sum.volume，日期取组内最后一个交易日（与行情软件一致）。
    """
    if period == "day" or not bars:
        return bars

    out: list[dict] = []
    cur = None
    for b in bars:
        k = _key(b["date"], period)
        if cur is None or k != cur["_k"]:
            if cur:
                cur.pop("_k")
                out.append(cur)
            cur = {
                "_k": k,
                "date": b["date"],
                "open": b["open"],
                "high": b["high"],
                "low": b["low"],
                "close": b["close"],
                "volume": b["volume"],
            }
        else:
            if b["high"] > cur["high"]:
                cur["high"] = b["high"]
            if b["low"] < cur["low"]:
                cur["low"] = b["low"]
            cur["close"] = b["close"]
            cur["volume"] += b["volume"]
            cur["date"] = b["date"]
    if cur:
        cur.pop("_k")
        out.append(cur)
    return out
