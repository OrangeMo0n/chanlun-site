#!/usr/bin/env python3
"""Fetch A-share 5m/30m minute K-lines from Sina's public HTTP endpoint.

Verified on 2026-11-25 from mainland China network:
  - universe: vip.stock.finance.sina.com.cn Market_Center.getHQNodeData (hs_a, includes BJ)
  - kline:    quotes.sina.cn CN_MarketDataService.getKLineData (scale=5/30, datalen<=1023)

Limits:
  - datalen max is 1023 bars; 5m ~ 21 trading days, 30m ~ 128 trading days.
  - prices are UNADJUSTED. Use baostock/QMT if you need adjusted history.

Usage:
  python tools/fetch_sina_minute.py --check
  python tools/fetch_sina_minute.py --period 5  --limit 20
  python tools/fetch_sina_minute.py --period 30 --all
"""

from __future__ import annotations

import argparse
import csv
import json
import random
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0 Safari/537.36"
UNIVERSE_URL = (
    "https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/"
    "Market_Center.getHQNodeData?page={page}&num=100&sort=symbol&asc=1&node=hs_a"
)
KLINE_URL = (
    "https://quotes.sina.cn/cn/api/jsonp_v2.php/var%20_k/"
    "CN_MarketDataService.getKLineData?symbol={symbol}&scale={scale}&ma=no&datalen={datalen}"
)
FIELDS = ("datetime", "open", "high", "low", "close", "volume", "amount")
JSONP_RE = re.compile(r"\(\s*(\[.*?\]|null)\s*\)", re.S)


def now_iso() -> str:
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")


def http_get(url: str, timeout: float, retries: int) -> str:
    last = None
    for attempt in range(1, retries + 1):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "*/*"})
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read().decode("utf-8", "ignore")
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            last = exc
            if attempt < retries:
                time.sleep(0.6 * attempt + random.random() * 0.4)
    raise RuntimeError(f"GET failed after {retries} tries: {last}")


def fetch_universe(cache_path: Path, timeout: float, retries: int) -> list[dict]:
    """Return [{symbol, code, name}, ...] for all A shares (SH/SZ/BJ)."""
    if cache_path.exists():
        payload = json.loads(cache_path.read_text(encoding="utf-8"))
        if time.time() - payload.get("fetched_ts", 0) < 86400:
            return payload["items"]

    items: list[dict] = []
    page = 1
    while True:
        raw = http_get(UNIVERSE_URL.format(page=page), timeout, retries).strip()
        if not raw or raw == "null":
            break
        rows = json.loads(raw)
        if not rows:
            break
        for row in rows:
            items.append(
                {
                    "symbol": row["symbol"],
                    "code": row["code"],
                    "name": row["name"],
                }
            )
        page += 1
        if page > 100:  # safety guard, ~5400 names / 100 per page
            break
        time.sleep(0.15)

    cache_path.parent.mkdir(parents=True, exist_ok=True)
    cache_path.write_text(
        json.dumps({"fetched_at": now_iso(), "fetched_ts": time.time(), "items": items}, ensure_ascii=False),
        encoding="utf-8",
    )
    return items


def fetch_kline(symbol: str, scale: int, datalen: int, timeout: float, retries: int) -> list[dict]:
    datalen = max(10, min(1023, int(datalen)))
    raw = http_get(KLINE_URL.format(symbol=symbol, scale=scale, datalen=datalen), timeout, retries)
    match = JSONP_RE.search(raw)
    if not match:
        raise ValueError(f"unexpected JSONP payload for {symbol}: {raw[:120]!r}")
    payload = json.loads(match.group(1))
    if payload is None:
        return []
    return [
        {
            "datetime": row["day"],
            "open": row["open"],
            "high": row["high"],
            "low": row["low"],
            "close": row["close"],
            "volume": row["volume"],
            "amount": row["amount"],
        }
        for row in payload
    ]


