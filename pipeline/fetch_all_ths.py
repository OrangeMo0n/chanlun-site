"""全市场同花顺分钟线批量抓取（30 分钟 3 年 / 5 分钟滚动）。

用法：
    python -m pipeline.fetch_all_ths --period min30 --mode backfill --limit 200
    python -m pipeline.fetch_all_ths --period min30 --mode backfill --resume
    python -m pipeline.fetch_all_ths --period min5  --mode incremental
    python -m pipeline.fetch_all_ths --period min30,min5 --mode incremental

两种模式的分工
--------------
backfill  按年页抓满 3 年滚动窗口（2023-10 起）。只跑一次，之后靠增量维持。
incremental  只取 last 页（140 根 ≈ 3 个交易日），与本地文件按时间戳合并。
              每天收盘后跑一次即可把历史"越攒越长"——同花顺那边会滑走的旧年份，
              本地已经存住了，这才是真正的「从现在开始积累」。

限速
----
全局令牌桶默认 8 req/s。实测本机：8 稳定、12 开始出 10% 的 502、24 并发全拒。
单只 backfill 是 4 个请求，incremental 是 1 个请求。
"""
from __future__ import annotations

import argparse
import json
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone
from pathlib import Path

from .barfmt import read_cb_gz
from .config import LOG_DIR, OUT_DIR
from .ths import build_period, set_rate

CST = timezone(timedelta(hours=8))
KLINE = OUT_DIR / "kline"


def load_symbols() -> list[dict]:
    return json.loads((OUT_DIR / "meta" / "symbols.json").read_text("utf-8"))


def _fresh(code: str, period: str, max_age_days: int) -> bool:
    """已有文件且不早于 max_age_days 天，视为新鲜。用于 --resume。"""
    p = KLINE / period / f"{code}.cb.gz"
    if not p.exists() or p.stat().st_size <= 512:
        return False
    try:
        h, _ = read_cb_gz(p)
    except Exception:  # noqa: BLE001
        return False
    if h.get("adjust") != "hfq-daily":
        return False
    last = int(h.get("lastDay") or 0)
    if not last:
        return False
    limit = datetime.now(CST) - timedelta(days=max_age_days)
    return last >= int(limit.strftime("%Y%m%d"))


def _one(code: str, period: str, mode: str, resume: bool) -> dict:
    if resume and _fresh(code, period, 5):
        return {"code": code, "period": period, "skipped": True, "ok": True}
    t0 = time.time()
    try:
        r = build_period(code, period, mode)
        return {**r, "ms": int((time.time() - t0) * 1000)}
    except Exception as exc:  # noqa: BLE001
        return {"code": code, "period": period, "ok": False,
                "error": str(exc)[:160], "ms": int((time.time() - t0) * 1000)}


def main() -> int:
    ap = argparse.ArgumentParser(description="同花顺分钟线批量抓取")
    ap.add_argument("--period", default="min30", help="min30,min5（逗号分隔）")
    ap.add_argument("--mode", default="backfill", choices=["backfill", "incremental"])
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--workers", type=int, default=20)
    ap.add_argument("--rate", type=float, default=8.0, help="全局请求速率上限（req/s）")
    ap.add_argument("--resume", action="store_true", help="跳过 5 天内已更新的文件")
    ap.add_argument("--shuffle", action="store_true", help="打散顺序，避免集中触发风控")
    args = ap.parse_args()

    periods = [p.strip() for p in args.period.split(",") if p.strip()]
    set_rate(args.rate)

    syms = load_symbols()
    if args.shuffle:
        import random
        random.seed(11)
        random.shuffle(syms)
    if args.limit:
        syms = syms[: args.limit]

    for period in periods:
        (KLINE / period).mkdir(parents=True, exist_ok=True)
        t0 = datetime.now(CST)
        t0s = time.time()
        results: list[dict] = []
        total = len(syms)
        done = 0

        print(f"[{period}] {args.mode} 模式，{total} 只，{args.workers} 并发，"
              f"限速 {args.rate} req/s", flush=True)

        with ThreadPoolExecutor(max_workers=args.workers) as ex:
            futs = {ex.submit(_one, s["code"], period, args.mode, args.resume): s
                    for s in syms}
            for fut in as_completed(futs):
                results.append(fut.result())
                done += 1
                if done % 100 == 0 or done == total:
                    ok = sum(1 for x in results if x.get("ok"))
                    el = time.time() - t0s
                    rate = done / el if el else 0
                    eta = (total - done) / rate / 60 if rate else 0
                    print(f"  {done}/{total} ok={ok} fail={done-ok} "
                          f"{rate:.1f}只/s ETA {eta:.1f}min", flush=True)

        fails = [r for r in results if not r.get("ok")]
        skipped = sum(1 for r in results if r.get("skipped"))
        bars = sum(r.get("count", 0) for r in results)
        added = sum(r.get("added", 0) for r in results)
        LOG_DIR.mkdir(parents=True, exist_ok=True)
        log = LOG_DIR / f"ths_{period}_{t0.strftime('%Y%m%d_%H%M%S')}.json"
        log.write_text(json.dumps({
            "startedAt": t0.isoformat(timespec="seconds"),
            "period": period, "mode": args.mode, "rate": args.rate,
            "total": total, "ok": total - len(fails), "fail": len(fails),
            "skipped": skipped, "bars": bars, "added": added,
            "seconds": round(time.time() - t0s, 1),
            "failures": fails,
        }, ensure_ascii=False, indent=1), "utf-8")

        print(f"[{period}] 完成 {total - len(fails)}/{total}，跳过 {skipped}，"
              f"总根数 {bars:,}，净增 {added:,}，耗时 {(time.time()-t0s)/60:.1f} min")
        print(f"[{period}] 失败清单：{log}")
        for f in fails[:8]:
            print(f"  {f['code']} {f.get('error','')[:80]}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
