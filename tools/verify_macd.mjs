/**
 * MACD 副图校验。
 *
 * 要证明的不是「能画出柱子」，而是三件更容易出错的事：
 *
 *   1) 副图数值 == 背驰判定用的那一份 MACD（形状必须一致，否则会出现
 *      「图上金叉了但背驰说没交叉」这种自相矛盾的界面）；
 *   2) 副图长度 == K 线长度（回放截断时尤其容易差一根）；
 *   3) 开关可逆（关掉再打开、来回切股票之后，副图不能消失或叠出两个）。
 *
 * 用法：
 *   node tools/verify_macd.mjs            # 默认 4 只 × 3 周期
 *   node tools/verify_macd.mjs --n 8
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mountPage, bootApp } from './page_harness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return dflt;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
};

const N = Number(arg('n', 4));
const bad = [];
const ok = (cond, msg) => { if (!cond) bad.push(msg); return cond; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** .cb.gz -> bars（展示价），只用于独立复算 */
function loadBars(file) {
  const b = zlib.gunzipSync(fs.readFileSync(file));
  const h = b.readUInt32LE(8);
  const hd = JSON.parse(b.subarray(12, 12 + h).toString('utf8'));
  const n = hd.count;
  let o = 12 + h;
  const col = () => {
    const a = new Int32Array(n);
    for (let i = 0; i < n; i++) a[i] = b.readInt32LE(o + i * 4);
    o += n * 4;
    return a;
  };
  const dd = col(), op = col(), dh = col(), dl = col(), dc = col(), vol = col();
  const s = hd.scale || 100;
  const k = hd.displayScale || 1;
  const bars = [];
  let acc = 0;
  for (let i = 0; i < n; i++) {
    acc = i === 0 ? dd[0] : acc + dd[i];
    bars.push({
      date: acc,
      open: op[i] / s * k,
      high: (op[i] + dh[i]) / s * k,
      low: (op[i] + dl[i]) / s * k,
      close: (op[i] + dc[i]) / s * k,
      volume: vol[i],
    });
  }
  return { bars, dsp: k, scale: s };
}

/** 与 chan.js 完全同口径的独立实现（不回引被测代码，避免自己验自己） */
function macdRef(bars) {
  const n = bars.length;
  const ema = (src, span, first) => {
    const out = new Float64Array(n);
    if (!n) return out;
    const k = 2 / (span + 1);
    out[0] = first;
    for (let i = 1; i < n; i++) out[i] = src[i] * k + out[i - 1] * (1 - k);
    return out;
  };
  const close = new Float64Array(n);
  for (let i = 0; i < n; i++) close[i] = bars[i].close;
  const ef = ema(close, 12, close[0]);
  const es = ema(close, 26, close[0]);
  const dif = new Float64Array(n);
  for (let i = 0; i < n; i++) dif[i] = ef[i] - es[i];
  const dea = ema(dif, 9, dif[0]);
  return { dif, dea, hist: dif.map((d, i) => 2 * (d - dea[i])) };
}

const symbols = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/out/meta/symbols.json'), 'utf8'));
// 固定种子：样本变了就不好对比历史结论
let seed = 20261109;
const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
const pool = symbols.filter((s) => /^(60|00|30)\d{4}\.(SH|SZ)$/.test(s.code));
const picked = [];
while (picked.length < N && picked.length < pool.length) {
  const c = pool[Math.floor(rnd() * pool.length)];
  if (c && !picked.some((x) => x.code === c.code)) picked.push(c);
}

const periods = ['day', 'week', 'month'];
let checked = 0;
let maxRel = 0;

