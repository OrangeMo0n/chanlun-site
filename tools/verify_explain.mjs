/**
 * 解释层回归测试（node tools/verify_explain.mjs）
 *
 * 三件事必须成立，否则说明解释层会给出错误结论：
 *   1) 指向某个元素的正中心时，命中的必须是这个元素（不能张冠李戴）
 *   2) 每个元素都能产出完整的解释文本，标题与命中类型一致
 *   3) 图层关掉后，该图层不再参与命中（不能解释看不见的东西）
 *
 * 坐标用线性映射 price -> y 模拟，只验证逻辑，不依赖渲染。
 */

import fs from 'node:fs';
import zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Windows 上动态 import 必须是 file:// URL，直接传 D:\... 会报 ESM_URL_SCHEME
const { hitTest, describe } = await import(pathToFileURL(path.join(ROOT, 'web/js/explain.js')).href);

/**
 * 自己解 CHANBAR2，不依赖 web/js/decode.js（那边用了 DecompressionStream，
 * Node 里没有）也不依赖预生成的快照 —— 测试必须能独立跑。
 */
function loadBars(p) {
  const buf = zlib.gunzipSync(fs.readFileSync(p));
  if (buf.subarray(0, 8).toString('latin1') !== 'CHANBAR2') throw new Error('magic 不符');
  const hlen = buf.readUInt32LE(8);
  const header = JSON.parse(buf.subarray(12, 12 + hlen).toString('utf8'));
  const n = header.count;
  let off = 12 + hlen;
  const col = () => {
    const a = new Int32Array(n);
    for (let i = 0; i < n; i++) a[i] = buf.readInt32LE(off + i * 4);
    off += n * 4;
    return a;
  };
  const ddate = col(), open = col(), dh = col(), dl = col(), dc = col();
  col(); // volume 用不到
  const s = header.scale || 100;
  const k = header.displayScale || 1;
  const bars = [];
  let acc = 0;
  for (let i = 0; i < n; i++) {
    acc = i === 0 ? ddate[0] : acc + ddate[i];
    const y = Math.floor(acc / 10000), m = Math.floor(acc / 100) % 100, d = acc % 100;
    bars.push({
      timestamp: Date.UTC(y, m - 1, d),
      open: (open[i] / s) * k,
      high: ((open[i] + dh[i]) / s) * k,
      low: ((open[i] + dl[i]) / s) * k,
      close: ((open[i] + dc[i]) / s) * k,
    });
  }
  return { header, bars };
}

const CODE = '600519.SH';
const struct = JSON.parse(fs.readFileSync(path.join(ROOT, `data/out/chan/day/${CODE}.json`), 'utf8'));
const { bars } = loadBars(path.join(ROOT, `data/out/kline/day/${CODE}.cb.gz`));
if (bars.length !== struct.barsCount) {
  console.error(`bars ${bars.length} != struct ${struct.barsCount}`);
  process.exit(1);
}

// 线性坐标：价格越高 y 越小，与真实图表方向一致
const py = (p) => 1000 - p * 10;

let fail = 0;
const bad = (m) => { console.log('  FAIL ' + m); fail++; };

const ALL = { bi: true, seg: true, zs: true, zsseg: true, fx: false, bs: true };

/* ---- 1. 命中准确性 ---- */

// 买卖点：正中心必须命中该点
for (const [i, p] of struct.points.entries()) {
  const hit = hitTest(struct, p[0], py(p[3]), py, ALL);
  if (!hit || hit.type !== 'point') bad(`买卖点 #${i} bar=${p[0]} 未命中，得到 ${hit && hit.type}`);
}

// 笔：取每笔中点，纵向落在折线上
let biHit = 0;
for (const [k, b] of struct.bis.entries()) {
  const mid = (b[0] + b[1]) / 2;
  const price = b[3] + (b[4] - b[3]) * 0.5;
  const hit = hitTest(struct, mid, py(price), py, { ...ALL, bs: false, fx: false });
  if (hit && hit.type === 'bi') biHit++;
  else bad(`笔 #${k} 中点未命中，得到 ${hit && hit.type}/${hit && hit.index}`);
}
if (biHit !== struct.bis.length) bad(`笔命中 ${biHit}/${struct.bis.length}`);

// 中枢：中心点应当命中该中枢。
// 唯一的例外是「指到了段中枢的边线上」——那种情况下解释段中枢也是对的，
// 因为那条长虚线在屏幕上确实就在指针下面。
let zsHit = 0;
for (const [i, z] of struct.zhongshus.entries()) {
  const mid = (z[0] + z[1]) / 2;
  const midPrice = (z[2] + z[3]) / 2;
  const y = py(midPrice);
  const hit = hitTest(struct, mid, y, py, { ...ALL, bi: false, seg: false, bs: false });
  if (hit && hit.type === 'zs' && hit.index === i) { zsHit++; continue; }
  if (hit && hit.type === 'zsseg') {
    const sz = struct.zhongshusSeg[hit.index];
    const nearEdge = Math.abs(y - py(sz[3])) <= 8 || Math.abs(y - py(sz[2])) <= 8;
    if (nearEdge) continue;
  }
  bad(`笔中枢 #${i} 中心未命中，得到 ${hit && hit.type}/${hit && hit.index}`);
}
if (zsHit < struct.zhongshus.length * 0.9) {
  bad(`笔中枢命中率过低 ${zsHit}/${struct.zhongshus.length}`);
}

