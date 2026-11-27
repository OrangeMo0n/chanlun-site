/**
 * 回放修订深度实测（node tools/measure_replay_lag.mjs）
 *
 * 逐笔回放的卖点是「不给未来」。但把 K 线截断到第 k 根再算结构，算出来的
 * 结构一定和全量结构不完全一样 —— 差别有多大、差在哪儿，决定了回放时
 * 该把哪些笔画成虚线。
 *
 * 这里不做假设，直接量：对每只标的随机取若干截断点，比较前缀结构与全量结构，
 * 统计「从末尾往前数，有多少笔/线段/中枢不一样」以及「差异涉及的最早 K 线
 * 离截断点有多远」。
 *
 * 用法：
 *   node tools/measure_replay_lag.mjs               # 每周期 20 只 × 24 个截断点
 *   node tools/measure_replay_lag.mjs --n 40 --k 40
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

const argv = process.argv.slice(2);
const arg = (k, d) => {
  const i = argv.indexOf(k);
  return i >= 0 ? argv[i + 1] : d;
};
const N = Number(arg('--n', 20));
const K = Number(arg('--k', 24));

/* ---------------- 解码（与 verify_chan_js.mjs 同口径） ---------------- */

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
      open: (open[i] / s) * k,
      high: (open[i] + dh[i]) / s * k,
      low: (open[i] + dl[i]) / s * k,
      close: (open[i] + dc[i]) / s * k,
      volume: vol[i],
    };
  }
  return { bars, dsp: k, header };
}

/* ---------------- 随机 ---------------- */

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* ---------------- 对比 ---------------- */

/**
 * 比较「截断结构」与「全量结构」。
 *
 * 不能从数组末尾对齐：前缀里的项数更少，末项对末项会整体错位一格，
 * 于是把「末尾少了几项」误读成「几十项全都不一样」。必须按 K 线下标对齐：
 * 只看全量里**已经完整落在 k 之前**的项，逐项在前缀结构里找同一条。
 *
 * 返回 { missing, depth }：
 *   missing = 前缀里找不到（或被改写）的项数
 *   depth   = 从最后一项往前数，连续被改写了几项
 */
function compare(preArr, fullArr, k, anchors) {
  const key = (x) => JSON.stringify(x);
  const preSet = new Set(preArr.map(key));

  // 全量里「已经完整发生」的项：锚点（起止 K 线下标）都 < k
  const done = [];
  for (let i = 0; i < fullArr.length; i++) {
    const a = anchors(fullArr[i]);
    if (Math.max(...a) < k) done.push(fullArr[i]);
    else break;
  }
  if (!done.length) return { missing: 0, depth: 0, deepest: null, extra: 0 };

  let missing = 0;
  let depth = 0;
  let deepest = null;
  let contig = true;
  for (let i = done.length - 1; i >= 0; i--) {
    const bad = !preSet.has(key(done[i]));
    if (bad) {
      missing++;
      deepest = done[i];
      if (contig) depth++;
    } else {
      contig = false;
    }
  }

  // 反方向：前缀里凭空多出来的项（后来的全量结构里没有）——
  // 这才是回放最该标出来的东西：图上画着一条笔，走几根 K 线之后它没了。
  const fullSet = new Set(fullArr.map(key));
  let extra = 0;
  for (const x of preArr) {
    const a = anchors(x);
    if (Math.max(...a) >= k) continue;
    if (!fullSet.has(key(x))) extra++;
  }

  return { missing, depth, deepest, extra };
}

// 只统计「锚点是 K 线下标」的数组。背驰存的是笔下标，需要再过一层映射，
// 它本来也不是回放时要画虚线的对象，这里不掺进来。
const KEY = {
  bis: (x) => [x[0], x[1]],
  segs: (x) => [x[0], x[1]],
  zhongshus: (x) => [x[0], x[1]],
  zhongshusSeg: (x) => [x[0], x[1]],
  points: (x) => [x[0]],
};

function pct(sorted, p) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
}

const periods = ['day', 'week', 'month'];
const rand = mulberry32(20261109);

for (const period of periods) {
  const dir = path.join(OUT, 'chan', period);
  if (!fs.existsSync(dir)) continue;
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  // 均匀抽样：只取指数步长位置，避免全落在某个上市批次
  const pick = [];
  for (let i = 0; i < files.length && pick.length < N; i += Math.max(1, Math.floor(files.length / N))) {
    pick.push(files[i]);
  }

  const stats = {};
  for (const key of Object.keys(KEY)) {
    stats[key] = { n: 0, clean: 0, hist: new Map(), spanList: [], missList: [], extra: 0 };
  }
  let done = 0;

  for (const f of pick) {
    const code = f.replace(/\.json$/, '');
    let res;
    try {
      res = loadBars(path.join(OUT, 'kline', period, `${code}.cb.gz`));
    } catch { continue; }
    const { bars, dsp } = res;
    if (bars.length < 260) continue;
    const full = computeStruct(bars, dsp);
    done++;

    for (let t = 0; t < K; t++) {
      // 截断点散布在 200 根之后到末尾之间
      const k = 200 + Math.floor(rand() * (bars.length - 200));
      const pre = computeStruct(bars.slice(0, k), dsp);
      for (const key of Object.keys(KEY)) {
        const a = pre.view[key] || [];
        const b = full.view[key] || [];
        if (!b.length) continue;
        const r = compare(a, b, k, KEY[key]);
        stats[key].n++;
        if (!r.missing) stats[key].clean++;
        stats[key].hist.set(r.depth, (stats[key].hist.get(r.depth) || 0) + 1);
        stats[key].missList.push(r.missing);
        stats[key].extra += r.extra;
        if (r.deepest) {
          const bar = Math.max(...KEY[key](r.deepest));
          stats[key].spanList.push(k - bar);
        }
      }
    }
  }

  console.log(`\n=== ${period} · ${done} 只 × ${K} 个截断点`);
  for (const key of Object.keys(KEY)) {
    const st = stats[key];
    if (!st.n) continue;
    const hist = [...st.hist.entries()].sort((x, y) => x[0] - y[0]);
    const spans = st.spanList.sort((x, y) => x - y);
    const miss = st.missList.sort((x, y) => x - y);
    console.log(
      `  ${key.padEnd(13)} 全等 ${(st.clean / st.n * 100).toFixed(1).padStart(5)}%  `
      + `被改写项数 ${pct(miss, 0.5)}/${pct(miss, 0.9)}/${miss[miss.length - 1]}（中位/P90/最大）  `
      + `凭空多出 ${(st.extra / st.n).toFixed(2)} 项/次  `
      + `${spans.length ? `最早波及 ${pct(spans, 0.5)}/${pct(spans, 0.9)}/${spans[spans.length - 1]} 根前` : ''}`,
    );
  }
}
