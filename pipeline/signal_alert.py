"""买卖点信号预警：对比上次快照，产出新增/消失的买卖点清单并上传。

定位（产品化路线②）：
    站点结构每天/每周重算后，「哪些标的出现了新的一二三类买卖点」是用户
    最关心的增量信息。本脚本把「点 » 快照」的 diff 做成一份
    data/out/meta/signals.json，前端 signals.html 直接拉取展示。

数据新鲜度与自动化挂载（口径必须在页面上如实标注）：
    - min30：每日 16:30 采集后重算 → 每日预警（挂每日采集自动化末尾）
    - day/week/month：目前每周一同步链路里重算 → 每周预警
    因此 signals.json 里每个周期单独标注 asOf（该周期结构文件的最新日期）。

设计取舍：
    - 快照只存 (bar, side, kind) 三元组：diff 不需要价格日期，快照小、
      比较快；日期/价格只在「新增行」里按需解 K 线文件取，通常只有几十
      到几百个标的，避免全量 5,936 个文件解码。
    - removed 只计数不逐条展示：最右侧未确认结构的点是会自然消失的
      （回放口径 provisional），逐条展示会造成噪音；页面上以「消失 N 个」
      提示即可。
    - 上传走独立小文件通道（meta/signals.json 单文件 PutObject），
      不等每周 deploy_data —— 每日预警的价值就在于当天可见。
      写次数 1-2 次/天，对熔断预算可忽略。

用法：
    python -m pipeline.signal_alert --periods min30            # 每日
    python -m pipeline.signal_alert --periods day,week,month   # 每周
    python -m pipeline.signal_alert --periods min30 --no-upload
"""
from __future__ import annotations

import argparse
import gzip
import json
import struct
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

from pipeline.config import OUT_DIR

CST = timezone(timedelta(hours=8))
CHAN_DIR = OUT_DIR / "chan"
KLINE_DIR = OUT_DIR / "kline"
SNAP_DIR = OUT_DIR.parent / "state"          # data/state：本地快照，不上传
SIGNALS = OUT_DIR / "meta" / "signals.json"
MAX_ADDED = 800                              # 单周期新增行上限（防异常日爆表）
KLINE_DECODE_LIMIT = 1200                    # 日期解析涉及的 K 线文件数上限

BUCKET = "chan-data"
CRED_FILE = OUT_DIR.parent.parent / "pipeline" / "r2_credentials.local.json"


def log(msg: str) -> None:
    print(msg, flush=True)


def scan_period(period: str) -> tuple[dict, dict[str, int]]:
    """扫描 chan/{period}/*.json。

    返回 ({code: points 完整行列表}, 文件数)。行格式与导出一致：
    [bar, side, kind, price, ratio, ref]。
    """
    full: dict = {}
    root = CHAN_DIR / period
    files = sorted(root.glob("*.json"))
    for p in files:
        try:
            d = json.loads(p.read_text(encoding="utf-8"))
        except Exception:
            continue
        full[p.stem] = d.get("points") or []
    return full, len(files)


def bar_dates(code: str, period: str) -> tuple[list[int], list[str]]:
    """解 K 线文件的日期列（差分编码）。

    返回 (dates, slots)。分钟周期的日期是 YYYYMMDD + 盘内槽位号
    （如 2026110607 = 11-06 第 7 槽 = 15:00），槽位表在 header.slots；
    日线及以上是纯 YYYYMMDD。失败返回空表，调用方降级不显示日期。
    """
    p = KLINE_DIR / period / f"{code}.cb.gz"
    try:
        raw = gzip.open(p, "rb").read()
        hlen = struct.unpack("<I", raw[8:12])[0]
        h = json.loads(raw[12:12 + hlen])
        n = h["count"]
        off = 12 + hlen
        import array
        a = array.array("i")
        a.frombytes(raw[off:off + n * 4])
        out: list[int] = []
        acc = 0
        for i, d in enumerate(a):
            acc = d if i == 0 else acc + d
            out.append(acc)
        return out, h.get("slots") or []
    except Exception:
        return [], []


def fmt_date(v: int, period: str, slots: list[str] | None = None) -> str:
    s = str(v)
    if period in ("day", "week", "month"):
        return f"{s[:4]}-{s[4:6]}-{s[6:8]}" if len(s) >= 8 else s
    # 分钟周期：YYYYMMDD + 槽位号，槽位 -> 时刻
    day = f"{s[:4]}-{s[4:6]}-{s[6:8]}" if len(s) >= 8 else s
    try:
        slot = int(s[8:])
        return f"{day} {slots[slot]}" if slots and slot < len(slots) else day
    except (ValueError, IndexError):
        return day


def kind_note(side: int, kind: int, ratio: int) -> str:
    base = {1: "背驰拐点", 2: "不创新高/新低确认", 3: "回抽不回中枢"}.get(kind, "")
    if kind == 1 and ratio > 0:
        base += f"（面积比 {ratio}%）"
    return base


def sig_of(rows: list) -> list[list]:
    """快照签名：只存 (bar, side, kind) —— diff 不需要价格日期。"""
    return [[r[0], r[1], r[2]] for r in rows]


