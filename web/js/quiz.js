/**
 * 题库页（内置题库 / 实时出题两种模式）。
 *
 * 与主页面（app.js）的关键区别：这里**不读 data/out/chan 的结构文件**。
 * 每道题自带一份结构快照，页面只画这份快照：
 *   内置题 —— 快照由 build_quiz.py 在离线阶段对截断序列重算；
 *   实时题 —— 快照由 web/js/live.js 在浏览器里现场算（引擎 web/js/chan.js）。
 * 两条路的判据是同一套（verify_chan_js.mjs 保证引擎逐字段一致，
 * verify_live.mjs + verify_quiz.py 保证现场出的题自洽），所以可以混着做。
 *
 * 为什么不能拿全量结构去回答截断图的问题：随机截断点上笔 44.6% /
 * 线段 48.5% / 笔中枢 61.2% 与图上画的不是同一套结构（docs/06 §1）。
 *
 * 答题前只画题目允许看到的结构（q.show），交卷后按 q.reveal 补全 ——
 * 这样「先自己想，再看结构对不对」的教学顺序是被界面强制执行的，
 * 而不是靠用户自觉。
 */

import { loadBars } from './decode.js';
import { registerChanOverlays, makeSpecs, makeHighlightSpecs } from './overlays.js';
import { createLiveSource } from './live.js';

const KC = window.klinecharts;
const QS = new URLSearchParams(location.search);
const DATA_BASE = ((QS.get('data') || window.CHAN_DATA_BASE || '/data/out')).replace(/\/+$/, '');
const $ = (id) => document.getElementById(id);

const PERIOD_CN = { day: '日线', week: '周线', month: '月线' };
const STORE_KEY = 'chan.quiz.v1';
const LIVE_KEY = 'chan.quiz.live.v1';
const MODE_KEY = 'chan.quiz.mode';

const S = {
  mode: 'bank',       // bank = 内置题库；live = 实时出题
  items: [],
  order: [],          // 题库序号数组，首次访问时打乱并持久化
  pos: 0,
  // 两种模式各自记位置：切过去再切回来应该回到原来那道题，而不是第一题
  posByMode: { bank: 0, live: 0 },
  q: null,
  bars: [],
  chart: null,
  overlayIds: [],
  answered: false,
  chosen: -1,
  stats: { done: 0, right: 0 },
  statsByMode: { bank: { done: 0, right: 0 }, live: { done: 0, right: 0 } },
  answers: {},        // qid -> 选中项（实时题只在本次会话内有效）
  barCache: new Map(),
  bySeq: new Map(),
  seq: 0,
  live: null,
  history: [],        // 实时模式已生成的题目，翻页时不重新出题
};

/* ---------------- 错误可见化 ---------------- */

function fatal(msg) {
  const el = $('fatal');
  el.textContent = '运行错误：\n' + msg;
  el.classList.add('on');
}
window.addEventListener('error', (e) => fatal(e.message + '\n' + (e.filename || '')));
window.addEventListener('unhandledrejection', (e) =>
  fatal(String((e.reason && e.reason.stack) || e.reason)));

/* ---------------- 进度持久化 ---------------- */

function save() {
  try {
    localStorage.setItem(MODE_KEY, S.mode);
    if (S.mode === 'live') {
      // 实时题每题都是新生成的，存 qid -> 选项没有意义（live-1 下次是另一道题）。
      // 只留累计成绩，答完就能看到自己这一轮的命中率。
      localStorage.setItem(LIVE_KEY, JSON.stringify({ stats: S.stats }));
      return;
    }
    localStorage.setItem(STORE_KEY, JSON.stringify({
      order: S.order, pos: S.pos, stats: S.stats, answers: S.answers,
    }));
  } catch { /* 隐私模式下 localStorage 不可写，忽略即可，不影响答题 */ }
}

function restoreBank() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return false;
    const d = JSON.parse(raw);
    if (!Array.isArray(d.order) || d.order.length !== S.items.length) return false;
    S.order = d.order;
    S.pos = Math.min(Math.max(d.pos | 0, 0), S.order.length - 1);
    S.statsByMode.bank = d.stats || { done: 0, right: 0 };
    S.answers = d.answers || {};
    return true;
  } catch {
    return false;
  }
}

function restoreLive() {
  try {
    const raw = localStorage.getItem(LIVE_KEY);
    if (!raw) return;
    const d = JSON.parse(raw);
    if (d.stats) S.statsByMode.live = { done: d.stats.done | 0, right: d.stats.right | 0 };
  } catch { /* 同上 */ }
}

