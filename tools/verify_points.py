"""三类买卖点的定义硬约束校验。

每一条都是定义层面的真伪判定，任何一条不过就说明标错了，不是「风格差异」：
  1) 一类必须来自背驰：0 < 面积比 < 阈值(0.8)
  2) 一类价格 = 该背驰笔的终点价（买点取低点，卖点取高点）
  3) 二类不破一类极值：买点高于一类买价，卖点低于一类卖价
  4) 三类价格必须在中枢区间之外：三买 > ZG，三卖 < ZD
  5) bar 索引落在 [0, barsCount) 内，且同 bar 不重复
  6) 导出值与重算值一致

用法：python tools/verify_points.py [代码...]
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from pipeline.barfmt import read_cb_gz
from pipeline.chan.beichi import DEFAULT_RATIO, find_divergences
from pipeline.chan.indicator import macd
from pipeline.chan.morphology import build_bi, find_fractals, merge_inclusive
from pipeline.chan.points import build_points
from pipeline.chan.zhongshu import build_zhongshu

CODES = ["600519.SH", "000001.SZ", "000002.SZ", "300750.SZ", "601398.SH", "000858.SZ"]
PERIODS = ["day", "week", "month"]


def load_bars(period: str, code: str) -> list[dict]:
    hdr, col = read_cb_gz(ROOT / "data/out/kline" / period / f"{code}.cb.gz")
    n = hdr["count"]
    return [{"date": col["date"][i], "open": col["open"][i], "high": col["high"][i],
             "low": col["low"][i], "close": col["close"][i],
             "volume": col["volume"][i]} for i in range(n)]


def check_period(code: str, period: str) -> tuple[int, list[str]]:
    kp = ROOT / "data/out/kline" / period / f"{code}.cb.gz"
    jp = ROOT / "data/out/chan" / period / f"{code}.json"
    if not (kp.exists() and jp.exists()):
        return 0, [f"{code} {period}: 数据缺失"]

    bars = load_bars(period, code)
    bis = build_bi(find_fractals(merge_inclusive(bars)))
    zs = build_zhongshu(bis, bars)
    _, _, hist = macd(bars)
    divs = find_divergences(bis, hist, DEFAULT_RATIO, zs)
    pts = build_points(bis, zs, divs)

    d = json.loads(jp.read_text("utf-8"))
    jpts = d.get("points") or []
    disp = d.get("dsp", 1.0)

    bad: list[str] = []
    if len(jpts) != len(pts):
        bad.append(f"{code} {period}: 数量 重算 {len(pts)} != 导出 {len(jpts)}")

    # 一类 <-> 背驰 对照
    div_by_bar = {bis[x["j"]]["b1"]: x for x in divs if x["j"] < len(bis)}
    seen_bar: set[int] = set()
    for p in pts:
        tag = f"{code} {period} {p['kind']}类{'买' if p['side'] > 0 else '卖'}@{p['bar']}"
        if not (0 <= p["bar"] < len(bars)):
            bad.append(f"{tag} bar 越界")
            continue
        if p["bar"] in seen_bar:
            bad.append(f"{tag} 同 bar 重复")
        seen_bar.add(p["bar"])

        if p["kind"] == 1:
            dv = div_by_bar.get(p["bar"])
            if dv is None:
                bad.append(f"{tag} 一类买卖点找不到对应背驰")
                continue
            if not (0 < p["ratio"] < DEFAULT_RATIO * 100):
                bad.append(f"{tag} 面积比 {p['ratio']} 不在 (0,{DEFAULT_RATIO*100}) 内")
            if dv["side"] != p["side"]:
                bad.append(f"{tag} 方向与背驰相反")
            bp = bis[dv["j"]]
            if abs(p["price"] - bp["p1"]) > 1e-9:
                bad.append(f"{tag} 价格 {p['price']} != 背驰笔终点 {bp['p1']}")
            # ref 是解释层的定位键：必须真的指向那根背驰笔的终点
            if not (0 <= p["ref"] < len(bis)) or bis[p["ref"]]["b1"] != p["bar"]:
                bad.append(f"{tag} ref={p['ref']} 未指向该笔终点")

        elif p["kind"] == 2:
            # 二类必须是一类之后、且不破一类极值
            prior = [q for q in pts if q["kind"] == 1 and q["side"] == p["side"]
                     and q["bar"] < p["bar"]]
            if not prior:
                bad.append(f"{tag} 二类之前没有同类一类买卖点")
                continue
            c1 = prior[-1]
            if p["side"] > 0 and p["price"] <= c1["price"]:
                bad.append(f"{tag} 二买 {p['price']} 未高于一买 {c1['price']}")
            if p["side"] < 0 and p["price"] >= c1["price"]:
                bad.append(f"{tag} 二卖 {p['price']} 未低于一卖 {c1['price']}")
            if not (0 <= p["ref"] < len(bis)) or bis[p["ref"]]["b1"] != p["bar"]:
                bad.append(f"{tag} ref={p['ref']} 未指向回调笔终点")

        elif p["kind"] == 3:
            # 三类必须站中枢外：找到 bar 之前最近结束的中枢
            cands = [z for z in zs if z["b1"] < p["bar"]]
            if not cands:
                bad.append(f"{tag} 三类之前没有已结束的中枢")
                continue
            z = cands[-1]
            if p["side"] > 0 and p["price"] <= z["zg"]:
                bad.append(f"{tag} 三买 {p['price']} 未高于 ZG {z['zg']}")
            if p["side"] < 0 and p["price"] >= z["zd"]:
                bad.append(f"{tag} 三卖 {p['price']} 未低于 ZD {z['zd']}")
            # ref 指向「被突破的那个中枢」，解释层据此画出区间上下文
            if not (0 <= p["ref"] < len(zs)):
                bad.append(f"{tag} ref={p['ref']} 越界（中枢数 {len(zs)}）")
            elif zs[p["ref"]]["b1"] >= p["bar"]:
                bad.append(f"{tag} ref 指向的中枢尚未结束")

    # 导出保真（留半个末位的舍入误差）
    for got, src in zip(jpts, pts):
        if got[0] != src["bar"] or got[1] != src["side"] or got[2] != src["kind"]:
            bad.append(f"{code} {period}: 元数据错位 {got[:3]} != "
                       f"{[src['bar'], src['side'], src['kind']]}")
            break
        exp = src["price"] / 100 * disp
        if abs(got[3] - exp) > 0.0051:
            bad.append(f"{code} {period} bar={src['bar']}: 展示价 {got[3]} 偏离 {exp:.4f}")
            break
        if got[4] != src["ratio"]:
            bad.append(f"{code} {period} bar={src['bar']}: 面积比 {got[4]} != {src['ratio']}")
            break
        if len(got) > 5 and got[5] != src["ref"]:
            bad.append(f"{code} {period} bar={src['bar']}: ref {got[5]} != {src['ref']}")
            break

    # 背驰全量导出：条数与每条的两笔索引必须能在笔序列里落地
    jdivs = d.get("divergences")
    if jdivs is None:
        bad.append(f"{code} {period}: 缺少 divergences 字段（旧结构文件）")
    else:
        if len(jdivs) != len(divs):
            bad.append(f"{code} {period}: 背驰数 重算 {len(divs)} != 导出 {len(jdivs)}")
        for g, s in zip(jdivs, divs):
            if g[0] != s["i"] or g[1] != s["j"] or g[2] != s["side"]:
                bad.append(f"{code} {period}: 背驰索引错位 {g[:3]}")
                break
            if not (0 <= s["i"] < len(bis) and 0 <= s["j"] < len(bis)):
                bad.append(f"{code} {period}: 背驰索引越界 {s['i']}/{s['j']}")
                break
            if g[5] != (1 if s["kind"] == "trend" else 0):
                bad.append(f"{code} {period}: 背驰类型标志错位")
                break

    return len(pts), bad


def main() -> int:
    codes = sys.argv[1:] or CODES
    total = allbad = 0
    for code in codes:
        row = []
        for period in PERIODS:
            n, bad = check_period(code, period)
            total += n
            allbad += len(bad)
            row.append(f"{period}={n}")
            for b in bad:
                print("  FAIL " + b)
        print(f"{code:11s} 买卖点 " + " ".join(row))
    print(f"\n合计 {total} 个买卖点，异常 {allbad} 处"
          + (" —— 全部通过" if allbad == 0 else " —— 存在失败项"))
    return 0 if allbad == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
