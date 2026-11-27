"""清洗与校验。原则：宁可整股拒收并报警，也不让脏数据进库污染结构。"""
from __future__ import annotations

from dataclasses import dataclass, field

from .config import LIMIT_REGIME_START


@dataclass
class Check:
    """单股校验结果。"""
    code: str
    n: int = 0
    first_date: int = 0
    last_date: int = 0
    errors: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    # 统计
    zero_volume: int = 0        # 停牌/无成交
    extreme_move: int = 0       # 单日涨跌幅异常
    non_positive: int = 0       # 非正价格
    lh_violation: int = 0       # high/low 与 open/close 关系违背

    @property
    def ok(self) -> bool:
        return not self.errors

    def render(self) -> str:
        lines = [
            f"  bars        : {self.n}",
            f"  date range  : {self.first_date} -> {self.last_date}",
            f"  停牌/零量    : {self.zero_volume}",
            f"  异常涨跌    : {self.extreme_move}",
            f"  非正价格    : {self.non_positive}",
            f"  OHLC 违例    : {self.lh_violation}",
        ]
        if self.warnings:
            lines.append("  警告        : " + "; ".join(self.warnings[:5]))
        if self.errors:
            lines.append("  错误        : " + "; ".join(self.errors[:5]))
        return "\n".join(lines)


def validate_bars(code: str, bars: list[dict]) -> Check:
    """对定点化后的 bar 列表做完整性校验。

    硬性错误（拒收）：
      - 空数据 / 日期非严格递增 / 价格 <= 0 / high<low / OHLC 关系违背
    软性警告（记录但放行）：
      - 停牌日、单日涨跌幅 > 21%（复权因子错位的信号）
    """
    ck = Check(code=code, n=len(bars))
    if not bars:
        ck.errors.append("空数据")
        return ck

    ck.first_date = bars[0]["date"]
    ck.last_date = bars[-1]["date"]

    prev_date = -1
    prev_close = None
    for b in bars:
        d = b["date"]
        if d <= prev_date:
            ck.errors.append(f"日期非严格递增: {prev_date} -> {d}")
            break
        prev_date = d

        o, h, l, c = b["open"], b["high"], b["low"], b["close"]
        if min(o, h, l, c) <= 0:
            ck.non_positive += 1
        if h < l:
            ck.errors.append(f"{d} high<low ({h}<{l})")
        if not (l <= min(o, c) and max(o, c) <= h):
            ck.lh_violation += 1

        if b["volume"] <= 0:
            ck.zero_volume += 1

        if prev_close and prev_close > 0 and d >= LIMIT_REGIME_START:
            pct = (c - prev_close) / prev_close
            # 21% 覆盖科创板/创业板 20% 涨跌幅，超出即高度可疑
            if abs(pct) > 0.21:
                ck.extreme_move += 1
        prev_close = c

    if ck.non_positive:
        ck.errors.append(f"存在 {ck.non_positive} 根非正价格，复权口径不可用")
    if ck.lh_violation:
        ck.errors.append(f"存在 {ck.lh_violation} 根 OHLC 关系违背")
    if ck.zero_volume > 0:
        ck.warnings.append(f"{ck.zero_volume} 根零成交量")
    if ck.extreme_move > 0:
        ck.warnings.append(f"{ck.extreme_move} 根单日涨跌超 21%，需核查复权因子")
    return ck


def merge_spot_into_daily(last_bars: list[dict], spot: dict) -> list[dict]:
    """把当日快照合并进日线尾部（增量更新用，M1 完善）。

    spot 字段来自 clist 接口，价格已是未复权原值，需按现有因子换算。
    此处仅占位，M0 不启用。
    """
    raise NotImplementedError("M1 实现")


def display_scale(hfq_last_close: int, raw_last_close: int) -> float:
    """计算「后复权 -> 当前真实价」的等比缩放因子。

    等比缩放保序，因此分型/笔/线段/中枢的判定结果与后复权完全一致，
    但图形价格会落在学员熟悉的当前价位上。
    """
    if hfq_last_close <= 0:
        return 1.0
    return raw_last_close / hfq_last_close
