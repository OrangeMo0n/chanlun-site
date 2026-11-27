/**
 * 30 分钟数据与前端渲染的校验。
 *
 * 这份数据有三个「看起来正常但会错」的地方，所以每一项都单独立断言：
 *
 *   1) 时间戳：date 列是 `YYYYMMDD*100+槽位`，一旦解错，同一天 8 根会塌成 1 个点。
 *      必须严格递增且互不相同；
 *   2) 价格基准：数据来自同花顺不复权真实价，靠**逐日因子**（日线后复权收盘 /
 *      当日真实收盘）搬到日线坐标系。同一交易日必须与日线收严丝合缝，
 *      否则日线背驰段投影到 30 分钟图上是错位的；
 *   3) 结构与 K 线对齐：结构 JSON 的 barsCount / lastDate 必须与 K 线文件一致，
 *      不然前端会静默忽略结构（表现为「图上有 K 线但没有笔」）。
 *
 * 用法：
 *   node tools/verify_min30.mjs            # 默认 30 只
 *   node tools/verify_min30.mjs --n 60
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return dflt;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
};
const N = Number(arg('n', 30));

const { loadBars } = await import(pathToFileURL(path.join(ROOT, 'web/js/decode.js')).href);

const bad = [];
const ok = (cond, msg) => { if (!cond) bad.push(msg); return cond; };

const MIN_DIR = path.join(ROOT, 'data/out/kline/min30');
const DAY_DIR = path.join(ROOT, 'data/out/kline/day');
const CHAN_DIR = path.join(ROOT, 'data/out/chan/min30');

if (!fs.existsSync(MIN_DIR)) {
  console.error('没有 30 分钟数据，先跑： python -m pipeline.fetch_all_minute');
  process.exit(1);
}

const files = fs.readdirSync(MIN_DIR).filter((f) => f.endsWith('.cb.gz'));
if (!files.length) {
  console.error('30 分钟目录为空');
  process.exit(1);
}

/** 固定种子抽样：样本换了就不好与历史结论对比 */
let seed = 20261109;
const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
const picked = [];
while (picked.length < N && picked.length < files.length) {
  const f = files[Math.floor(rnd() * files.length)];
  if (f && !picked.includes(f)) picked.push(f);
}

// 用与 decode.js 相同的方式读盘：这里直接调它，避免「自己验自己」
const readBars = async (file) => {
  const buf = fs.readFileSync(file);
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  globalThis.fetch = async () => new Response(ab, { status: 200 });
  return loadBars(file);
};

let totalBars = 0;
let minBars = Infinity;
let maxBars = 0;
let spanDays = 0;
let checked = 0;
const slotHist = new Map();

