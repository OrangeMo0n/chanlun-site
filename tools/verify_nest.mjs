/**
 * 区间套的校验（node tools/verify_nest.mjs）
 *
 * 区间套只有一句话：把上级别背驰段的时间区间映射到次级别，看次级别在同一段里
 * 是不是也背驰。难的不是判定，是**映射**：周线一根 K 线覆盖 5 根日线，
 * 但停牌、上市首周、节假日都会让"5"这个数不成立，一旦错位，
 * 判定出来的共振就全是假的，而图上看起来完全正常（带子还是画在该在的地方）。
 *
 * 所以这里用两套彼此独立的实现去对：
 *   - 生产代码 buildNest 用二分（webs 里要快）
 *   - 校验脚本用暴力扫描（慢但没有边界条件）
 * 两者对同一份数据必须给出逐字段相同的结果。
 *
 * 用法：
 *   node tools/verify_nest.mjs            # 日→周、周→月各 20 只
 *   node tools/verify_nest.mjs --n 60
 */

import fs from 'node:fs';
import zlib from 'node:zlib';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'data/out');
const { buildNest, cover, UP, PERIOD_CN } = await import(
  pathToFileURL(path.join(ROOT, 'web/js/nest.js')).href
);

const argv = process.argv.slice(2);
const arg = (k, d) => {
  const i = argv.indexOf(k);
  return i >= 0 ? argv[i + 1] : d;
};
const N = Number(arg('--n', 20));

const bad = [];
const note = (m) => { if (bad.length < 20) bad.push(m); };

/* ---------------- 解码日期 ---------------- */

function loadDates(file) {
  const buf = zlib.gunzipSync(fs.readFileSync(file));
  if (buf.subarray(0, 8).toString('latin1') !== 'CHANBAR2') throw new Error('magic 不符');
  const hlen = buf.readUInt32LE(8);
  const header = JSON.parse(buf.subarray(12, 12 + hlen).toString('utf8'));
  const n = header.count;
  let off = 12 + hlen;
  const ddate = new Int32Array(n);
  for (let i = 0; i < n; i++) ddate[i] = buf.readInt32LE(off + i * 4);
  const dates = new Int32Array(n);
  let acc = 0;
  for (let i = 0; i < n; i++) { acc = i === 0 ? ddate[0] : acc + ddate[i]; dates[i] = acc; }
  return dates;
}

/* ---------------- 独立实现：暴力扫描 ---------------- */

/** 上级别第 i 根覆盖的次级别区间。慢，但每个边界都摊在明面上。 */
function coverBrute(lowerDates, higherDates, i) {
  const prev = i > 0 ? higherDates[i - 1] : -Infinity;
  let lo = 0;
  for (let q = 0; q < lowerDates.length; q++) {
    if (lowerDates[q] > prev) { lo = q; break; }
  }
  let hi = lo;
  for (let q = 0; q < lowerDates.length; q++) {
    if (lowerDates[q] <= higherDates[i]) hi = q;
    else break;
  }
  return [lo, hi];
}

/* ---------------- 1. 合成数据上的边界 ---------------- */

{
  const lower = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const higher = [3, 6, 10];
  const want = [[0, 2], [3, 5], [6, 9]];
  for (let i = 0; i < higher.length; i++) {
    const got = cover(lower, higher, i);
    if (got[0] !== want[i][0] || got[1] !== want[i][1]) {
      note(`cover 第 ${i} 根：期望 [${want[i]}]，实际 [${got}]`);
    }
    const b = coverBrute(lower, higher, i);
    if (b[0] !== got[0] || b[1] !== got[1]) note(`cover 与暴力解在 i=${i} 不一致`);
  }
  // 次级别首根早于上级别首根（上市时间差）时，第一根应退回 0
  const got = cover([1, 2, 3, 4, 5], [4], 0);
  if (got[1] !== 3) note(`单根上级别映射错误：[${got}]`);
}

/* ---------------- 2. 真实数据对拍 ---------------- */

const pairs = [['day', 'week'], ['week', 'month']];
const stat = {};