/** 打乱题序：按类型穿插，避免连续 10 题都是走势类型。 */
function buildOrder() {
  const byType = new Map();
  for (const it of S.items) {
    if (!byType.has(it.type)) byType.set(it.type, []);
    byType.get(it.type).push(it.seq);
  }
  const buckets = [...byType.values()].map((v) => v.slice());
  for (const b of buckets) {
    for (let i = b.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [b[i], b[j]] = [b[j], b[i]];
    }
  }
  const out = [];
  while (buckets.some((b) => b.length)) {
    for (const b of buckets) if (b.length) out.push(b.pop());
  }
  return out;
}

/* ---------------- 图表 ---------------- */

function initChart() {
  const chart = KC.init('chart', {
    locale: 'zh-CN',
    timezone: 'Etc/UTC',
    styles: {
      grid: { horizontal: { color: '#f0eee7' }, vertical: { color: '#f5f3ec' } },
      candle: {
        bar: {
          upColor: '#c8443c', downColor: '#1f8a54', noChangeColor: '#8a8a80',
          upBorderColor: '#c8443c', downBorderColor: '#1f8a54',
          upWickColor: '#c8443c', downWickColor: '#1f8a54',
        },
        priceMark: { last: { text: { size: 11 } } },
        tooltip: { text: { size: 11, color: '#6b6a62' } },
      },
      xAxis: { axisLine: { color: '#dcdad1' }, tickLine: { color: '#dcdad1' }, tickText: { color: '#9b9a90', size: 11 } },
      yAxis: { axisLine: { color: '#dcdad1' }, tickLine: { color: '#dcdad1' }, tickText: { color: '#9b9a90', size: 11 } },
      separator: { color: '#eae8e0' },
      crosshair: {
        horizontal: { line: { color: '#1a5fa8' }, text: { backgroundColor: '#1a5fa8' } },
        vertical: { line: { color: '#1a5fa8' }, text: { backgroundColor: '#1a5fa8' } },
      },
    },
  });
  if (!chart) throw new Error('图表初始化失败');

  chart.setDataLoader({
    getBars({ callback }) {
      callback(S.bars, { forward: false, backward: false });
    },
  });
  return chart;
}

/** 把整段窗口铺满可视宽度。题目给的是固定 120–300 根的片段，不需要滚动。 */
function fitWidth() {
  const w = $('chart').clientWidth || 900;
  const n = S.bars.length || 1;
  S.chart.setBarSpace(Math.max(1.1, (w - 62) / (n + 2)));
}

function clearOverlays() {
  for (const id of S.overlayIds) S.chart.removeOverlay({ id });
  S.overlayIds = [];
}

function paint(showSet) {
  clearOverlays();
  const st = S.q && S.q.struct;
  if (!st) return;

  // 结构层按 show / reveal 过滤
  for (const s of makeSpecs(st, S.bars)) {
    if (s.key && showSet && !showSet[s.key]) continue;
    const id = S.chart.createOverlay({
      name: s.name, points: s.points, extendData: s.extendData,
      lock: true, zLevel: s.zLevel,
    });
    if (id) S.overlayIds.push(id);
  }

  // 高亮层不参与图层过滤：它标识的是「题目问的是哪一段」，任何情况下都得在，
  // 否则题目就失去了指向（早期版本把它和结构层一起过滤，结果高亮永远不显示）
  const hl = makeHighlightSpecs(
    { band: S.q.band, mark: S.q.mark, text: S.q.mark != null ? '？' : '' },
    S.bars,
  );
  for (const s of hl) {
    const id = S.chart.createOverlay({
      name: s.name, points: s.points, extendData: s.extendData,
      lock: true, zLevel: s.zLevel,
    });
    if (id) S.overlayIds.push(id);
  }
}

/* ---------------- 数据 ---------------- */

async function getBars(code, period) {
  const key = `${code}|${period}`;
  if (!S.barCache.has(key)) {
    const url = `${DATA_BASE}/kline/${period}/${code}.cb.gz`;
    S.barCache.set(key, loadBars(url));
    // 实时模式会连续换股票，缓存不封顶的话答一百题能吃掉几十 MB。
    // 只留最近十几只：连答几十题基本都命中，历史题翻回去再取一次也就几十毫秒。
    if (S.barCache.size > 14) S.barCache.delete(S.barCache.keys().next().value);
  }
  return S.barCache.get(key);
}

/* ---------------- 题卡 ---------------- */

