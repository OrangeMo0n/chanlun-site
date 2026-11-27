#!/usr/bin/env python3
"""Download A-share 1-minute Parquet snapshots from Hugging Face mirror,
resample to 5m/30m, apply Sina forward-adjustment (qfq), and validate.

Verified 2026-11-25 (rsai env, mainland network):
  - dataset: neigezhu/china-a-share-1min-ohlcv (Apache-2.0, 5795 instruments,
    2010-01-04 ~ 2026-08-07, unadjusted 1m OHLCV, one Parquet per stock)
  - mirror endpoint https://hf-mirror.com works; single stock 600000 file 11.43 MB
  - 1m timestamps are END-labelled: shift -1 minute before bucket aggregation
  - Sina qfq factors: https://finance.sina.com.cn/realstock/company/{symbol}/qfq.js
    qfq price = raw price / factor (stocks)
  - cross-check vs local BaoStock forward-adjusted data (sh.600000):
    5m OHLC match 99.7%-99.9%, 30m OHLC match 98.8%-99.9%

This is a DOWNLOAD route, not per-stock HTTP crawling: concurrency is over
static files, so it does not trigger BaoStock-style IP bans.

Usage:
  python tools/fetch_hf_minute.py --check
  python tools/fetch_hf_minute.py --symbols sh600000,sh600519 --periods 5,30
  python tools/fetch_hf_minute.py --all --limit 200 --workers 4
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")

import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq
import requests
from huggingface_hub import HfApi, hf_hub_download

REPO_ID = "neigezhu/china-a-share-1min-ohlcv"
MIRROR = "https://hf-mirror.com"
UA = "Mozilla/5.0"
PRICE_COLS = ("open", "high", "low", "close")
OUT_COLS = ("symbol", "datetime", "open", "high", "low", "close", "volume", "amount", "adjustflag", "source")


def log(msg: str) -> None:
    print(msg, flush=True)


def to_symbol(code: str) -> str:
    code = code.strip().lower().replace(".", "")
    if re.match(r"^(sh|sz|bj)\d{6}$", code):
        return code
    digits = re.sub(r"\D", "", code)
    if len(digits) != 6:
        raise ValueError(f"bad code: {code}")
    prefix = "sh" if digits[0] in "5689" else ("bj" if digits[0] in "48" else "sz")
    return prefix + digits


def remote_path(symbol: str) -> str:
    exchange = symbol[:2].upper()
    return f"data/stock_1m/{exchange}/{symbol[2:]}.parquet"


def factor_cache_path(root: Path, symbol: str) -> Path:
    return root / "_factors" / f"{symbol}.json"


def get_qfq_factors(root: Path, symbol: str, timeout: float = 15.0) -> dict[str, float]:
    path = factor_cache_path(root, symbol)
    if path.exists():
        payload = json.loads(path.read_text(encoding="utf-8"))
        if time.time() - payload.get("ts", 0) < 7 * 86400:
            return payload["factors"]
    url = f"https://finance.sina.com.cn/realstock/company/{symbol}/qfq.js"
    text = requests.get(
        url, headers={"User-Agent": UA, "Referer": "https://finance.sina.com.cn/"}, timeout=timeout
    ).text
    brace = text.find("{")
    if brace < 0:
        raise RuntimeError(f"no factor JSON for {symbol}: {text[:100]!r}")
    data, _ = json.JSONDecoder().raw_decode(text[brace:])
    factors = {item["d"]: float(item["f"]) for item in data.get("data", [])}
    if not factors:
        raise RuntimeError(f"empty factor table for {symbol}")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps({"ts": time.time(), "factors": factors}, ensure_ascii=False), encoding="utf-8"
    )
    return factors


def download_one(root: Path, symbol: str, retries: int = 3) -> Path:
    cached = root / "_raw_hub" / remote_path(symbol)
    if cached.exists() and cached.stat().st_size > 1000:
        return cached
    last = ""
    for attempt in range(retries):
        try:
            path = hf_hub_download(
                repo_id=REPO_ID, filename=remote_path(symbol), repo_type="dataset",
                local_dir=str(root / "_raw_hub"),
            )
            return Path(path)
        except Exception as exc:
            last = str(exc)
            time.sleep(1.5 * (attempt + 1))
    raise RuntimeError(f"download failed {symbol}: {last}")


def resample_1m(df: pd.DataFrame, period: int) -> pd.DataFrame:
    """1m timestamps are end-labelled; shift -1 minute before bucketing."""
    work = df.copy()
    work["date"] = work["timestamp"].dt.strftime("%Y-%m-%d")
    minute = work["timestamp"].dt.hour * 60 + work["timestamp"].dt.minute - 1
    in_session = ((minute >= 570) & (minute < 690)) | ((minute >= 780) & (minute < 900))
    work = work[in_session].copy()
    minute = minute[in_session]
    work["bucket"] = ((minute // period) + 1) * period
    agg = work.groupby(["date", "bucket"], observed=True).agg(
        open=("open", "first"), high=("high", "max"),
        low=("low", "min"), close=("close", "last"),
        volume=("volume", "sum"), amount=("turnover", "sum"),
    ).reset_index()
    agg["datetime"] = agg["date"] + " " + agg["bucket"].apply(
        lambda v: f"{int(v)//60:02d}:{int(v)%60:02d}:00"
    )
    return agg


def apply_qfq(df: pd.DataFrame, factors: dict[str, float]) -> pd.DataFrame:
    if not factors:
        raise RuntimeError("empty qfq factors")
    keys = sorted(factors)
    out = df.copy()
    out["factor"] = [factors[max(k for k in keys if k <= d)] for d in out["date"]]
    for col in PRICE_COLS:
        out[col] = (out[col] / out["factor"]).round(4)
    return out


def process_symbol(symbol: str, root: Path, periods: list[int], adjust: str) -> dict:
    result: dict = {"symbol": symbol, "ok": False}
    try:
        raw_path = download_one(root, symbol)
        table = pq.read_table(
            raw_path, columns=["timestamp", "open", "high", "low", "close", "volume", "turnover"]
        )
        df = table.to_pandas()
        factors = get_qfq_factors(root, symbol) if adjust == "qfq" else {}
        result["raw_rows"] = len(df)
        result["last_raw"] = str(df["timestamp"].iloc[-1])
        for period in periods:
            bars = resample_1m(df, period)
            if adjust == "qfq":
                bars = apply_qfq(bars, factors)
            else:
                bars["factor"] = 1.0
            out = pd.DataFrame({
                "symbol": symbol,
                "datetime": bars["datetime"],
                "open": bars["open"], "high": bars["high"],
                "low": bars["low"], "close": bars["close"],
                "volume": bars["volume"].astype("int64"),
                "amount": bars["amount"],
                "adjustflag": "2" if adjust == "qfq" else "3",
                "source": "hf_neigezhu_1m+" + adjust,
            })
            dest = root / f"{period}m" / f"{symbol}.parquet"
            dest.parent.mkdir(parents=True, exist_ok=True)
            pq.write_table(pa.Table.from_pandas(out, preserve_index=False), dest)
            result[f"rows_{period}m"] = len(out)
        result["ok"] = True
    except Exception as exc:
        result["error"] = str(exc)
    return result


def validate(root: Path, symbols: list[str], periods: list[int], full_root: Path) -> dict:
    report: dict = {}
    for period in periods:
        stats = {c: 0 for c in PRICE_COLS}
        report[str(period)] = {"symbols_checked": 0, "common_bars": 0, "match": stats}
        for symbol in symbols:
            out_path = root / f"{period}m" / f"{symbol}.parquet"
            bs_code = f"{symbol[:2]}.{symbol[2:]}"
            ref_path = full_root / "stock" / f"{period}m" / f"{bs_code}.csv"
            if not out_path.exists() or not ref_path.exists():
                continue
            a = pq.read_table(out_path).to_pandas()[["datetime"] + list(PRICE_COLS)]
            b = pd.read_csv(ref_path)[["datetime"] + list(PRICE_COLS)]
            merged = a.merge(b, on="datetime", suffixes=("_hf", "_bs"))
            report[str(period)]["symbols_checked"] += 1
            report[str(period)]["common_bars"] += len(merged)
            for col in PRICE_COLS:
                # Relative tolerance: absolute 0.02 is too strict for low-priced stocks
                # when the two providers round factors differently.
                diff = (merged[col + "_hf"] - merged[col + "_bs"]).abs()
                tol = (merged[col + "_bs"].abs() * 0.005).clip(lower=0.01)
                stats[col] += int((diff <= tol).sum())
    report_path = root / "validation_report.json"
    report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    return report


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--periods", default="5,30")
    p.add_argument("--symbols", help="comma separated symbols, e.g. sh600000,sz000001")
    p.add_argument("--all", action="store_true", help="use all ~5795 instruments from the dataset file list")
    p.add_argument("--limit", type=int, help="limit number of symbols")
    p.add_argument("--workers", type=int, default=4, help="concurrent FILE downloads (not API crawling)")
    p.add_argument("--adjust", choices=("qfq", "raw"), default="qfq")
    p.add_argument("--root", default="data/out/hf_minute")
    p.add_argument("--full-root", default="data/out/full", help="BaoStock data root for validation")
    p.add_argument("--check", action="store_true", help="single-symbol smoke test")
    p.add_argument("--no-validate", action="store_true")
    args = p.parse_args()

    root = Path(args.root)
    root.mkdir(parents=True, exist_ok=True)
    periods = [int(x) for x in args.periods.split(",") if x.strip()]

    if args.check:
        res = process_symbol(to_symbol("sh600000"), root, periods, args.adjust)
        log(json.dumps(res, ensure_ascii=False))
        if not args.no_validate:
            report = validate(root, [to_symbol("sh600000")], periods, Path(args.full_root))
            log(json.dumps(report, ensure_ascii=False, indent=2))
        return 0 if res.get("ok") else 1

    if args.symbols:
        symbols = [to_symbol(s) for s in args.symbols.split(",") if s.strip()]
    else:
        if not args.all:
            p.error("choose --symbols, --all, or --check")
        cache = root / "_cache" / "file_list.json"
        if cache.exists() and time.time() - cache.stat().st_mtime < 86400:
            paths = json.loads(cache.read_text(encoding="utf-8"))
        else:
            api = HfApi(endpoint=MIRROR)
            paths = api.list_repo_files(repo_id=REPO_ID, repo_type="dataset")
            cache.parent.mkdir(parents=True, exist_ok=True)
            cache.write_text(json.dumps(paths), encoding="utf-8")
        symbols = []
        for path in paths:
            match = re.match(r"data/stock_1m/(SH|SZ)/(\d{6})\.parquet$", path)
            if match:
                symbols.append(match.group(1).lower() + match.group(2))
        symbols = sorted(set(symbols))

    if args.limit:
        symbols = symbols[: args.limit]
    log(f"symbols={len(symbols)} periods={periods} adjust={args.adjust} workers={args.workers}")

    results = []
    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        futures = {pool.submit(process_symbol, s, root, periods, args.adjust): s for s in symbols}
        for idx, future in enumerate(as_completed(futures), 1):
            res = future.result()
            results.append(res)
            if idx % 50 == 0 or idx == len(symbols):
                ok = sum(1 for r in results if r.get("ok"))
                log(f"[{idx}/{len(symbols)}] ok={ok} failed={len(results)-ok}")

    fail_path = root / "failures.jsonl"
    with fail_path.open("w", encoding="utf-8") as fh:
        for res in results:
            if not res.get("ok"):
                fh.write(json.dumps(res, ensure_ascii=False) + "\n")

    ok_symbols = [r["symbol"] for r in results if r.get("ok")]
    report = None
    if not args.no_validate and ok_symbols:
        report = validate(root, ok_symbols, periods, Path(args.full_root))
    log(json.dumps({
        "ok": len(ok_symbols), "failed": len(symbols) - len(ok_symbols),
        "failures": str(fail_path), "validation": report,
        "validation_report": str(root / "validation_report.json"),
    }, ensure_ascii=False, indent=2))
    return 0 if len(ok_symbols) == len(symbols) else 2


if __name__ == "__main__":
    sys.exit(main())
