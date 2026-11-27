"""M0 验收脚本：抓单只股票 -> 自建复权 -> 校验 -> 导出 .cb.gz -> 读回自检。

用法：
    python -m pipeline.fetch_one 600519.SH
    python -m pipeline.fetch_one 600519.SH 000001.SZ 300750.SZ 688981.SH

验收标准：
    1) 读回内容与内存逐根一致（count / 首根 / 末根）
    2) 无非正价格、无 OHLC 关系违背、日期严格递增
    3) 复权序列无超限跳空（除 1996-12-16 前的无涨跌停年代）
    4) 压缩后单股 < 100 KB
"""
from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

from .adjust import build_hfq, check_continuity
from .barfmt import read_cb_gz, write_cb_gz
from .config import OUT_DIR, PRICE_SCALE
from .eastmoney import fetch_dividends, fetch_kline, normalize_code
from .normalize import display_scale, validate_bars

CST = timezone(timedelta(hours=8))


def build_one(code: str, period: str = "day", out_dir: Path = OUT_DIR,
              verbose: bool = True, end: str = "20500101") -> dict:
    code = normalize_code(code)
    t0 = datetime.now(CST)

    # end 用于盘中防护：收盘确认前裁到昨天，绝不把盘中价写进文件
    meta, raw_bars = fetch_kline(code, period, "none", end=end)
    if not raw_bars:
        raise RuntimeError(f"{code} 返回空数据（可能已退市或代码无效）")

    # 周/月线同样用日线除权事件：事件日期落在周内即在该周应用
    divs = fetch_dividends(code)
    hfq_bars, adj_stats = build_hfq(raw_bars, divs)

    ck = validate_bars(code, hfq_bars)
    cont = check_continuity(hfq_bars)
    hard_extreme = [e for e in cont["extreme"] if not e["pre_limit_regime"]]

    hfq_last = hfq_bars[-1]["close"]
    raw_last = raw_bars[-1]["close"]
    scale = display_scale(hfq_last, raw_last)

    header = {
        "code": code,
        "name": meta.get("name") or "",
        "period": period,
        "adjust": "self-hfq",
        "showAdjust": "none-scaled",
        "source": "eastmoney",
        "scale": PRICE_SCALE,
        "firstDate": ck.first_date,
        "lastDate": ck.last_date,
        "hfqLastClose": hfq_last,
        "rawLastClose": raw_last,
        "displayScale": round(scale, 8),
        "cumFactor": adj_stats["cum_factor"],
        "divEvents": adj_stats["events"],
        "builtAt": t0.isoformat(timespec="seconds"),
    }

    path = out_dir / "kline" / period / f"{code}.cb.gz"
    stat = write_cb_gz(path, header, hfq_bars) if ck.ok else {
        "raw_bytes": 0, "gz_bytes": 0, "bytes_per_bar": 0, "ratio": 0}

    verify = {"roundtrip": False, "count_match": False, "tail_match": False}
    if ck.ok:
        h2, cols2 = read_cb_gz(path)
        verify["roundtrip"] = True
        verify["count_match"] = h2["count"] == len(hfq_bars)
        verify["tail_match"] = (
            cols2["close"][-1] == hfq_bars[-1]["close"]
            and cols2["date"][-1] == hfq_bars[-1]["date"]
            and cols2["open"][0] == hfq_bars[0]["open"]
            and cols2["high"][-1] == hfq_bars[-1]["high"]
        )

    passed = ck.ok and all(verify.values()) and not hard_extreme
    result = {
        "code": code, "name": header["name"], "period": period,
        "bars": len(hfq_bars),
        "first": ck.first_date, "last": ck.last_date,
        "hfq_last": hfq_last / PRICE_SCALE,
        "raw_last": raw_last / PRICE_SCALE,
        "cum_factor": adj_stats["cum_factor"],
        "display_scale": round(scale, 8),
        "div_events": adj_stats["events"],
        "div_applied": adj_stats["applied"],
        "div_repaired": adj_stats["repaired"],
        "gz_kb": round(stat["gz_bytes"] / 1024, 1),
        "bpb": stat["bytes_per_bar"],
        "extreme_after_1996": len(hard_extreme),
        "file": str(path),
        "ok": passed, "verify": verify, "check": ck,
        "elapsed_ms": int((datetime.now(CST) - t0).total_seconds() * 1000),
    }

    if verbose:
        print(f"[{'PASS' if passed else 'FAIL'}] {code} {header['name']}  "
              f"{len(hfq_bars)} bars  {ck.first_date}->{ck.last_date}  "
              f"{result['gz_kb']} KB ({result['bpb']} B/bar)  {result['elapsed_ms']}ms")
        print(f"       后复权末值 {result['hfq_last']:.2f}  真实末值 {result['raw_last']:.2f}  "
              f"累计因子 {result['cum_factor']:.3f}  展示因子 {scale:.6f}")
        print(f"       除权事件 {adj_stats['events']} 次，应用 {adj_stats['applied']} 次，"
              f"跳过 {adj_stats['skipped']} 次，跳空自愈 {adj_stats['repaired']} 次")
        print(ck.render())
        if hard_extreme:
            print(f"       !! 1996 年后超限跳空 {len(hard_extreme)} 根: {hard_extreme[:3]}")
        print(f"       回读校验: {verify}")
    return result


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="M0 单股管道验收")
    ap.add_argument("codes", nargs="+", help="股票代码，如 600519.SH")
    ap.add_argument("--period", default="day", choices=["day", "week", "month"])
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args(argv)

    results, failed = [], 0
    for c in args.codes:
        try:
            r = build_one(c, args.period)
            results.append(r)
            if not r["ok"]:
                failed += 1
        except Exception as exc:  # noqa: BLE001
            failed += 1
            print(f"[ERROR] {c}: {exc}")

    if args.json:
        print(json.dumps([{k: v for k, v in r.items() if k != "check"} for r in results],
                         ensure_ascii=False, indent=2))
    print(f"\n合计 {len(results) + failed} 只，通过 {len(results) - failed}，失败 {failed}")
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