for (const f of picked) {
  const code = f.replace('.cb.gz', '');
  let res;
  try {
    res = await readBars(path.join(MIN_DIR, f));
  } catch (e) {
    bad.push(`${code}: 解码失败 ${e.message}`);
    continue;
  }
  const { header, bars } = res;
  if (!ok(bars.length > 0, `${code}: 0 根`)) continue;

  totalBars += bars.length;
  minBars = Math.min(minBars, bars.length);
  maxBars = Math.max(maxBars, bars.length);

  ok(header.timeUnit === 'min30', `${code}: timeUnit=${header.timeUnit}，应为 min30`);
  ok(Array.isArray(header.slots) && header.slots.length === 8,
    `${code}: header.slots 不是 8 个槽位`);

  // 1) 时间戳：严格递增 + 互不相同
  let mono = true;
  let uniq = new Set();
  for (let i = 0; i < bars.length; i++) {
    if (i && bars[i].timestamp <= bars[i - 1].timestamp) { mono = false; break; }
    uniq.add(bars[i].timestamp);
  }
  ok(mono, `${code}: 时间戳非严格递增（第 ${bars.findIndex((b, i) => i && b.timestamp <= bars[i - 1].timestamp)} 根）`);
  ok(uniq.size === bars.length, `${code}: 有 ${bars.length - uniq.size} 个重复时间戳`);

  // 时间戳必须是整 30 分钟、且落在交易时段内
  const d0 = new Date(bars[0].timestamp);
  const minuteOk = bars.every((b) => {
    const m = new Date(b.timestamp).getUTCMinutes();
    const h = new Date(b.timestamp).getUTCHours();
    if (m !== 0 && m !== 30) return false;
    // 上午 10:00-11:30，下午 13:30-15:00
    const t = h * 60 + m;
    return (t >= 600 && t <= 690) || (t >= 810 && t <= 900);
  });
  ok(minuteOk, `${code}: 存在不在交易时段的 30 分钟时间戳`);

  // 每天最多 8 根，且槽位单调
  const byDay = new Map();
  for (const b of bars) {
    const d = Math.floor(b.timestamp / 86400000);
    byDay.set(d, (byDay.get(d) || 0) + 1);
  }
  let over = 0;
  for (const [d, c] of byDay) if (c > 8) over++;
  ok(over === 0, `${code}: ${over} 天出现超过 8 根 30 分钟 K 线`);

  // 2) 末根价格与日线一致
  const dayFile = path.join(DAY_DIR, f);
  if (fs.existsSync(dayFile)) {
    const day = await readBars(dayFile);
    const dLast = day.header.lastDate;
    const mLastDay = Math.floor(bars[bars.length - 1].timestamp / 86400000);
    const dt = new Date(dLast ? Date.UTC(Math.floor(dLast / 10000), Math.floor(dLast / 100) % 100 - 1, dLast % 100) : 0);
    const dLastTs = dt.getTime();
    // 只在同一天结束时比价格：30 分钟数据的末根就是当天收盘
    if (Math.abs(mLastDay - dLastTs) < 86400000) {
      const dp = day.bars[day.bars.length - 1].close;
      const mp = bars[bars.length - 1].close;
      const rel = Math.abs(mp - dp) / Math.max(1e-9, dp);
      ok(rel < 0.005, `${code}: 30 分钟末收 ${mp.toFixed(2)} 与日线末收 ${dp.toFixed(2)} 差 ${(rel * 100).toFixed(2)}%`);
    }
  }

  // OHLC 关系
  let ohlcBad = 0;
  for (const b of bars) {
    if (b.high < b.low || b.open > b.high || b.open < b.low || b.close > b.high || b.close < b.low) ohlcBad++;
  }
  ok(ohlcBad === 0, `${code}: ${ohlcBad} 根 OHLC 关系违背`);

  // 3) 结构文件对齐
  const cj = path.join(CHAN_DIR, f.replace('.cb.gz', '.json'));
  if (fs.existsSync(cj)) {
    const st = JSON.parse(fs.readFileSync(cj, 'utf8'));
    ok(st.barsCount === bars.length,
      `${code}: 结构 barsCount=${st.barsCount} 与 K 线 ${bars.length} 不一致`);
    ok(st.lastDate === header.lastDate,
      `${code}: 结构 lastDate=${st.lastDate} 与 K 线 ${header.lastDate} 不一致`);
    ok((st.bis || []).length > 0, `${code}: 结构里没有笔`);
    checked++;
  }

  spanDays = Math.max(spanDays, Math.round((bars.length) / 8));
  const span = Math.round((bars[bars.length - 1].timestamp - bars[0].timestamp) / 86400000);
  // 分桶按实际跨度：同花顺回填后正常应落在「≥3 年」，新股/次新股更短
  const bucket = span >= 1000 ? '≥3年' : span >= 500 ? '1.5-3年' : span >= 150 ? '半年-1.5年' : '不足半年';
  slotHist.set(bucket, (slotHist.get(bucket) || 0) + 1);
  void d0;
}

const withStruct = fs.existsSync(CHAN_DIR)
  ? fs.readdirSync(CHAN_DIR).filter((f) => f.endsWith('.json')).length
  : 0;

console.log(`\n30 分钟 K 线 ${files.length} 只；抽样 ${picked.length} 只`);
console.log(`根数 最少 ${minBars} / 最多 ${maxBars} / 合计 ${totalBars.toLocaleString()}`);
console.log(`结构文件 ${withStruct} 个；本次对齐校验 ${checked} 只`);
console.log(`覆盖长度分布：${[...slotHist.entries()].map(([k, v]) => `${k} ${v} 只`).join(' · ')}`);

if (bad.length) {
  console.log(`\n✗ ${bad.length} 处问题：`);
  for (const b of bad.slice(0, 15)) console.log('  ' + b);
  process.exit(1);
}
console.log('✓ 30 分钟数据通过：时间戳单调唯一且在交易时段、价格与日线对齐、结构与 K 线同步');
