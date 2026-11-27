#!/usr/bin/env python3
"""Fetch A-share 5m/30m K-lines via BaoStock (baostock 0.9.4, rsai env).

Verified 2026-11-25 with C:/Users/Administrator/miniconda3/envs/rsai/python.exe:
  - login OK, 5m/30m OK for sh.600519 / sh.688981 / sz.300750
  - minute history starts around 2020-01-01 (2019 and earlier return 0 bars)
  - adjustflag: 1=back-adjusted, 2=forward-adjusted(current-base), 3=raw
  - covers SH/SZ A shares (~5224), NOT Beijing exchange (bj.920000 -> error 10004011)
  - one full year of 5m for one stock takes ~30s; full-market long history is impractical

Use this for selected symbols / long history. For whole-market recent bars use
fetch_sina_minute.py (5m ~21 trading days, 30m ~128 trading days).

Usage:
  python tools/fetch_baostock_minute.py --check
  python tools/fetch_baostock_minute.py --symbols sh.600519,sz.300750 --start 2026-01-01
  python tools/fetch_baostock_minute.py --all --start 2026-11-01 --period 5
"""

from __future__ import annotations

import argparse
import csv
import json
import sys
import time
from datetime import date, timedelta
from pathlib import Path

import baostock as bs

FIELDS = "date,time,code,open,high,low,close,volume,amount,adjustflag"
COLUMNS = FIELDS.split(",")
A_PREFIXES = ("sh.60", "sh.68", "sz.00", "sz.30")


def month_ranges(start: str, end: str):
    cur = date.fromisoformat(start)
    last = date.fromisoformat(end)
    while cur <= last:
        if cur.month == 12:
            nxt = date(cur.year + 1, 1, 1)
        else:
            nxt = date(cur.year, cur.month + 1, 1)
        yield cur.isoformat(), min(nxt - timedelta(days=1), last).isoformat()
        cur = nxt


def login_with_retry(retries: int = 3):
    for i in range(1, retries + 1):
        result = bs.login()
        if result.error_code == "0":
            return result
        time.sleep(1.5 * i)
    raise RuntimeError("baostock login failed")


def query_range(code: str, period: int, start: str, end: str, adjust: str, retries: int = 3):
    for attempt in range(1, retries + 1):
        rs = bs.query_history_k_data_plus(
            code, FIELDS, start_date=start, end_date=end,
            frequency=str(period), adjustflag=str(adjust),
        )
        rows = []
        while rs.error_code == "0" and rs.next():
            rows.append(rs.get_row_data())
        if rs.error_code == "0":
            return rows
        if attempt < retries:
            time.sleep(1.0 * attempt)
            login_with_retry()
    raise RuntimeError(f"query failed: {code} {start}..{end} err={rs.error_code} {rs.error_msg}")


def read_existing(path: Path) -> dict:
    if not path.exists():
        return {}
    with path.open("r", encoding="utf-8", newline="") as fh:
        return {(row["date"], row["time"]): row for row in csv.DictReader(fh)}


def write_csv(path: Path, merged: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".csv.tmp")
    with tmp.open("w", encoding="utf-8", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=COLUMNS)
        writer.writeheader()
        for key in sorted(merged):
            writer.writerow(merged[key])
    tmp.replace(path)


def fetch_universe(day: str) -> list[str]:
    rs = bs.query_all_stock(day=day)
    codes = []
    while rs.error_code == "0" and rs.next():
        code = rs.get_row_data()[0]
        if code.startswith(A_PREFIXES):
            codes.append(code)
    return codes


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--period", type=int, choices=(5, 30), default=5)
    p.add_argument("--adjust", choices=("1", "2", "3"), default="2",
                   help="1=back-adjusted, 2=forward-adjusted (default), 3=raw")
    p.add_argument("--start", default=(date.today() - timedelta(days=30)).isoformat())
    p.add_argument("--end", default=date.today().isoformat())
    p.add_argument("--symbols", help="comma separated BaoStock codes, e.g. sh.600519,sz.300750")
    p.add_argument("--all", action="store_true", help="all SH/SZ A shares (~5224, no BJ)")
    p.add_argument("--limit", type=int, help="only first N symbols")
    p.add_argument("--out", default="data/out/baostock_minute")
    p.add_argument("--sleep", type=float, default=0.15, help="seconds between symbols")
    p.add_argument("--check", action="store_true", help="quick single-symbol check, no CSV write")
    args = p.parse_args()

    if args.check:
        login_with_retry()
        for period in (5, 30):
            rows = query_range("sh.600519", period, args.start, args.end, args.adjust)
            print(json.dumps({
                "code": "sh.600519", "period": period, "adjust": args.adjust,
                "bars": len(rows), "first": rows[0][:2] if rows else None,
                "last": rows[-1][:2] if rows else None,
            }, ensure_ascii=False))
        bs.logout()
        return 0

    if args.symbols:
        codes = [s.strip() for s in args.symbols.split(",") if s.strip()]
    else:
        if not args.all and not args.limit:
            p.error("choose --all, --limit N, or --symbols ...")
        login_with_retry()
        codes = fetch_universe(args.end)
        bs.logout()
        codes = codes[: args.limit] if args.limit else codes

    root = Path(args.out) / f"{args.period}m_adj{args.adjust}"
    fail_log = root.parent / f"failures_{args.period}m_adj{args.adjust}.jsonl"
    root.mkdir(parents=True, exist_ok=True)

    login_with_retry()
    ok = failed = 0
    started = time.time()
    for idx, code in enumerate(codes, 1):
        target = root / f"{code}.csv"
        try:
            merged = read_existing(target)
            count = 0
            for start, end in month_ranges(args.start, args.end):
                for row in query_range(code, args.period, start, end, args.adjust):
                    merged[(row[0], row[1])] = dict(zip(COLUMNS, row))
                    count += 1
            if not count:
                raise ValueError("no bars returned (not listed yet or unsupported code)")
            write_csv(target, merged)
            ok += 1
        except Exception as exc:
            failed += 1
            fail_log.parent.mkdir(parents=True, exist_ok=True)
            with fail_log.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps({
                    "at": time.strftime("%Y-%m-%dT%H:%M:%S"),
                    "code": code, "error": str(exc),
                }, ensure_ascii=False) + "\n")
        if idx % 50 == 0 or idx == len(codes):
            print(f"[{idx}/{len(codes)}] ok={ok} failed={failed} elapsed={time.time()-started:.0f}s", flush=True)
        time.sleep(args.sleep)
    bs.logout()

    print(json.dumps({
        "period": args.period, "adjust": args.adjust, "ok": ok, "failed": failed,
        "out_dir": str(root), "fail_log": str(fail_log),
    }, ensure_ascii=False))
    return 0 if failed == 0 else 2


if __name__ == "__main__":
    sys.exit(main())
