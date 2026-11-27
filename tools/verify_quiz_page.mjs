/**
 * 题库页面冒烟测试（node tools/verify_quiz_page.mjs）
 *
 * 目的：在没有浏览器的环境里，把 web/js/quiz.js 真的跑一遍。
 * 静态检查抓不到的错——比如「高亮层被图层过滤掉」「题号查不到时静默回退到第一题」
 * 「submit 之后面板不刷新」——只有执行一次才暴露得出来。
 *
 * 做法：给 quiz.js 铺一层最小 DOM 桩 + 假 klinecharts，fetch 指向本地文件，
 * 让真实解码链路（gzip / CHANBAR2 / DecompressionStream）照常跑。
 * 断言只看可观察结果：渲染出的题面、选项、overlay 调用、交卷后的判分。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 同一个文件跑两种模式：默认验内置题库，--live 验实时出题（另起进程，
// 因为 quiz.js 是模块，两种模式的全局状态不能共存在一次 import 里）。
const LIVE = process.argv.includes('--live');

/* ---------------- 最小 DOM ---------------- */

class El {
  constructor(id) {
    this.id = id;
    this.textContent = '';
    this._html = '';
    this.dataset = {};
    this.disabled = false;
    this.classList = { add() {}, remove() {}, contains: () => false, toggle() {} };
    this.handlers = {};
  }
  set innerHTML(v) { this._html = v; }
  get innerHTML() { return this._html; }
  addEventListener(t, fn) { this.handlers[t] = fn; }
  scrollIntoView() {}
  get clientWidth() { return 900; }
  click() { this.handlers.click && this.handlers.click({ target: this }); }
}

const els = new Map();
const el = (id) => {
  if (!els.has(id)) els.set(id, new El(id));
  return els.get(id);
};

globalThis.document = {
  getElementById: (id) => el(id),
  querySelector: () => el('__wrap'),
};
// 实时模式给固定种子：题目随机，断言才好复现
globalThis.location = { search: LIVE ? '?mode=live&seed=20261109' : '' };
globalThis.localStorage = {
  _m: new Map(),
  getItem(k) { return this._m.has(k) ? this._m.get(k) : null; },
  setItem(k, v) { this._m.set(k, String(v)); },
};


/* ---------------- 假图表 ---------------- */

const calls = { overlay: [], removed: 0, symbol: 0, period: 0, barSpace: 0 };

const chart = {
  setDataLoader(d) { chart._loader = d; },
  setSymbol() { calls.symbol += 1; },
  setPeriod() {
    calls.period += 1;
    // 图表真实行为：setPeriod 之后同步回调 getBars
    let out = [];
    chart._loader.getBars({ callback: (bars) => { out = bars; } });
    chart._bars = out;
  },
  setBarSpace(v) { calls.barSpace = v; },
  createOverlay(o) { calls.overlay.push(o); return `ov${calls.overlay.length}`; },
  removeOverlay() { calls.removed += 1; },
  resize() {},
};

globalThis.window = {
  klinecharts: {
    init: () => chart,
    registerFigure() {},
    registerOverlay() {},
  },
  addEventListener() {},
  CHAN_DATA_BASE: '/data/out',
};

globalThis.fetch = async (url) => {
  const p = path.join(ROOT, decodeURIComponent(new URL(url, 'http://x').pathname));
  if (!fs.existsSync(p)) return new Response('', { status: 404 });
  return new Response(fs.readFileSync(p), { status: 200 });
};

/* ---------------- 跑起来 ---------------- */

const bad = [];
const ok = (cond, msg) => { if (!cond) bad.push(msg); };

// 预置题序：把一道带高亮的题排在最前，首屏即可验证高亮层有没有被图层过滤掉
// （实时模式没有题序，这一段跳过）
if (!LIVE) {
  const idxAll = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/out/quiz/index.json'), 'utf8'));
  let bandSeq = null;
  for (const it of idxAll.items) {
    const q = JSON.parse(fs.readFileSync(path.join(ROOT, `data/out/quiz/q/${it.id}.json`), 'utf8'));
    if (q.band && q.band[1] > q.band[0]) { bandSeq = it.seq; break; }
  }
  const order = idxAll.items.map((x) => x.seq).filter((s2) => s2 !== bandSeq);
  order.unshift(bandSeq);
  localStorage.setItem('chan.quiz.v1', JSON.stringify({
    order, pos: 0, stats: { done: 0, right: 0 }, answers: {},
  }));
}

await import(pathToFileURL(path.join(ROOT, 'web/js/quiz.js')).href);

// boot() 是异步的，等它把首题渲染出来（最多 15 秒）
const deadline = Date.now() + 15000;
while (Date.now() < deadline && !el('qstem').textContent) {
  await new Promise((r) => setTimeout(r, 50));
}

const fatalEl = el('fatal');
ok(!fatalEl._html && !/运行错误/.test(fatalEl.textContent),
  `页面报错：${fatalEl.textContent.slice(0, 300)}`);

