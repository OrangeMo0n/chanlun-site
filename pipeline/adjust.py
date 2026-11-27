"""自建复权：不复权 K 线 + 除权除息事件 -> 后复权序列。

为什么不用行情源自带的复权字段（这是本管道最重要的一条实证结论）：

  1) 前复权 fqt=1 会产生负价格。600519.SH 的 6038 根日线中有 3529 根为负
     （2001 年记作 -312.47），因为该实现用减法累积分红，红利超过原始股价即成负数。
     负价格会让分型/笔/中枢的判定完全失效。

  2) 后复权 fqt=2 看似正常（全正、首值等于原始首值），但实测 000002.SZ 的
     hfq/raw 比值在非除权日连续漂移：12 个交易日从 478.2 变到 497.1，
     导致 2024 年有 69.8% 的交易日「后复权收益率」与「原始收益率」不一致。
     也就是说它不是「原始价 x 分段常数因子」，而是一条独立生成的序列，
     无法用于形态学计算。

  自建因子后，同一检验下不一致根数降为 0。

关键实现细节：除权日可能落在停牌期内（如 600519.SH 2006 年 5 月股改停牌，
除权日 05-19 无 K 线），因此不能按「日期相等」匹配，必须在
「第一条 date >= 除权日 的 K 线」上应用因子，否则复牌日会出现 -56% 的假跳空。
"""
from __future__ import annotations

from datetime import date

from .config import LIMIT_REGIME_START, PRICE_SCALE


def _to_date(d: int) -> date:
    return date(d // 10000, d // 100 % 100, d % 100)


def _gap_days(d1: int, d2: int) -> int:
    try:
        return (_to_date(d2) - _to_date(d1)).days
    except ValueError:
        return 999


# 长期停牌的判定门槛（自然日）。A 股重大资产重组停牌复牌首日不设涨跌幅限制，
# 这类跳空是真实价格变动，不能当作除权抹平。
LONG_SUSPEND_DAYS = 15


def build_hfq(raw_bars: list[dict], events: list[dict],
              repair_max_pct: float = 0.31, repair_start_idx: int = 5) -> tuple[list[dict], dict]:
    """把不复权 bars 转成后复权 bars。

    raw_bars: [{date, open, high, low, close, volume}] 价格已定点化
    events:   [{ex, cash, bonus}] 每股口径，按 ex 升序
    返回: (hfq_bars, stats)

    额外做一件事：**未记录除权的自愈**。
    A 股单日涨跌幅上限为 30%（注册制新股），任何超过该限制的跳空都不可能是
    真实价格变动，只能是未记录在分红表中的股本变动（典型是 2005-2007 年
    股权分置改革的送股对价，这部分不在 RPT_SHAREBONUS_DET 里）。
    遇到这类跳空时直接把因子乘上价格比值使序列连续，并记入 stats["repairs"]。
    上市后前 5 个交易日不修正（注册制新股无涨跌停，真实波动可以更大）。
    """
    ev = sorted(events, key=lambda e: e["ex"])
    ei = 0
    cum = 1.0
    out: list[dict] = []
    prev_close = None
    prev_date = 0
    applied = 0
    skipped = 0
    repairs: list[dict] = []
    ex_days: set[int] = set()

    for i, b in enumerate(raw_bars):
        # 先结算所有已到期（含停牌期间）的除权事件
        while ei < len(ev) and ev[ei]["ex"] <= b["date"]:
            e = ev[ei]
            ei += 1
            ex_days.add(b["date"])
            if prev_close is None or prev_close <= 0:
                skipped += 1
                continue
            ex_price = (prev_close - e["cash"]) / (1.0 + e["bonus"])
            if ex_price <= 0.01:
                # 分红大于股价，数据异常，跳过该事件而非产出负价
                skipped += 1
                continue
            cum *= prev_close / ex_price
            applied += 1

        # 未记录除权自愈。两个例外：上市前 5 个交易日（注册制新股无涨跌停）、
        # 长期停牌复牌首日（重组复牌不设涨跌幅），这两种情况的大幅跳空是真实的。
        cur_close = b["close"] / PRICE_SCALE
        if (prev_close and prev_close > 0 and i >= repair_start_idx
                and b["date"] not in ex_days
                and _gap_days(prev_date, b["date"]) <= LONG_SUSPEND_DAYS):
            pct = cur_close / prev_close - 1.0
            if abs(pct) > repair_max_pct and cur_close > 0:
                cum *= prev_close / cur_close
                repairs.append({"date": b["date"], "pct": round(pct * 100, 2)})

        out.append({
            "date": b["date"],
            "open": int(round(b["open"] * cum)),
            "high": int(round(b["high"] * cum)),
            "low": int(round(b["low"] * cum)),
            "close": int(round(b["close"] * cum)),
            "volume": b["volume"],
        })
        prev_close = cur_close
        prev_date = b["date"]

    stats = {
        "events": len(ev),
        "applied": applied,
        "skipped": skipped,
        "repaired": len(repairs),
        "repair_detail": repairs[:20],
        "cum_factor": round(cum, 6),
    }
    return out, stats


def check_continuity(hfq_bars: list[dict],
                     tol: float = 0.002, limit: float = 0.31,
                     start_idx: int = 5) -> dict:
    """复权序列自洽性检验。

    检查 hfq 序列是否存在超限跳空。三个白名单：
      1) 1996-12-16 之前（无涨跌停制度）
      2) 上市后前 start_idx 个交易日（注册制新股无涨跌停）
      3) 长期停牌（>15 自然日）后的复牌首日（重组复牌不设涨跌幅）

    返回 {extreme: [...], checked: n}
    """
    extreme = []
    for i in range(1, len(hfq_bars)):
        a, b = hfq_bars[i - 1]["close"], hfq_bars[i]["close"]
        if a <= 0:
            continue
        pct = (b - a) / a
        if abs(pct) <= limit:
            continue
        d = hfq_bars[i]["date"]
        if d < LIMIT_REGIME_START or i < start_idx:
            continue
        if _gap_days(hfq_bars[i - 1]["date"], d) > LONG_SUSPEND_DAYS:
            continue
        extreme.append({"date": d, "pct": round(pct * 100, 2), "pre_limit_regime": False})
    return {"extreme": extreme, "checked": len(hfq_bars) - 1}
