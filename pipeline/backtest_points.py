"""全市场三类买卖点历史回测（纯本地，零 R2 写入）。

用法：
    python -m pipeline.backtest_points                 # 全市场日线
    python -m pipeline.backtest_points --codes 000001.SH 600519.SH

口径（与决策面板应对表一致，先声明以杜绝未来函数争议）：
- 信号确认：买卖点在笔确认后出现，可执行的最早入场价 = 信号 bar
  下一根 K 线的开盘价（endpoints 极值价不可成交，不采用）。
- 收益：后复权收盘序列（复权正确），买点算多头收益，卖点算
  「信号后跌幅」（A 股无做空，卖点质量=规避跌幅的能力）。
- 窗口：T+20 / T+60 交易日。窗口不足的样本剔除（不歪曲统计），
  近端信号单独计数。
- 失效判定（决策面板失效位的实证）：
    三类买点  ref→笔中枢，任一收盘 < 中枢 ZG → 失效
    三类卖点  任一收盘 > 中枢 ZD → 失效
    一/二类   收盘反向击穿信号极值价 → 失效
- MFE/MAE：窗口内最大有利 / 不利偏移（对买入=high-max/low-min）。

输出：data/out/meta/backtest.json + 控制台报告。不写 R2。
"""
from __future__ import annotations

import argparse
import json
import gzip
import struct
import array
import statistics
from collections import defaultdict
from pathlib import Path

from .barfmt import read_cb_gz
from .config import OUT_DIR

CHAN = OUT_DIR / "chan" / "day"
KLINE = OUT_DIR / "kline" / "day"
WINDOWS = (20, 60)
KIND_NAME = {1: "一类", 2: "二类", 3: "三类"}
SIDE_NAME = {1: "买点", -1: "卖点"}


def load_kline(code: str):
    """返回 (header, dates, open, high, low, close)，绝对定点价（后复权）。"""
    header, cols = read_cb_gz(KLINE / f"{code}.cb.gz")
    return (header, cols["date"], cols["open"], cols["high"],
            cols["low"], cols["close"])


def to_fixed(v: float, header: dict) -> float:
    """chan json 的展示价 → K 线定点价（定点 = 展示 × scale / displayScale）。"""
    dsp = header.get("displayScale") or 1.0
    return v * header["scale"] / dsp


def backtest_one(code: str) -> list[dict]:
    """单标的全部买卖点的样本行。"""
    p = CHAN / f"{code}.json"
    if not p.exists():
        return []
    try:
        d = json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        return []
    pts = d.get("points") or []
    zs = d.get("zhongshus") or []
    if not pts:
        return []
    try:
        header, dates, op, hi, lo, cl = load_kline(code)
    except Exception:
        return []
    n = len(dates)
    rows = []
    for bar, side, kind, price, ratio, ref in pts:
        if bar + 1 >= n:
            rows.append({"pending": True})
            continue
        entry = op[bar + 1]  # 信号确认后的下一根开盘价
        if entry <= 0:
            continue
        row = {"side": side, "kind": kind, "bar": bar,
               "date": dates[bar], "entry": entry, "days": {}}
        # 失效判定（限 60 日窗口内，与收益窗口一致）
        if kind == 3 and 0 <= ref < len(zs):
            z = zs[ref]
            # 三买失效线=中枢 ZG(z[3])；三卖失效线=中枢 ZD(z[2])
            line = to_fixed(z[3] if side == 1 else z[2], header)
        else:
            line = to_fixed(price, header)  # 一/二类：信号极值价
        hit = None
        wmax = min(bar + 1 + max(WINDOWS), n)
        for i in range(bar + 1, wmax):
            if (side == 1 and cl[i] < line) or (side == -1 and cl[i] > line):
                hit = i - bar
                break
        row["invalidDay"] = hit
        for w in WINDOWS:
            j = bar + w
            if j >= n:
                row["days"][w] = None
                continue
            ret = (cl[j] / entry - 1) * side  # 卖点=信号后跌幅（正=卖点成功）
            win = max((hi[i] for i in range(bar + 1, j + 1)), default=cl[j])
            lose = min((lo[i] for i in range(bar + 1, j + 1)), default=cl[j])
            mfe = (win / entry - 1) * side
            mae = (lose / entry - 1) * side
            row["days"][w] = {"ret": ret, "mfe": mfe, "mae": mae}
        rows.append(row)
    return rows


