#!/usr/bin/env python3
"""Full-market minute-bar loader with multiprocessing + validation.

Data routing (verified 2026-11-25, rsai env):
  - SH/SZ A shares: BaoStock, 5m/30m, forward-adjusted (adjustflag=2), 2020-01-02 onward.
  - Indices: BaoStock has DAILY only (minute queries return 0 bars), so index minute bars
    come from Sina public JSONP (5m/30m, latest 1023 bars, no adjustment needed for indices).
  - Beijing exchange is excluded per request.

Output: data/out/full/{stock,index}/{5m,30m}/<code>.csv
Columns: symbol,datetime,open,high,low,close,volume,amount,adjustflag,source

Usage:
  python tools/fetch_baostock_full.py --check
  python tools/fetch_baostock_full.py --limit 4 --workers 2 --start 2020-01-01
  python tools/fetch_baostock_full.py --workers 2 --start 2020-01-01
  python tools/fetch_baostock_full.py --validate-only
"""

from __future__ import annotations

import argparse
import csv
import json
import multiprocessing as mp
import re
import sys
import time
import urllib.request
from datetime import date
from pathlib import Path

import baostock as bs

BS_FIELDS = "date,time,code,open,high,low,close,volume,amount,adjustflag"
OUT_FIELDS = ["symbol", "datetime", "open", "high", "low", "close", "volume", "amount", "adjustflag", "source"]
A_PREFIXES = ("sh.60", "sh.68", "sz.00", "sz.30")
IDX_PREFIXES = ("sh.000", "sz.399")
SINA_URL = (
    "https://quotes.sina.cn/cn/api/jsonp_v2.php/var%20_k/"
    "CN_MarketDataService.getKLineData?symbol={sym}&scale={scale}&ma=no&datalen=1023"
)
JSONP_RE = re.compile(r"\(\s*(\[.*?\]|null)\s*\)", re.S)
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0 Safari/537.36"

_CFG: dict = {}
_LOGIN_OK = False
_LOGIN_ERROR = ""


def init_worker(cfg: dict) -> None:
    """Never raise here: a failed initializer makes Pool respawn workers in a loop,
    which floods BaoStock with login attempts and gets the IP blacklisted."""
    global _CFG, _LOGIN_OK, _LOGIN_ERROR
    _CFG = cfg
    last = "unknown"
    for attempt in range(3):
        try:
            result = bs.login()
            if result.error_code == "0":
                _LOGIN_OK = True
                return
            last = result.error_msg
        except Exception as exc:
            last = str(exc)
        time.sleep(2.0 * (attempt + 1))
    _LOGIN_ERROR = last


def norm_bs_time(raw: str) -> str:
    return f"{raw[0:4]}-{raw[4:6]}-{raw[6:8]} {raw[8:10]}:{raw[10:12]}:{raw[12:14]}"


def sina_symbol(code: str) -> str:
    return code.replace(".", "")


def write_merged(path: Path, rows: list[dict], resume: bool) -> int:
    path.parent.mkdir(parents=True, exist_ok=True)
    merged: dict[str, dict] = {}
    if resume and path.exists():
        with path.open("r", encoding="utf-8", newline="") as fh:
            for old in csv.DictReader(fh):
                merged[old["datetime"]] = old
    for row in rows:
        merged[row["datetime"]] = row
    if not merged:
        return 0
    tmp = path.with_suffix(".csv.tmp")
    with tmp.open("w", encoding="utf-8", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=OUT_FIELDS)
        writer.writeheader()
        for key in sorted(merged):
            writer.writerow(merged[key])
    tmp.replace(path)
    return len(merged)


def fetch_stock(task: tuple) -> dict:
    code, period = task
    root = Path(_CFG["root"])
    target = root / "stock" / f"{period}m" / f"{code}.csv"
    if _CFG["resume"] and target.exists():
        try:
            with target.open("r", encoding="utf-8", newline="") as fh:
                last_line = None
                for last_line in fh:
                    pass
            if last_line:
                last_dt = next(csv.reader([last_line]))[1]
                if last_dt[:10] >= _CFG["end"]:
                    return {"kind": "stock", "code": code, "period": period,
                            "bars": 0, "total": 0, "ok": True, "skipped": True}
        except Exception:
            pass
    try:
        rows: list[dict] = []
        last_error = ""
        for attempt in range(3):
            local: list[dict] = []
            try:
                rs = bs.query_history_k_data_plus(
                    code, BS_FIELDS,
                    start_date=_CFG["start"], end_date=_CFG["end"],
                    frequency=str(period), adjustflag="2",
                )
                while rs.error_code == "0" and rs.next():
                    x = rs.get_row_data()
                    local.append({
                        "symbol": code, "datetime": norm_bs_time(x[1]),
                        "open": x[3], "high": x[4], "low": x[5], "close": x[6],
                        "volume": x[7], "amount": x[8], "adjustflag": "2", "source": "baostock",
                    })
                if rs.error_code != "0":
                    raise RuntimeError(f"{rs.error_code} {rs.error_msg}")
                rows = local
                break
            except Exception as exc:
                last_error = str(exc)
                time.sleep(1.0 * (attempt + 1))
                try:
                    bs.logout()
                except Exception:
                    pass
                bs.login()
        if not rows:
            raise RuntimeError(last_error or "no bars returned")
        path = root / "stock" / f"{period}m" / f"{code}.csv"
        total = write_merged(path, rows, _CFG["resume"])
        return {"kind": "stock", "code": code, "period": period, "bars": len(rows), "total": total, "ok": True}
    except Exception as exc:
        return {"kind": "stock", "code": code, "period": period, "ok": False, "error": str(exc)}


