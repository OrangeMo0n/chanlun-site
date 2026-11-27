"""全市场日线 K 线每日增量刷新（东财源，与建库同口径 fetch_one.build_one）。

用法：
    python -m pipeline.fetch_all_day --limit 50        # 小批量试跑
    python -m pipeline.fetch_all_day                   # 全量（交易日 16:00 后跑）
    python -m pipeline.fetch_all_day --with-index      # 顺带刷新 12 只指数

设计要点：
- 复用 fetch_one.build_one：全历史重抓 + 自建复权，除权/送转自动重算，
  缺的日子（停牌后复牌、漏采）自动补齐 —— 全量重抓即自愈，无增量合并逻辑。
- 盘中防护：未到收盘确认时点（工作日 16:00 CST 前）end=昨天，
  绝不写入盘中价；已达 end 的文件直接跳过。
- 指数（000001.SH 等）不在本脚本处理，走 fetch_index 全历史通道
  （build_one 的股票 secid 规则对指数不适用）。

产物：data/out/kline/day/{code}.cb.gz，失败清单落 data/logs/day_{ts}.json
"""
from __future__ import annotations

import argparse
import json
import gzip
import struct
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone
from pathlib import Path

from .config import LOG_DIR, MAX_WORKERS, OUT_DIR, end_date_int
from .fetch_index import INDEXES
from .fetch_one import build_one

CST = timezone(timedelta(hours=8))
KLINE = OUT_DIR / "kline" / "day"


def load_symbols() -> list[dict]:
    p = OUT_DIR / "meta" / "symbols.json"
    syms = json.loads(p.read_text("utf-8"))
    # 指数走 fetch_index 通道
    return [s for s in syms if s["code"] not in INDEXES]


def last_date_of(path: Path) -> int:
    """只读头部取 lastDate，失败返回 0（视为需要刷新）。"""
    try:
        raw = gzip.open(path, "rb").read(4096)
        hlen = struct.unpack("<I", raw[8:12])[0]
        return int(json.loads(raw[12:12 + hlen])["lastDate"])
    except Exception:  # noqa: BLE001
        return 0


def _one(sym: dict, end_int: int) -> dict:
    code = sym["code"]
    path = KLINE / f"{code}.cb.gz"
    if path.exists() and last_date_of(path) >= end_int:
        return {"code": code, "skipped": True, "ok": True}
    t0 = time.time()
    try:
        r = build_one(code, "day", verbose=False, end=str(end_int))
        # 写盘成功 + 截止日正确即视为成功。r["ok"] 还叠加了 1990 年代
        # 历史跳空警告（hard_extreme），会把云鼎科技等老股天天误报 fail。
        ok = r["verify"]["tail_match"] and r["last"] <= end_int
        return {"code": code, "ok": ok, "last": r["last"], "bars": r["bars"],
                "ms": int((time.time() - t0) * 1000),
                **({"flag": f"extreme={len(r['check'].extreme) if hasattr(r['check'], 'extreme') else '?'}"}
                   if r["ok"] is False else {})}
    except Exception as exc:  # noqa: BLE001
        time.sleep(0.4)
        return {"code": code, "ok": False, "error": str(exc)[:140],
                "ms": int((time.time() - t0) * 1000)}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--workers", type=int, default=MAX_WORKERS)
    ap.add_argument("--with-index", action="store_true",
                    help="顺带用 fetch_index 刷新 12 只指数")
    args = ap.parse_args()

    now = datetime.now(CST)
    end_int = end_date_int(now)
    print(f"目标末根日期: {end_int}  ({now.isoformat(timespec='seconds')})")

    syms = load_symbols()
    if args.limit:
        syms = syms[: args.limit]
    KLINE.mkdir(parents=True, exist_ok=True)

    t0s = time.time()
    results: list[dict] = []
    total = len(syms)
    done = 0
    with ThreadPoolExecutor(max_workers=args.workers) as ex:
        futs = {ex.submit(_one, s, end_int): s for s in syms}
        for fut in as_completed(futs):
            results.append(fut.result())
            done += 1
            if done % 500 == 0 or done == total:
                ok = sum(1 for x in results if x.get("ok"))
                skip = sum(1 for x in results if x.get("skipped"))
                el = time.time() - t0s
                print(f"  {done}/{total}  ok={ok} skip={skip} "
                      f"fail={done - ok}  {el:.0f}s", flush=True)

    el = time.time() - t0s
    fails = [x for x in results if not x.get("ok")]
    fresh = sum(1 for x in results if x.get("ok") and not x.get("skipped"))
    skipped = sum(1 for x in results if x.get("skipped"))
    print(f"完成: 新抓/更新 {fresh}  跳过(已最新) {skipped}  失败 {len(fails)}  "
          f"耗时 {el:.0f}s ({total / el:.1f} 只/s)")

    if fails:
        log = LOG_DIR / f"day_{now.strftime('%Y%m%d_%H%M%S')}.json"
        LOG_DIR.mkdir(parents=True, exist_ok=True)
        log.write_text(json.dumps(fails, ensure_ascii=False, indent=1), "utf-8")
        no_data = sum(1 for x in fails if "空数据" in x.get("error", ""))
        print(f"失败清单: {log}  （其中「空数据/退市类」{no_data} 只，属正常）")

    if args.with_index:
        from .fetch_index import build_index
        for code in INDEXES:
            try:
                r = build_index(code, periods=("day",))
                print(f"[IDX] {code}: {r.get('day')}")
            except Exception as e:  # noqa: BLE001
                print(f"[IDX-FAIL] {code}: {type(e).__name__}: {e}")


if __name__ == "__main__":
    main()
