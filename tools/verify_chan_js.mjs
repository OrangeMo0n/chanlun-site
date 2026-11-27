/**
 * 前端缠论引擎一致性校验（node tools/verify_chan_js.mjs）
 *
 * web/js/chan.js 是 pipeline/chan/*.py 的移植。移植最容易出的错不是「算错」，
 * 而是「几乎算对」—— 某个边界条件差一根、某个比较用了 < 而不是 <=，
 * 结果图上只是某条笔短了一点点，肉眼看了几十遍也发现不了，但用它出的题
 * 答案就是错的。
 *
 * 所以这里不做抽样指标对比，做**逐字段全等**对比：拿离线导出的
 * data/out/chan/{period}/{code}.json 当基准（它由 Python 引擎产出，
 * 已被 5,917 只 × 3 周期的全量导入和各路校验反复验证过），
 * 把同一份 K 线喂给 JS 引擎，七个结构数组必须一个数都不差。
 *
 * 用法：
 *   node tools/verify_chan_js.mjs              # 每周期随机 30 只
 *   node tools/verify_chan_js.mjs --n 200      # 每周期 200 只
 *   node tools/verify_chan_js.mjs --all        # 全量（慢，约需十几分钟）
 *   node tools/verify_chan_js.mjs --code 600519.SH
 */

import fs from 'node:fs';
import zlib from 'node:zlib';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'data/out');
const { computeStruct, toIntBars, disp } = await import(
  pathToFileURL(path.join(ROOT, 'web/js/chan.js')).href
);

const argv = process.argv.slice(2);
const arg = (k, d) => {
  const i = argv.indexOf(k);
  return i >= 0 ? argv[i + 1] : d;
};
const ONLY = arg('--code', null);
const N = Number(arg('--n', 30));
const ALL = argv.includes('--all');

/* ---------------- K 线解码（与 web/js/decode.js 同一口径） ---------------- */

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
    const y = Math.floor(acc / 10000), m = Math.floor(acc / 100) % 100, d = acc % 100;
    bars[i] = {
      timestamp: Date.UTC(y, m - 1, d),
      date: acc,
      open: (open[i] / s) * k,
      high: ((open[i] + dh[i]) / s) * k,
      low: ((open[i] + dl[i]) / s) * k,
      close: ((open[i] + dc[i]) / s) * k,
      volume: vol[i],
    };
  }
  return { header, bars };
}

/* ---------------- 比对 ---------------- */

const FIELDS = ['fractals', 'bis', 'segs', 'zhongshus', 'zhongshusSeg', 'points', 'divergences'];
const EPS = 1e-9;

function cmpArr(name, got, want, add) {
  if (got.length !== want.length) {
    add(`${name} 长度 ${got.length} ≠ ${want.length}`);
    return;
  }
  for (let i = 0; i < want.length; i++) {
    const a = got[i], b = want[i];
    for (let j = 0; j < b.length; j++) {
      const va = a[j], vb = b[j];
      const same = typeof vb === 'number' && typeof va === 'number'
        ? Math.abs(va - vb) <= EPS
        : va === vb;
      if (!same) {
        add(`${name}[${i}][${j}] = ${va} ≠ ${vb}  （整行 ${JSON.stringify(a)} vs ${JSON.stringify(b)}）`);
        return;
      }
    }
  }
}

function checkOne(period, code, dspMode) {
  const kline = path.join(OUT, 'kline', period, `${code}.cb.gz`);
  const structFile = path.join(OUT, 'chan', period, `${code}.json`);
  if (!fs.existsSync(kline) || !fs.existsSync(structFile)) return null;

  const want = JSON.parse(fs.readFileSync(structFile, 'utf8'));
  const { header, bars } = loadBars(kline);
  // 两种 dsp 来源都试：离线 JSON 用的是 round(displayScale, 8)，
  // 浏览器拿到的是 header 原始值。若两者算出的展示价有差，说明 live 侧要补 round8。
  const dsp = dspMode === 'header' ? (header.displayScale || 1) : want.dsp;

  const t0 = Date.now();
  const st = computeStruct(bars, dsp);
  const ms = Date.now() - t0;

  const errs = [];
  const add = (m) => errs.push(m);
  for (const f of FIELDS) cmpArr(f, st.view[f], want[f], add);
  for (const [k, v] of Object.entries(want.stats)) {
    if (st.stats[k] !== v) add(`stats.${k} = ${st.stats[k]} ≠ ${v}`);
  }
  return { period, code, ms, errs, bars: bars.length, counts: st.stats };
}

/* ---------------- 主流程 ---------------- */

const periods = ['day', 'week', 'month'];
const targets = [];
for (const p of periods) {
  const dir = path.join(OUT, 'chan', p);
  if (!fs.existsSync(dir)) continue;
  let codes = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5));
  if (ONLY) codes = codes.filter((c) => c === ONLY);
  if (!ALL && !ONLY) {
    // 固定种子抽样：每次跑同一批，便于对比改动前后的差异
    let seed = 20261109;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let i = codes.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      [codes[i], codes[j]] = [codes[j], codes[i]];
    }
    codes = codes.slice(0, N);
  }
  for (const c of codes) targets.push([p, c]);
}

console.log(`比对 ${targets.length} 个标的（${periods.join('/')}）· JS 引擎 vs Python 导出`);

let pass = 0, fail = 0, totalMs = 0, totalBars = 0;
const fails = [];
for (const [period, code] of targets) {
  const r = checkOne(period, code, 'json');
  if (!r) continue;
  totalMs += r.ms;
  totalBars += r.bars;
  if (r.errs.length) {
    fail++;
    fails.push(r);
  } else {
    pass++;
  }
}

for (const r of fails.slice(0, 12)) {
  console.log(`\n✗ ${r.period}/${r.code}  ${r.bars} 根`);
  for (const e of r.errs.slice(0, 6)) console.log(`    ${e}`);
  if (r.errs.length > 6) console.log(`    …共 ${r.errs.length} 处`);
}
if (fails.length > 12) console.log(`\n…另有 ${fails.length - 12} 个标的失败`);

// dsp 口径差异：离线 JSON 的 dsp 是 round(displayScale,8)，浏览器拿原始值。
// 若走 header 口径出现差异，说明 live 侧必须先取 8 位小数。
const probe = targets.slice(0, 12);
let headerDiff = 0;
for (const [period, code] of probe) {
  const r = checkOne(period, code, 'header');
  if (r && r.errs.length) headerDiff++;
}

const pct = ((pass / Math.max(pass + fail, 1)) * 100).toFixed(1);
console.log(`\n通过 ${pass} / ${pass + fail}（${pct}%）· 平均 ${(totalMs / Math.max(pass + fail, 1)).toFixed(0)} ms/只`
  + ` · 合计 ${totalBars.toLocaleString()} 根`);
console.log(`dsp 原始 header 口径抽查 ${probe.length} 只，出现差异 ${headerDiff} 只`
  + (headerDiff ? '  ← live 侧需要使用 round(displayScale, 8)' : ''));

process.exit(fail === 0 ? 0 : 1);
