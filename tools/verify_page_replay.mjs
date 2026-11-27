/**
 * 回放 / 区间套的页面级冒烟测试（node tools/verify_page_replay.mjs）
 *
 * 这一份跑的是**真的 app.js + 真的 klinecharts**，只把 DOM 换成桩。
 * 目的不是好看，是把只有在浏览器里才会暴露的错误提前抓住：
 *   - app.js 里的 id 与 index.html 对不上（桩是从 html 解析的，写错就是 null）
 *   - setSymbol 之后图表其实没换数据（用库的真实行为断言）
 *   - 每帧的 overlay 数量漏建、锚点越界
 *   - 播放按钮点了没反应、拖到末尾再播没有从头开始
 *   - 回放与区间套同时开着，两边下标打架
 *
 * 用法： node tools/verify_page_replay.mjs
 */

import { mountPage, bootApp } from './page_harness.mjs';

const bad = [];
const ok = (cond, msg) => { if (!cond) bad.push(msg); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const j = (x) => JSON.stringify(x);

const page = mountPage({ search: '?code=600519.SH&period=day' });
const C = await bootApp();
const S = C.state;
const $ = (id) => page.doc.getElementById(id);
const overlays = () => S.chart.getOverlays() || [];
const names = () => overlays().map((o) => o.name);

/* ---------------- 0. 初始装载 ---------------- */

await sleep(60);
const N = S.bars.length;
ok(N > 1000, `初始 K 线只有 ${N} 根`);
ok(!!S.struct, '结构没加载出来');
ok(S.chart.getDataList().length === N, `图表数据 ${S.chart.getDataList().length} ≠ K 线 ${N}`);
ok(!$('fatal').textContent, `启动就报错：${$('fatal').textContent.slice(0, 200)}`);

/* ---------------- 1. 进入回放 ---------------- */

C.enterReplay(120);
await sleep(40);
const k0 = S.replay.k;
ok(S.replay.on, '进入回放后 replay.on 仍为 false');
ok(k0 === N - 120, `起点应为 ${N - 120}，实际 ${k0}`);
ok(S.bars.length === k0, `回放中 STATE.bars 应为 ${k0} 根，实际 ${S.bars.length}`);
ok(S.struct.barsCount === k0, `回放结构 barsCount=${S.struct.barsCount} ≠ ${k0}`);
ok(S.chart.getDataList().length === k0,
   `图表没有换成截断数据：${S.chart.getDataList().length} ≠ ${k0}`);
ok($('transport').classList.contains('on'), '传输条没显示');
ok($('dock').classList.contains('on'), '底部操作带没显示');
ok(/回放中/.test($('status').innerHTML), '状态栏没进入回放态');

// 未确认标记必须落在最后一项
const biOv = overlays().find((o) => o.name === 'chanBi');
ok(!!biOv, '回放时没有画笔');
if (biOv) {
  ok(biOv.extendData.dashFrom === S.struct.bis.length - 1,
     `未确认笔标记错位：dashFrom=${biOv.extendData.dashFrom}，末笔=${S.struct.bis.length - 1}`);
  ok(biOv.points.length === S.struct.bis.length + 1,
     `笔锚点数 ${biOv.points.length} ≠ 笔数+1 ${S.struct.bis.length + 1}`);
}
const zsOv = overlays().find((o) => o.name === 'chanZs');
if (zsOv) ok(zsOv.extendData.dashLast === true, '回放时最后一个笔中枢没有标未确认');

/* ---------------- 2. 单步 ---------------- */

C.stepReplay(1);
await sleep(30);
ok(S.replay.k === k0 + 1, `+1 后 k 应为 ${k0 + 1}，实际 ${S.replay.k}`);
ok(S.chart.getDataList().length === k0 + 1, '单步之后图表没有跟上');
C.stepReplay(-1);
await sleep(30);
ok(S.replay.k === k0, `-1 后 k 应回到 ${k0}，实际 ${S.replay.k}`);

/* ---------------- 3. 无前视：所有锚点必须落在已发生的 K 线内 ---------------- */

C.setFrame(k0 + 60);
await sleep(30);
const lastTs = S.bars[S.bars.length - 1].timestamp;
const firstTs = S.bars[0].timestamp;
let outOfRange = 0;
for (const o of overlays()) {
  for (const p of o.points || []) {
    if (p.timestamp < firstTs || p.timestamp > lastTs) outOfRange++;
  }
}
ok(outOfRange === 0, `有 ${outOfRange} 个锚点落在截断区间之外（画到了未来）`);
// 结构与 K 线必须同源
ok(S.struct.lastDate === ymd(S.bars[S.bars.length - 1].timestamp),
   '结构 lastDate 与末根 K 线不一致');

function ymd(ts) {
  const d = new Date(ts);
  return d.getUTCFullYear() * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate();
}

/* ---------------- 4. 推到末尾 = 全量结构 ---------------- */

C.setFrame(N);
await sleep(40);
ok(S.bars.length === N, '推到末尾后应恢复全量 K 线');
ok(j(S.struct.bis) === j(S.full.struct.bis),
   '推到最后一根时，重算的结构与全量结构不一致');

/* ---------------- 5. 播放 ---------------- */

C.setFrame(k0);
await sleep(20);
C.playReplay();
await sleep(700);
const kPlayed = S.replay.k;
C.pauseReplay();
await sleep(150);
ok(kPlayed > k0, `播放 0.7s 后 k 没有前进（仍在 ${kPlayed}）`);
ok(S.replay.k === kPlayed, '暂停之后 k 还在动');
ok(Math.abs($('rpRange').value - String(S.replay.k)) < 1, '进度条没跟随');

/* ---------------- 6. 退出回放 ---------------- */

C.exitReplay();
await sleep(40);
ok(!S.replay.on, '退出后 replay.on 仍为 true');
ok(S.bars.length === N, `退出后 K 线应恢复 ${N} 根，实际 ${S.bars.length}`);
ok(S.chart.getDataList().length === N, '退出后图表没有恢复全量');
ok(!$('dock').classList.contains('on'), '退出后底部操作带没关掉');
ok(/笔/.test($('status').innerHTML) && !/回放中/.test($('status').innerHTML), '状态栏没恢复正常');

/* ---------------- 7. 区间套 ---------------- */

await C.enterNest();
await sleep(80);
ok(S.nest.on, '区间套没打开');
ok(S.nest.res && S.nest.res.ok, `区间套判定失败：${S.nest.res && S.nest.res.reason}`);
const bands = S.nest.bands;
ok(bands.length > 0, '没有解出任何上级别背驰段');
ok(/区间套/.test($('nestHead').innerHTML), '面板标题没渲染');
ok(/共振/.test($('nestHead').innerHTML), '面板没有共振统计');
const chips = $('nestList').querySelectorAll('.nchip');
ok(chips.length > 0, '没有渲染出可点击的区间条目');
ok(names().includes('chanNest'), '区间套竖带图层没有建出来');
const nestOv = overlays().find((o) => o.name === 'chanNest');
if (nestOv) {
  const shown = S.nest.onlyHot ? bands.filter((b) => b.nested).length : bands.length;
  ok(nestOv.points.length === shown * 2,
     `竖带锚点 ${nestOv.points.length} ≠ ${shown}×2`);
}

// 点第一条：应当把窗口收到那一段
const before = S.chart.getBarSpace().bar;
if (chips.length) {
  chips[0].__fire('click');
  await sleep(40);
  const after = S.chart.getBarSpace().bar;
  ok(after !== before, `点击区间条目后窗口没有变化（${before} → ${after}）`);
  // data-i 是「筛选后」列表里的下标（默认只显示共振的），不能直接拿去索引全量
  const shown = S.nest.onlyHot ? bands.filter((x) => x.nested) : bands;
  const b = shown[Number(chips[0].dataset.i)];
  const vr = S.chart.getVisibleRange();
  ok(b && vr.from <= b.l1 && vr.to >= b.l0,
     `定位后的可见区间 [${vr.from},${vr.to}] 没有覆盖目标 [${b ? b.l0 : '?'},${b ? b.l1 : '?'}]`);
}

/* ---------------- 8. 互斥：开回放必须关区间套 ---------------- */

C.enterReplay(120);
await sleep(40);
ok(!S.nest.on, '开回放时区间套没有自动关闭');
ok(!names().includes('chanNest'), '区间套图层残留在画布上');
C.exitReplay();
await sleep(30);

/* ---------------- 9. 月线没有上级别 ---------------- */

await C.load('600519.SH', 'month');
await sleep(80);
await C.enterNest();
await sleep(60);
ok(!S.nest.on, '月线上区间套应该打不开');
ok(/最大级别/.test($('status').innerHTML), '月线上没有给出「没有上级别」的说明');

/* ---------------- 10. 换股票必须退出回放 ---------------- */

await C.load('000001.SZ', 'day');
await sleep(80);
C.enterReplay(120);
await sleep(30);
ok(S.replay.on, '换股票后回放打不开');
await C.load('600519.SH', 'day');
await sleep(80);
ok(!S.replay.on, '换股票之后回放没有退出（下标会指到别的股票上）');
ok(S.bars.length === S.full.bars.length, '换股票后 K 线没有恢复全量');
ok(!$('replayToggle').classList.contains('on'), '静默退出后回放按钮还亮着');

/* ---------------- 11. 真实点击路径 ---------------- */
// 上面都是直接调 CHAN.xxx，绕过了按钮绑定。这里按用户实际路径走一遍：
// 开关没绑事件、绑错元素、handler 里读了空值，都只会在这段暴露。

ok(!S.replay.on, '进入点击测试前回放应已退出');
$('replayToggle').__fire('click');
await sleep(60);
ok(S.replay.on, '点「逐笔回放」没有进入回放');
ok($('replayToggle').classList.contains('on'), '点开之后按钮没亮');
const kc0 = S.replay.k;
$('rpNext').__fire('click');
await sleep(40);
ok(S.replay.k === kc0 + 1, `点「+1」没有前进（${kc0} → ${S.replay.k}）`);
$('rpPrev').__fire('click');
await sleep(40);
ok(S.replay.k === kc0, '点「−1」没有后退');

$('rpPlay').__fire('click');
await sleep(400);
ok(S.replay.playing, '点播放后没有进入播放态');
$('rpPlay').__fire('click');
await sleep(60);
ok(!S.replay.playing, '再点一次没有暂停');
const kPaused = S.replay.k;

// 进度条拖动
const range = $('rpRange');
range.value = String(Math.min(N, kPaused + 30));
range.__fire('input', { target: range });
await sleep(40);
ok(S.replay.k === Math.min(N, kPaused + 30), '拖进度条没有跳到对应帧');

$('rpExit').__fire('click');
await sleep(60);
ok(!S.replay.on, '点「退出」没有退出回放');
ok(!$('replayToggle').classList.contains('on'), '退出后按钮还亮着');

$('nestToggle').__fire('click');
await sleep(200);
ok(S.nest.on, '点「区间套」没有打开');
ok($('nestToggle').classList.contains('on'), '打开区间套后按钮没亮');
$('nestClose').__fire('click');
await sleep(60);
ok(!S.nest.on, '点关闭没有关掉区间套');
ok(!$('nestToggle').classList.contains('on'), '关闭后按钮还亮着');

/* ---------------- 12. 回放中的视线与缩放 ---------------- */
// 这段验的是「回放中还能不能自由看」：
//   拖动到历史 → 每推进一帧都要停在同一段，不能弹回最右边；
//   缩放级别 → 推进帧之后还要保留；
//   「回到最新」→ 真的回到末根。
// 重载会重置右侧偏移，所以这里是典型「不测就一定坏」的地方。

$('replayToggle').__fire('click');
await sleep(150);
ok(S.replay.on, '视线测试前没能进入回放');

// 先等过静默期，再模拟用户往历史里拖
await sleep(150);
S.chart.scrollByDistance(600);
await sleep(200);
const back0 = S.replay.view.back;
ok(back0 > 20, `往历史拖动后 back 只有 ${back0}，用户意图没被记下`);

for (let i = 0; i < 4; i++) {
  $('rpNext').__fire('click');
  await sleep(150);
}
await sleep(300);
let want = (S.replay.k - 1) - S.replay.view.back;
let got = S.chart.getVisibleRange().to;
ok(Math.abs(got - want) <= 6,
  `推进 4 帧后视线丢了：期望右端约 ${want}，实际 ${got}（差 ${got - want}）`);
ok(S.replay.view.back === back0,
  `推进过程中 back 被改写：${back0} -> ${S.replay.view.back}`);

// 缩放：重载会保留 barSpace，但不该被程序按回旧值
S.chart.setBarSpace(11);
await sleep(300);
$('rpNext').__fire('click');
await sleep(400);
const bar = S.chart.getBarSpace().bar;
ok(Math.abs(bar - 11) < 0.6, `缩放级别没有保留：设为 11，推进一帧后变成 ${bar.toFixed(2)}`);
want = (S.replay.k - 1) - S.replay.view.back;
got = S.chart.getVisibleRange().to;
ok(Math.abs(got - want) <= 8,
  `缩放后视线丢了：期望 ${want}，实际 ${got}`);

// 回到最新
$('rpFollow').__fire('click');
await sleep(250);
ok(S.replay.view.back === 0, `点「回到最新」后 back 应为 0，实际 ${S.replay.view.back}`);
const toEnd = S.chart.getVisibleRange().to;
ok(toEnd >= S.replay.k - 1, `点「回到最新」后右端 ${toEnd} 没到末根 ${S.replay.k - 1}`);

// 跟随状态下推进，视图应一直贴右
$('rpNext').__fire('click');
await sleep(300);
ok(S.chart.getVisibleRange().to >= S.replay.k - 1 - 2,
  '跟随状态下推进一帧，视图没有跟到末根');

$('rpExit').__fire('click');
await sleep(120);

/* ---------------- 汇总 ---------------- */

const fatal = $('fatal').textContent;
ok(!fatal, `运行期报错：${fatal.slice(0, 400)}`);

console.log(`K 线 ${N} 根 · 回放帧 ${S.replay.k} · 区间套 ${bands.length} 段 · overlay ${overlays().length} 个`);
if (bad.length) {
  console.log(`\n✗ ${bad.length} 处问题：`);
  for (const b of bad) console.log('  ' + b);
  process.exit(1);
}
console.log('✓ 页面冒烟通过：截断重算、无前视锚点、播放/暂停/单步、退出还原、区间套联动与定位');
