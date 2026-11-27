"""缠论形态学（chan-v1 口径）：包含处理 / 分型 / 笔。

价格比较全程使用定点整数，避免浮点误差导致「差一分钱笔不成立」这类
难以复现的问题。

两套索引约定（务必区分，混用会导致图形错位）：
  m 索引  合并后 K 线序号，仅算法内部使用
  b 索引  原始 K 线序号（0-based），所有对外输出一律用它

历史坑：`build_bi` 在同向更极端分型替换游标时，若不把上一笔终点一并延长，
笔与笔之间会裂开，实测覆盖率从 100% 掉到 69.1%。
"""
from __future__ import annotations

from math import floor

def merge_inclusive(bars: list[dict]) -> list[dict]:
    """K 线包含关系合并。

    返回每项：
      m      合并后序号
      i0/i1  对应的原始 K 线序号区间
      hi/lo  合并后的高、低（定点整数）
      hiB/loB 高、低实际所在的原始 K 线序号（画图要对准真正的极值那根）
      dir    本根合并时的处理方向 1=向上 -1=向下

    方向判定用「已合并的前一根」与「当前原始 K 线」的高点比较；
    包含时向上取高高、向下取低低 —— 缠论里唯一无争议的一段。
    """
    if not bars:
        return []
    out = [{
        "m": 0, "i0": 0, "i1": 0,
        "hi": bars[0]["high"], "lo": bars[0]["low"],
        "hiB": 0, "loB": 0,
        "dir": 1,
    }]
    direction = 1
    for i in range(1, len(bars)):
        b = bars[i]
        last = out[-1]
        contained = (
            (b["high"] <= last["hi"] and b["low"] >= last["lo"])
            or (b["high"] >= last["hi"] and b["low"] <= last["lo"])
        )
        if contained:
            if direction == 1:
                if b["high"] > last["hi"]:
                    last["hi"], last["hiB"] = b["high"], i
                if b["low"] > last["lo"]:
                    last["lo"], last["loB"] = b["low"], i
            else:
                if b["high"] < last["hi"]:
                    last["hi"], last["hiB"] = b["high"], i
                if b["low"] < last["lo"]:
                    last["lo"], last["loB"] = b["low"], i
            last["i1"] = i
        else:
            direction = 1 if b["high"] > last["hi"] else -1
            out.append({
                "m": len(out), "i0": i, "i1": i,
                "hi": b["high"], "lo": b["low"],
                "hiB": i, "loB": i,
                "dir": direction,
            })
    return out


def _fx_strength(k1: dict, k3: dict, bars: list[dict], ftype: int) -> float:
    """分型力度（覆盖度口径）：第三根合并K线的收盘相对第一根K线区间的穿透深度。

    以 K1 区间高度为分母做归一，方向已折算成「越正越强」：
      顶分型 s>0 = K3 收盘跌破 K1 最低（阴吞，强）；底分型 s>0 = K3 收盘
      升破 K1 最高（阳吞，强）。-1<s<0 = K3 收盘仍在 K1 区间内（多为中继），
      s<=-1 = 收盘越过 K1 对侧（极弱，反向动能基本没有）。

    合并K线只有 hi/lo 没有收盘，取该组合并的最后一根原始 K 线的收盘价
    （即这段合并里最新的价格信息）。span<=0（单价格K线）记 0。
    """
    span = k1["hi"] - k1["lo"]
    if span <= 0:
        return 0.0
    c3 = bars[k3["i1"]]["close"]
    # 舍入必须与 chan.js 的 Math.round 完全一致（floor(x+0.5)，不是
    # Python round 的银行家舍入），否则 verify_chan_js 的逐字段全等
    # 会在 .5 平手上差 0.01。运算顺序也保持一致：先除后乘。
    v = (k1["lo"] - c3) / span * 100 if ftype == 1 \
        else (c3 - k1["hi"]) / span * 100
    return floor(v + 0.5) / 100


