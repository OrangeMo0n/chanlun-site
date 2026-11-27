"""题库自检：题目、图、答案、解析四者是否互相对得上。

这是题库唯一的验收手段。题目一旦自相矛盾（图上画的是 A、答案按 B 判），
学员按图做题必错，而且错得毫无线索 —— 所以每条硬约束都要能在数据里
重新算一遍，不能只检查字段存不存在。

检查分三层：
  1. 结构自洽   笔首尾相接、dir 与价格一致、ZG > ZD、索引不越界
  2. 答案可复算 从 struct 快照重新推出答案，与 answer 指向的选项比对
  3. 文案完整   无 nan/None/undefined、无空选项、无重复选项

用法：
    python tools/verify_quiz.py                  # 默认校验 data/out/quiz
    python tools/verify_quiz.py data/out/quiz_test
"""
from __future__ import annotations

import json
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
MARGIN = 3          # 与 build_quiz.MARGIN 保持一致：目标至少离窗口右端 3 根

BAD_TEXT = re.compile(r"nan|None|undefined|null|NaN")


def check_common(q: dict, bad: list[str]) -> tuple[int, dict]:
    tag = f"{q['id']} {q['typeCn']} {q['code']} {q['period']}"
    st = q["struct"]
    W = q["w1"] - q["w0"]

    if not (0 <= q["answer"] < len(q["options"])):
        bad.append(f"{tag}: answer 越界 {q['answer']}/{len(q['options'])}")
    if len(set(q["options"])) != len(q["options"]):
        bad.append(f"{tag}: 选项重复 {q['options']}")
    if any(not str(o).strip() for o in q["options"]):
        bad.append(f"{tag}: 存在空选项")

    for name, arr in [("bis", st["bis"]), ("segs", st["segs"]),
                      ("zhongshus", st["zhongshus"]), ("zhongshusSeg", st["zhongshusSeg"])]:
        for it in arr:
            if not (0 <= it[0] < it[1] <= W):
                bad.append(f"{tag}: {name} 索引越界 {it[:2]} W={W}")
                break
    for name, arr in [("fractals", st["fractals"]), ("points", st["points"])]:
        for it in arr:
            if not (0 <= it[0] <= W):
                bad.append(f"{tag}: {name} bar 越界 {it[0]} W={W}")
                break

    # 笔：方向必须与价格单调一致，且相邻笔首尾相接
    for b in st["bis"]:
        if b[2] == 1 and not b[4] > b[3]:
            bad.append(f"{tag}: 向上笔但 p1<=p0 {b}")
            break
        if b[2] == -1 and not b[4] < b[3]:
            bad.append(f"{tag}: 向下笔但 p1>=p0 {b}")
            break
    gaps = sum(1 for k in range(1, len(st["bis"])) if st["bis"][k][0] != st["bis"][k - 1][1])
    if gaps:
        bad.append(f"{tag}: 笔不连续，断点 {gaps} 处")

    for z in st["zhongshus"] + st["zhongshusSeg"]:
        if not z[3] > z[2]:
            bad.append(f"{tag}: 中枢 ZG<=ZD {z}")
            break

    band = q.get("band")
    if band:
        if not (0 <= band[0] < band[1] <= W):
            bad.append(f"{tag}: band 越界 {band} W={W}")
    mark = q.get("mark")
    if mark is not None and not (0 <= mark <= W):
        bad.append(f"{tag}: mark 越界 {mark} W={W}")

    blob = json.dumps({k: q[k] for k in ("stem", "options", "explain")}, ensure_ascii=False)
    if BAD_TEXT.search(blob):
        bad.append(f"{tag}: 文案含 nan/None/undefined")

    return W, st


