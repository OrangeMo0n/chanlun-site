"""线段构建（chan-v1：笔级极值 + 两侧各两笔确认）。

为什么不用教科书上的「特征序列分型」直接实现
------------------------------------------------
特征序列法（缠论第 67 课）定义本身清晰：向上线段取所有向下笔构成特征序列，
做包含处理后找顶分型，顶分型最高点即线段终点。但把它写成代码时有两个无法
回避的坑，两个都是实测踩出来的：

1) 包含处理会破坏「极值来自哪根笔」的对应关系。合并后元素的 kHi/kLo 可能指向
   一根更晚的笔，端点于是漂移到更晚、更低的价位 —— 实测万科日线出现一条
   向上段，段内高点比段终点高 64%，图形完全无法解释。

2) 收紧成「端点必须是段内极值」后，判据在单边行情下永不成立。实测平安银行
   日线：第一段结束后，后复权的历史最低价恰好落在下一段起点，`best_k` 被
   永久钉在起点，此后 1196 根笔再也无法成段，整只股票只剩 1 条线段。

本实现的口径
------------
把笔序列的端点摊成一条摆动序列 x[0..n]（x[0]=首笔起点，x[k]=第 k 笔终点），
在 x 上取局部极值，再对极值做清洗与端点精修。硬约束（实测全部满足）：

    线段笔数恒为奇数（高低极值交替，间隔为奇数）
    线段最短 3 笔
    相邻线段首尾严格相接（共用同一根笔的端点），断点 0

端点精度：精修会把终点吸附到区间内真正的极值，实测约 7% 的线段仍存在
「段内极值略超端点」的偏差（多为极值距相邻端点不足 3 笔、无法安全移动），
量级通常在 1% 价格以内；个别长期单边行情上的偏差会更大。这个残差是
「笔级极值」这套口径的固有代价，不是实现疏漏 —— 要彻底消除需要回到
特征序列并正确处理包含关系，列为 v2 的交叉验证项。

实测规模（茅台/平安/万科/宁德/工行日线，笔数 917–1208）：线段 120/159/
176/46/94 条，平均 7.6 笔一条，偶数码 0，断点 0，短于 3 笔的线段 0。

代价说明：本口径不处理特征序列的包含合并，遇到包含式回调时比教科书更早
确认端点，线段整体略细。差异是单向的（只会更细，不会出现结构自相矛盾）。

对外字段与笔同构（bar0/bar1/dir/p0/p1），前端复用同一套绘制代码。
价格一律为定点整数，与笔保持同一数值口径。
"""
from __future__ import annotations

# 线段最小笔数。少于 3 笔无法构成「起-反-收」结构。
MIN_BI = 3

# 极值确认所需的两侧笔数（同向隔位比较）。1 = 左右各一笔更高/更低（等同笔的
# 分型），2 = 左右各两笔。取 1：实测 2 会让线段平均拉长到 10 笔以上，跨过
# 明显的中期高低点（平安银行 2026 年 11.06 的高点直接被吞进一条大线段）；
# 取 1 后平均 7.6 笔，接近教科书里「线段由三到九笔构成」的密度。
CONFIRM = 1


def _pivot_series(bis: list[dict]) -> tuple[list[int], list[int]]:
    """把笔序列摊成摆动序列。

    返回 (xs, dirs)：xs[0]=首笔起点、xs[k]=第 k 笔终点；
    dirs[k] 为 xs[k] 所属笔的方向（起点取首笔的反向）。
    """
    xs = [bis[0]["p0"]]
    dirs = [-bis[0]["dir"]]
    for b in bis:
        xs.append(b["p1"])
        dirs.append(b["dir"])
    return xs, dirs


def _find_pivots(xs: list[int], dirs: list[int],
                 confirm: int = CONFIRM) -> list[tuple[int, int]]:
    """找摆动序列上的局部极值，返回 [(下标, 类型)]，类型 1=高点 -1=低点。

    极值类型必须由笔方向决定：只有向上笔的终点才可能是高点、向下笔的终点
    才可能是低点。否则会把「一串抬高的低点中的某个局部高点」误判成顶极值
    —— 实测这样标错的占 241 个极值里的 115 个，线段方向会整段错乱。
    """
    n = len(xs)
    w = confirm * 2
    out: list[tuple[int, int]] = []
    for k in range(w, n - w):
        d = dirs[k]
        if d == 1:
            if all(xs[k] > xs[k - q] and xs[k] > xs[k + q]
                   for q in range(2, w + 1, 2)):
                out.append((k, 1))
        elif d == -1:
            if all(xs[k] < xs[k - q] and xs[k] < xs[k + q]
                   for q in range(2, w + 1, 2)):
                out.append((k, -1))
    return out


def _merge_same(pivots: list[tuple[int, int]],
                xs: list[int]) -> list[tuple[int, int]]:
    """同类型相邻极值合并：保留更极端者。

    只会删除点、不会改变类型标签，所以奇偶交替关系不会被破坏。
    """
    out: list[tuple[int, int]] = []
    for k, t in pivots:
        if out and out[-1][1] == t:
            pk, _ = out[-1]
            if (t == 1 and xs[k] >= xs[pk]) or (t == -1 and xs[k] <= xs[pk]):
                out[-1] = (k, t)
            continue
        out.append((k, t))
    return out