// 段中枢几乎总被笔中枢整个罩住，按「指边线」的规则验证可点到
for (const [i, z] of (struct.zhongshusSeg || []).entries()) {
  const mid = (z[0] + z[1]) / 2;
  const hit = hitTest(struct, mid, py(z[3]) + 3, py, { ...ALL, bi: false, seg: false, bs: false });
  if (!hit || hit.type !== 'zsseg' || hit.index !== i) {
    bad(`段中枢 #${i} 边线未命中，得到 ${hit && hit.type}/${hit && hit.index}`);
  }
}

/* ---- 2. 文本完整性 ---- */

const TITLE_OF = {
  point: /买卖点/,
  bi: /^(上升|下降)笔$/,
  seg: /^(上升|下降)线段$/,
  zs: /^笔中枢$/,
  zsseg: /^线段中枢$/,
  fx: /^(顶|底)分型$/,
};

const samples = [];
const pushSample = (hit, tag) => {
  const card = describe(struct, bars, hit);
  if (!card) return bad(`${tag} 解释为空`);
  if (!TITLE_OF[hit.type].test(card.title)) bad(`${tag} 标题「${card.title}」与类型 ${hit.type} 不符`);
  if (!card.lines.length) bad(`${tag} 没有正文`);
  for (const ln of card.lines) {
    if (typeof ln.v !== 'string' || !ln.v.trim()) bad(`${tag} 有空行`);
    if (/\bundefined\b|\bNaN\b|\[object/.test(ln.v)) bad(`${tag} 文本含 undefined/NaN：${ln.v.slice(0, 60)}`);
    if (ln.t === 'kv' && (!ln.k || !ln.v)) bad(`${tag} kv 缺字段`);
  }
  samples.push({ tag, card });
};

pushSample({ type: 'point', index: 0 }, '一/二/三类买卖点 #0');
for (const [i, p] of struct.points.entries()) {
  if (p[2] === 1) { pushSample({ type: 'point', index: i }, `一类买卖点 #${i}`); break; }
}
for (const [i, p] of struct.points.entries()) {
  if (p[2] === 2) { pushSample({ type: 'point', index: i }, `二类买卖点 #${i}`); break; }
}
for (const [i, p] of struct.points.entries()) {
  if (p[2] === 3) { pushSample({ type: 'point', index: i }, `三类买卖点 #${i}`); break; }
}
pushSample({ type: 'bi', index: 100 }, '笔 #100');
pushSample({ type: 'zs', index: 10 }, '笔中枢 #10');
pushSample({ type: 'zsseg', index: 3 }, '段中枢 #3');
pushSample({ type: 'seg', index: 5 }, '线段 #5');
pushSample({ type: 'fx', index: 300 }, '分型 #300');

/* ---- 3. 图层开关 ---- */

const p0 = struct.points[0];
const off = hitTest(struct, p0[0], py(p0[3]), py, { ...ALL, bs: false });
if (off && off.type === 'point') bad('关闭买卖点图层后仍命中买卖点');

const z0 = struct.zhongshus[10];
const zMid = (z0[2] + z0[3]) / 2;
const zOff = hitTest(struct, (z0[0] + z0[1]) / 2, py(zMid), py, { ...ALL, bi: false, seg: false, bs: false, zs: false });
if (zOff && zOff.type === 'zs') bad('关闭笔中枢图层后仍命中笔中枢');

// 全关时应当什么都命中不了
const none = hitTest(struct, 3000, py(10), py, {
  bi: false, seg: false, zs: false, zsseg: false, fx: false, bs: false,
});
if (none) bad(`所有图层关闭仍命中 ${none.type}`);

/* ---- 4. 全量遍历不抛错 ---- */

let n = 0;
for (let idx = 0; idx < bars.length; idx += 7) {
  for (const price of [5, 50, 200, 400, 600]) {
    const hit = hitTest(struct, idx, py(price), py, ALL);
    if (hit) { describe(struct, bars, hit); n++; }
  }
}
console.log(`全量扫点：${n} 次命中，未抛错`);

console.log('');
for (const s of samples) {
  console.log(`--- ${s.tag} → ${s.card.title} | ${s.card.subtitle}`);
  const text = s.card.lines.slice(0, 3).map((l) => l.k || l.v).join(' / ');
  console.log('    ' + String(text).replace(/<[^>]+>/g, '').slice(0, 120));
}

console.log(`\n${fail === 0 ? '全部通过' : `存在 ${fail} 处失败`}`);
process.exit(fail === 0 ? 0 : 1);
