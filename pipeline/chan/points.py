"""三类买卖点（笔级别）。

定义按缠论原文，落到可用数据上：

  一类  背驰点。下跌笔创出新低但 MACD 面积萎缩 → 一买（卖点对称）。
        一买后第一个回调笔若跌破一买低点，说明该背驰已失败，这个一买作废
        —— 不删除会让图上留下大量「事后看根本没用」的买点，教学上是负价值。

  二类  一买之后的第一次回调，不破一买低点。它是「一买成立」的事后确认：
        该回调不破前低，说明空头力量确实衰竭。卖点对称。

  三类  中枢结束、向上离开并突破 ZG 之后，回调笔不跌回 ZG 之内。
        本质是「中枢被有效突破且回抽确认」，与背驰无关，所以 ratio=0。

级别说明（必须写在代码里，否则使用者一定会问）：
  这里产出的是**笔级别**买卖点。按本项目的级别近似口径（docs/00 §5.1），
  日线笔级 ≈ 30 分钟级别买卖点；要看本级别（日线）买卖点，切到周线图。
  段级别买卖点（用段背驰直接判定）未实现——段数太少，日线段背驰全程只有
  几十个，且与切周期看笔级高度重合，投入产出不划算。

所有价格用定点整数（×100）传递，由导出层统一转展示价。
"""
from __future__ import annotations


def _class1(bis: list[dict], divs: list[dict]) -> list[dict]:
    out = []
    for d in divs:
        j = d["j"]
        if j >= len(bis):
            continue
        b = bis[j]
        out.append({
            "bar": b["b1"], "side": d["side"], "kind": 1,
            "price": b["p1"],
            # 向下取整而不是四舍五入：ratio 严格 < 0.8，若 round 出 80，
            # 图上会显示「面积比 0.80」却算作背驰，与阈值自相矛盾。
            "ratio": int(d["ratio"] * 100),
            "bi": j,
            # ref 供前端解释层定位「这个点凭什么成立」：
            # 一类/二类指向笔索引，三类指向中枢索引（语义随 kind 变）
            "ref": j,
        })
    return out


def _next_same_dir(bis: list[dict], idx: int, side: int) -> int | None:
    """idx 之后第一个与买/卖方向同向的笔（买点找下跌笔，卖点找上涨笔）。"""
    d = -side                     # 买点(side=1) 之后看下跌笔(dir=-1)
    for k in range(idx + 2, len(bis), 2):
        if bis[k]["dir"] == d:
            return k
    return None


def _validate_class1(bis: list[dict], c1: list[dict]) -> list[dict]:
    """下一个同向笔若击穿一类买卖点的极值，该背驰宣告失败，剔除。"""
    keep = []
    for p in c1:
        k = _next_same_dir(bis, p["bi"], p["side"])
        if k is None:
            keep.append(p)          # 后面没有同向笔了，无从证伪，保留
            continue
        broke = (bis[k]["p1"] <= p["price"] if p["side"] > 0
                 else bis[k]["p1"] >= p["price"])
        if not broke:
            keep.append(p)
    return keep


def _class2(bis: list[dict], c1: list[dict]) -> list[dict]:
    out = []
    for p in c1:
        k = _next_same_dir(bis, p["bi"], p["side"])
        if k is None:
            continue
        b = bis[k]
        ok = b["p1"] > p["price"] if p["side"] > 0 else b["p1"] < p["price"]
        if ok:
            out.append({
                "bar": b["b1"], "side": p["side"], "kind": 2,
                "price": b["p1"], "ratio": 0, "bi": k, "ref": k,
            })
    return out


def _class3(bis: list[dict], zs_bi: list[dict]) -> list[dict]:
    """三类买卖点：中枢被有效突破后，回抽不再回到中枢区间。

    判断脱离方向必须用**价格位置**，不能用笔的方向。中枢结束后第一笔的
    方向与它脱离中枢的方向可以相反：例如向上突破后第一笔是回落笔，
    整笔仍站在 ZG 之上（lo > zg），按 dir==1 判定会整批漏掉。
    """
    out = []
    n = len(bis)
    for zi, z in enumerate(zs_bi):
        k = z.get("i1", -1) + 1
        if k >= n:
            continue
        leave = bis[k]
        lo = min(leave["p0"], leave["p1"])
        hi = max(leave["p0"], leave["p1"])

        if lo > z["zg"]:
            # 向上脱离：找紧随其后的回落笔，其低点仍高于 ZG 才是三买
            for t in range(k, min(k + 3, n)):
                b = bis[t]
                if b["dir"] == -1:
                    if b["p1"] > z["zg"]:
                        out.append({
                            "bar": b["b1"], "side": 1, "kind": 3,
                            "price": b["p1"], "ratio": 0, "bi": t, "ref": zi,
                        })
                    break
        elif hi < z["zd"]:
            # 向下脱离：找紧随其后的反弹笔，其高点仍低于 ZD 才是三卖
            for t in range(k, min(k + 3, n)):
                b = bis[t]
                if b["dir"] == 1:
                    if b["p1"] < z["zd"]:
                        out.append({
                            "bar": b["b1"], "side": -1, "kind": 3,
                            "price": b["p1"], "ratio": 0, "bi": t, "ref": zi,
                        })
                    break
    return out


def build_points(bis: list[dict], zs_bi: list[dict],
                 divs: list[dict]) -> list[dict]:
    """汇总三类买卖点，按 K 线序号升序返回。

    同一根 K 线上若同时成立多类，只保留类号小的那个（一类 > 二类 > 三类）：
    一类是背驰点，信息量最大；三者叠加会把标签糊成一团，反而看不清。
    """
    c1 = _validate_class1(bis, _class1(bis, divs))
    pts = c1 + _class2(bis, c1) + _class3(bis, zs_bi)

    best: dict[int, dict] = {}
    for p in pts:
        cur = best.get(p["bar"])
        if cur is None or p["kind"] < cur["kind"]:
            best[p["bar"]] = p
    return sorted(best.values(), key=lambda x: x["bar"])


def summarize(pts: list[dict]) -> str:
    if not pts:
        return "买卖点 0"
    k = {1: 0, 2: 0, 3: 0}
    bs = {1: 0, -1: 0}
    for p in pts:
        k[p["kind"]] = k.get(p["kind"], 0) + 1
        bs[p["side"]] = bs.get(p["side"], 0) + 1
    return (f"买卖点 {len(pts)} | 一{k[1]}/二{k[2]}/三{k[3]} | "
            f"买{bs[1]}/卖{bs[-1]}")