def read_existing(path: Path) -> dict[str, dict]:
    if not path.exists():
        return {}
    with path.open("r", encoding="utf-8", newline="") as fh:
        return {row["datetime"]: row for row in csv.DictReader(fh)}


def write_csv(path: Path, rows_by_time: dict[str, dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".csv.tmp")
    with tmp.open("w", encoding="utf-8", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=FIELDS)
        writer.writeheader()
        for key in sorted(rows_by_time):
            writer.writerow(rows_by_time[key])
    tmp.replace(path)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--period", type=int, choices=(5, 30), default=5, help="minute period (default: 5)")
    parser.add_argument("--all", action="store_true", help="fetch the whole A-share universe")
    parser.add_argument("--symbols", help="comma separated Sina symbols, e.g. sh600519,sz000001,bj920000")
    parser.add_argument("--limit", type=int, help="only fetch first N symbols (for smoke test)")
    parser.add_argument("--datalen", type=int, default=1023, help="bars per symbol, capped at 1023")
    parser.add_argument("--out", default="data/out/minute", help="output root directory")
    parser.add_argument("--sleep", type=float, default=0.25, help="seconds between symbols")
    parser.add_argument("--timeout", type=float, default=15.0)
    parser.add_argument("--retries", type=int, default=3)
    parser.add_argument("--overwrite", action="store_true", help="ignore existing CSV rows")
    parser.add_argument("--check", action="store_true", help="quick single-symbol check, no CSV write")
    args = parser.parse_args()

    root = Path(args.out)
    universe_cache = root / "_cache" / "sina_universe.json"
    fail_log = root / f"failures_{args.period}m.jsonl"

    if args.check:
        rows = fetch_kline("sh600519", args.period, 6, args.timeout, args.retries)
        print(json.dumps({"symbol": "sh600519", "period": args.period, "bars": len(rows),
                          "first": rows[0]["datetime"] if rows else None,
                          "last": rows[-1]["datetime"] if rows else None}, ensure_ascii=False))
        return 0 if rows else 1

    if args.symbols:
        targets = [{"symbol": s.strip(), "code": s.strip()[2:], "name": ""} for s in args.symbols.split(",") if s.strip()]
    else:
        if not args.all and not args.limit:
            parser.error("choose --all, --limit N, or --symbols ...")
        targets = fetch_universe(universe_cache, args.timeout, args.retries)

    if args.limit:
        targets = targets[: args.limit]

    out_dir = root / f"{args.period}m"
    out_dir.mkdir(parents=True, exist_ok=True)
    ok = failed = 0
    started = time.time()

    for idx, item in enumerate(targets, 1):
        symbol = item["symbol"]
        path = out_dir / f"{symbol}.csv"
        try:
            fresh = fetch_kline(symbol, args.period, args.datalen, args.timeout, args.retries)
            if not fresh:
                raise ValueError("empty payload (suspended/delisted or datalen too large)")
            merged = {} if args.overwrite else read_existing(path)
            merged.update({row["datetime"]: row for row in fresh})
            write_csv(path, merged)
            ok += 1
        except Exception as exc:  # log and continue, never silently skip
            failed += 1
            fail_log.parent.mkdir(parents=True, exist_ok=True)
            with fail_log.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps({"at": now_iso(), "symbol": symbol, "error": str(exc)}, ensure_ascii=False) + "\n")
        if idx % 100 == 0 or idx == len(targets):
            elapsed = time.time() - started
            print(f"[{idx}/{len(targets)}] ok={ok} failed={failed} elapsed={elapsed:.0f}s", flush=True)
        time.sleep(args.sleep)

    print(json.dumps({"period": args.period, "ok": ok, "failed": failed,
                      "out_dir": str(out_dir), "fail_log": str(fail_log)}, ensure_ascii=False))
    return 0 if failed == 0 else 2


if __name__ == "__main__":
    sys.exit(main())
