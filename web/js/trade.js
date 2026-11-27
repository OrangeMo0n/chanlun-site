/**
 * 操盘演练（trade.html）。
 *
 * 与终极目标对齐的练习：随机一段叠加缠论结构的走势 -> 后续 150 根逐根揭开
 * -> 用户任意位置买卖 -> 走完给盈亏 + 逐笔评判是否合理利用了缠论指标。
 *
 * 关键约束（与回放同源，见 replay.js 头注释）：
 *   结构必须**在截断序列上重算**（frameAt），图上永远没有前视数据 ——
 *   未确认的末笔/末中枢照画但标虚线，派生买卖点压暗。
 *   用户操作的评判用的就是当帧结构，事后不会改判。
 */

import { loadBars } from './decode.js';
import { computeStruct } from './chan.js';
import { frameAt } from './replay.js';
import { registerChanOverlays, makeSpecs } from './overlays.js';
import { registerMacd, setMacdBars, showMacd, hideMacd, isMacdOn } from './macd.js';
import { gradeBuy, gradeSell, pnlOf, baselineOf, summarize, missedStops, invalidationOf } from './trade_core.js';

const KC = window.klinecharts;
const $ = (id) => document.getElementById(id);

const DATA_BASE = (window.CHAN_DATA_BASE || '/data/out').replace(/\/+$/, '');
const PREFIX = 320;    // 起手至少看到的根数（结构要够成熟）
const HORIZON = 150;   // 隐藏窗口根数
const MIN_TOTAL = PREFIX + HORIZON + 40;
const TAG_CLS = { 1: 'good', 0: 'neutral', '-1': 'bad' };
const pct = (x) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(2)}%`;
const price2 = (v) => v.toFixed(2);

const S = {
  bars: null, dsp: 1, start: 0, end: 0,
  k: 0, st: null,
  actions: [], verdicts: [], pos: 0, cost: 0, mult: 1, stopInfo: null,
  playing: false, speed: 4, finished: false,
  acc: 0, last: 0, raf: 0,
  chart: null, overlayIds: [],
  // 图层开关（与左上角 chip 条同步）。fx 默认关：分型很密，练习时容易糊住笔
  show: { bi: true, seg: true, zs: true, fx: false, bs: true, vol: true, macd: true },
  // 用户视线：back = 最新根到可见右缘的根数（>0 = 用户在看历史）
  view: { back: 0, progUntil: 0, fixTimer: 0 },
  scenario: null,
};

function fatal(msg) {
  const el = $('fatal');
  el.textContent = '运行错误：\n' + msg;
  el.classList.add('on');
}
window.addEventListener('error', (e) => fatal(e.message + '\n' + (e.filename || '')));
window.addEventListener('unhandledrejection', (e) => fatal(String(e.reason && e.reason.stack || e.reason)));

/* ---------------- 场景 ---------------- */

async function loadSymbols() {
  const res = await fetch(`${DATA_BASE}/meta/symbols.json`, { cache: 'force-cache' });
  if (!res.ok) throw new Error(`股票列表加载失败：HTTP ${res.status}`);
  return res.json();
}

async function pickScenario(symbols) {
  const pool = symbols.filter((s) => s.bars >= MIN_TOTAL);
  if (!pool.length) throw new Error('没有满足长度的标的');
  for (let t = 0; t < 40; t++) {
    const sym = pool[Math.floor(Math.random() * pool.length)];
    let bars, dsp;
    try {
      const r = await loadBars(`${DATA_BASE}/kline/day/${sym.code}.cb.gz`);
      bars = r.bars; dsp = r.header.displayScale || 1;
    } catch { continue; }
    if (bars.length < MIN_TOTAL) continue;
    const start = PREFIX + Math.floor(Math.random() * (bars.length - MIN_TOTAL));
    // 起手结构成熟度：≥2 个笔中枢、至少 1 个信号
    const stPre = computeStruct(bars.slice(0, start), dsp);
    if ((stPre.view.zhongshus || []).length < 2) continue;
    if ((stPre.view.points || []).length < 1) continue;
    // 隐藏窗口里要有信号可对照，且不是一潭死水（振幅 <3% 练不出东西）
    const end = start + HORIZON;
    const stFull = computeStruct(bars.slice(0, end + 1), dsp);
    const inWin = (stFull.view.points || []).filter((p) => p[0] > start && p[0] <= end);
    if (inWin.length < 1) continue;
    let hi = -Infinity, lo = Infinity;
    for (let i = start; i < end; i++) {
      hi = Math.max(hi, bars[i].high); lo = Math.min(lo, bars[i].low);
    }
    if ((hi - lo) / bars[start].close < 0.03) continue;
    return { code: sym.code, name: sym.name, bars, dsp, start, end, stFull, inWin };
  }
  throw new Error('连续 40 次未选出合适场景（数据太浅或走势太平）');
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
  // 副图指标必须在建图之前注册：v10 的 createIndicator 只认已注册的名字
  // （同 app.js）。MACD 与背驰判定同口径（chan.js 的 EMA 种子），不用库内置的。
  registerMacd(KC);
  // v10 是「回调拉取」模型：没有 applyNewData，只有 setSymbol 才会触发
  // getBars 重载数据（见 app.js 头注释）。getBars 读当前帧的切片即可。
  chart.setDataLoader({
    getBars({ callback }) {
      // MACD 与 K 线同一次灌入，保证副图和主图永远同源（同 app.js）
      const slice = S.bars.slice(0, S.k);
      setMacdBars(slice);
      callback(slice, { forward: false, backward: false });
    },
  });
  return chart;
}

/* ---------------- 副图（成交量 / MACD） ---------------- */

function hasVol() {
  return (S.chart.getIndicators({ paneId: 'pane_vol' }) || []).some((x) => x.name === 'VOL');
}

function showVol() {
  if (!hasVol()) S.chart.createIndicator({ name: 'VOL', paneId: 'pane_vol' }, false);
  // 面板高度只能建完再设（createIndicator 第二参是 isStack 不是选项）
  S.chart.setPaneOptions({ id: 'pane_vol', height: 72, minHeight: 50 });
}

function hideVol() {
  if (hasVol()) S.chart.removeIndicator({ paneId: 'pane_vol' });
}

function clearOverlays() {
  for (const id of S.overlayIds) S.chart.removeOverlay({ id });
  S.overlayIds = [];
}

function paint() {
  clearOverlays();
  const st = frameAt(S.bars, S.dsp, S.k, S.scenario);
  if (!st) return;
  st.actions = S.actions; // 让 makeSpecs 顺带画出用户成交标记
  if (S.refOps && S.refOps.length) st.refOps = S.refOps; // 结算后的基准操作点（金色三角）
  S.st = st;
  // 可开关的结构层：zsseg（段中枢）归到「中枢」chip 下。
  // 'trade'（用户成交标记）等其余层不受控。
  const LAYER = { bi: 1, seg: 1, zs: 1, zsseg: 1, fx: 1, bs: 1 };
  for (const s of makeSpecs(st, S.bars)) {
    if (s.key && LAYER[s.key] && !S.show[s.key === 'zsseg' ? 'zs' : s.key]) continue;
    const id = S.chart.createOverlay({
      name: s.name, points: s.points, extendData: s.extendData,
      lock: true, zLevel: s.zLevel,
    });
    if (id) S.overlayIds.push(id);
  }
}

/* ---------------- 视线管理（移植 app.js 回放方案） ----------------
 *
 * 播放中每帧 setSymbol 重载会把视图拉回末根 —— 用户拖到历史位置就被打断。
 * 方案：用户拖动/缩放时记下「末根到可见右缘的根数 back」；back=0 视为跟最新，
 * 重载后自然贴住末根；back>0 视为在看历史，每帧渲染落地后纠回到
 * 「(最新根下标) - back」，让历史视线跟着最新根一起推进（相对位置不变）。
 *
 * 用户意图只从 onScroll / onZoom 读：重载只触发 onVisibleRangeChange，
 * 拖动会额外触发 onScroll —— 这是区分「库自己重置」与「用户拖走」的依据。
 * 程序自己 scrollToDataIndex 会同步触发回调，用 progUntil 静默期挡掉。
 */

/** 右侧预留空白根数：未来 K 线逐根长出来的区域。 */
const FUTURE_PAD = 24;
/** 渲染落地后的纠偏延时（60ms 在最快帧 125ms 之内）。 */
const VIEW_FIX_DELAY = 60;
/** 程序 scrollToDataIndex 之后的静默期。 */
const VIEW_PROG_GUARD = 160;
/** scrollToDataIndex 在右边缘会多留几根，容差按根数算。 */
const VIEW_SCROLL_PAD = 4;

/** 渲染落地后检查视线，被重载拉走了就纠回去（只有 back>0 才纠）。 */
function scheduleViewFix() {
  if (S.view.back <= 0) return;
  clearTimeout(S.view.fixTimer);
  S.view.fixTimer = setTimeout(() => {
    if (S.view.back <= 0) return;
    const want = (S.k - 1) - S.view.back;   // 用当下 back 重算，期间用户再动以用户为准
    const to = S.chart.getVisibleRange().to;
    if (Math.abs(to - want) > VIEW_SCROLL_PAD) {
      S.view.progUntil = Date.now() + VIEW_PROG_GUARD;
      S.chart.scrollToDataIndex(want);
    }
  }, VIEW_FIX_DELAY);
}

/** 每帧重载后调用。back=0 不做任何事（重载自然贴住末根）；back>0 只安排纠偏。 */
function anchorView() {
  scheduleViewFix();
}

/** 一键回最新（End 键）。必须显式滚，否则视图停在原处。 */
function followLatest() {
  S.view.back = 0;
  clearTimeout(S.view.fixTimer);
  S.view.progUntil = Date.now() + VIEW_PROG_GUARD;
  S.chart.scrollToDataIndex(S.k - 1);
}

/** 记录用户把视线拖到哪了。只在 onScroll / onZoom 且非程序滚动时调用。 */
function captureUserView(chart) {
  const to = chart.getVisibleRange().to;
  S.view.back = Math.max(0, Math.min((S.k - 1) - to, S.k - 1));
}

/** 订阅视图变化（图表只 init 一次，随 boot 注册）。 */
function watchView(chart) {
  if (!chart.subscribeAction) return;
  const userDid = () => {
    if (Date.now() < (S.view.progUntil || 0)) return;  // 程序自己滚的
    captureUserView(chart);
  };
  chart.subscribeAction('onScroll', userDid);
  chart.subscribeAction('onZoom', userDid);
}

/** 揭开到第 k 根：图表数据与结构一起推进。 */
function applyFrame(k) {
  S.k = Math.max(PREFIX, Math.min(k, S.end));
  // v10 触发重载：setSymbol + setPeriod 成对（同 quiz.js）。
  // 实测只调 setSymbol 不会触发 getBars（数据始终为空，叠加层全塌到一点）。
  S.chart.setSymbol({ ticker: `trade-${S.scenario.code}`, pricePrecision: 2, volumePrecision: 0 });
  S.chart.setPeriod({ type: 'day', span: 1 });
  anchorView();
  paint();
  updateHud();
}

/** 图层 chip 条：结构层切了就重画，副图（vol/macd）走指标增删。 */
function setupLayerChips() {
  document.querySelectorAll('#layers .chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const k = btn.dataset.k;
      S.show[k] = !S.show[k];
      btn.classList.toggle('on', S.show[k]);
      if (k === 'vol') S.show.vol ? showVol() : hideVol();
      else if (k === 'macd') S.show.macd ? showMacd(S.chart, 96) : hideMacd(S.chart);
      else paint();
    });
  });
}

/* ---------------- HUD / 操作 ---------------- */

function curTotalRet() {
  const last = S.bars[S.k - 1].close;
  const openRet = S.pos ? last / S.cost - 1 : 0;
  return S.mult * (1 + openRet) - 1;
}

function updateHud() {
  const b = S.bars[S.k - 1];
  $('prog').textContent = S.k - S.start;
  $('hPrice').textContent = price2(b.close);
  $('hPos').textContent = S.pos ? `${S.cost.toFixed(2)} 成本` : '空仓';
  const fl = $('hFloat');
  if (S.pos) {
    const r = b.close / S.cost - 1;
    fl.textContent = pct(r);
    fl.className = r >= 0 ? 'up' : 'down';
  } else { fl.textContent = '—'; fl.className = ''; }
  $('hReal').textContent = pct(S.mult - 1);
  const t = curTotalRet();
  const ht = $('hTotal');
  ht.textContent = pct(t);
  ht.className = t >= 0 ? 'up' : 'down';
  // 失效提醒：持仓且收盘已跌破失效位（三买跌回中枢 / 一二买破前低）
  const hint = $('hStop');
  if (S.pos && S.stopInfo && b.close < S.stopInfo.px) {
    $('hStopMsg').textContent = `⚠ ${S.stopInfo.desc}，理论应离场`;
    hint.hidden = false;
  } else hint.hidden = true;
  $('btnBuy').disabled = S.finished || S.pos === 1;
  $('btnSell').disabled = S.finished || S.pos === 0;
}

function logRow(a, v) {
  $('logEmpty').hidden = true;
  const d = new Date(S.bars[a.bar].timestamp);
  const day = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
  const row = document.createElement('div');
  row.className = `t-logrow ${TAG_CLS[String(v.g)]}`;
  row.innerHTML = `<span class="tag">${a.side === 1 ? '买入' : '卖出'} ${day} ${price2(a.px)}</span>` +
    `<span class="msg">${v.tag} · ${v.msg}</span>`;
  $('logRows').appendChild(row);
}

function trade(side) {
  if (S.finished || S.k <= S.start) return;
  if (side === 1 && S.pos) return;
  if (side === -1 && !S.pos) return;
  const bar = S.k - 1;
  const px = S.bars[bar].close;
  const st = S.st;
  const v = side === 1 ? gradeBuy(st, bar, S.bars) : gradeSell(st, bar, S.bars);
  S.actions.push({ bar, side, px });
  S.verdicts.push(v);
  if (side === 1) {
    S.pos = 1; S.cost = px;
    // 入场即锁定失效位：找入场时（截断结构、无前视）最近一个买点（≤8 根）
    S.stopInfo = null;
    let lp = null;
    for (const p of st.points || []) {
      if (p[0] > bar) break;
      if (p[1] === 1) lp = p;
    }
    if (lp && bar - lp[0] <= 8) S.stopInfo = invalidationOf(lp, st.zhongshus || []);
  } else {
    S.mult *= px / S.cost;
    S.pos = 0; S.cost = 0; S.stopInfo = null;
  }
  logRow({ ...a2(side, bar, px) }, v);
  paint();      // 成交标记即时上墙
  updateHud();
}
const a2 = (side, bar, px) => ({ side, bar, px });

/* ---------------- 播放循环 ---------------- */

function loop(ts) {
  if (!S.playing) return;
  if (!S.last) S.last = ts;
  const dt = Math.min(ts - S.last, 250);
  S.last = ts;
  S.acc += (dt / 1000) * S.speed;
  if (S.acc >= 1) {
    const step = Math.floor(S.acc);
    S.acc -= step;
    const nk = Math.min(S.k + step, S.end);
    if (nk !== S.k) applyFrame(nk);
    if (S.k >= S.end) { pause(); finish(); return; }
  }
  S.raf = requestAnimationFrame(loop);
}

function play() {
  if (S.finished || S.playing) return;
  S.playing = true; S.last = 0; S.acc = 0;
  $('play').textContent = '❚❚';
  $('play').classList.add('on');
  S.raf = requestAnimationFrame(loop);
}
function pause() {
  S.playing = false;
  cancelAnimationFrame(S.raf);
  $('play').textContent = '▶';
  $('play').classList.remove('on');
}

/* ---------------- 结算 ---------------- */

function finish() {
  if (S.finished) return;
  pause();
  S.finished = true;
  const lastBar = S.end - 1;
  const r = pnlOf(S.actions, S.bars, S.start - 1, lastBar);
  const stF = S.scenario.stFull.view;
  const baseline = baselineOf(stF.points, stF.zhongshus, S.bars, S.start - 1, lastBar);
  const missed = missedStops(stF.points, stF.zhongshus, S.actions, S.bars, S.start - 1, lastBar);
  // 基准操作点交给 paint() 画金色三角（struct.refOps），先于 applyFrame 设置
  S.refOps = baseline.ops;
  applyFrame(S.end);
  const sum = summarize(r.totalRet, r.buyHold, baseline.ret, S.verdicts, S.actions);

  const fmtD = (bar) => {
    const d = new Date(S.bars[bar].timestamp);
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
  };
  const kindName = (k, side) => (k === 1 || k === 2 || k === 3)
    ? `${'一二三'[k - 1]}${side === 1 ? '买' : '卖'}`
    : '期末平仓';

  const el = $('result');
  el.hidden = false;
  const rows = r.rows.map((x, i) =>
    `<div class="t-note">第 ${i + 1} 笔：${price2(x.buy)} → ${price2(x.sell)}（${pct(x.ret)}）</div>`).join('');
  const refRows = baseline.ops.length
    ? `<div class="t-note" style="color:#8a6a10">事后信号全操作（含失效止损，${baseline.ops.length} 笔，金色三角已标在图上）：</div>` +
      baseline.ops.map((o, i) =>
        `<div class="t-note">${i + 1}. ${o.side === 1 ? '买入' : o.stop ? '止损' : '卖出'} ${fmtD(o.bar)} @${price2(o.px)}` +
        `（${o.stop ? o.stop : kindName(o.kind, o.side)}${o.side === -1 ? ` · ${pct(o.ret)}` : ''}）</div>`).join('')
    : '<div class="t-note">事后信号全操作：复盘窗口内没有可用信号，基准即买入持有。</div>';
  const missedRows = missed.map((m) =>
    `<div class="t-note" style="color:#b03030">· 漏止损：${fmtD(m.buyBar)} 买入后，${fmtD(m.bar)} 收盘跌破失效位 ${price2(m.stopPx)}（${m.desc}）仍持仓未离场 —— 缠论口径失效即离场，不止损等于放弃出场依据</div>`).join('');
  el.innerHTML = `
    <h3>结算<span class="t-grade ${sum.grade.toLowerCase()}">${sum.grade}</span></h3>
    <div class="t-big ${r.totalRet >= 0 ? 'up' : 'down'}">${pct(r.totalRet)}</div>
    <div class="t-verdict">${sum.headline}</div>
    <div class="t-note">你的操作：${pct(r.totalRet)}　·　买入持有：${pct(r.buyHold)}　·　事后信号全操作：${pct(baseline.ret)}</div>
    ${r.openPos ? `<div class="t-note">仍有持仓（成本 ${price2(r.cost)}），按末日收盘计入。</div>` : ''}
    ${rows}
    ${refRows}
    ${missedRows}
    ${sum.notes.map((n) => `<div class="t-note">· ${n}</div>`).join('')}
    <div class="t-note">评判口径：贴近买点/卖点（≤8 根）或背驰确认 = 合理；本级别下降无依据买入 = 逆势；大跌 8% 后才卖 = 追杀。操作评判用的是你操作当帧的结构，事后不改判。图中：圆点 B/S = 你的操作，金色三角 = 信号基准。</div>
    <button class="t-again" id="again">再来一局（随机新走势）</button>`;
  $('again').addEventListener('click', () => boot());
  $('btnBuy').disabled = $('btnSell').disabled = true;
  // 结算面板在侧栏底部（操作记录之后），滚过去让用户直接看到结果
  el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

/* ---------------- 启动 ---------------- */

async function boot() {
  pause();
  S.finished = false;
  S.actions = []; S.verdicts = []; S.pos = 0; S.cost = 0; S.mult = 1; S.stopInfo = null;
  S.refOps = null;
  $('logRows').innerHTML = '';
  $('logEmpty').hidden = false;
  $('result').hidden = true;

  const mask = $('mask');
  mask.style.display = 'flex';
  mask.textContent = '选取随机走势中…';
  try {
    const sc = await pickScenario(S.symbols || (S.symbols = await loadSymbols()));
    S.scenario = sc;
    S.bars = sc.bars; S.dsp = sc.dsp;
    S.start = sc.start; S.end = sc.end;
    $('scenario').innerHTML = `<b>${sc.name} ${sc.code}</b> · 日线 · 前 ${S.start} 根已给出，后续 ${HORIZON} 根逐根揭开`;
    if (!S.chart) {
      registerChanOverlays(KC);
      S.chart = initChart();
      // 初始副图按图层开关状态建（切换走 chip 事件）
      if (S.show.vol) showVol();
      if (S.show.macd) showMacd(S.chart, 96);
      setupLayerChips();
    }
    // 初始根宽给一个可读的值（约 4px/根，一屏 250 根上下）；之后不再强制，
    // 重载本身会保留缩放，用户可以自由滚轮缩放、拖动看历史
    S.chart.setBarSpace(4);
    S.chart.setOffsetRightDistance(FUTURE_PAD * 4);  // 重置偏移只设这一次，重载沿用
    watchView(S.chart);
    S.view.back = 0;
    applyFrame(S.start);
  } catch (e) {
    mask.textContent = `场景选取失败：${e.message}`;
    throw e;
  }
  mask.style.display = 'none';
}

$('btnBuy').addEventListener('click', () => trade(1));
$('btnSell').addEventListener('click', () => trade(-1));
$('play').addEventListener('click', () => (S.playing ? pause() : play()));
$('step').addEventListener('click', () => {
  if (S.finished) return;
  pause();
  applyFrame(S.k + 1);
  if (S.k >= S.end) finish();
});
$('finish').addEventListener('click', finish);
$('speed').addEventListener('change', (e) => { S.speed = Number(e.target.value); });
window.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'SELECT' || e.target.tagName === 'INPUT') return;
  if (e.code === 'Space') { e.preventDefault(); S.playing ? pause() : play(); }
  else if (e.code === 'ArrowRight' && !S.finished) { pause(); applyFrame(S.k + 1); if (S.k >= S.end) finish(); }
  else if (e.code === 'End') { followLatest(); }
});

boot().catch((e) => fatal(e.message + '\n' + (e.stack || '')));

// 临时诊断（?debug=1 才开启）：每秒把图表内部状态写进 DOM，供 headless dump-dom 检查。
// ?debug=sim 额外做视线保持模拟：假装用户拖回历史 100 根，推进 5 帧后看是否跟住。
if (new URLSearchParams(location.search).has('debug')) {
  const d = document.createElement('div');
  d.id = 'diag';
  document.body.appendChild(d);
  const doSim = new URLSearchParams(location.search).get('debug') === 'sim';
  let simDone = false;
  let layerSim = '';
  setInterval(() => {
    let bs, vr, df;
    try {
      bs = S.chart && S.chart.getBarSpace();
      vr = S.chart && S.chart.getVisibleRange();
      df = S.chart && S.chart.getDataList ? S.chart.getDataList().length : -1;
    } catch (e) { d.textContent = 'diag err ' + e.message; return; }
    d.textContent = JSON.stringify({
      k: S.k, bars: S.bars && S.bars.length, df, bs, vr,
      back: S.view.back, clientW: $('chart').clientWidth,
    }) + layerSim;
    // 等首轮 applyFrame 落地后跑一次模拟
    if (doSim && !simDone && S.chart && S.k >= S.start) {
      simDone = true;
      S.view.back = 100;                 // 模拟用户拖回历史 100 根
      applyFrame(S.k + 5);               // 推进 5 帧（触发重载 + 纠偏）
      // 图层开关模拟：关笔 → 叠加层应减少；开分型 → 应增加
      const n0 = S.overlayIds.length;
      document.querySelector('#layers [data-k="bi"]').click();
      const n1 = S.overlayIds.length;
      document.querySelector('#layers [data-k="fx"]').click();
      const n2 = S.overlayIds.length;
      // 结算模拟：finish 会把基准操作点画成金色三角并渲染明细
      let finErr = '';
      try { finish(); } catch (e) { finErr = String(e && e.message || e); }
      let refDots = -1;
      try {
        const os = S.chart.getOverlays ? S.chart.getOverlays() : [];
        const t = os.filter((o) => o.name === 'chanTrade');
        refDots = t.reduce((n, o) => n + (o.extendData && o.extendData.refFlags
          ? o.extendData.refFlags.filter(Boolean).length : 0), 0);
      } catch (e) { refDots = 'err ' + e.message; }
      const resShown = !$('result').hidden && $('result').innerHTML.length > 100;
      // HUD 失效提醒绑定验证：伪造失效位触发，检查提示行显隐
      let hintOk = false;
      try {
        S.pos = 1; S.stopInfo = { px: 1e9, desc: 'TEST·失效' }; updateHud();
        hintOk = !$('hStop').hidden;
        S.pos = 0; S.stopInfo = null; updateHud();
      } catch (e) { hintOk = 'err ' + e.message; }
      layerSim = ' | layersim:' + JSON.stringify({ n0, n1, n2, ok: n1 < n0 && n2 > n1 }) +
        ` | refsim: ops=${(S.refOps || []).length} drawn=${refDots} resShown=${resShown} hintOk=${hintOk}${finErr ? ' ERR:' + finErr : ''}`;
    }
  }, 500);
}
