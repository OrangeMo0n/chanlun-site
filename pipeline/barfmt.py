"""CHANBAR v2 二进制格式（.cb.gz）：差分编码 + 列优先 + gzip。

为什么不用 Parquet：
  浏览器读 Parquet 需要 duckdb-wasm / hyparquet（各约 1MB wasm），
  而本项目数据是「单股单周期定长列」，裸 TypedArray 最快也最省。
  分析侧若需要 Parquet，另出 .parquet 副本即可（M1 可选）。

v2 相对 v1 的三个改动（实测 6038 根日线：124 KB -> 69 KB）：
  1) 价格定点从 x1000 降到 x100 —— A 股 tick 为 0.01 元，x100 无损；
  2) 日期存增量（首元素为完整 YYYYMMDD），后续为与前一日的差值；
  3) high/low/close 存相对 open 的日内偏差（值域小、高位零多，gzip 友好）；
  4) 去掉 amount 列 —— 由 close * volume * 100 估算，展示误差 < 1%。

布局：
  magic(8) | headerLen(u32 LE) | header(JSON utf-8) | 6 列定长数组
  列顺序固定，全部 int32 小端。

对外接口保持「绝对价格」语义：write 时内部编码，read 时内部还原。
"""
from __future__ import annotations

import array
import gzip
import json
import struct
import sys
from pathlib import Path

MAGIC = b"CHANBAR2"

# 磁盘列：(名称, 含义)
DISK_COLUMNS = ["ddate", "open", "dh", "dl", "dc", "volume"]
LOGICAL_COLUMNS = ["date", "open", "high", "low", "close", "volume"]


def _to_bytes(values: list[int]) -> bytes:
    a = array.array("i", values)
    if sys.byteorder == "big":
        a.byteswap()
    return a.tobytes()


def _from_bytes(chunk: bytes) -> list[int]:
    a = array.array("i")
    a.frombytes(chunk)
    if sys.byteorder == "big":
        a.byteswap()
    return a.tolist()


def write_cb_gz(path: Path, header: dict, bars: list[dict]) -> dict:
    """写出 .cb.gz。bars 需为绝对形式（date/open/high/low/close/volume）。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    n = len(bars)

    ddate: list[int] = []
    opens: list[int] = []
    dh: list[int] = []
    dl: list[int] = []
    dc: list[int] = []
    vols: list[int] = []
    prev_date = 0
    for i, b in enumerate(bars):
        d = b["date"]
        ddate.append(d if i == 0 else d - prev_date)
        prev_date = d
        o = b["open"]
        opens.append(o)
        dh.append(b["high"] - o)
        dl.append(b["low"] - o)
        dc.append(b["close"] - o)
        vols.append(b["volume"])

    h = dict(header)
    h["v"] = 2
    h["fmt"] = "cb2"
    h["count"] = n
    h["scale"] = h.get("scale", 100)
    h["cols"] = DISK_COLUMNS
    h["note"] = "ddate=date delta(first absolute); dh/dl/dc=offset from open"

    payload = bytearray()
    payload += MAGIC
    hb = json.dumps(h, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    # 补齐到 4 字节边界：前端用 Int32Array(buf, offset) 视图时要求 offset%4==0
    pad = (-len(hb)) % 4
    if pad:
        hb += b" " * pad
    payload += struct.pack("<I", len(hb))
    payload += hb
    for col in (ddate, opens, dh, dl, dc, vols):
        payload += _to_bytes(col)

    raw_len = len(payload)
    with open(path, "wb") as f:
        with gzip.GzipFile(fileobj=f, mode="wb", compresslevel=9, mtime=0) as gz:
            gz.write(payload)

    size = path.stat().st_size
    return {"raw_bytes": raw_len, "gz_bytes": size,
            "bytes_per_bar": round(size / n, 2) if n else 0.0,
            "ratio": round(raw_len / size, 2) if size else 0.0}


def read_cb_gz(path: Path) -> tuple[dict, dict[str, list]]:
    """读回并还原为绝对形式，键为 date/open/high/low/close/volume。"""
    with gzip.open(path, "rb") as f:
        blob = f.read()
    if blob[:8] != MAGIC:
        raise ValueError("不是 CHANBAR2 文件")
    (hlen,) = struct.unpack("<I", blob[8:12])
    header = json.loads(blob[12:12 + hlen].decode("utf-8"))
    off = 12 + hlen
    n = header["count"]

    raw: dict[str, list[int]] = {}
    for name in DISK_COLUMNS:
        need = n * 4
        chunk = blob[off:off + need]
        if len(chunk) != need:
            raise ValueError(f"列 {name} 数据截断：需要 {need} 实际 {len(chunk)}")
        raw[name] = _from_bytes(chunk)
        off += need

    dates: list[int] = []
    acc = 0
    for i, dv in enumerate(raw["ddate"]):
        acc = dv if i == 0 else acc + dv
        dates.append(acc)

    opens = raw["open"]
    return header, {
        "date": dates,
        "open": opens,
        "high": [opens[i] + raw["dh"][i] for i in range(n)],
        "low": [opens[i] + raw["dl"][i] for i in range(n)],
        "close": [opens[i] + raw["dc"][i] for i in range(n)],
        "volume": raw["volume"],
    }
