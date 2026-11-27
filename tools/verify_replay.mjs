/**
 * 逐笔回放的校验（node tools/verify_replay.mjs）
 *
 * 回放最容易错的地方不是画得难看，而是**偷看未来**：
 * 用全量结构逐根显示，用户看到的是「已经知道结果的历史」，
 * 那这功能就变成了事后诸葛亮的动画，一点教学价值都没有。
 *
 * 所以这里验四件事：
 *   1. 结构性 —— 前缀结构里出现的任何一个下标都必须 < k（越界即用了未来数据）
 *   2. 一致性 —— 前缀结构前 n-1 项必须与全量结构逐字节相同，
 *      只有最后一项允许不同（这是 docs/08 实测出来的「只有尾巴会变」）
 *   3. 单调性 —— 随 k 增大，已确认的笔数不能减少（否则说明历史被改写了）
 *   4. 标记 —— provisional 与数组末项一一对应，pending 只指向末尾笔
 *
 * 用法：
 *   node tools/verify_replay.mjs            # 每周期 12 只
 *   node tools/verify_replay.mjs --n 40
 */

import fs from 'node:fs';
import zlib from 'node:zlib';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'data/out');
const { computeStruct } = await import(
  pathToFileURL(path.join(ROOT, 'web/js/chan.js')).href
);
const { frameAt, advance, MIN_BARS } = await import(
  pathToFileURL(path.join(ROOT, 'web/js/replay.js')).href
);
const { describe } = await import(
  pathToFileURL(path.join(ROOT, 'web/js/explain.js')).href
);

const argv = process.argv.slice(2);
const arg = (k, d) => {
  const i = argv.indexOf(k);
  return i >= 0 ? argv[i + 1] : d;
};
const N = Number(arg('--n', 12));

function loadBars(file) {
  const buf = zlib.gunzipSync(fs.readFileSync(file));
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
  const ddate = col(), open = col(), dh = col(), dl = col(), dc = col(), vol = col();
  const s = header.scale || 100;
  const k = header.displayScale || 1;
  const bars = new Array(n);
  let acc = 0;
  for (let i = 0; i < n; i++) {
    acc = i === 0 ? ddate[0] : acc + ddate[i];
    bars[i] = {
      date: acc,
      timestamp: Date.UTC(Math.floor(acc / 10000), (Math.floor(acc / 100) % 100) - 1, acc % 100),
      open: (open[i] / s) * k,
      high: (open[i] + dh[i]) / s * k,
      low: ((open[i] + dl[i]) / s) * k,
      close: (open[i] + dc[i]) / s * k,
      volume: vol[i],
    };
  }
  return { bars, dsp: k, header };
}

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const bad = [];
const note = (m) => { if (bad.length < 30) bad.push(m); };
const j = (x) => JSON.stringify(x);

/* ---------------- advance() 的纯逻辑 ---------------- */

{
  const r1 = advance(9, 10, true);
  if (r1.k !== 10 || !r1.atEnd || r1.playing) note('advance: 走到末尾应停播');
  const r2 = advance(10, 10, true);
  if (r2.k !== 10 || !r2.atEnd) note('advance: 已在末尾不应越界');
  const r3 = advance(3, 10, false);
  if (r3.k !== 4 || r3.playing) note('advance: 暂停态步进不应自己开始播');
}

/* ---------------- 主循环 ---------------- */

const rand = mulberry32(20261109);
const periods = ['day', 'week', 'month'];
let samples = 0;
let prefixChecks = 0;
let tailDiffOnly = 0;
let extraDeep = [];       // 除末项外还有差异的样本（理论上不该出现）
let monoBad = 0;
let noteChecked = false;

