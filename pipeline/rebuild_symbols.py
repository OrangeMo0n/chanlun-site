"""从磁盘上的 kline/day/*.cb.gz 重建 data/out/meta/symbols.json。

不再依赖 build_all 运行时的内存清单——--resume 补抓成功的股票、
后续手工补的股票都靠这里回写索引。文件是唯一事实源。

    python -m pipeline.rebuild_symbols

产出 header 需含 name/count/firstDay/lastDay（barfmt 写盘时都有）。
已有 py/pyf 的条目按 code 继承，新条目跑 add_pinyin 补。
"""
import json
import sys
import time
from pathlib import Path

from pipeline.config import OUT_DIR, PRICE_SCALE
from pipeline.barfmt import read_cb_gz

SYMBOLS = OUT_DIR / "meta" / "symbols.json"


def main() -> None:
    t0 = time.time()
    files = sorted((OUT_DIR / "kline" / "day").glob("*.cb.gz"))
    if not files:
        raise SystemExit("kline/day 下没有文件")

    # 继承旧索引的 py/pyf 与其他前端字段
    old: dict[str, dict] = {}
    if SYMBOLS.exists():
        old = {r["code"]: r for r in json.loads(SYMBOLS.read_text(encoding="utf-8"))}

    rows = []
    bad = []
    for f in files:
        code = f.name.replace(".cb.gz", "")
        try:
            h, cols = read_cb_gz(f)
        except Exception as e:  # noqa: BLE001
            bad.append((code, str(e)[:60]))
            continue
        r = {
            "code": code,
            "name": h.get("name") or (old.get(code) or {}).get("name") or "",
            "bars": h["count"],
            "first": h.get("firstDate"),
            "last": h.get("lastDate"),
            "hfqLast": round(cols["close"][-1] / PRICE_SCALE, 2),
            "kb": round(f.stat().st_size / 1024, 1),
        }
        o = old.get(code)
        if o:
            for k in ("py", "pyf"):
                if o.get(k):
                    r[k] = o[k]
        rows.append(r)

    rows.sort(key=lambda x: x["code"])
    SYMBOLS.write_text(json.dumps(rows, ensure_ascii=False, separators=(",", ":")),
                       encoding="utf-8")
    no_py = sum(1 for r in rows if not r.get("py"))
    print(f"索引重建：{len(rows)} 条（坏文件 {len(bad)}，缺拼音 {no_py} 条需跑 add_pinyin），"
          f"{time.time()-t0:.1f}s，{SYMBOLS.stat().st_size//1024} KB")
    for c, e in bad[:5]:
        print(f"  坏: {c}: {e}")


if __name__ == "__main__":
    sys.exit(main())
