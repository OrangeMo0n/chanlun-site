"""全市场 30 分钟 K 线批量抓取。

用法：
    python -m pipeline.fetch_all_minute --limit 200      # 先跑小批量看失败率
    python -m pipeline.fetch_all_minute --workers 4      # 全量，可断点续跑
    python -m pipeline.fetch_all_minute --resume         # 跳过已存在且新鲜的

产物：data/out/kline/min30/{code}.cb.gz，失败清单落 data/logs/min30_{ts}.json
"""
from __future__ import annotations

import argparse
import json
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone
from pathlib import Path

from .config import LOG_DIR, MAX_WORKERS, OUT_DIR
from .fetch_minute import build_one

CST = timezone(timedelta(hours=8))
KLINE = OUT_DIR / "kline" / "min30"


def load_symbols() -> list[dict]:
    p = OUT_DIR / "meta" / "symbols.json"
    return json.loads(p.read_text("utf-8"))


def _one(sym: dict, resume: bool) -> dict:
    code = sym["code"]
    path = KLINE / f"{code}.cb.gz"
    if resume and path.exists() and path.stat().st_size > 512:
        return {"code": code, "skipped": True, "ok": True}
    t0 = time.time()
    try:
        r = build_one(code)
        # 每只之间留一点间隔，新浪对密集请求敏感
        time.sleep(0.25)
        return {**r, "ms": int((time.time() - t0) * 1000)}
    except Exception as exc:  # noqa: BLE001
        time.sleep(0.4)
        return {"code": code, "ok": False, "error": str(exc)[:140],
                "ms": int((time.time() - t0) * 1000)}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--workers", type=int, default=min(4, MAX_WORKERS))
    ap.add_argument("--resume", action="store_true")
    ap.add_argument("--shuffle", action="store_true", help="打散顺序，避免按板块集中触发风控")
    args = ap.parse_args()

    syms = load_symbols()
    if args.shuffle:
        import random
        random.seed(11)
        random.shuffle(syms)
    if args.limit:
        syms = syms[: args.limit]

    KLINE.mkdir(parents=True, exist_ok=True)
    t0 = datetime.now(CST)
    t0s = time.time()
    results: list[dict] = []
    total = len(syms)
    done = 0

    with ThreadPoolExecutor(max_workers=args.workers) as ex:
        futs = {ex.submit(_one, s, args.resume): s for s in syms}
        for fut in as_completed(futs):
            r = fut.result()
            results.append(r)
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
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    log = LOG_DIR / f"min30_{t0.strftime('%Y%m%d_%H%M%S')}.json"
    log.write_text(json.dumps({
        "startedAt": t0.isoformat(timespec="seconds"),
        "total": total, "ok": total - len(fails), "fail": len(fails),
        "skipped": skipped, "bars": bars,
        "seconds": round(time.time() - t0s, 1),
        "failures": fails,
    }, ensure_ascii=False, indent=1), "utf-8")

    print(f"\n完成 {total - len(fails)}/{total}，跳过 {skipped}，"
          f"共 {bars:,} 根，耗时 {(time.time()-t0s)/60:.1f} min")
    print(f"失败清单：{log}")
    if fails:
        for f in fails[:10]:
            print(f"  {f['code']} {f.get('error','')[:80]}")


if __name__ == "__main__":
    main()
