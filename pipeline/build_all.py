"""M0 全市场批量抓取：股票列表 -> 并发抓取+复权+导出 -> 生成 manifest 与 symbols 索引。

用法：
    python -m pipeline.build_all --limit 50          # 先小批量验证
    python -m pipeline.build_all                     # 全量（约 15-30 分钟）
    python -m pipeline.build_all --resume            # 跳过已完成的文件

产出：
    data/out/kline/day/{code}.cb.gz
    data/out/meta/symbols.json     前端搜索索引
    data/out/meta/manifest.json    数据集版本与统计
    data/logs/build_{ts}.json      失败清单
"""
from __future__ import annotations

import argparse
import concurrent.futures as cf
import json
import random
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

from .config import LOG_DIR, MAX_WORKERS, OUT_DIR
from .eastmoney import fetch_symbol_list
from .fetch_one import build_one

CST = timezone(timedelta(hours=8))


def _one(sym: dict, period: str, out_dir: Path, resume: bool) -> dict:
    code = sym["code"]
    path = out_dir / "kline" / period / f"{code}.cb.gz"
    if resume and path.exists():
        return {"code": code, "name": sym.get("name", ""), "skipped": True,
                "ok": True, "bars": 0, "gz_kb": round(path.stat().st_size / 1024, 1)}
    time.sleep(random.uniform(0.03, 0.20))  # 抖动，降低被风控概率
    try:
        r = build_one(code, period, out_dir, verbose=False)
        return {
            "code": code, "name": r["name"], "ok": r["ok"],
            "bars": r["bars"], "first": r["first"], "last": r["last"],
            "hfqLast": r["hfq_last"], "displayScale": r["display_scale"],
            "gz_kb": r["gz_kb"], "extreme": r["extreme_after_1996"],
        }
    except Exception as exc:  # noqa: BLE001
        return {"code": code, "name": sym.get("name", ""), "ok": False, "err": str(exc)[:160]}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="M0 全市场批量构建")
    ap.add_argument("--limit", type=int, default=0, help="只处理前 N 只（0=全量）")
    ap.add_argument("--workers", type=int, default=MAX_WORKERS)
    ap.add_argument("--period", default="day", choices=["day", "week", "month"])
    ap.add_argument("--resume", action="store_true")
    args = ap.parse_args(argv)

    t0 = time.time()
    print("拉取全市场股票列表 ...")
    symbols = fetch_symbol_list()
    print(f"  共 {len(symbols)} 只")
    if not symbols:
        print("列表为空，终止")
        return 1
    if args.limit:
        symbols = symbols[: args.limit]
        print(f"  本次处理前 {len(symbols)} 只")

    done = ok = 0
    rows: list[dict] = []
    failed: list[dict] = []
    total = len(symbols)

    with cf.ThreadPoolExecutor(max_workers=args.workers) as ex:
        futs = {ex.submit(_one, s, args.period, OUT_DIR, args.resume): s for s in symbols}
        for fut in cf.as_completed(futs):
            r = fut.result()
            done += 1
            if r.get("ok"):
                ok += 1
                rows.append(r)
            else:
                failed.append(r)
            if done % 50 == 0 or done == total:
                el = time.time() - t0
                eta = el / done * (total - done)
                print(f"  {done}/{total}  通过 {ok}  失败 {len(failed)}  "
                      f"{el:.0f}s  剩余约 {eta:.0f}s")

    rows.sort(key=lambda x: x["code"])
    meta_dir = OUT_DIR / "meta"
    meta_dir.mkdir(parents=True, exist_ok=True)

    today = datetime.now(CST).strftime("%Y%m%d")
    sym_index = [
        {
            "code": r["code"], "name": r["name"],
            "bars": r.get("bars", 0), "first": r.get("first"), "last": r.get("last"),
            "hfqLast": r.get("hfqLast"), "kb": r.get("gz_kb"),
        }
        for r in rows
    ]
    (meta_dir / "symbols.json").write_text(
        json.dumps(sym_index, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")

    manifest = {
        "dataVersion": today,
        "fmt": "cb2",
        "period": args.period,
        "adjustMode": "self-hfq",
        "generatedAt": datetime.now(CST).isoformat(timespec="seconds"),
        "total": total,
        "ok": ok,
        "failed": len(failed),
        "totalBars": sum(r.get("bars", 0) for r in rows),
        "totalKB": round(sum(r.get("gz_kb", 0) for r in rows), 1),
        "elapsedSec": round(time.time() - t0, 1),
    }
    (meta_dir / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")

    LOG_DIR.mkdir(parents=True, exist_ok=True)
    log_path = LOG_DIR / f"build_{today}_{int(time.time())}.json"
    log_path.write_text(json.dumps(failed, ensure_ascii=False, indent=2), encoding="utf-8")

    print("\n完成")
    print(f"  通过 {ok} / {total}，失败 {len(failed)}")
    print(f"  总根数 {manifest['totalBars']:,}，总体积 {manifest['totalKB']/1024:.1f} MB")
    print(f"  manifest -> {meta_dir / 'manifest.json'}")
    if failed:
        print(f"  失败清单 -> {log_path}")
        for f in failed[:10]:
            print(f"    {f['code']} {f.get('name','')} {f.get('err','')}")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