const esc = (s) => String(s).replace(/[&<>"]/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function renderPanel() {
  const q = S.q;
  $('qtype').textContent = q.typeCn;
  const src = `${q.name} ${q.code} · ${PERIOD_CN[q.period] || q.period}`
    + ` · 图上 ${q.w1 - q.w0 + 1} 根`;
  $('qsrc').textContent = q.live ? `${src} · 现场生成的题` : src;
  $('qstem').textContent = q.stem;

  const answered = S.answered;
  const picked = answered ? S.chosen : S.answers[q.id];

  $('qopts').innerHTML = q.options.map((text, i) => {
    const cls = ['opt'];
    if (answered) {
      if (i === q.answer) cls.push('right');
      else if (i === S.chosen) cls.push('wrong');
      else cls.push('muted');
    } else if (picked === i) cls.push('picked');
    return `<button class="${cls.join(' ')}" data-i="${i}" ${answered ? 'disabled' : ''}>
      <span class="letter">${'ABCD'[i]}</span><span class="txt">${esc(text)}</span>
    </button>`;
  }).join('');

  const acts = [];
  if (!answered) {
    acts.push(`<button class="btn" id="submit" ${picked == null ? 'disabled' : ''}>提交答案</button>`);
    acts.push(`<button class="btn ghost" id="skip">跳过</button>`);
    if (q.live) acts.push(`<button class="btn ghost" id="regen" title="换一只股票、换一个窗口重新生成">换一题</button>`);
  } else {
    const ok = S.chosen === q.answer;
    acts.push(`<span class="verdict ${ok ? 'ok' : 'no'}">${ok ? '✓ 正确' : '✗ 答错'}</span>`);
    acts.push(`<button class="btn" id="nextq">${q.live ? '再来一题' : '下一题'}</button>`);
  }
  $('qactions').innerHTML = acts.join('');
  $('qexp').innerHTML = answered ? renderExplain(q) : '';
  $('pos').textContent = S.pos + 1;
  S.posByMode[S.mode] = S.pos;
}

function renderExplain(q) {
  const L = q.explain || [];
  const out = [];
  for (const l of L) {
    if (l.t === 'h') out.push(`<h4>${l.v}</h4>`);
    else if (l.t === 'p') out.push(`<p>${l.v}</p>`);
    else if (l.t === 'kv') out.push(`<div class="kv"><span class="k">${esc(l.k || '')}</span><span class="v">${l.v}</span></div>`);
    else if (l.t === 'note') out.push(`<div class="note">${l.v}</div>`);
  }
  return out.join('');
}

function updateScore() {
  const { done, right } = S.stats;
  $('done').textContent = done;
  $('rate').textContent = done ? `${Math.round((right / done) * 100)}%` : '—';
}

function markMode() {
  $('mode-bank').classList.toggle('on', S.mode === 'bank');
  $('mode-live').classList.toggle('on', S.mode === 'live');
  if (document.body && document.body.dataset) document.body.dataset.mode = S.mode;
}

/* ---------------- 载入一题 ---------------- */

/** 把一道题（不论来自题库还是现场生成）铺到图表与题卡上。 */
function mount(q, allBars) {
  S.q = q;
  S.bars = allBars.slice(q.w0, q.w1 + 1);
  S.answered = Object.prototype.hasOwnProperty.call(S.answers, q.id);
  S.chosen = S.answered ? S.answers[q.id] : -1;

  S.chart.setSymbol({ ticker: `${q.code}-${q.id}`, pricePrecision: 2, volumePrecision: 0 });
  S.chart.setPeriod({ type: q.period, span: 1 });
  fitWidth();
  // 已答过的题直接按 reveal 展开：回来复习时不该再看一遍残缺的图
  paint(S.answered ? q.reveal : q.show);
  renderPanel();
  updateScore();
  save();
}

async function show(pos) {
  const my = ++S.seq;
  const mask = $('mask');
  mask.textContent = S.mode === 'live' ? '正在出题…' : '加载中…';
  mask.classList.add('on');

  try {
    if (S.mode === 'live') {
      S.pos = Math.max(0, pos);
      let q = S.history[S.pos];
      if (!q) {
        q = await S.live.next();
        if (my !== S.seq) return;
        S.history[S.pos] = q;
      }
      const all = await getBars(q.code, q.period);
      if (my !== S.seq) return;
      mount(q, all.bars);
      return;
    }

    S.pos = Math.max(0, Math.min(pos, S.order.length - 1));
    const seq = S.order[S.pos];
    const meta = S.bySeq.get(seq);
    if (!meta) throw new Error(`题序 ${seq} 不在题库索引里`);
    const q = await fetch(`${DATA_BASE}/quiz/q/${meta.id}.json`, { cache: 'no-cache' })
      .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); });
    if (my !== S.seq) return;

    const all = await getBars(q.code, q.period);
    if (my !== S.seq) return;

    mount(q, all.bars);
  } catch (e) {
    if (my === S.seq) {
      const what = S.mode === 'live' ? '出题' : '题目加载';
      fatal(`${what}失败：${e.message}`);
    }
  } finally {
    if (my === S.seq) mask.classList.remove('on');
  }
}

/* ---------------- 作答 ---------------- */

