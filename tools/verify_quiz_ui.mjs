/**
 * 题库前端数据链路回归（node tools/verify_quiz_ui.mjs）
 *
 * 页面本身跑在浏览器里，但最容易出错的一层其实是**数据对齐**：
 * 题目快照里的 bar 下标是窗口相对坐标，页面拿 q.w0/q.w1 去切 K 线，
 * 一旦有一边算错，结构就会整体平移，图上看不出「错了」，只会看出「有点怪」。
 *
 * 这里不渲染，只验证对齐与覆盖：
 *   1) 窗口切出来的根数 == w1-w0+1，且结构最大下标正好落在窗口末端
 *   2) 每个 overlay 锚点都能取到真实 K 线的时间戳（无 null/NaN）
 *   3) band / mark 下标在窗口内，且 mark 落在 K 线上
 *   4) show / reveal 只含已知图层键，且 reveal 是 show 的超集
 *   5) 高亮层不会因为锚点缺价格而整层消失
 */

import fs from 'node:fs';
import zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { makeSpecs, makeHighlightSpecs } = await import(
  pathToFileURL(path.join(ROOT, 'web/js/overlays.js')).href
);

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
  col();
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
  return bars;
}

const KEYS = new Set(['bi', 'seg', 'zs', 'zsseg', 'fx', 'bs', 'band', 'mark']);
// 默认验内置题库；传目录可验其它题库（如 tools/verify_live.mjs 落盘的 quiz_live）
const dir = path.join(ROOT, process.argv[2] || 'data/out/quiz');
const idx = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8'));

const bad = [];
const cache = new Map();
const stat = { specs: 0, bands: 0, marks: 0, questions: 0 };

for (const it of idx.items) {
  const q = JSON.parse(fs.readFileSync(path.join(dir, 'q', `${it.id}.json`), 'utf8'));
  const ck = `${q.code}|${q.period}`;
  if (!cache.has(ck)) cache.set(ck, loadBars(path.join(ROOT, `data/out/kline/${q.period}/${q.code}.cb.gz`)));
  const all = cache.get(ck);
  const want = q.w1 - q.w0 + 1;
  const bars = all.slice(q.w0, q.w1 + 1);
  const tag = `${q.id} ${q.typeCn}`;
  stat.questions++;

  if (bars.length !== want) {
    bad.push(`${tag}: 窗口切出 ${bars.length} 根，题面记的是 ${want} 根`);
    continue;
  }
  if (bars.some((b) => !Number.isFinite(b.timestamp) || !Number.isFinite(b.close))) {
    bad.push(`${tag}: 窗口内存在非法 K 线`);
    continue;
  }

  // 结构最大下标必须正好在窗口末端，否则说明裁剪时少留/多留了数据
  let maxIdx = 0;
  for (const arr of [q.struct.bis, q.struct.segs, q.struct.zhongshus, q.struct.zhongshusSeg]) {
    for (const x of arr) maxIdx = Math.max(maxIdx, x[1]);
  }
  for (const arr of [q.struct.fractals, q.struct.points]) {
    for (const x of arr) maxIdx = Math.max(maxIdx, x[0]);
  }
  if (maxIdx > want - 1) {
    bad.push(`${tag}: 结构下标 ${maxIdx} 超出窗口末端 ${want - 1}`);
  }
  // 窗口尾部总是留一小截「结构还没走出来」的裸 K 线，这是正常的。
  // 但如果缺口大到占掉四成窗口，题目问的「这段走势」就不在图上了。
  const gap = want - 1 - maxIdx;
  if (gap > Math.max(40, want * 0.4)) {
    bad.push(`${tag}: 结构末端 ${maxIdx} 距窗口末端 ${want - 1} 有 ${gap} 根空白，题目指向的范围大半不在图上`);
  }

  for (const k of Object.keys(q.show)) if (!KEYS.has(k)) bad.push(`${tag}: show 含未知图层 ${k}`);
  for (const k of Object.keys(q.reveal)) if (!KEYS.has(k)) bad.push(`${tag}: reveal 含未知图层 ${k}`);
  for (const k of Object.keys(q.show)) {
    if (q.show[k] && !(k in q.reveal)) bad.push(`${tag}: reveal 缺 ${k}，交卷后无法补全`);
  }

  const specs = makeSpecs(q.struct, bars).concat(
    makeHighlightSpecs({ band: q.band, mark: q.mark, text: '？' }, bars),
  );
  for (const s of specs) {
    stat.specs++;
    if (!KEYS.has(s.key)) bad.push(`${tag}: overlay ${s.name} 的 key=${s.key} 不在白名单`);
    if (!s.points || !s.points.length) {
      bad.push(`${tag}: ${s.name} 锚点为空`);
      continue;
    }
    for (const p of s.points) {
      if (p.timestamp == null || !Number.isFinite(p.timestamp)) {
        bad.push(`${tag}: ${s.name} 存在空时间戳（下标越界）`);
        break;
      }
      if (!Number.isFinite(p.value)) {
        bad.push(`${tag}: ${s.name} 存在非法价格`);
        break;
      }
    }
    if (s.name === 'chanBand') stat.bands++;
    if (s.name === 'chanMark') stat.marks++;
  }

  if (q.band) {
    const [a, b] = q.band;
    if (!(a >= 0 && b <= want - 1 && b > a)) bad.push(`${tag}: band ${q.band} 越界（窗口 ${want} 根）`);
    const bs = specs.find((s) => s.name === 'chanBand');
    if (!bs) bad.push(`${tag}: 有 band 但没生成高亮图层`);
  }
  if (q.mark != null) {
    if (!(q.mark >= 0 && q.mark <= want - 1)) bad.push(`${tag}: mark ${q.mark} 越界`);
    if (!specs.some((s) => s.name === 'chanMark')) bad.push(`${tag}: 有 mark 但没生成标记图层`);
  }
}

console.log(`题库 ${idx.total} 题 · overlay 实例 ${stat.specs} 个 · `
  + `高亮区间 ${stat.bands} · 标记 ${stat.marks}`);
if (bad.length) {
  console.log(`\n✗ ${bad.length} 处问题：`);
  for (const b of bad.slice(0, 30)) console.log('  ' + b);
  if (bad.length > 30) console.log(`  …… 其余 ${bad.length - 30} 条省略`);
  process.exit(1);
}
console.log('✓ 数据链路全部对齐：窗口、结构下标、锚点时间戳、图层键');