def find_fractals(merged: list[dict], bars: list[dict] | None = None) -> list[dict]:
    """识别顶/底分型。

    返回 [{m, type, price, bar, hi, lo, strength}]，type 1=顶 -1=底。
      price 顶分型取高点、底分型取低点；bar 为该极值所在的原始 K 线序号。
      strength 分型力度（覆盖度口径，越正越强），bars 未传时恒为 0 ——
      笔的构建不使用力度，它只影响展示与信号标注。

    合并后已无包含关系，故只需中间根相对左右两根同向更极端。
    连续同向分型取更极端者。
    """
    raw = []
    for i in range(1, len(merged) - 1):
        a, m, b = merged[i - 1], merged[i], merged[i + 1]
        if m["hi"] > a["hi"] and m["hi"] > b["hi"] \
           and m["lo"] > a["lo"] and m["lo"] > b["lo"]:
            raw.append({"m": i, "type": 1, "price": m["hi"], "bar": m["hiB"],
                        "hi": m["hi"], "lo": m["lo"],
                        "strength": _fx_strength(a, b, bars, 1)})
        elif m["lo"] < a["lo"] and m["lo"] < b["lo"] \
                and m["hi"] < a["hi"] and m["hi"] < b["hi"]:
            raw.append({"m": i, "type": -1, "price": m["lo"], "bar": m["loB"],
                        "hi": m["hi"], "lo": m["lo"],
                        "strength": _fx_strength(a, b, bars, -1)})

    out: list[dict] = []
    for f in raw:
        if out and out[-1]["type"] == f["type"]:
            prev = out[-1]
            better = (f["price"] >= prev["price"]) if f["type"] == 1 \
                else (f["price"] <= prev["price"])
            if better:
                out[-1] = f
        else:
            out.append(f)
    return out


def build_bi(fractals: list[dict], min_gap: int = 1) -> list[dict]:
    """构建笔（chan-v1 口径：一笔含两端分型 ≥5 根合并 K 线）。

    规则：
      1) 相邻顶底异向分型才能连成笔；
      2) 两个分型中心之间至少 min_gap 根合并 K 线（默认 1，即 m 索引差 >= 2）
         —— 顶底分型恰好共用中间那 1 根，一笔含两端分型合计 ≥5 根合并 K 线，
         与「一笔不少于 5 根合并 K 线」的主流口径一致。min_gap=3 才是
         「顶底分型之间另有 1 根独立 K 线」的更严口径（一笔 ≥7 根）；
      3) 顶分型高点必须高于底分型低点；
      4) 同向分型取更极端者替换，并同步延长上一笔终点。

    返回 [{m0, m1, b0, b1, dir, p0, p1}]
      m0/m1 合并索引（内部），b0/b1 原始 K 线序号（对外），dir 1=上升 -1=下降
    """
    out: list[dict] = []
    last = None
    for f in fractals:
        if last is None:
            last = f
            continue
        if f["type"] == last["type"]:
            better = (f["price"] >= last["price"]) if f["type"] == 1 \
                else (f["price"] <= last["price"])
            if better:
                # 上一笔终点即被替换的分型时必须同步延长，否则笔会裂开
                if out and out[-1]["m1"] == last["m"]:
                    out[-1]["m1"] = f["m"]
                    out[-1]["b1"] = f["bar"]
                    out[-1]["p1"] = f["price"]
                last = f
            continue
        if f["m"] - last["m"] - 1 < min_gap:
            continue
        if f["type"] == 1 and f["price"] <= last["price"]:
            continue
        if f["type"] == -1 and f["price"] >= last["price"]:
            continue
        out.append({
            "m0": last["m"], "m1": f["m"],
            "b0": last["bar"], "b1": f["bar"],
            "dir": 1 if f["type"] == 1 else -1,
            "p0": last["price"], "p1": f["price"],
        })
        last = f

    cleaned: list[dict] = []
    for b in out:
        if cleaned and b["dir"] == cleaned[-1]["dir"]:
            continue
        cleaned.append(b)
    return cleaned


def summarize(bars: list[dict], merged: list[dict], fractals: list[dict],
              bis: list[dict]) -> str:
    """一行统计，用于快速判断算法是否跑偏。"""
    span = sum(b["m1"] - b["m0"] for b in bis)
    cover = span / (len(merged) - 1) * 100 if len(merged) > 1 else 0
    gaps = sum(1 for i in range(1, len(bis)) if bis[i]["m0"] != bis[i - 1]["m1"])
    tops = sum(1 for f in fractals if f["type"] == 1)
    return (f"原始 {len(bars)} 根 -> 合并 {len(merged)} 根 "
            f"({len(merged) / len(bars) * 100:.1f}%) | 分型 {len(fractals)} "
            f"(顶{tops}/底{len(fractals) - tops}) | 笔 {len(bis)} | "
            f"覆盖 {cover:.1f}% | 断点 {gaps}")