def check_answer(q: dict, bad: list[str]) -> None:
    """从 struct 快照重新推出答案，与 answer 指向的选项比对。"""
    tag = f"{q['id']} {q['typeCn']}"
    st = q["struct"]
    ans_text = q["options"][q["answer"]]
    t = q["type"]

    if t == "trend":
        # 与 build_quiz 同口径：只用 b1 已结束的中枢，且起点在窗口左侧留白之后
        zs = [z for z in st["zhongshus"] if z[1] <= (q["w1"] - q["w0"]) - MARGIN]
        zs = [z for z in zs if z[0] >= 0]
        if len(zs) < 2:
            bad.append(f"{tag}: 中枢不足 2 个，无法复算走势类型")
            return
        a, b = zs[-2], zs[-1]
        want = "上涨趋势" if b[2] > a[3] else "下跌趋势" if b[3] < a[2] else "盘整"
        if ans_text != want:
            bad.append(f"{tag}: 走势答案 {ans_text} != 复算 {want}"
                       f"（前 {a[2]}–{a[3]} 后 {b[2]}–{b[3]}）")

    elif t == "level":
        band = q["band"]
        in_bi = any(z[0] == band[0] and z[1] == band[1] for z in st["zhongshus"])
        in_seg = any(z[0] == band[0] and z[1] == band[1] for z in st["zhongshusSeg"])
        if in_bi == in_seg:
            bad.append(f"{tag}: 高亮的中枢无法唯一归属（笔中枢={in_bi} 段中枢={in_seg}）")
            return
        want = "次级别" if in_bi else "本级别"
        if want not in ans_text:
            bad.append(f"{tag}: 级别答案 {ans_text} != 复算 {want}")

    elif t == "zs":
        band = q["band"]
        z = next((z for z in st["zhongshus"] if z[0] == band[0] and z[1] == band[1]), None)
        if z is None:
            bad.append(f"{tag}: 阴影区间找不到对应中枢")
            return
        zg, zd = z[3], z[2]
        if abs(float(ans_text) - zg) > 0.011:
            bad.append(f"{tag}: ZG 答案 {ans_text} != 中枢上沿 {zg}")
        if float(ans_text) <= zd:
            bad.append(f"{tag}: ZG 答案 {ans_text} 不高于 ZD {zd}")

    elif t == "point":
        m = q["mark"]
        side = q["markSide"]
        hit = [p for p in st["points"] if p[0] == m and p[1] == side]
        if not hit:
            bad.append(f"{tag}: 标记位置 {m} 上找不到 side={side} 的买卖点")
            return
        kinds = {p[2] for p in hit}
        want = f"{'一二三'[min(kinds) - 1]}类"
        if len(kinds) > 1:
            bad.append(f"{tag}: 同一位置存在多个类别的点 {kinds}")
        if want not in ans_text:
            bad.append(f"{tag}: 买卖点答案 {ans_text} != 复算 {kinds}")

    elif t == "bi":
        a, b = q["band"]
        got = [x for x in st["bis"] if x[0] == a and x[1] == b]
        if ans_text == "不构成笔":
            if got:
                bad.append(f"{tag}: 答案说不构成笔，但图中存在该笔 {got[0]}")
        else:
            if not got:
                bad.append(f"{tag}: 答案说构成笔，但图中找不到 {a}->{b} 的笔")
            else:
                want_dir = "向上笔" if got[0][2] == 1 else "向下笔"
                if ans_text != want_dir:
                    bad.append(f"{tag}: 笔方向 {ans_text} != 复算 {want_dir}")

    elif t == "fx":
        a, c = q["band"]
        mid = a + 1
        fr = [f for f in st["fractals"] if f[0] == mid]
        if ans_text.startswith("都不是"):
            if fr:
                bad.append(f"{tag}: 答案说都不是，但 {mid} 是分型 {fr[0]}")
        else:
            if not fr:
                bad.append(f"{tag}: 答案说 {ans_text}，但 {mid} 不是分型")
            else:
                want = "顶分型" if fr[0][1] == 1 else "底分型"
                if ans_text != want:
                    bad.append(f"{tag}: 分型答案 {ans_text} != 复算 {want}")
            if c - a != 2:
                bad.append(f"{tag}: 分型阴影不是 3 根 {q['band']}")

    elif t == "div":
        a0, c1 = q["band"]
        two = [x for x in st["bis"] if x[0] >= a0 and x[1] <= c1]
        # 比较对象是同向的第 1、3 笔，中间必然夹一笔反向，所以阴影内是 3 笔
        if len(two) != 3:
            bad.append(f"{tag}: 阴影内笔数 {len(two)} != 3")
            return
        p, s = two[0], two[2]
        if p[2] != s[2]:
            bad.append(f"{tag}: 首尾两笔方向不同，不构成背驰比较对象")
            return
        if not (p[2] == two[1][2] * -1):
            bad.append(f"{tag}: 中间那笔与首尾同向，不是背驰的比较结构")
            return
        new_ext = s[4] > p[4] if s[2] == 1 else s[4] < p[4]
        meta = q.get("meta") or {}
        if bool(meta.get("newExt")) != bool(new_ext):
            bad.append(f"{tag}: meta.newExt={meta.get('newExt')} 与图形 {new_ext} 不符")
        r = meta.get("ratio", 0)
        if not new_ext or r >= 0.8:
            want = "不构成背驰"
        else:
            want = "构成趋势背驰" if meta.get("kind") == "trend" else "构成盘整背驰"
        if ans_text != want:
            bad.append(f"{tag}: 背驰答案 {ans_text} != 复算 {want}"
                       f"（newExt={new_ext} ratio={r}）")


def main() -> int:
    d = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "data/out/quiz"
    if not d.is_absolute():
        d = ROOT / d
    idx = json.loads((d / "index.json").read_text("utf-8"))
    items = idx["items"]
    bad: list[str] = []
    by_type: dict[str, int] = {}
    ans_dist: dict[str, dict[int, int]] = {}
    n_opt: dict[str, int] = {}

    for it in items:
        q = json.loads((d / "q" / f"{it['id']}.json").read_text("utf-8"))
        by_type[q["typeCn"]] = by_type.get(q["typeCn"], 0) + 1
        n_opt[q["typeCn"]] = len(q["options"])
        ans_dist.setdefault(q["typeCn"], {}).setdefault(q["answer"], 0)
        ans_dist[q["typeCn"]][q["answer"]] += 1
        check_common(q, bad)
        check_answer(q, bad)

    print(f"题库 {d.name} · {len(items)} 题")
    print("题型： " + "  ".join(f"{k} {v}" for k, v in sorted(by_type.items(), key=lambda x: -x[1])))
    print("\n答案位置分布（每列是选项序号，用来检查有没有全压在同一项）：")
    for k, v in ans_dist.items():
        tot = sum(v.values())
        print(f"  {k:<8} " + "  ".join(f"{chr(65 + i)}:{v.get(i, 0) / tot * 100:>5.1f}%"
                                      for i in range(n_opt[k])))

    if bad:
        print(f"\n✗ 发现 {len(bad)} 处问题：")
        for b in bad[:40]:
            print("  " + b)
        if len(bad) > 40:
            print(f"  …… 其余 {len(bad) - 40} 条省略")
        return 1
    print(f"\n✓ {len(items)} 题全部通过：结构自洽、答案可复算、文案无脏值")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