def fetch_index(task: tuple) -> dict:
    code, period = task
    root = Path(_CFG["root"])
    sym = sina_symbol(code)
    url = SINA_URL.format(sym=sym, scale=period)
    try:
        req = urllib.request.Request(url, headers={"User-Agent": UA})
        raw = urllib.request.urlopen(req, timeout=_CFG["timeout"]).read().decode("utf-8", "ignore")
        match = JSONP_RE.search(raw)
        payload = json.loads(match.group(1)) if match else None
        if not payload:
            raise ValueError("empty index payload")
        rows = [{
            "symbol": code, "datetime": item["day"],
            "open": item["open"], "high": item["high"], "low": item["low"],
            "close": item["close"], "volume": item["volume"], "amount": item["amount"],
            "adjustflag": "", "source": "sina",
        } for item in payload]
        path = root / "index" / f"{period}m" / f"{code}.csv"
        total = write_merged(path, rows, _CFG["resume"])
        return {"kind": "index", "code": code, "period": period, "bars": len(rows), "total": total, "ok": True}
    except Exception as exc:
        return {"kind": "index", "code": code, "period": period, "ok": False, "error": str(exc)}


def run_task(task: tuple) -> dict:
    payload = task[1:]
    if task[0] == "stock" and not _LOGIN_OK:
        return {"kind": "stock", "code": payload[0], "period": payload[1],
                "ok": False, "error": f"worker not logged in: {_LOGIN_ERROR}"}
    result = fetch_stock(payload) if task[0] == "stock" else fetch_index(payload)
    if _CFG.get("sleep"):
        time.sleep(_CFG["sleep"])
    return result


def get_universe(day: str, retries: int = 4) -> tuple[list[str], list[str]]:
    """Query all-stock list with retry and previous-day fallback.

    BaoStock intermittently returns an empty list or stalls for the current trading day.
    """
    from datetime import timedelta

    base = date.fromisoformat(day)
    days = [(base - timedelta(days=i)).isoformat() for i in range(7)]
    last_error = "unknown"
    for attempt in range(retries):
        for query_day in days:
            try:
                login = bs.login()
                if login.error_code != "0":
                    raise RuntimeError(f"login failed: {login.error_msg}")
                rs = bs.query_all_stock(day=query_day)
                codes: list[str] = []
                while rs.error_code == "0" and rs.next():
                    codes.append(rs.get_row_data()[0])
                bs.logout()
                stocks = [c for c in codes if c.startswith(A_PREFIXES)]
                indices = [c for c in codes if c.startswith(IDX_PREFIXES)]
                if stocks:
                    return stocks, indices
                last_error = f"empty list for {query_day}"
            except Exception as exc:
                last_error = str(exc)
                try:
                    bs.logout()
                except Exception:
                    pass
        time.sleep(1.5 * (attempt + 1))
    raise RuntimeError(f"could not load universe after {retries} rounds: {last_error}")


