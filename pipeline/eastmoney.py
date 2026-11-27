"""东方财富行情接口的轻量客户端（标准库实现）。

为什么不用 akshare：
1. akshare 本质是对同一批 HTTP 接口的封装，引入后仍受同样的风控；
2. 它依赖较重（lxml/bs4/openpyxl 等），在 Python 3.13 上兼容性需逐版验证；
3. 本项目只需要 K 线、股票列表、快照三个接口，自建更可控。

字段顺序务必注意：东财 f52=开 f53=收 f54=高 f55=低，不是 OHLC 顺序。
"""
from __future__ import annotations

import json
import time
import urllib.parse
import urllib.request
from typing import Iterable

from .config import (ADJUST_FQT, FS_ALL_A, PERIOD_KLT, PRICE_SCALE, REFERER,
                     RETRY, SLEEP_BASE, TIMEOUT, USER_AGENT)


class EastMoneyError(RuntimeError):
    pass


def _safe_int(v, default: int = 0) -> int:
    """东财在缺值时会返回 '-' 或 None，需容错。"""
    try:
        return int(float(v))
    except (TypeError, ValueError):
        return default


def _get_json(url: str, params: dict | None = None) -> dict:
    if params:
        url = url + "?" + urllib.parse.urlencode(params, safe=",:+")
    last_err = None
    for attempt in range(RETRY):
        try:
            req = urllib.request.Request(url, headers={
                "User-Agent": USER_AGENT,
                "Referer": REFERER,
                "Accept": "*/*",
            })
            with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
            return json.loads(raw)
        except Exception as exc:  # noqa: BLE001 网络异常一律重试
            last_err = exc
            time.sleep(SLEEP_BASE * (attempt + 1))
    raise EastMoneyError(f"请求失败 {url[:120]} : {last_err}")


def to_secid(code: str) -> str:
    """把 600519.SH / 000001.SZ / 830799.BJ 转成东财 secid。

    东财规则：沪市=1，深市=0，北交所=0。
    """
    code = code.strip().upper()
    if "." in code:
        num, suffix = code.split(".", 1)
    else:
        num, suffix = code, ""
    if suffix == "SH" or (not suffix and num.startswith("6")):
        market = 1
    else:
        market = 0
    return f"{market}.{num}"


def normalize_code(code: str) -> str:
    """统一成 600519.SH 形式。"""
    code = code.strip().upper()
    if "." in code:
        num, suffix = code.split(".", 1)
        return f"{num}.{suffix}"
    if code.startswith(("6", "5", "9")):
        return f"{code}.SH"
    if code.startswith(("4", "8")):
        return f"{code}.BJ"
    return f"{code}.SZ"


def fetch_kline(code: str, period: str = "day", adjust: str = "hfq",
                begin: str = "0", end: str = "20500101") -> tuple[dict, list[dict]]:
    """抓单只股票全历史 K 线。

    返回 (meta, bars)，bars 每项为 dict，价格已完成定点化（x1000）。
    """
    if period not in PERIOD_KLT:
        raise ValueError(f"不支持的周期: {period}")
    if adjust not in ADJUST_FQT:
        raise ValueError(f"不支持的复权方式: {adjust}")

    secid = to_secid(code)
    data = _get_json(
        "https://push2his.eastmoney.com/api/qt/stock/kline/get",
        {
            "secid": secid,
            "fields1": "f1,f2,f3,f4,f5,f6",
            "fields2": "f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61",
            "klt": PERIOD_KLT[period],
            "fqt": ADJUST_FQT[adjust],
            "beg": begin,
            "end": end,
            "lmt": "100000",
        },
    )
    payload = data.get("data") or {}
    klines: list[str] = payload.get("klines") or []
    meta = {
        "code": normalize_code(code),
        "name": payload.get("name") or "",
        "period": period,
        "adjust": adjust,
        "total": len(klines),
    }
    bars = []
    for line in klines:
        p = line.split(",")
        if len(p) < 7:
            continue
        bars.append({
            "date": int(p[0].replace("-", "")),
            "open": round(float(p[1]) * PRICE_SCALE),
            "close": round(float(p[2]) * PRICE_SCALE),
            "high": round(float(p[3]) * PRICE_SCALE),
            "low": round(float(p[4]) * PRICE_SCALE),
            "volume": int(float(p[5])),
        })
    return meta, bars


def fetch_symbol_list() -> list[dict]:
    """拉全市场 A 股列表（含北交所）。

    返回: [{code, name, market, board, industry, list_date, price}]
    """
    out: list[dict] = []
    page = 1
    # 实测该接口单页上限 100 条，pz 传更大值会被服务端截断
    page_size = 100
    while True:
        data = _get_json(
            "https://push2.eastmoney.com/api/qt/clist/get",
            {
                "pn": page,
                "pz": page_size,
                "po": 0,
                "np": 1,
                "fltt": 2,
                "invt": 2,
                "fid": "f12",
                "fs": FS_ALL_A,
                "fields": "f12,f13,f14,f26,f100,f2",
            },
        )
        payload = data.get("data") or {}
        diff = payload.get("diff") or []
        if isinstance(diff, dict):
            diff = list(diff.values())
        if not diff:
            break
        for it in diff:
            num = str(it.get("f12", ""))
            name = str(it.get("f14", ""))
            if not num:
                continue
            suffix = "SH" if it.get("f13") == 1 else ("BJ" if num.startswith(("4", "8", "9")) and it.get("f13") == 0 else "SZ")
            out.append({
                "code": f"{num}.{suffix}",
                "name": name,
                "market": suffix,
                "industry": it.get("f100") or "",
                "list_date": _safe_int(it.get("f26")),
                "price": it.get("f2") if isinstance(it.get("f2"), (int, float)) else None,
            })
        total = payload.get("total") or 0
        if len(out) >= total or len(diff) < page_size:
            break
        page += 1
        time.sleep(SLEEP_BASE)
    return out


def fetch_spot() -> list[dict]:
    """当日全市场快照（一次请求），用于每日增量。"""
    return fetch_symbol_list()


def fetch_dividends(code: str) -> list[dict]:
    """抓除权除息事件（分红送转）。

    返回按除权日升序的列表：
      {ex: 20230715, cash: 每股现金(元), bonus: 每股送转(股)}

    PRETAX_BONUS_RMB 是「每 10 股税前派息」，BONUS_IT_RATIO 是「每 10 股送转合计」，
    两者都要除以 10 才是每股口径。
    """
    num = code.split(".")[0].upper()
    url = (
        "https://datacenter-web.eastmoney.com/api/data/v1/get"
        "?reportName=RPT_SHAREBONUS_DET&columns=ALL"
        f"&filter=%28SECURITY_CODE%3D%22{num}%22%29"
        "&pageNumber=1&pageSize=200"
        "&sortColumns=EX_DIVIDEND_DATE&sortTypes=1&source=WEB&client=WEB"
    )
    try:
        data = _get_json(url)
    except EastMoneyError:
        return []
    rows = (data.get("result") or {}).get("data") or []
    out = []
    for r in rows:
        ex = r.get("EX_DIVIDEND_DATE")
        if not ex:
            continue
        try:
            ex_int = int(str(ex)[:10].replace("-", ""))
        except ValueError:
            continue
        out.append({
            "ex": ex_int,
            "cash": float(r.get("PRETAX_BONUS_RMB") or 0) / 10.0,
            "bonus": float(r.get("BONUS_IT_RATIO") or 0) / 10.0,
        })
    out.sort(key=lambda e: e["ex"])
    return out