for (const period of periods) {
  const dir = path.join(OUT, 'chan', period);
  if (!fs.existsSync(dir)) continue;
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  const pick = [];
  for (let i = 0; i < files.length && pick.length < N; i += Math.max(1, Math.floor(files.length / N))) {
    pick.push(files[i]);
  }

  for (const f of pick) {
    const code = f.replace(/\.json$/, '');
    let pack;
    try {
      pack = loadBars(path.join(OUT, 'kline', period, `${code}.cb.gz`));
    } catch { continue; }
    const { bars, dsp } = pack;
    if (bars.length < MIN_BARS + 40) continue;

    const full = computeStruct(bars, dsp);
    const fullView = full.view;

    // 三段截断点：早期/中期/末段各一，外加几个随机点
    const ks = [
      MIN_BARS + 10,
      Math.floor(bars.length * 0.35),
      Math.floor(bars.length * 0.7),
      bars.length - 40,
    ];
    for (let t = 0; t < 4; t++) {
      ks.push(MIN_BARS + 5 + Math.floor(rand() * (bars.length - MIN_BARS - 5)));
    }

    let prevBis = -1;
    for (const kRaw of ks.sort((a, b) => a - b)) {
      const k = Math.max(MIN_BARS, Math.min(kRaw, bars.length));
      const st = frameAt(bars, dsp, k, { code, period });
      samples++;
      if (!st) { note(`${code}/${period}: frameAt 返回空`); continue; }

      // 1) 越界＝偷看未来
      const check = (name, arr, maxIdx) => {
        for (const x of arr) {
          for (const v of maxIdx(x)) {
            if (v >= k) note(`${code}/${period} k=${k}: ${name} 用到下标 ${v}（≥k，偷看了未来）`);
          }
        }
      };
      check('fractals', st.fractals, (x) => [x[0]]);
      check('bis', st.bis, (x) => [x[0], x[1]]);
      check('segs', st.segs, (x) => [x[0], x[1]]);
      check('zhongshus', st.zhongshus, (x) => [x[0], x[1]]);
      check('zhongshusSeg', st.zhongshusSeg, (x) => [x[0], x[1]]);
      check('points', st.points, (x) => [x[0]]);

      if (st.barsCount !== k) note(`${code}/${period} k=${k}: barsCount=${st.barsCount}`);
      if (st.lastDate !== bars[k - 1].date) note(`${code}/${period} k=${k}: lastDate 不符`);

      // 2) 只有末项允许与全量不同
      for (const key of ['bis', 'segs', 'zhongshus', 'zhongshusSeg']) {
        const a = st[key] || [];
        const b = fullView[key] || [];
        const m = Math.min(a.length - 1, b.length);
        for (let i = 0; i < m; i++) {
          prefixChecks++;
          if (j(a[i]) !== j(b[i])) {
            extraDeep.push({ code, period, k, key, i, pre: a[i], full: b[i] });
          }
        }
        if (a.length && b.length) tailDiffOnly++;
      }

      // 3) 已确认笔数单调不减
      const confirmed = st.bis.length - 1;
      if (confirmed < prevBis) monoBad++;
      prevBis = confirmed;

      // 4) 标记
      if (st.bis.length && !st.provisional.bi) note(`${code}/${period}: bis 非空但 provisional.bi=false`);
      if (!st.bis.length && st.provisional.bi) note(`${code}/${period}: bis 为空却标了未确认`);
      for (const i of st.pending.points) {
        const p = st.points[i];
        if (!(p[2] === 1 || p[2] === 2)) note(`pending 里混进了三类点`);
        if (p[5] !== st.bis.length - 1) note(`pending 点没有指向末尾笔：ref=${p[5]}`);
      }

      // 5) 确定性
      const again = frameAt(bars, dsp, k, { code, period });
      if (j(again.bis) !== j(st.bis)) note(`${code}/${period} k=${k}: 两次调用结果不同`);

      // 6) 解释层必须自己说出「这一笔还没定」
      if (!noteChecked && st.bis.length > 1) {
        noteChecked = true;
        const lastBi = describe(st, bars.slice(0, k), { type: 'bi', index: st.bis.length - 1 });
        const firstBi = describe(st, bars.slice(0, k), { type: 'bi', index: 0 });
        const hasWarn = (c) => !!(c && c.lines.some((l) => /尚未确认/.test(l.v || '')));
        if (!hasWarn(lastBi)) note('末笔的解释里没有「尚未确认」提示');
        if (hasWarn(firstBi)) note('非末笔的解释里也出现了「尚未确认」提示');
      }
    }
  }
}

/* ---------------- 汇总 ---------------- */

console.log(`\n抽样 ${samples} 帧`);
console.log(`逐项比对 ${prefixChecks.toLocaleString()} 项`);
console.log(`除末项外出现差异：${extraDeep.length} 处`);
if (extraDeep.length) {
  for (const e of extraDeep.slice(0, 5)) {
    console.log(`  ${e.code}/${e.period} k=${e.k} ${e.key}[${e.i}]`);
    console.log(`    前缀 ${JSON.stringify(e.pre)}`);
    console.log(`    全量 ${JSON.stringify(e.full)}`);
  }
}
console.log(`已确认笔数倒退：${monoBad} 次`);

if (bad.length) {
  console.log(`\n✗ ${bad.length} 处问题：`);
  for (const b of bad) console.log('  ' + b);
  process.exit(1);
}
if (extraDeep.length || monoBad) {
  console.log('\n✗ 回放的「只有尾巴会变」前提被打破，虚线标记需要重新设计');
  process.exit(1);
}
console.log('✓ 回放校验通过：无前视、只有末项可变、已确认笔数单调、未确认标记自洽');
