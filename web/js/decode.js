/**
 * CHANBAR v2 解码器。
 *
 * 磁盘格式（见 pipeline/barfmt.py）：
 *   magic "CHANBAR2" | headerLen(u32 LE) | header(JSON) | 6 列 int32 LE
 *   列序固定：ddate(日期增量) / open / dh / dl / dc(相对 open 的偏差) / volume
 *
 * 浏览器侧用 DecompressionStream 解 gzip，再用 TypedArray 零拷贝视图。
 * 注意：header 长度已在写入时补齐到 4 字节边界，这里仍用 slice 兜底，
 * 因为历史上存在未补齐的旧文件，直接构造 Int32Array(buf, offset) 会抛错。
 */

const MAGIC = 'CHANBAR2';

/** 20230715 -> UTC 时间戳（毫秒）。图表时区固定 UTC，避免日期串位。 */
export function toTs(d) {
  const y = Math.floor(d / 10000);
  const m = Math.floor(d / 100) % 100;
  const day = d % 100;
  return Date.UTC(y, m - 1, day);
}

/**
 * 分钟级时间编码 -> 时间戳。
 *
 * 30 分钟的 date 是 `YYYYMMDD * 100 + 槽位`（见 pipeline/fetch_minute.py），
 * 槽位 0..7 对应 10:00/10:30/11:00/11:30/13:30/14:00/14:30/15:00。
 * 槽位表由 header.slots 给出而不是写死：万一以后加 15 分钟或改时段，
 * 只改抓取端就够了。
 *
 * 时间戳按 UTC 拼，因为图表时区固定 UTC —— 北京时间的 10:00 就是 UTC 10:00，
 * 这样 x 轴标签直接是「10:00」而不会整体偏 8 小时。
 */
export function toTsMin(d, slots) {
  const day = Math.floor(d / 100);
  const slot = d % 100;
  const base = toTs(day);
  const t = slots && slots[slot] ? slots[slot] : '00:00';
  const hh = Number(t.slice(0, 2)) || 0;
  const mm = Number(t.slice(3, 5)) || 0;
  return base + (hh * 60 + mm) * 60000;
}

/** 时间戳 -> 2024-01-05 10:30（分钟级周期用）。 */
export function fmtStamp(ts, withTime) {
  const d = new Date(ts);
  const p = (x) => String(x).padStart(2, '0');
  const day = `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
  return withTime ? `${day} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}` : day;
}

export function fmtDate(d) {
  const s = String(d);
  return s.slice(0, 4) + '-' + s.slice(4, 6) + '-' + s.slice(6, 8);
}

export async function loadBars(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const raw = await res.arrayBuffer();

  let buf = raw;
  // 部分静态服务器会带 Content-Encoding: gzip，浏览器已自动解压
  const head = new Uint8Array(raw, 0, 2);
  if (head[0] === 0x1f && head[1] === 0x8b) {
    buf = await new Response(
      new Blob([raw]).stream().pipeThrough(new DecompressionStream('gzip'))
    ).arrayBuffer();
  }

  const magic = new TextDecoder().decode(new Uint8Array(buf, 0, 8));
  if (magic !== MAGIC) throw new Error(`格式不符：${magic}`);

  const hlen = new DataView(buf).getUint32(8, true);
  const header = JSON.parse(
    new TextDecoder().decode(new Uint8Array(buf, 12, hlen))
  );
  const n = header.count;
  let off = 12 + hlen;

  const col = () => {
    const a = new Int32Array(buf.slice(off, off + n * 4));
    off += n * 4;
    return a;
  };
  const ddate = col(), open = col(), dh = col(), dl = col(), dc = col(), vol = col();

  const scale = header.scale || 100;
  const k = header.displayScale || 1;
  // 分钟级周期（目前只有 min30）：date 里带槽位，要按 header.slots 还原时刻
  const isMin = header.timeUnit === 'min30';
  const slots = header.slots;
  const tsOf = isMin ? (d) => toTsMin(d, slots) : toTs;
  const bars = new Array(n);
  let acc = 0;
  for (let i = 0; i < n; i++) {
    acc = i === 0 ? ddate[0] : acc + ddate[i];
    const o = (open[i] / scale) * k;
    bars[i] = {
      timestamp: tsOf(acc),
      open: o,
      high: ((open[i] + dh[i]) / scale) * k,
      low: ((open[i] + dl[i]) / scale) * k,
      close: ((open[i] + dc[i]) / scale) * k,
      volume: vol[i],
    };
  }
  return { header, bars, dates: null, rawDates: null };
}

/** 取结构 JSON（可能不存在，周月线未生成时返回 null）。 */
export async function loadStruct(url) {
  const res = await fetch(url, { cache: 'no-cache' });
  if (!res.ok) return null;
  return res.json();
}