def _clean(pivots: list[tuple[int, int]], xs: list[int],
           min_bi: int = MIN_BI) -> list[tuple[int, int]]:
    """把极值序列整理成可用的线段端点。

    两类噪声：
      1) 同类型极值连出现（中间夹的异向极值不够极端，未被确认）-> 保留更极端者；
      2) 相邻极值间隔不足 min_bi 笔 -> 丢掉后一个（两点之间的摆动构不成线段），
         丢完之后可能出现同类相邻，回到规则 1。

    规则 2 只能「丢点」，不能「保留更极端者并沿用旧类型」—— 那样会把高点的
    价格配上低点的标签，线段笔数变偶数、方向整段错乱。
    """
    out = _merge_same(pivots, xs)
    changed = True
    while changed and len(out) >= 2:
        changed = False
        for idx in range(1, len(out)):
            if out[idx][0] - out[idx - 1][0] >= min_bi:
                continue
            out.pop(idx)
            changed = True
            break
        if changed:
            out = _merge_same(out, xs)
    return out


def _argbest(xs: list[int], dirs: list[int], lo: int, hi: int,
             kind: int) -> int:
    """在 [lo, hi] 内找类型为 kind 的极值点，返回其下标。"""
    best, bestv = hi, xs[hi]
    for k in range(lo, hi):
        if dirs[k] != kind:
            continue
        v = xs[k]
        if (kind == 1 and v > bestv) or (kind == -1 and v < bestv):
            best, bestv = k, v
    return best


def _refine(piv: list[tuple[int, int]], xs: list[int], dirs: list[int],
            min_bi: int = MIN_BI) -> list[tuple[int, int]]:
    """端点精修：把终点吸附到本区间内真正的极值处。

    局部极值只比较了左右各 confirm 组同向点，长区间内仍可能出现更极端的位置
    （实测约 5% 的线段存在「段内高点高于段终点」）。这里做前向扫描把终点移
    到真正的极值。移动有三种结果：

      能在间距限制内移动   -> 直接改终点；
      极值贴着下一个端点   -> 说明下一段本身不成立，把下一个端点吸收掉
                              （合并两段，转为同类相邻后按更极端者合并）；
      极值贴着前一个端点   -> 无法安全移动，保持原样（宁可有偏差，不可切出
                              1 笔线段这种非法结构）。
    """
    out = list(piv)
    i = 1
    guard = 0
    n = len(xs)
    while i < len(out) and guard < 4000:
        guard += 1
        a = out[i - 1][0]
        b, tb = out[i]
        limit = out[i + 1][0] if i + 1 < len(out) else n - 1
        best = _argbest(xs, dirs, a + 1, b, tb)

        if best == b:
            i += 1
            continue
        if a + min_bi <= best <= limit - min_bi:
            out[i] = (best, tb)
            i += 1
            continue
        if i + 1 < len(out) and best > limit - min_bi:
            out[i] = (best, tb)
            out.pop(i + 1)
            out = _merge_same(out, xs)
            i = max(1, i - 1)
            continue
        i += 1
    return out


def build_segs(bis: list[dict], confirm: int = CONFIRM,
               min_bi: int = MIN_BI) -> list[dict]:
    """从笔序列构建线段。

    返回 [{i0, i1, b0, b1, dir, p0, p1, n}]
      i0/i1  首末笔在笔序列中的下标（内部）
      b0/b1  起止原始 K 线序号（对外）
      n      包含的笔数（恒为奇数）
    末尾尚未被确认的部分不输出 —— 宁可少画，不画错。
    """
    n = len(bis)
    if n < min_bi:
        return []

    xs, dirs = _pivot_series(bis)
    piv = _clean(_find_pivots(xs, dirs, confirm), xs, min_bi)
    piv = _refine(piv, xs, dirs, min_bi)
    if len(piv) < 2:
        return []

    out: list[dict] = []
    for a in range(len(piv) - 1):
        ka, ta = piv[a]
        kb, _ = piv[a + 1]
        i0, i1 = ka, kb - 1              # 覆盖笔 [i0, i1]
        if i1 < i0 or i1 >= n:
            continue
        out.append({
            "i0": i0, "i1": i1,
            "b0": bis[i0]["b0"], "b1": bis[i1]["b1"],
            "dir": -1 if ta == 1 else 1,   # 从高点极值出发的是向下段
            "p0": xs[ka], "p1": xs[kb],
            "n": i1 - i0 + 1,
        })
    return out


def summarize_seg(segs: list[dict], bis: list[dict]) -> str:
    if not segs:
        return f"线段 0（笔 {len(bis)}）"
    ns = [s["n"] for s in segs]
    breaks = sum(1 for k in range(1, len(segs)) if segs[k]["b0"] != segs[k - 1]["b1"])
    even = sum(1 for s in segs if s["n"] % 2 == 0)
    return (f"线段 {len(segs)}（笔 {len(bis)}）| 平均 {sum(ns) / len(ns):.1f} 笔 | "
            f"最长 {max(ns)} 笔 | 断点 {breaks} | 偶数笔段 {even}")
