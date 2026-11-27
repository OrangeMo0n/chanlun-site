"""给 symbols.json 补拼音字段（py=首字母，pyf=全拼），供前端拼音搜索。

只处理 data/out/meta/symbols.json，就地重写。幂等：已含 py 字段则跳过
（除非 --force）。非中文字符（ST、*、数字）去掉，只留 a-z。

    python -m pipeline.add_pinyin [--force]
"""
import argparse
import json
import re
import sys
import time
import unicodedata
from pathlib import Path

from pypinyin import lazy_pinyin
from pypinyin import Style

from pipeline.config import ROOT

SYMBOLS = ROOT / "data" / "out" / "meta" / "symbols.json"
_LETTER = re.compile(r"[^a-z]")


def py_of(name: str) -> tuple[str, str]:
    """返回 (首字母缩写, 全拼)，只保留 a-z。全角字母先 NFKC 规范化（万科Ａ → 万科A）。"""
    name = unicodedata.normalize("NFKC", name or "")
    parts = lazy_pinyin(name)
    initials = lazy_pinyin(name, style=Style.FIRST_LETTER)
    py = _LETTER.sub("", "".join(initials).lower())
    pyf = _LETTER.sub("", "".join(parts).lower())
    return py, pyf


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--force", action="store_true", help="已有 py 字段也重算")
    args = ap.parse_args()

    rows = json.loads(SYMBOLS.read_text(encoding="utf-8"))
    if not isinstance(rows, list) or not rows:
        raise SystemExit("symbols.json 结构异常")
    if rows[0].get("py") and not args.force:
        print("已含 py 字段，跳过（--force 重算）")
        return

    t0 = time.time()
    empty = 0
    for r in rows:
        py, pyf = py_of(r.get("name") or "")
        r["py"] = py
        r["pyf"] = pyf
        if not py:
            empty += 1

    SYMBOLS.write_text(json.dumps(rows, ensure_ascii=False, separators=(",", ":")),
                       encoding="utf-8")
    kb = SYMBOLS.stat().st_size / 1024
    print(f"{len(rows)} 条完成，{time.time()-t0:.1f}s，文件 {kb:.0f} KB，无拼音 {empty} 条")
    # 抽样自检
    for name in ("贵州茅台", "平安银行", "宁德时代"):
        hit = next((r for r in rows if r["name"] == name), None)
        print(f"  {name}: py={hit['py']} pyf={hit['pyf']}" if hit else f"  {name}: 样本中无")


if __name__ == "__main__":
    sys.exit(main())