def process_period(period: str, names: dict[str, str]) -> dict:
    SNAP_DIR.mkdir(parents=True, exist_ok=True)
    snap_path = SNAP_DIR / f"points_{period}.json"
    prev: dict = {}
    if snap_path.exists():
        try:
            prev = json.loads(snap_path.read_text(encoding="utf-8"))
        except Exception:
            prev = {}

    cur, n_files = scan_period(period)
    baseline = not snap_path.exists()
    added: list[tuple[str, list]] = []
    removed = 0
    if baseline:
        # 首次运行：只建基线，不产出告警行（否则全市场几万个历史点全是"新增"）
        log(f"[{period}] 无历史快照，本次仅建立基线（{len(cur)} 标的）")
    else:
        for code, rows in cur.items():
            old = {tuple(x) for x in prev.get(code, [])}
            for r in rows:
                if (r[0], r[1], r[2]) not in old:
                    added.append((code, r))
        for code, sig in prev.items():
            if code in cur:
                oldset = {tuple(x) for x in sig}
                removed += sum(1 for r in cur[code] if (r[0], r[1], r[2]) not in oldset)
            else:
                removed += len(sig)  # 文件消失（退市/缺周期），按消失计

    # 新增行：只对涉及标的解 K 线取日期，控制在预算内
    added.sort(key=lambda t: t[1][0])
    codes = list(dict.fromkeys(c for c, _ in added))
    decode = set(codes[:KLINE_DECODE_LIMIT])
    raw_dates: dict[str, tuple] = {c: bar_dates(c, period) for c in decode}
    dates = {c: t[0] for c, t in raw_dates.items()}
    slots = next((t[1] for t in raw_dates.values() if t[1]), []) if period == "min30" else []

    rows_out = []
    truncated = False
    for code, r in added:
        if len(rows_out) >= MAX_ADDED:
            truncated = True
            break
        bar, side, kind, price, ratio = r[0], r[1], r[2], r[3], r[4]
        ds = dates.get(code) or []
        d = ds[bar] if bar < len(ds) else None
        rows_out.append({
            "code": code,
            "name": names.get(code, ""),
            "date": fmt_date(d, period, slots) if d else "",
            "side": side,
            "kind": kind,
            "price": price,
            "note": kind_note(side, kind, ratio),
        })

    # asOf：结构文件里最大的 lastDate（没有就退化为文件 mtime 的日期）
    asof = ""
    try:
        sample = sorted((CHAN_DIR / period).glob("*.json"),
                        key=lambda p: p.stat().st_mtime, reverse=True)[:50]
        best = 0
        for p in sample:
            d = json.loads(p.read_text(encoding="utf-8"))
            best = max(best, int(d.get("lastDate") or 0))
        asof = str(best) if best else ""
    except Exception:
        pass

    out = {
        "asOf": asof,
        "symbols": n_files,
        "baseline": baseline,
        "added": rows_out,
        "addedCount": len(added),
        "removedCount": removed,
        "truncated": truncated,
    }

    snap_path.write_text(json.dumps(
        {c: sig_of(rows) for c, rows in cur.items()},
        ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    return out


def upload_r2(path: Path, key: str) -> bool:
    """单文件直传 R2（不走 deploy_data 的全量增量）。"""
    try:
        import boto3
        from botocore.config import Config
        cred = json.loads(CRED_FILE.read_text(encoding="utf-8"))
        s3 = boto3.client(
            "s3",
            aws_access_key_id=cred["ak"],
            aws_secret_access_key=cred["sk"],
            config=Config(retries={"max_attempts": 3, "mode": "standard"},
                          s3={"addressing_style": "path"}),
            endpoint_url=f"https://{cred['account']}.r2.cloudflarestorage.com",
        )
        s3.upload_file(str(path), BUCKET, key, ExtraArgs={
            "CacheControl": "max-age=600",           # 预警文件要求新鲜，10 分钟窗口
            "ContentType": "application/json",
        })
        return True
    except Exception as e:  # noqa: BLE001
        log(f"  上传失败（不影响本地产物）：{type(e).__name__}: {e}")
        return False


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--periods", default="min30",
                    help="逗号分隔：min30 / day,week,month / all")
    ap.add_argument("--no-upload", action="store_true", help="只写本地，不传 R2")
    args = ap.parse_args()

    periods = ["min30", "day", "week", "month"] if args.periods == "all" \
        else [p.strip() for p in args.periods.split(",") if p.strip()]
    for p in periods:
        if p not in ("min30", "day", "week", "month"):
            raise SystemExit(f"未知周期：{p}")

    names = {}
    sym_path = OUT_DIR / "meta" / "symbols.json"
    if sym_path.exists():
        names = {s["code"]: s.get("name", "")
                 for s in json.loads(sym_path.read_text(encoding="utf-8"))}

    t0 = time.time()
    result = {
        "v": 1,
        "generated": datetime.now(CST).isoformat(timespec="seconds"),
        "periods": {},
    }
    for p in periods:
        log(f"[{p}] diff 中…")
        r = process_period(p, names)
        result["periods"][p] = r
        log(f"[{p}] 新增 {r['addedCount']}，消失 {r['removedCount']}，"
            f"覆盖 {r['symbols']} 标的，asOf={r['asOf'] or '?'}"
            + ("（新增行截断展示）" if r["truncated"] else ""))

    SIGNALS.parent.mkdir(parents=True, exist_ok=True)
    SIGNALS.write_text(json.dumps(result, ensure_ascii=False, separators=(",", ":")),
                       encoding="utf-8")
    log(f"写出 {SIGNALS}（{SIGNALS.stat().st_size/1024:.0f} KB，{time.time()-t0:.0f}s）")

    if not args.no_upload:
        ok = upload_r2(SIGNALS, "meta/signals.json")
        log("R2 上传：" + ("成功" if ok else "失败"))


if __name__ == "__main__":
    main()