for (const [lp, hp] of pairs) {
  const lowerDir = path.join(OUT, 'chan', lp);
  const higherDir = path.join(OUT, 'chan', hp);
  if (!fs.existsSync(lowerDir) || !fs.existsSync(higherDir)) continue;

  const files = fs.readdirSync(lowerDir).filter((f) => f.endsWith('.json'));
  const pick = [];
  for (let i = 0; i < files.length && pick.length < N; i += Math.max(1, Math.floor(files.length / N))) {
    pick.push(files[i]);
  }

  const agg = { codes: 0, noHigher: 0, noDiv: 0, bands: 0, nested: 0, confirmed: 0 };

  for (const f of pick) {
    const code = f.replace(/\.json$/, '');
    const hp2 = path.join(OUT, 'chan', hp, `${code}.json`);
    const hkb = path.join(OUT, 'kline', hp, `${code}.cb.gz`);
    const lkb = path.join(OUT, 'kline', lp, `${code}.cb.gz`);
    if (!fs.existsSync(hp2) || !fs.existsSync(hkb) || !fs.existsSync(lkb)) { agg.noHigher++; continue; }

    const lower = {
      dates: loadDates(lkb),
      struct: JSON.parse(fs.readFileSync(path.join(OUT, 'chan', lp, `${code}.json`), 'utf8')),
    };
    const higher = {
      dates: loadDates(hkb),
      struct: JSON.parse(fs.readFileSync(hp2, 'utf8')),
    };
    agg.codes++;

    const res = buildNest(lower, higher);
    if (!res.ok) { agg.noDiv++; continue; }
    agg.bands += res.bands.length;
    agg.nested += res.stats.nested;
    agg.confirmed += res.stats.confirmed;

    const lb = lower.struct.bis || [];
    const ldiv = lower.struct.divergences || [];
    const lpts = lower.struct.points || [];
    const hb = higher.struct.bis || [];

    for (const b of res.bands) {
      const B = hb[(higher.struct.divergences || [])[b.k][1]];
      if (!B) { note(`${code} ${lp}->${hp}: band ${b.k} 的上级别笔不存在`); continue; }

      // 映射必须与暴力解一致
      const lo = coverBrute(lower.dates, higher.dates, B[0])[0];
      const hi = coverBrute(lower.dates, higher.dates, B[1])[1];
      if (lo !== b.l0 || hi !== b.l1) {
        note(`${code} ${lp}->${hp}: band ${b.k} 映射 [${b.l0},${b.l1}] ≠ 暴力解 [${lo},${hi}]`);
      }

      if (b.l0 < 0 || b.l1 >= lower.dates.length || b.l1 < b.l0) {
        note(`${code}: band ${b.k} 区间越界 [${b.l0},${b.l1}] / ${lower.dates.length}`);
      }
      // 覆盖关系：区间两端必须落在上级别这两根的时间范围里
      if (lower.dates[b.l0] > higher.dates[B[0]]) {
        note(`${code}: band ${b.k} 的左端晚于上级别起点`);
      }
      if (lower.dates[b.l1] > higher.dates[B[1]]) {
        note(`${code}: band ${b.k} 的右端晚于上级别终点`);
      }

      // nested 必须能被独立复算出来
      let has = false;
      for (const e of ldiv) {
        const x = lb[e[1]];
        if (!x || e[2] !== b.side) continue;
        if (x[0] >= b.l0 && x[1] <= b.l1) { has = true; break; }
      }
      if (has !== b.nested) {
        note(`${code} ${lp}->${hp}: band ${b.k} nested=${b.nested} 但独立复算是 ${has}`);
      }
      if (b.nested !== (b.lowerDivs.length > 0)) {
        note(`${code}: band ${b.k} nested 与 lowerDivs 不自洽`);
      }
      for (const q of b.lowerDivs) {
        if (q < 0 || q >= ldiv.length) note(`${code}: lowerDivs 下标越界`);
      }
      for (const q of b.lowerPoints) {
        const p = lpts[q];
        if (!p) { note(`${code}: lowerPoints 下标越界`); continue; }
        if (p[2] !== 1) note(`${code}: lowerPoints 混进非一类点`);
        if (p[1] !== b.side) note(`${code}: lowerPoints 方向与上级别不一致`);
      }
    }
  }

  stat[`${lp}->${hp}`] = agg;
  const rate = agg.bands ? (agg.nested / agg.bands * 100).toFixed(0) : '0';
  console.log(`${PERIOD_CN[lp]} → 上级别${PERIOD_CN[hp]}：${agg.codes} 只 · `
    + `背驰段 ${agg.bands} · 共振 ${agg.nested}（${rate}%）· 其中带一类点 ${agg.confirmed}`
    + (agg.noHigher ? ` · 缺上级别 ${agg.noHigher} 只` : '')
    + (agg.noDiv ? ` · 无背驰 ${agg.noDiv} 只` : ''));
}

/* ---------------- 3. 空输入不能抛 ---------------- */

{
  const r1 = buildNest({ dates: [1, 2, 3], struct: null }, { dates: [1], struct: null });
  if (r1.ok) note('主图结构为空时应返回 ok=false');
  const r2 = buildNest({ dates: [1, 2, 3], struct: { bis: [], divergences: [] } },
    { dates: [1], struct: { bis: [], divergences: [] } });
  if (r2.ok) note('上级别无背驰时应返回 ok=false');
  if (!r2.reason) note('ok=false 时必须给出原因，否则界面只能显示空白');
}

if (bad.length) {
  console.log(`\n✗ ${bad.length} 处问题：`);
  for (const b of bad) console.log('  ' + b);
  process.exit(1);
}
console.log('✓ 区间套校验通过：映射与暴力解一致、共振判定可独立复算、空输入有原因');