def validate(root: Path, cross_check_n: int) -> dict:
    report: dict = {"generated_at": date.today().isoformat(), "sections": {}, "cross_check": []}
    for kind in ("stock", "index"):
        for period in (5, 30):
            folder = root / kind / f"{period}m"
            files = sorted(folder.glob("*.csv")) if folder.exists() else []
            rows_total = 0
            bad_order = 0
            duplicates = 0
            latest = None
            for path in files:
                prev = None
                with path.open("r", encoding="utf-8", newline="") as fh:
                    for row in csv.DictReader(fh):
                        rows_total += 1
                        dt = row["datetime"]
                        if latest is None or dt > latest:
                            latest = dt
                        if prev == dt:
                            duplicates += 1
                        elif prev is not None and dt < prev:
                            bad_order += 1
                        prev = dt
            report["sections"][f"{kind}_{period}m"] = {
                "files": len(files), "rows": rows_total,
                "latest_datetime": latest, "duplicates": duplicates, "out_of_order": bad_order,
            }

    # Cross-check latest close: BaoStock forward-adjusted should equal Sina raw at the latest bar.
    for code in sorted((root / "stock" / "30m").glob("*.csv"))[:cross_check_n]:
        symbol = code.stem
        try:
            with code.open("r", encoding="utf-8") as fh:
                lines = fh.readlines()
            if len(lines) < 2:
                continue
            last = csv.DictReader(lines[:1] + lines[-1:]).__next__()
            url = SINA_URL.format(sym=sina_symbol(symbol), scale=30)
            raw = urllib.request.urlopen(
                urllib.request.Request(url, headers={"User-Agent": UA}), timeout=15
            ).read().decode("utf-8", "ignore")
            match = JSONP_RE.search(raw)
            payload = json.loads(match.group(1)) if match else None
            # Sina includes the current intraday bar; match on BaoStock's timestamp.
            by_time = {item["day"]: item["close"] for item in (payload or [])}
            sina_close = by_time.get(last["datetime"])
            report["cross_check"].append({
                "symbol": symbol, "baostock_close": last["close"], "sina_close": sina_close,
                "match": bool(sina_close and abs(float(last["close"]) - float(sina_close)) < 0.011),
                "baostock_time": last["datetime"],
            })
        except Exception as exc:
            report["cross_check"].append({"symbol": symbol, "error": str(exc)})

    report_path = root / "validation_report.json"
    report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    return report


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--periods", default="5,30", help="comma separated minute periods, default 5,30")
    p.add_argument("--start", default="2020-01-01")
    p.add_argument("--end", default=date.today().isoformat())
    p.add_argument("--workers", type=int, default=2,
                   help="BaoStock allows very few concurrent sessions per IP; keep <=3")
    p.add_argument("--limit", type=int, help="limit number of stocks (smoke test)")
    p.add_argument("--index-limit", type=int, help="limit number of indices (smoke test)")
    p.add_argument("--root", default="data/out/full")
    p.add_argument("--sleep", type=float, default=0.05, help="per-task sleep in worker")
    p.add_argument("--timeout", type=float, default=30.0)
    p.add_argument("--no-index", action="store_true", help="skip index minute bars")
    p.add_argument("--no-resume", action="store_true", help="overwrite existing CSV instead of merging")
    p.add_argument("--check", action="store_true", help="single stock full-history probe, no multiprocessing")
    p.add_argument("--validate-only", action="store_true")
    p.add_argument("--cross-check", type=int, default=10, help="number of symbols for cross-source check")
    args = p.parse_args()

    root = Path(args.root)
    root.mkdir(parents=True, exist_ok=True)

    if args.validate_only:
        report = validate(root, args.cross_check)
        print(json.dumps(report["sections"], ensure_ascii=False, indent=2))
        print("cross_check_matches", sum(1 for x in report["cross_check"] if x.get("match")),
              "of", len(report["cross_check"]))
        return 0

    periods = [int(x) for x in args.periods.split(",") if x.strip()]
    if args.check:
        login = bs.login()
        rows = bs.query_history_k_data_plus(
            "sh.600519", BS_FIELDS, start_date=args.start, end_date=args.end,
            frequency="5", adjustflag="2",
        )
        n = 0
        while rows.error_code == "0" and rows.next():
            n += 1
        print(json.dumps({"code": "sh.600519", "bars_5m": n, "err": rows.error_code}, ensure_ascii=False))
        bs.logout()
        return 0 if n else 1

    stocks, indices = get_universe(args.end)
    if args.limit:
        stocks = stocks[: args.limit]
    if args.index_limit:
        indices = indices[: args.index_limit]

    tasks: list[tuple] = [("stock", code, period) for code in stocks for period in periods]
    if not args.no_index:
        tasks += [("index", code, period) for code in indices for period in periods]

    cfg = {
        "root": str(root), "start": args.start, "end": args.end,
        "resume": not args.no_resume, "sleep": args.sleep, "timeout": args.timeout,
    }
    failures = []
    started = time.time()
    ok_count = 0
    abort_reason = ""

    with mp.Pool(processes=args.workers, initializer=init_worker, initargs=(cfg,)) as pool:
        try:
            for idx, result in enumerate(pool.imap_unordered(run_task, tasks, chunksize=1), 1):
                if result.get("ok"):
                    ok_count += 1
                else:
                    failures.append(result)
                if idx % 100 == 0 or idx == len(tasks):
                    print(f"[{idx}/{len(tasks)}] ok={ok_count} failed={len(failures)} "
                          f"elapsed={time.time()-started:.0f}s", flush=True)
                error = str(result.get("error", ""))
                if "黑名单" in error:
                    abort_reason = "BaoStock blacklist detected; aborting to avoid further bans"
                    print(abort_reason, flush=True)
                    break
                if idx >= 200 and idx % 200 == 0 and len(failures) / idx > 0.5:
                    abort_reason = "failure rate >50%; aborting"
                    print(abort_reason, flush=True)
                    break
        finally:
            if abort_reason:
                pool.terminate()

    fail_path = root / "failures.jsonl"
    with fail_path.open("a", encoding="utf-8") as fh:
        for item in failures:
            fh.write(json.dumps(item, ensure_ascii=False) + "\n")

    report = validate(root, args.cross_check)
    print(json.dumps({
        "tasks": len(tasks), "ok": ok_count, "failed": len(failures),
        "abort_reason": abort_reason,
        "elapsed_sec": round(time.time() - started, 1),
        "sections": report["sections"],
        "cross_check_matches": sum(1 for x in report["cross_check"] if x.get("match")),
        "validation_report": str(root / "validation_report.json"),
        "failures": str(fail_path),
    }, ensure_ascii=False, indent=2))
    return 0 if not failures else 2


if __name__ == "__main__":
    mp.freeze_support()
    sys.exit(main())