def summarize(samples: list[dict]) -> dict:
    out = {"count": len(samples)}
    for w in WINDOWS:
        full = [s for s in samples if s["days"].get(w)]
        out[f"n{w}"] = len(full)
        if not full:
            continue
        rets = [s["days"][w]["ret"] for s in full]
        wins = [r for r in rets if r > 0]
        losses = [r for r in rets if r <= 0]
        out[f"win{w}"] = len(wins) / len(rets)
        out[f"mean{w}"] = statistics.fmean(rets)
        out[f"median{w}"] = statistics.median(rets)
        out[f"pl{w}"] = (statistics.fmean(wins) / abs(statistics.fmean(losses))
                         if wins and losses else None)
        out[f"mfe{w}"] = statistics.fmean(s["days"][w]["mfe"] for s in full)
        out[f"mae{w}"] = statistics.fmean(s["days"][w]["mae"] for s in full)
    inv = [s["invalidDay"] for s in samples if s["invalidDay"] is not None]
    out["invalidRate"] = len(inv) / len(samples) if samples else 0
    out["invalidMedDay"] = statistics.median(inv) if inv else None
    out["pending"] = sum(1 for s in samples if s.get("pending"))
    return out


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("codes", nargs="*", help="缺省=全市场")
    ap.add_argument("--all", action="store_true")
    args = ap.parse_args()

    if args.all or not args.codes:
        codes = sorted(x.stem for x in CHAN.glob("*.json"))
    else:
        codes = args.codes

    groups: dict[tuple, list] = defaultdict(list)
    done = 0
    for code in codes:
        for row in backtest_one(code):
            if row.get("pending"):
                continue
            year = row["date"] // 10000
            era = 0 if year < 2007 else (1 if year < 2016 else 2)
            groups[(row["side"], row["kind"])].append(row)
            groups[(row["side"], row["kind"], era)].append(row)
        done += 1
        if done % 1000 == 0:
            print(f"  {done}/{len(codes)}", flush=True)

    report = {}
    for key, samples in sorted(groups.items()):
        if len(key) == 3:  # era 分层只入 json，不进主报表
            side, kind, era = key
            report[f"{'buy' if side == 1 else 'sell'}{kind}_era{era}"] = summarize(samples)
            continue
        side, kind = key
        report[f"{'buy' if side == 1 else 'sell'}{kind}"] = summarize(samples)

    total = sum(len(v) for k, v in groups.items() if len(k) == 2)
    print(f"\n样本：{len(codes)} 标的 / {total:,} 个可回测信号"
          f"（另有 pending 信号未计入）")

    lines = ["| 类别 | 样本 | T+20胜率 | T+20均值 | T+20盈亏比 | T+60均值 | 失效率 | 失效中位天数 |",
             "|---|---|---|---|---|---|---|---|"]
    for key, s in report.items():
        if "_era" in key:
            continue
        side = 1 if key.startswith("buy") else -1
        kind = int(key[-1])
        lines.append(
            f"| {SIDE_NAME[side]}{KIND_NAME[kind]} | {s['count']:,} | "
            f"{s.get('win20', 0)*100:.1f}% | {s.get('mean20', 0)*100:+.2f}% | "
            f"{(s.get('pl20') or 0):.2f} | {s.get('mean60', 0)*100:+.2f}% | "
            f"{s['invalidRate']*100:.1f}% | {s.get('invalidMedDay') or '-'} |")
    print("\n".join(lines))

    outp = OUT_DIR / "meta" / "backtest.json"
    outp.write_text(json.dumps({
        "window": "day", "scale": "hfq-returns", "entry": "next-bar-open",
        "groups": report, "totalSamples": total,
    }, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"\n写出 {outp}（本地，未上传 R2）")


if __name__ == "__main__":
    main()