ok(!!el('qstem').textContent, '题面没有渲染出来');
ok(!!el('qopts')._html, '选项没有渲染出来');
ok(/class="opt/.test(el('qopts')._html), '选项元素缺少 .opt 类');
ok(calls.overlay.length > 0, '没有创建任何 overlay');
ok(calls.barSpace > 0, '没有设置 barSpace');

// 高亮层必须绕开图层过滤：首题是 band 题，chanBand 一定得画出来
if (!LIVE) {
  ok(calls.overlay.some((o) => o.name === 'chanBand'),
    '高亮区间层没有创建（被图层过滤掉了）');
} else {
  // 实时模式的关键是「现场算出来的结构必须真的画在图上」。
  // 不断言笔层：分型题/笔题按教学设计不显示笔（q.show.bi=false），
  // 考的就是「还没画结构时你自己看得出吗」。断言有 overlay 即可，
  // 交卷后按 reveal 补画由后面的 overlay 增长断言覆盖。
  ok(calls.overlay.length > 0, '实时题没有创建任何 overlay');
  ok(/现场生成的题/.test(el('qsrc').textContent), '题源没有标出「现场生成的题」');
  ok(el('total').textContent === '∞', `实时模式总数应显示 ∞，实际 ${el('total').textContent}`);
}

// 交卷：从渲染出的选项里挑第一个，点它再提交
const optsHtml = el('qopts')._html;
const nOpt = (optsHtml.match(/class="opt/g) || []).length;
ok(nOpt >= 3, `选项数量异常：${nOpt}`);

const optHandler = el('qopts').handlers.click;
ok(typeof optHandler === 'function', '选项区没绑定点击事件');

const fakeOpt = { dataset: { i: '0' }, disabled: false };
optHandler({ target: { closest: () => fakeOpt } });
ok(/picked/.test(el('qopts')._html), '选中后没有 .picked 高亮');

const before = calls.overlay.length;
const actHandler = el('qactions').handlers.click;
ok(typeof actHandler === 'function', '操作区没绑定点击事件');
actHandler({ target: { id: 'submit' } });

ok(/verdict/.test(el('qactions')._html), '交卷后没有显示判分');
ok(el('qexp')._html.length > 40, '交卷后没有渲染解析');
ok(calls.overlay.length > before, '交卷后没有按 reveal 补画结构');
ok(String(el('done').textContent) === '1', `已答数没有累加：${el('done').textContent}`);
ok(el('rate').textContent === '100%' || el('rate').textContent === '0%',
  `正确率异常：${el('rate').textContent}`);

// 答题记录必须落盘，否则刷新就丢（实时题只存累计成绩，不存 qid→选项：
// live-1 下次就是另一道题，存下来的答案没有任何意义）
if (LIVE) {
  const raw = localStorage.getItem('chan.quiz.live.v1');
  ok(raw && JSON.parse(raw).stats.done === 1, '实时模式的成绩没有落盘');
  ok(!localStorage.getItem('chan.quiz.v1'), '实时模式不该写内置题库的进度键');
} else {
  ok(localStorage.getItem('chan.quiz.v1'), '进度没有写入 localStorage');
}

const waitFor = async (cond, ms = 8000) => {
  const dl = Date.now() + ms;
  while (Date.now() < dl && !cond()) await new Promise((r) => setTimeout(r, 30));
  return cond();
};

// 实时模式再多验两件事：能连续出新题、「换一题」真的重算（不是重画同一份结构）
if (LIVE) {
  actHandler({ target: { id: 'nextq' } });
  const gotNext = await waitFor(() => /id="submit"/.test(el('qactions')._html));
  ok(gotNext, '「再来一题」没有进入可作答状态');
  ok(el('qstem').textContent.length > 6, '第二题的题面是空的');

  const ovBefore = calls.overlay.length;
  actHandler({ target: { id: 'regen' } });
  const regen = await waitFor(() => calls.overlay.length > ovBefore);
  ok(regen, '「换一题」没有重新生成结构');
  ok(/id="submit"/.test(el('qactions')._html), '「换一题」之后没有回到未作答状态');
}

console.log(`${LIVE ? '实时题' : '首题'}：${el('qstem').textContent.slice(0, 40)}…`);
console.log(`选项 ${nOpt} 个 · overlay ${calls.overlay.length} 次 · barSpace ${calls.barSpace.toFixed(2)}`);

if (bad.length) {
  console.log(`\n✗ ${bad.length} 处问题：`);
  for (const b of bad) console.log('  ' + b);
  process.exit(1);
}
console.log(LIVE
  ? '✓ 实时模式冒烟通过：现场出题、判分、解析、成绩落盘、换题重算'
  : '✓ 页面冒烟通过：渲染、选中、交卷、解析、持久化、结构补画');

// 页内切换：从内置题库点「实时出题」，必须现场出一道新题（而不是拿题库里那道重画）
if (!LIVE) {
  const h = el('mode-live').handlers.click;
  ok(typeof h === 'function', '模式切换按钮没绑定事件');
  if (h) {
    h();
    const switched = await waitFor(() => /现场生成的题/.test(el('qsrc').textContent), 20000);
    ok(switched, '切到实时出题后没有生成题目');
    ok(el('total').textContent === '∞', `切到实时出题后总数应为 ∞，实际 ${el('total').textContent}`);
    ok(!/运行错误/.test(el('fatal').textContent), `切换时报错：${el('fatal').textContent.slice(0, 200)}`);
  }
}

// 默认模式跑完再起一个子进程验实时模式，一条命令覆盖两条链路
if (!LIVE) {
  const { spawnSync } = await import('node:child_process');
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--live'],
    { stdio: 'inherit' });
  if (r.status !== 0) {
    console.log('\n✗ 实时模式冒烟未通过');
    process.exit(1);
  }
}
