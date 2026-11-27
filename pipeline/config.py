"""全局配置。M0 阶段零第三方依赖，只使用标准库。"""
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
RAW_DIR = DATA_DIR / "raw"
OUT_DIR = DATA_DIR / "out"
LOG_DIR = DATA_DIR / "logs"

# 东财 klt 周期编码
PERIOD_KLT = {"day": 101, "week": 102, "month": 103}
# 东财 fqt 复权编码
ADJUST_FQT = {"none": 0, "qfq": 1, "hfq": 2}

# 计算口径：结构一律用后复权（历史固定、永不为负）
CALC_ADJUST = "hfq"
# 展示口径：用不复权末值等比缩放，得到「当前价视角」的图形
SHOW_ADJUST = "none"

# 价格定点倍数。A 股最小变动价位为 0.01 元，x100 无损且比 x1000 省 1/3 体积
PRICE_SCALE = 100

USER_AGENT = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
              "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36")
REFERER = "https://quote.eastmoney.com/"

TIMEOUT = 25
RETRY = 3
SLEEP_BASE = 0.35   # 逐股抓取基础间隔（秒）
MAX_WORKERS = 6     # 并发上限，再高易触发风控

# 全市场板块过滤串（东财 clist 接口 fs 参数）
FS_ALL_A = "m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23,m:0+t:81+s:2048"

# A 股涨跌停制度始于 1996-12-16，此前无限制，不应据此判定数据异常
LIMIT_REGIME_START = 19961216

# 收盘确认时点（小时）。此前抓到的当天 K 线是盘中价，一律裁掉 —— 绝不写盘中价
CLOSE_HOUR = 16


def end_date_int(now) -> int:
    """本次刷新抓到哪天为止。收盘确认前裁到昨天。

    now: datetime（CST）。返回 YYYYMMDD int。
    """
    from datetime import timedelta
    if now.weekday() < 5 and now.hour >= CLOSE_HOUR:
        return int(now.strftime("%Y%m%d"))
    return int((now - timedelta(days=1)).strftime("%Y%m%d"))
