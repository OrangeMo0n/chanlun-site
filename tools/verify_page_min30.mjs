/**
 * 30 分钟主图页面冒烟。
 *
 * 与 verify_page_replay.mjs 分开，是因为它验的是另一条链路：
 * 分钟级时间编码 -> 图表 x 轴 -> 结构 overlay -> 区间套（30 分钟 ← 日线）-> MACD。
 * 这条链路上任何一环错位都不会报错，只会「看着有点怪」，所以逐环都要断言。
 *
 * 用法： node tools/verify_page_min30.mjs
 */
import { mountPage, bootApp } from './page_harness.mjs';

const bad = [];
const ok = (cond, msg) => { if (!cond) bad.push(msg); return cond; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const CODE = process.argv[2] || '600519.SH';
const page = mountPage({ search: `?code=${CODE}&period=min30` });
const C = await bootApp();
const S = C.state;
const $ = (id) => page.doc.getElementById(id);
await sleep(800);

ok(!$('fatal').textContent, `运行期报错：${$('fatal').textContent.slice(0, 300)}`);
ok(S.period === 'min30', `周期没切到 min30：${S.period}`);
ok(S.bars.length > 500, `30 分钟只有 ${S.bars.length} 根`);
ok(!!S.struct, '30 分钟结构没加载（图上会只有 K 线没有笔）');

// 1) 时间戳：整 30 分钟、落在交易时段、同一天 8 根
const bars = S.bars;
let timeBad = 0;
for (const b of bars) {
  const d = new Date(b.timestamp);
  const m = d.getUTCMinutes();
  const t = d.getUTCHours() * 60 + m;
  if ((m !== 0 && m !== 30) || !((t >= 600 && t <= 690) || (t >= 810 && t <= 900))) timeBad++;
}
ok(timeBad === 0, `${timeBad} 根 30 分钟 K 线的时间戳不在交易时段的整半点上`);
const uniq = new Set(bars.map((b) => b.timestamp));
ok(uniq.size === bars.length, `有 ${bars.length - uniq.size} 个重复时间戳`);

// 2) 状态栏必须说明覆盖范围（不说明等于骗人）
//    数据源从新浪（128 日）换成同花顺（3 年）后，文案改成「N 根 · 起 ~ 止」，
//    断言跟着改成区间形式，避免又退化成只写根数、看不出能看到多久。
const status = $('status').textContent;
ok(/30 分钟 \d+ 根/.test(status), '状态栏没写 30 分钟的根数');
ok(/20\d\d-\d\d-\d\d ~ 20\d\d-\d\d-\d\d/.test(status), '状态栏没写覆盖区间');

// 3) 结构 overlay 真的画了
ok(S.chart.getOverlays().length > 0, '没有创建任何结构 overlay');

// 4) MACD 跟随同一份 K 线
C.macd.set(true);
await sleep(150);
const ind = (S.chart.getIndicators({ paneId: 'chan_macd' }) || [])[0];
ok(!!ind, 'MACD 副图没创建');
ok((ind?.result || []).length === bars.length,
  `MACD ${(ind?.result || []).length} 根，K 线 ${bars.length} 根`);

// 5) 区间套：级别链是 30 分钟 ← 日线，且必须报出「超出范围」的段数
await C.enterNest();
await sleep(1200);
const res = S.nest.res;
ok(res && res.ok, `区间套没算出来：${res && res.reason}`);
if (res && res.ok) {
  ok(typeof res.stats.outOfRange === 'number', 'stats 里没有 outOfRange，无法区分「没数据」与「不共振」');
  // 可判定 + 范围外 不能超过上级别背驰总数（否则有段被重复计入或漏算）
  ok(res.stats.high + res.stats.outOfRange <= res.stats.highTotal,
    `可判定 ${res.stats.high} + 超范围 ${res.stats.outOfRange} 超过了日线背驰总数 ${res.stats.highTotal}`);
  // 每条 band 都必须落在 30 分钟 K 线的下标范围内
  const n = bars.length;
  const out = res.bands.filter((b) => b.l0 < 0 || b.l1 >= n || b.l1 < b.l0);
  ok(out.length === 0, `${out.length} 条区间套的 l0/l1 落在 30 分钟 K 线范围外`);
  ok(/另有 \d+ 段超出/.test($('nestHead').textContent) || res.stats.outOfRange === 0,
    '面板没提示有多少段超出 30 分钟范围');
  const chips = $('nestList').querySelectorAll('.nchip');
  ok(chips.length > 0, '区间套列表是空的');
  if (chips.length) {
    chips[0].__fire('click');
    await sleep(300);
    const vr = S.chart.getVisibleRange();
    const idx = Number(chips[0].dataset.i);
    const shown = S.nest.onlyHot ? res.bands.filter((b) => b.nested) : res.bands;
    const target = shown[idx];
    ok(target && vr.from <= target.l1 && vr.to >= target.l0,
      '点区间套条目后视图没收到那一段');
  }
}

// 6) 回放：截断后 MACD 与结构都要跟着
await C.exitNest();
await C.enterReplay(150);
await sleep(500);
const k = S.replay.k;
ok(k > 0 && S.bars.length === k, `回放截断失败：k=${k} bars=${S.bars.length}`);
const ind2 = (S.chart.getIndicators({ paneId: 'chan_macd' }) || [])[0];
ok((ind2?.result || []).length === k, `回放中 MACD ${(ind2?.result || []).length} 根，截断 ${k} 根`);

console.log(`\n${CODE} · 30 分钟 ${bars.length} 根 · 结构 ${S.struct?.stats?.bis ?? '?'} 笔 · overlay ${S.chart.getOverlays().length}`);
if (res && res.ok) {
  console.log(`区间套：可判定 ${res.stats.high} 段 · 共振 ${res.stats.nested} 段 · 超出范围 ${res.stats.outOfRange} 段`);
}
if (bad.length) {
  console.log(`\n✗ ${bad.length} 处问题：`);
  for (const b of bad) console.log('  ' + b);
  process.exit(1);
}
console.log('✓ 30 分钟页面通过：时间编码、覆盖提示、结构、MACD、区间套、回放');