function choose(i) {
  if (S.answered || !S.q) return;
  S.answers[S.q.id] = i;
  renderPanel();
}

function submit() {
  if (S.answered || !S.q) return;
  const i = S.answers[S.q.id];
  if (i == null) return;
  S.answered = true;
  S.chosen = i;
  S.stats.done += 1;
  if (i === S.q.answer) S.stats.right += 1;
  paint(S.q.reveal);
  renderPanel();
  updateScore();
  save();
  $('qexp').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

/* ---------------- 模式 ---------------- */

async function enterBank() {
  const idx = await fetch(`${DATA_BASE}/quiz/index.json`, { cache: 'no-cache' })
    .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); });
  S.items = idx.items;
  S.bySeq = new Map(S.items.map((x) => [x.seq, x]));
  $('total').textContent = S.items.length;
  if (!restoreBank()) S.order = buildOrder();
  S.stats = S.statsByMode.bank;
  await show(S.pos);
}

async function enterLive() {
  if (!S.live) {
    S.live = createLiveSource({
      dataBase: DATA_BASE,
      seed: Number(QS.get('seed')) || 0,
    });
  }
  restoreLive();
  await S.live.init();
  $('total').textContent = '∞';
  S.history = [];
  S.answers = {};
  S.stats = S.statsByMode.live;
  await show(0);
}

async function setMode(m) {
  if (m === S.mode) return;
  S.posByMode[S.mode] = S.pos;
  S.mode = m;
  S.pos = S.posByMode[m] || 0;
  S.answered = false;
  S.chosen = -1;
  markMode();
  try {
    if (m === 'live') await enterLive();
    else await enterBank();
  } catch (e) {
    fatal(`切换到${m === 'live' ? '实时出题' : '内置题库'}失败：${e.message}`);
  }
}

/* ---------------- 事件 ---------------- */

function bind() {
  $('qopts').addEventListener('click', (e) => {
    const b = e.target.closest('.opt');
    if (!b || b.disabled) return;
    choose(Number(b.dataset.i));
  });

  $('qactions').addEventListener('click', (e) => {
    const id = e.target.id;
    if (id === 'submit') submit();
    else if (id === 'nextq') show(S.pos + 1);
    else if (id === 'skip') show(S.pos + 1);
    else if (id === 'regen') {
      // 换一题：把当前这道丢掉，同位置重新生成
      if (S.mode === 'live') {
        S.history.length = Math.max(S.history.length - 1, 0);
        show(S.pos);
      }
    }
  });

  $('mode-bank').addEventListener('click', () => setMode('bank'));
  $('mode-live').addEventListener('click', () => setMode('live'));

  $('prev').addEventListener('click', () => { if (S.pos > 0) show(S.pos - 1); });
  $('next').addEventListener('click', () => show(S.pos + 1));

  // 键盘：1–4 选项、Enter 提交/下一题、←/→ 翻页
  window.addEventListener('keydown', (e) => {
    if (e.key >= '1' && e.key <= '4') {
      const i = Number(e.key) - 1;
      if (S.q && i < S.q.options.length) choose(i);
    } else if (e.key === 'Enter') {
      if (S.answered) show(S.pos + 1); else submit();
    } else if (e.key === 'ArrowRight') show(S.pos + 1);
    else if (e.key === 'ArrowLeft' && S.pos > 0) show(S.pos - 1);
  });

  window.addEventListener('resize', () => {
    if (!S.chart) return;
    S.chart.resize();
    fitWidth();
  });
}

/* ---------------- 启动 ---------------- */

async function boot() {
  registerChanOverlays(KC);
  S.chart = initChart();

  const savedMode = QS.get('mode') || localStorage.getItem(MODE_KEY) || 'bank';
  S.mode = savedMode === 'live' ? 'live' : 'bank';
  markMode();

  if (S.mode === 'bank') {
    const idx = await fetch(`${DATA_BASE}/quiz/index.json`, { cache: 'no-cache' })
      .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); });
    S.items = idx.items;
    S.bySeq = new Map(S.items.map((x) => [x.seq, x]));
    $('total').textContent = S.items.length;
    if (!restoreBank()) S.order = buildOrder();
    S.stats = S.statsByMode.bank;
    // 深链：?n=12 直接跳到第 12 题，便于把某道题发给别人看
    const start = parseInt(QS.get('n') || '', 10);
    if (start > 0) S.pos = Math.min(start - 1, S.order.length - 1);
  } else {
    S.live = createLiveSource({ dataBase: DATA_BASE, seed: Number(QS.get('seed')) || 0 });
    restoreLive();
    await S.live.init();
    S.stats = S.statsByMode.live;
    $('total').textContent = '∞';
  }

  bind();
  await show(S.pos);
}

boot().catch((e) => fatal(String((e && e.stack) || e)));