for (const sym of picked) {
  const page = mountPage({ search: `?code=${sym.code}&period=day` });
  const C = await bootApp();
  const S = C.state;
  await sleep(180);

  for (const period of periods) {
    const file = path.join(ROOT, `data/out/kline/${period}/${sym.code}.cb.gz`);
    if (!fs.existsSync(file)) continue;

    await S.chart.setPeriod({ type: period === 'day' ? 'day' : period, span: 1 });
    // 直接换周期不会重读磁盘，得走页面自己的 load
    await C.load(sym.code, period);
    await sleep(160);
    if (!S.bars.length) { bad.push(`${sym.code}/${period}: K 线未装载`); continue; }

    C.macd.set(true);
    await sleep(80);
    const inds = S.chart.getIndicators({ paneId: 'chan_macd' }) || [];
    if (!ok(inds.length === 1, `${sym.code}/${period}: 副图指标数量 ${inds.length}，应为 1`)) continue;

    const res = inds[0].result || [];
    ok(res.length === S.bars.length,
      `${sym.code}/${period}: 副图 ${res.length} 根，K 线 ${S.bars.length} 根`);

    const ref = macdRef(S.bars);
    const m = Math.min(res.length, S.bars.length);
    let localMax = 0;
    for (let i = 0; i < m; i++) {
      const scale = Math.max(1e-6, Math.abs(ref.dif[i]) + Math.abs(ref.dea[i]));
      const d = Math.abs((res[i].dif - ref.dif[i])) / scale
        + Math.abs((res[i].dea - ref.dea[i])) / scale
        + Math.abs((res[i].macd - ref.hist[i])) / scale;
      if (d > localMax) localMax = d;
      if (d > 1e-6) { bad.push(`${sym.code}/${period} #${i}: 与参考实现偏差 ${d.toExponential(2)}`); break; }
    }
    maxRel = Math.max(maxRel, localMax);
    checked++;

    // 零轴与交叉：柱的符号必须和 DIF−DEA 的符号一致（画反了肉眼很难发现）
    let signBad = 0;
    for (let i = 0; i < m; i++) {
      const s1 = Math.sign(res[i].macd);
      const s2 = Math.sign(res[i].dif - res[i].dea);
      if (s1 !== s2) signBad++;
    }
    ok(signBad === 0, `${sym.code}/${period}: ${signBad} 根柱子的符号与 DIF−DEA 不一致`);
  }

  // 开关可逆
  C.macd.set(false);
  await sleep(60);
  ok(!C.macd.isOn(), `${sym.code}: 关掉后副图仍在`);
  C.macd.set(true);
  await sleep(60);
  const again = S.chart.getIndicators({ paneId: 'chan_macd' }) || [];
  ok(again.length === 1, `${sym.code}: 重开后副图数量 ${again.length}，应为 1`);
  C.macd.set(false);
}

/* -------- 回放：副图必须跟着截断，不能留在全量 --------
 * 注意：page_harness 的 bootApp 依赖 ES 模块缓存，第二次 bootApp 拿到的
 * 仍是同一个 app 实例（URL 参数不会重新生效）。所以这里不能重新
 * mountPage，只能复用上面的实例并显式 load 回 day 周期。 */
{
  const C = await bootApp();
  const S = C.state;
  if (S.replay.on) C.exitReplay();
  await C.load(picked[0].code, 'day');
  await sleep(160);
  C.macd.set(true);
  await sleep(80);
  C.enterReplay(300);
  await sleep(120);
  const k = S.replay.k;
  const ind = (S.chart.getIndicators({ paneId: 'chan_macd' }) || [])[0];
  ok(!!ind, '回放中副图消失了');
  ok((ind?.result || []).length === k,
    `回放第 ${k} 根时副图 ${(ind?.result || []).length} 根（应等于截断长度）`);
  // 截断后的 MACD 必须等于「前 k 根单独算一遍」，不能是全量结果切前 k 项
  const ref = macdRef(S.bars);
  const last = (ind?.result || [])[ind.result.length - 1];
  ok(last && Math.abs(last.dif - ref.dif[k - 1]) < 1e-6,
    '回放中的 MACD 不等于截断重算（很可能直接切了全量结果）');
  C.exitReplay();
}

const summary = {
  symbols: picked.map((x) => x.code),
  periods, checked, maxRel,
};
console.log(`\n抽样 ${picked.length} 只 × ${periods.length} 周期，比对 ${checked} 组`);
console.log(`最大相对偏差 ${maxRel.toExponential(2)}（阈值 1e-6）`);

if (bad.length) {
  console.log(`\n✗ ${bad.length} 处问题：`);
  for (const b of bad.slice(0, 12)) console.log('  ' + b);
  process.exit(1);
}
console.log('✓ MACD 副图通过：数值与判定同源、长度同步、零轴符号正确、开关可逆、回放跟随截断');
