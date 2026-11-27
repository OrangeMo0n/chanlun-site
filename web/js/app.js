/**
 * 应用装配层：把「数据解码 / 图表引擎 / 结构图形」三块接起来。
 *
 * 数据流：
 *   loadBars  ->  STATE.bars  ->  setDataLoader 的 getBars 同步吐给图表
 *   loadStruct ->  STATE.struct ->  makeSpecs -> createOverlay
 *
 * 图表引擎（klinecharts v10）的数据加载是「回调拉取」模型：
 * 只有 setSymbol / setPeriod 之后才会调用 getBars，单独的 resetData 不会触发。
 * 这点与 v9 的 applyNewData 完全不同，是 v10 最容易踩空的地方。
 */

import { loadBars, loadStruct, fmtDate, fmtStamp } from './decode.js';
import { registerChanOverlays, makeSpecs, makeNestSpecs } from './overlays.js';
import { hitTest, describe, emptyHint } from './explain.js';
import { frameAt, MIN_BARS } from './replay.js';
import { buildNest, UP, PERIOD_CN } from './nest.js';
import { registerMacd, setMacdBars, isMacdOn, toggleMacd, showMacd, hideMacd } from './macd.js';

const KC = window.klinecharts;

const QS = new URLSearchParams(location.search);

/**
 * 数据基址。优先级：URL ?data=（本地调试覆盖用）> window.CHAN_DATA_BASE
 * （index.html 里设，指向 R2 自定义域 cdata.flowale.com）> 同源 /data/out。
 * 不把数据一起部署到 Pages 的原因：全市场 5 个周期约 5.2 万个文件、1.1 GB，
 * 超过 Pages 单次部署 2 万文件的上限，所以数据走 R2。
 */
const DATA_BASE = ((QS.get('data') || window.CHAN_DATA_BASE || '/data/out'))
  .replace(/\/+$/, '');

// 图层默认开合：笔、线段、两套中枢、买卖点是主干，默认打开；分型过密，默认关闭。
// zsseg = 线段中枢（本级别中枢），笔中枢是次级别中枢，两者含义不同不能互相替代。
// bs = 三类买卖点（笔级别），已做三层视觉分级，全部铺开也不糊。
const DEFAULT_SHOW = { bi: true, seg: true, zs: true, zsseg: true, fx: false, bs: true };
const showParam = QS.get('show');
const initShow = { ...DEFAULT_SHOW };
if (showParam !== null) {
  for (const k of Object.keys(initShow)) initShow[k] = false;
  for (const k of showParam.split(',').map((s) => s.trim()).filter(Boolean)) {
    if (k in initShow) initShow[k] = true;
  }
}

const STATE = {
  code: QS.get('code') || localStorage.getItem('chan.code') || '600519.SH',
  period: QS.get('period') || localStorage.getItem('chan.period') || 'day',
  bars: [],
  struct: null,
  header: null,
  // 全量数据。回放时 STATE.bars / STATE.struct 会被换成截断版本，
  // 原始数据必须留一份，否则退出回放就回不去了。
  full: { bars: [], struct: null },
  // view.back = 「末根下标 − 可见右端下标」。用户往历史里拖多少，它就有多大；
  // 等于 0 表示贴住最新一根（跟随）。重载后按它把视线放回去。
  replay: { on: false, k: 0, from: 0, playing: false, speed: 4, raf: 0, acc: 0, last: 0,
            view: { bar: 5, back: 0 }, applying: false },
  nest: { on: false, key: '', res: null, bands: [], onlyHot: true, cache: new Map() },
  symbols: [],
  chart: null,
  show: initShow,
  overlayIds: [],
  seq: 0,
  // 解释层：explainOn 控制面板显示，pinned 保存点击锁定的那一条
  explainOn: QS.get('explain') !== '0' && localStorage.getItem('chan.explain') !== '0',
  pinned: null,
  // 全市场回测统计（meta/backtest.json，决策面板免责行用）。加载失败保持 null，
  // 此时面板回退到「未经回测验证」的旧文案，功能不依赖它。
  backtest: null,
};

const $ = (id) => document.getElementById(id);

/* ---------------- 错误可见化 ---------------- */

function fatal(msg) {
  const el = $('fatal');
  el.textContent = '运行错误：\n' + msg;
  el.classList.add('on');
}
window.addEventListener('error', (e) => fatal(e.message + '\n' + (e.filename || '')));
window.addEventListener('unhandledrejection', (e) => fatal(String(e.reason && e.reason.stack || e.reason)));

/* ---------------- 图表初始化 ---------------- */

function initChart() {
  const chart = KC.init('chart', {
    locale: 'zh-CN',
    timezone: 'Etc/UTC',
    styles: {
      grid: {
        horizontal: { color: '#f0eee7' },
        vertical: { color: '#f5f3ec' },
      },
      candle: {
        bar: {
          upColor: '#c8443c',
          downColor: '#1f8a54',
          noChangeColor: '#8a8a80',
          upBorderColor: '#c8443c',
          downBorderColor: '#1f8a54',
          upWickColor: '#c8443c',
          downWickColor: '#1f8a54',
        },
        priceMark: {
          last: {
            text: { size: 11 },
          },
        },
        tooltip: {
          text: { size: 11, color: '#6b6a62' },
        },
      },
      xAxis: {
        axisLine: { color: '#dcdad1' },
        tickLine: { color: '#dcdad1' },
        tickText: { color: '#9b9a90', size: 11 },
      },
      yAxis: {
        axisLine: { color: '#dcdad1' },
        tickLine: { color: '#dcdad1' },
        tickText: { color: '#9b9a90', size: 11 },
      },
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
      // MACD 与 K 线必须同一次灌入：副图的 calc 只读这一份缓存，
      // 分开灌会出现「柱子比 K 线少一根」这种只在回放时暴露的错位
      setMacdBars(STATE.bars);
      callback(STATE.bars, { forward: false, backward: false });
    },
  });
  chart.createIndicator({ name: 'VOL', paneId: 'pane_vol' });
  chart.setBarSpace(5.5);
  return chart;
}

/* ---------------- 结构图形 ---------------- */

function clearOverlays() {
  for (const id of STATE.overlayIds) STATE.chart.removeOverlay({ id });
  STATE.overlayIds = [];
}

function paintStructure() {
  const chart = STATE.chart;
  if (!chart) return;
  clearOverlays();
  if (!STATE.struct) return;

  const specs = makeSpecs(STATE.struct, STATE.bars);
  for (const s of specs) {
    // 用显式 key，不要从 name 推导：chanZsSeg 推出来是 zsseg，
    // 这类隐式约定在加图层时特别容易悄悄错位（开关点了没反应）
    const key = s.key || s.name.replace('chan', '').toLowerCase();
    if (!STATE.show[key]) continue;
    const id = chart.createOverlay({
      name: s.name,
      points: s.points,
      extendData: s.extendData,
      lock: true,
      zLevel: s.zLevel,
    });
    if (id) STATE.overlayIds.push(id);
  }
  paintNest();
}

/* ---------------- 状态栏 ---------------- */

function setStatus(html) {
  $('status').innerHTML = html;
}

function statusRow() {
  const h = STATE.header;
  const st = STATE.struct;
  if (!h) return;
  const last = STATE.bars[STATE.bars.length - 1];
  const parts = [
    `<span class="v">${h.name || ''}</span>`,
    `<span class="k">${h.code}</span>`,
    `<span class="k">${fmtAnyDate(h.firstDate, STATE.period)} → ${fmtAnyDate(h.lastDate, STATE.period)}</span>`,
    `<span class="k">${h.count} 根</span>`,
  ];
  if (st && st.stats) {
    // 走势类型徽标：段级（本级别）为主，笔级（次级别）为辅。导出 JSON 里
    // 在顶层（trendSeg/trendBi），实时/回放页的本地计算结果在 view 下。
    // 旧缓存结构没有这两个字段时静默隐藏，不报错。
    const tr = (key) => st[key] || (st.view && st.view[key]) || null;
    const tl = (row) => {
      if (!row) return null;
      const [type, dir, state] = row;
      if (type === -1) return null;
      const d = dir === 1 ? '上升' : dir === -1 ? '下降' : '';
      const tip = state === 1 ? '，最后中枢仍在延伸' : '，最后中枢已结束';
      return { label: `${d}${type === 1 ? '趋势' : '盘整'}`, tip };
    };
    const segT = tl(tr('trendSeg'));
    const biT = tl(tr('trendBi'));
    if (segT) parts.push(`<span class="k">走势</span><span class="v" title="本级别（段）走势类型${segT.tip}">${segT.label}</span>`);
    if (biT) parts.push(`<span class="k">笔级</span><span class="v" title="次级别（笔）走势类型${biT.tip}">${biT.label}</span>`);
    parts.push(`<span class="k">笔</span><span class="v">${st.stats.bis}</span>`);
    parts.push(`<span class="k">线段</span><span class="v">${st.stats.segs ?? 0}</span>`);
    parts.push(`<span class="k">笔中枢</span><span class="v">${st.stats.zhongshus}</span>`);
    parts.push(`<span class="k">段中枢</span><span class="v">${st.stats.zhongshusSeg ?? 0}</span>`);
    parts.push(`<span class="k">背驰</span><span class="v">${st.stats.divergences ?? 0}</span>`);
    parts.push(`<span class="k">买卖点</span><span class="v">${st.stats.points ?? 0}</span>`);
    parts.push(`<span class="k">分型</span><span class="v">${st.stats.fractals}</span>`);
  } else {
    parts.push(`<span class="warn">结构未生成</span>`);
  }
  if (last) {
    parts.push(`<span class="k">末收</span><span class="v">${last.close.toFixed(2)}</span>`);
  }
  if (isMinute(STATE.period)) {
    // 30 分钟来自同花顺，覆盖最近 3 年（约 5900 根）；早期版本只有新浪的 128 日，
    // 所以这里不写死根数，按 header 实际覆盖区间显示，避免文案与数据脱节。
    const fmt = (d) => (d ? `${String(d).slice(0, 4)}-${String(d).slice(4, 6)}-${String(d).slice(6, 8)}` : '');
    const span = h.firstDay && h.lastDay ? `${fmt(h.firstDay)} ~ ${fmt(h.lastDay)}` : '';
    parts.push(`<span class="warn">30 分钟 ${h.count} 根${span ? ' · ' + span : ''}</span>`);
  }
  parts.push(`<span class="k">口径 ${st ? st.v : 'chan-v1'} · ${h.adjust || ''}</span>`);
  setStatus(parts.join(''));
}

function updateHint() {
  const st = STATE.struct;
  const el = $('hint');
  if (!st) {
    el.textContent = '该周期结构尚未生成，仅显示 K 线';
    return;
  }
  const n = {
    bi: st.bis.length, seg: (st.segs || []).length,
    zs: st.zhongshus.length, zsseg: (st.zhongshusSeg || []).length,
    fx: st.fractals.length, bs: (st.points || []).length,
  };
  const on = [];
  if (STATE.show.bi) on.push(`笔 ${n.bi}`);
  if (STATE.show.seg) on.push(`线段 ${n.seg}`);
  if (STATE.show.zs) on.push(`笔中枢 ${n.zs}`);
  if (STATE.show.zsseg) on.push(`段中枢 ${n.zsseg}`);
  if (STATE.show.bs) on.push(`买卖点 ${n.bs}`);
  if (STATE.show.fx) on.push(`分型 ${n.fx}`);

  let text = on.length ? '已显示：' + on.join(' · ') : '';
  // 段中枢为 0 是最容易被当成 bug 的地方（月线上六成股票为 0），
  // 必须给出原因，否则用户只会以为图没画出来
  if (STATE.show.zsseg && n.zsseg === 0) {
    const why = n.seg < 3 ? '线段不足 3 段' : '线段无三段重叠';
    text += (text ? '　·　' : '') + `${why}，本级别中枢未形成`;
  }
  el.textContent = text;
}

/* ---------------- 决策面板 ---------------- */

// 走势行 [type, dir, state, z0, z1] -> 判别信息。与 statusRow 的徽标同源。
function trendInfo(row) {
  if (!row || row[0] === -1) return null;
  const [type, dir, state, z0, z1] = row;
  return {
    label: `${dir === 1 ? '上升' : dir === -1 ? '下降' : ''}${type === 1 ? '趋势' : '盘整'}`,
    state: state === 1 ? '最后中枢延伸中' : state === 0 ? '最后中枢已结束' : '无中枢',
    type, dir, z0, z1,
  };
}

/**
 * 应对提示：完全分类下的条件应对，不是预测。
 * 规则与 docs/00 的操作框架一致：本级别定多空，次级别找点，级别冲突不动作。
 */
function decisionAdvice(seg, last) {
  const inv = last && last.inv ? `失效条件：${last.inv}` : '';
  if (!seg) return { text: '本级别中枢未形成，无判别基础 —— 观望', tone: 'wait' };
  if (seg.type === 1 && seg.dir === 1) {
    if (last && last.side === -1)
      return { text: `本级别多头未破坏，次级别在走回调 —— 级别冲突不动作，等次级别买点或失效信号。${inv}`, tone: 'wait' };
    if (last && last.side === 1)
      return { text: `顺本级别多头持有。${inv}`, tone: 'hold' };
    return { text: '本级别多头：等次级别回调出买点再介入', tone: 'wait' };
  }
  if (seg.type === 1 && seg.dir === -1) {
    if (last && last.side === -1)
      return { text: `本级别空头未破坏：空仓/回避，反弹至最近中枢上沿再评估。${inv}`, tone: 'avoid' };
    if (last && last.side === 1)
      return { text: '仅次级别反弹思路（小仓位），未收复关键位前不视作反转', tone: 'wait' };
    return { text: '本级别空头：等待底背驰/一类买点观察信号', tone: 'avoid' };
  }
  if (seg.type === 0)
    return { text: '本级别盘整：贴近中枢下沿找买点、上沿找卖点，突破需三类点确认', tone: 'wait' };
  return { text: '观望', tone: 'wait' };
}

function renderDecision() {
  const el = $('decision');
  if (!el) return;
  const st = STATE.struct;
  if (!STATE.decisionOn || !st || !st.stats) { el.hidden = true; return; }
  el.hidden = false;

  const bars = STATE.bars;
  const zhongshus = st.zhongshus || [];
  const p2 = (x) => String(x).padStart(2, '0');
  const fmtD = (i) => {
    const b = bars[i];
    if (!b || !b.timestamp) return '';
    const d = new Date(b.timestamp);
    const day = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
    return isMinute(STATE.period) ? `${day} ${p2(d.getHours())}:${p2(d.getMinutes())}` : day;
  };
  const px = (v) => (typeof v === 'number' ? v.toFixed(2) : String(v));

  const seg = trendInfo(st.trendSeg || (st.view && st.view.trendSeg));
  const bi = trendInfo(st.trendBi || (st.view && st.view.trendBi));

  // 最近 3 个信号（导出按时间升序，最新在末尾）。
  // 分型力度：一类/二类点都长在分型上（points.bar 即分型 bar），
  // strength>0 = 强分型（阴吞/阳吞），大概率延伸成笔，给信号加注。
  const fxStrength = new Map((st.fractals || []).map((f) => [f[0], f[3] || 0]));
  const pts = (st.points || []).slice(-3).reverse().map((row) => {
    const [bar, side, kind, price, ratio, ref] = row;
    let why;
    let inv = '';
    const strongFx = (fxStrength.get(bar) || 0) > 0 ? ' · 强分型' : '';
    if (kind === 3) {
      const z = zhongshus[ref];
      // 三类点失效位 = 中枢进入边：三卖涨回 ZD / 三买跌回 ZG 即失效
      if (z) {
        why = (side === 1 ? '回踩不破中枢' : '回抽不回中枢') + strongFx;
        inv = side === 1
          ? `收盘跌破 ${px(z[3])}（跌回中枢）即失效`
          : `收盘涨回 ${px(z[2])}（回到中枢内）即失效`;
      } else why = strongFx.replace(' · ', '');
    } else if (kind === 1) {
      why = (ratio > 0 ? `背驰拐点（面积比 ${ratio}%）` : '背驰拐点') + strongFx;
      inv = side === 1 ? `跌破 ${px(price)}（前低失守）即失效` : `升破 ${px(price)}（前高收复）即失效`;
    } else {
      why = (side === 1 ? '回调不创新低' : '反弹不创新高') + strongFx;
      inv = side === 1 ? `跌破 ${px(price)} 即失效` : `升破 ${px(price)} 即失效`;
    }
    return { bar, side, kind, price, ratio, why, inv, date: fmtD(bar) };
  });
  const last = pts[0] || null;
  const advice = decisionAdvice(seg, last);

  // 关键价位：最近笔中枢 / 段级中枢区间
  const kv = [];
  if (zhongshus.length) {
    const z = zhongshus[zhongshus.length - 1];
    kv.push(['笔级中枢', `${px(z[2])} – ${px(z[3])}`]);
  }
  const zsSeg = st.zhongshusSeg || [];
  if (zsSeg.length) {
    const z = zsSeg[zsSeg.length - 1];
    kv.push(['段级中枢', `${px(z[2])} – ${px(z[3])}`]);
  }

  const lvRow = (tag, cls, t) => t
    ? `<div class="dc-lv"><span class="dc-tag ${cls}">${tag}</span><b>${t.label}</b><span class="dc-sub">${t.state}</span></div>`
    : `<div class="dc-lv"><span class="dc-tag ${cls}">${tag}</span><span class="dc-sub">中枢未形成</span></div>`;
  const ptRow = (p) => `<div class="dc-pt"><span class="dc-side ${p.side === 1 ? 'buy' : 'sell'}">${p.side === 1 ? '买' : '卖'}${p.kind}类</span>` +
    `<span>${p.date}</span><span>${px(p.price)}</span><span class="dc-why">${p.why}</span></div>`;

  el.innerHTML = `
    <div class="dc-head">决策面板<span class="dc-code">${(STATE.header && STATE.header.code) || ''} · ${STATE.period === 'min30' ? '30分' : STATE.period === 'day' ? '日线' : STATE.period === 'week' ? '周线' : '月线'}</span></div>
    ${lvRow('本级别', 'seg', seg)}
    ${lvRow('次级别', 'bi', bi)}
    <div class="dc-sec">最近信号</div>
    ${pts.length ? pts.map(ptRow).join('') : '<div class="dc-sub">暂无买卖点信号</div>'}
    ${last ? `<div class="dc-kv" style="margin-top:3px"><span>失效价位</span><b>${last.inv || '—'}</b></div>` : ''}
    ${kv.map(([k, v]) => `<div class="dc-kv"><span>${k}</span><b>${v}</b></div>`).join('')}
    <div class="dc-act">应对：${advice.text}</div>
    ${backtestNote()}`;
}

/**
 * 决策面板底部的实测统计行。数据来自 meta/backtest.json（全市场三类点回测，
 * T+20 窗口、次根开盘入场、后复权收益）。加载失败或本地无该文件时回退到
 * 旧的保守文案。局限（幸存者偏差 / 无滑点 / A 股上行漂移）放进 title 悬浮提示。
 */
function backtestNote() {
  const bt = STATE.backtest;
  if (bt && bt.groups && bt.totalSamples) {
    const g = bt.groups;
    const pct = (x) => Math.round(x * 100);
    const w1 = pct(g.buy1.win20);
    const w23 = [g.buy2.win20, g.sell2.win20, g.buy3.win20, g.sell3.win20];
    const lo = pct(Math.min(...w23));
    const hi = pct(Math.max(...w23));
    const n = bt.totalSamples >= 10000 ? `${(bt.totalSamples / 10000).toFixed(1)}万` : String(bt.totalSamples);
    return `<div class="dc-note" title="口径：信号确认后次根K线开盘入场，后复权T+20收益>0记胜；一类买点胜率含A股长期上行漂移，无滑点成本，样本仅含现存上市股票（幸存者偏差）。">全市场 ${n} 信号实测：一类买点 T+20 胜率 ${w1}% · 二三类 ${lo}~${hi}% · 不构成投资建议</div>`;
  }
  return `<div class="dc-note">结构自动判别 · 应对规则未经回测验证 · 不构成投资建议</div>`;
}

function setupDecisionToggle() {
  const btn = $('decisionToggle');
  if (!btn) return;
  STATE.decisionOn = localStorage.getItem('chan.decision') !== '0';
  btn.classList.toggle('on', STATE.decisionOn);
  renderDecision();
  btn.addEventListener('click', () => {
    STATE.decisionOn = !STATE.decisionOn;
    localStorage.setItem('chan.decision', STATE.decisionOn ? '1' : '0');
    btn.classList.toggle('on', STATE.decisionOn);
    renderDecision();
    // 右栏高度变化影响图表布局，通知重算
    if (STATE.chart) STATE.chart.resize();
  });
}

/* ---------------- 解释层 ---------------- */

// 上一次渲染的命中键。鼠标在图上连续移动会触发成百上千次 mousemove，
// 每次重排 15 行 DOM 会因为布局抖动看起来像卡顿，所以只有命中目标
// 变了才真正重绘。
let exLastKey = '__init__';

function emptyBlock() {
  return `<div class="ex-empty">
    <div class="lead">${STATE.struct ? '把鼠标移到结构上' : '这个周期没有结构数据'}</div>
    ${emptyHint(STATE.struct)}<br><br>
    <kbd>单击</kbd> 锁定当前这一条，方便对照 K 线细看；<kbd>Esc</kbd> 解除。
  </div>`;
}

function renderExplain(card, pinned) {
  const el = $('explain');
  if (!STATE.explainOn) { el.classList.add('off'); return; }
  el.classList.remove('off');
  if (!card) {
    el.innerHTML = emptyBlock();
    return;
  }
  const parts = [
    `<div class="ex-head">
       <span class="ex-badge" style="background:${card.accent}">${card.badge}</span>
       <span class="ex-title">${card.title}</span>
     </div>`,
    `<div class="ex-sub">${card.subtitle}${pinned ? '　· 已锁定' : ''}</div>`,
  ];
  for (const ln of card.lines) {
    if (ln.t === 'h') parts.push(`<div class="ex-h">${ln.v}</div>`);
    else if (ln.t === 'p') parts.push(`<div class="ex-p">${ln.v}</div>`);
    else if (ln.t === 'kv') parts.push(`<div class="ex-kv"><span class="k">${ln.k}</span><span class="v">${ln.v}</span></div>`);
    else if (ln.t === 'step') parts.push(`<div class="ex-step"><span class="n">${ln.n}</span><span class="c">${ln.v}</span></div>`);
    else if (ln.t === 'note') parts.push(`<div class="ex-note">${ln.v}</div>`);
  }
  if (pinned) parts.push(`<div class="ex-note">当前已锁定。按 <b>Esc</b> 或单击空白处解除，之后鼠标移到哪就解释到哪。</div>`);
  el.innerHTML = parts.join('');
}

function showExplain(hit) {
  const key = hit ? `${hit.type}:${hit.index}` : '';
  if (key === exLastKey) return;
  exLastKey = key;
  const card = hit ? describe(STATE.struct, STATE.bars, hit) : null;
  renderExplain(card, !!STATE.pinned);
}

/** 切股票 / 切周期后必须清空：旧解释指向新数据的下标，会指到完全无关的结构上。 */
function resetExplain() {
  STATE.pinned = null;
  exLastKey = '__init__';
  renderExplain(null);
}

function setupExplain() {
  const wrap = document.querySelector('.chart-wrap');
  let raf = 0;

  // 这一层依赖图表库的坐标转换。如果换版本后方法没了，面板会一直空着，
  // 表现和「鼠标没移上去」完全一样 —— 所以显式检查并报出来，不留哑巴 bug。
  if (typeof STATE.chart.convertFromPixel !== 'function'
    || typeof STATE.chart.convertToPixel !== 'function') {
    console.error('图表实例缺少 convertFromPixel / convertToPixel，解释层不可用');
    $('explain').innerHTML = '<div class="ex-empty"><div class="lead">解释层不可用</div>'
      + '当前图表库版本没有提供坐标转换方法（convertFromPixel / convertToPixel），'
      + '无法把鼠标位置映射到 K 线下标。</div>';
    return;
  }

  /** 屏幕坐标 -> 结构命中。pane 坐标系与容器左上角对齐，直接相减即可。 */
  const probe = (clientX, clientY) => {
    const chart = STATE.chart;
    if (!chart || !STATE.struct) return null;
    const rect = wrap.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;

    let pos;
    try {
      pos = chart.convertFromPixel({ x, y }, { paneId: 'candle_pane' });
    } catch {
      return null;
    }
    if (!pos || !Number.isFinite(pos.dataIndex)) return null;

    const py = (price) => {
      try {
        const r = chart.convertToPixel({ value: price }, { paneId: 'candle_pane' });
        return r ? r.y : NaN;
      } catch {
        return NaN;
      }
    };
    return hitTest(STATE.struct, pos.dataIndex, y, py, STATE.show);
  };

  // 调试句柄：回归测试页要能程序化验证「某个像素点命中哪类结构」
  STATE.probe = probe;

  // 全部用捕获阶段监听：klinecharts 自己在 canvas 上挂了鼠标处理，
  // 万一它对事件做了 stopPropagation，冒泡阶段的监听就收不到，面板会像死了一样。
  wrap.addEventListener('mousemove', (e) => {
    if (!STATE.explainOn || STATE.pinned) return;
    if (raf) return;                       // 一帧只处理一次，避免 mousemove 风暴
    const cx = e.clientX, cy = e.clientY;
    raf = requestAnimationFrame(() => {
      raf = 0;
      showExplain(probe(cx, cy));
    });
  }, { capture: true });

  wrap.addEventListener('mouseleave', () => {
    if (STATE.explainOn && !STATE.pinned) showExplain(null);
  }, { capture: true });

  // 单击锁定。拖拽（滚动图表）也会触发 click，所以用位移阈值区分：
  // 按下与松开相距超过 4px 一律当成拖拽，不锁定。
  let down = null;
  wrap.addEventListener('mousedown', (e) => { down = { x: e.clientX, y: e.clientY }; }, { capture: true });
  wrap.addEventListener('click', (e) => {
    if (!STATE.explainOn) return;
    if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4) return;
    const hit = probe(e.clientX, e.clientY);
    STATE.pinned = hit || null;
    exLastKey = '__init__';
    showExplain(hit);
  }, { capture: true });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && STATE.pinned) resetExplain();
  });

  const btn = $('explainToggle');
  const syncBtn = () => btn.classList.toggle('on', STATE.explainOn);
  syncBtn();
  btn.addEventListener('click', () => {
    STATE.explainOn = !STATE.explainOn;
    localStorage.setItem('chan.explain', STATE.explainOn ? '1' : '0');
    syncBtn();
    exLastKey = '__init__';
    if (STATE.explainOn) renderExplain(null);
    else $('explain').classList.add('off');
  });

  renderExplain(null);
}

/* ---------------- 加载 ---------------- */

/**
 * 周期 -> 图表库的 period 描述。
 * 30 分钟要传 minute/30，只传 type 的话 x 轴会按日线格式化，
 * 同一天的 8 根会显示成同一天。
 */
function periodSpec(period) {
  if (period === 'min30') return { type: 'minute', span: 30 };
  if (period === 'week') return { type: 'week', span: 1 };
  if (period === 'month') return { type: 'month', span: 1 };
  return { type: 'day', span: 1 };
}

/** 周期是不是分钟级。决定日期怎么显示、回放要不要带时刻。 */
function isMinute(period) {
  return period === 'min30';
}

/**
 * 结构/表头里的 date 格式化。
 * 日线是 YYYYMMDD，30 分钟是 YYYYMMDD*100+槽位，两者不能共用 fmtDate。
 */
function fmtAnyDate(d, period) {
  if (!d) return '';
  if (!isMinute(period)) return fmtDate(d);
  const day = Math.floor(d / 100);
  const slots = (STATE.header && STATE.header.slots) || [];
  const t = slots[d % 100] || '';
  return fmtDate(day) + (t ? ' ' + t : '');
}

async function load(code, period) {
  const my = ++STATE.seq;
  const mask = $('mask');
  mask.textContent = `加载 ${code} …`;
  mask.classList.add('on');

  try {
    const [barRes, struct] = await Promise.all([
      loadBars(`${DATA_BASE}/kline/${period}/${code}.cb.gz`),
      loadStruct(`${DATA_BASE}/chan/${period}/${code}.json`).catch(() => null),
    ]);
    if (my !== STATE.seq) return;

    STATE.bars = barRes.bars;
    STATE.header = barRes.header;
    STATE.struct = struct;
    STATE.full = { bars: barRes.bars, struct };
    STATE.code = code;
    STATE.period = period;
    localStorage.setItem('chan.code', code);
    localStorage.setItem('chan.period', period);
    $('q').value = `${code}${barRes.header.name ? '  ' + barRes.header.name : ''}`;

    // 结构来自同一份 K 线才可信，否则价格/下标会错位
    if (struct && (struct.barsCount !== barRes.bars.length
      || struct.lastDate !== barRes.header.lastDate)) {
      STATE.struct = null;
      console.warn('结构文件与 K 线不匹配，已忽略', struct.barsCount, barRes.bars.length);
    }

    STATE.chart.setSymbol({ ticker: code, pricePrecision: 2, volumePrecision: 0 });
    STATE.chart.setPeriod(periodSpec(period));

    // 深链：?range=150 表示初始显示最近 150 根，便于分享某一段结构
    const range = parseInt(QS.get('range') || '', 10);
    if (range > 10) {
      const w = $('chart').clientWidth || 1200;
      STATE.chart.setBarSpace(Math.max(1.4, w / range));
    }

    // 不依赖 requestAnimationFrame：数据在 setPeriod 返回时已同步就位，
    // 同步重建图形更可预期（rAF 在后台标签页/iframe 中可能被节流甚至不触发，
    // 那样会出现「K 线换了、结构还是上一只」的错配）
    // 换股票/换周期时回放必须退出：它绑的是上一份 K 线的下标
    if (STATE.replay.on) exitReplay({ silent: true });
    if (STATE.nest.on) {
      STATE.nest.bands = [];
      STATE.nest.res = null;
      STATE.nest.key = '';
    }

    paintStructure();
    statusRow();
    renderDecision();
    updateHint();
    resetExplain();
    if (STATE.nest.on) refreshNest();
  } catch (e) {
    // 失败时必须清干净，否则上一只股票的笔/中枢会残留在新数据上，图形完全错位
    STATE.bars = [];
    STATE.struct = null;
    clearOverlays();
    if (isMinute(period) && /404/.test(e.message || '')) {
      setStatus(`<span class="warn">${code} 没有分钟数据：同花顺 3 年滚动窗口不含此股（约 1/5 的老股票/长期停牌股无分钟线），日线及以上周期不受影响</span>`);
    } else {
      setStatus(`<span class="warn">加载失败：${e.message} · ${code}</span>`);
    }
    $('hint').textContent = '';
  } finally {
    if (my === STATE.seq) mask.classList.remove('on');
  }
}

/* ---------------- 逐笔回放 ---------------- */

/**
 * 回放的本质是「把 K 线截断到第 k 根，重算结构」。
 *
 * 一开始想过「算一遍全量、再逐根揭开」—— 那样又快又不用每次重算，
 * 但它是错的：全量结构里的每一笔都用到了后面的 K 线。实测（docs/08）
 * 截断点上最后一笔有 22% 与最终结构不同，笔中枢 12%、线段 31%。
 * 拿全量结构逐根显示，等于提前告诉用户「这里会有一笔」。
 *
 * 所以每帧真的重算。代价实测 1~5 ms（6000 根），配合一帧一档的节流，
 * 8 根/秒也绰绰有余。
 */

const REPLAY_BAR_SPACE = 5;

/** timestamp -> 20240105。结构 JSON 的日期是整数，两边要同口径。 */
function ymdOf(ts) {
  const d = new Date(ts);
  return d.getUTCFullYear() * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate();
}

function dockOn() {
  const any = STATE.replay.on || STATE.nest.on;
  $('dock').classList.toggle('on', any);
  $('transport').classList.toggle('on', STATE.replay.on);
  $('nestbar').classList.toggle('on', STATE.nest.on);
}

function syncTransport() {
  const r = STATE.replay;
  const n = STATE.full.bars.length;
  $('rpPlay').textContent = r.playing ? '⏸' : '▶';
  $('rpPlay').classList.toggle('on', r.playing);
  $('rpRange').max = String(n);
  $('rpRange').value = String(r.k);
  $('rpRange').disabled = !r.on;
  const b = STATE.bars[r.k - 1] || STATE.bars[STATE.bars.length - 1];
  $('rpInfo').innerHTML = r.on && b
    ? `<b>${r.k}</b> / ${n} 根 · ${fmtStamp(b.timestamp, isMinute(STATE.period))}`
    : '';
}

function replayStatus() {
  const st = STATE.struct;
  const r = STATE.replay;
  if (!st) return;
  const parts = [
    `<span class="v">回放中</span>`,
    `<span class="k">第</span><span class="v">${r.k}</span>`,
    `<span class="k">/ ${STATE.full.bars.length} 根</span>`,
    `<span class="k">笔</span><span class="v">${st.stats.bis}</span>`,
    `<span class="k">笔中枢</span><span class="v">${st.stats.zhongshus}</span>`,
    `<span class="k">段</span><span class="v">${st.stats.segs}</span>`,
    `<span class="k">买卖点</span><span class="v">${st.stats.points}</span>`,
    `<span class="warn">末 1 笔 / 1 段为虚线＝未确认</span>`,
  ];
  setStatus(parts.join(''));
}

/**
 * 把画面推到第 k 根。
 * 数据是「整段重喂」而不是增量追加：图表库的可见区间会跟着末根走，
 * 正好就是回放要的效果 —— 最新一根永远在右边。
 */
function setFrame(k) {
  const r = STATE.replay;
  const n = STATE.full.bars.length;
  if (!n) return;
  const kk = Math.max(r.from, Math.min(Math.round(k), n));
  r.k = kk;

  const dsp = (STATE.header && STATE.header.displayScale) || 1;
  STATE.bars = STATE.full.bars.slice(0, kk);
  STATE.struct = frameAt(STATE.full.bars, dsp, kk, {
    code: STATE.code, period: STATE.period,
  });

  STATE.chart.setSymbol({ ticker: STATE.code, pricePrecision: 2, volumePrecision: 0 });
  // setSymbol 会把右偏移重置成默认值（贴住末根），用户的缩放与视线会丢。
  // 同步放回去即可：实测重载是异步渲染，但滚动状态是立即写入并被渲染采用的，
  // 不需要等下一帧（等反而会闪一下）。
  applyReplayView();
  paintStructure();
  updateHint();
  replayStatus();
  resetExplain();
  syncTransport();
  // 渲染落地后（60ms）再检查视线，见 scheduleViewFix 的注释
  scheduleViewFix();
}

/**
 * 把回放的视线放回去。
 *
 * 回放每帧都 setSymbol 重载，重载会把「右侧偏移」重置成默认值 —— 表现就是
 * 用户刚拖到半年前，下一根 K 线一来画面弹回最右边。所以每帧都要恢复：
 *
 *   bar  ：缩放级别。重载本身会保留，但显式设一次更稳（首帧要设成默认值）。
 *   back ：末根到可见右端的根数。>0 说明在看历史。
 *
 * 为什么纠偏要延迟到 60ms 后，而不是同步调或放在回调里：
 *   - 同步调 scrollToDataIndex 会被随后的渲染结果覆盖（实测连播 100% 失败）；
 *   - 放在 onVisibleRangeChange 回调里也不行：scrollToDataIndex 自己会同步
 *     触发一次回调，那次回调的 to 已经「看起来对了」，于是标记被清掉，
 *     紧接着渲染落地又把它推回末根，最终视图还是跳走。
 * 所以这里只在 setFrame 记下期望值，由 scheduleViewFix 在渲染结束后检查一次。
 */
function applyReplayView() {
  const chart = STATE.chart;
  const r = STATE.replay;
  if (!chart || !r.on) return;
  // 不在这里 setBarSpace：重载本身会保留缩放（实测），强制设置反而会把用户
  // 刚滚出来的缩放级别按回旧值。缩放只由 enterReplay 与 onZoom 负责。
  r.wantTo = (r.k - 1) - Math.max(0, r.view.back);
}

/** scrollToDataIndex 会在右边缘留一点空白，to 比目标大几根，容差按根数算。 */
const REPLAY_SCROLL_PAD = 4;
/** 等渲染落地的延时。连播最快 8 根/秒（125ms/帧），60ms 在帧内。 */
const REPLAY_FIX_DELAY = 60;
/** 程序 scrollToDataIndex 之后的静默期，挡掉它自己触发的 onScroll。 */
const REPLAY_PROG_GUARD = 160;

/**
 * 渲染结束后检查一次视线。不对就纠。
 *
 * 时序是这里唯一的难点：重载（setSymbol）本身只触发 onVisibleRangeChange，
 * 而拖动会额外触发 onScroll —— 这是区分「库自己重置」与「用户拖走」的
 * 唯一可靠信号（实测：重载 → 仅 onVisibleRangeChange；scrollByDistance →
 * 两者都触发）。所以用户意图只从 onScroll / onZoom 读，
 * 重载引起的变化一概不记。
 */
function scheduleViewFix() {
  const r = STATE.replay;
  if (!r.on || r.view.back <= 0) return;
  clearTimeout(r.fixTimer);
  r.fixTimer = setTimeout(() => {
    if (!r.on || r.view.back <= 0) return;
    const chart = STATE.chart;
    if (!chart) return;
    const want = (r.k - 1) - Math.max(0, r.view.back);
    const to = chart.getVisibleRange().to;
    if (Math.abs(to - want) > REPLAY_SCROLL_PAD) {
      r.progUntil = Date.now() + REPLAY_PROG_GUARD;
      chart.scrollToDataIndex(want);
    }
  }, REPLAY_FIX_DELAY);
}

/** 记录「用户把视线拖到哪了」。只在用户真的动了滚动条/滚轮时调用。 */
function captureUserView(chart) {
  const r = STATE.replay;
  const bs = chart.getBarSpace();
  if (bs && bs.bar > 0) r.view.bar = bs.bar;
  const to = chart.getVisibleRange().to;
  r.view.back = Math.max(0, Math.min((r.k - 1) - to, r.k - 1));
}

/** 订阅视图变化。只用 onScroll / onZoom 判定用户意图，见 scheduleViewFix。 */
function watchReplayView() {
  const chart = STATE.chart;
  if (!chart || !chart.subscribeAction) return;
  const userDid = () => {
    const r = STATE.replay;
    if (!r.on) return;
    if (Date.now() < (r.progUntil || 0)) return;   // 是程序自己滚的
    captureUserView(chart);
  };
  chart.subscribeAction('onScroll', userDid);
  chart.subscribeAction('onZoom', userDid);
}

/** 一键回到最新（End 键 / 工具条按钮）。 */
function followLatest() {
  const r = STATE.replay;
  if (!r.on) return;
  r.view.back = 0;
  clearTimeout(r.fixTimer);
  // back=0 时没有「要纠到的位置」，必须显式滚回末根，否则视图会停在原处
  r.progUntil = Date.now() + REPLAY_PROG_GUARD;
  STATE.chart.scrollToDataIndex(r.k - 1);
}

function enterReplay(spanBars) {
  const n = STATE.full.bars.length;
  if (n < MIN_BARS + 20) {
    setStatus('<span class="warn">K 线不足 ' + (MIN_BARS + 20) + ' 根，回放没有意义</span>');
    return;
  }
  if (STATE.nest.on) exitNest();

  const span = spanBars == null ? 300 : Number(spanBars);
  const from = span > 0 ? Math.max(MIN_BARS, n - span) : MIN_BARS;
  const r = STATE.replay;
  r.on = true;
  r.from = from;
  r.k = from;
  r.acc = 0;
  r.last = 0;
  r.playing = false;
  r.view.bar = REPLAY_BAR_SPACE;
  r.view.back = 0;

  // 窗口宽度固定：回放时不该因为缩放进进出出而跳动
  STATE.chart.setBarSpace(REPLAY_BAR_SPACE);
  if ($('rpSpan')) $('rpSpan').value = String(span);
  $('replayToggle').classList.add('on');
  dockOn();
  setFrame(from);
}

function exitReplay(opt) {
  const r = STATE.replay;
  if (!r.on) return;
  r.on = false;
  pauseReplay();
  r.acc = 0;
  // 按钮状态与 on 必须同步：换股票时是静默退出，只改 on 不改按钮，
  // 会留下一个「亮着但没生效」的开关
  $('replayToggle').classList.remove('on');
  if (opt && opt.silent) { dockOn(); return; }

  STATE.bars = STATE.full.bars;
  STATE.struct = STATE.full.struct;
  STATE.chart.setSymbol({ ticker: STATE.code, pricePrecision: 2, volumePrecision: 0 });
  paintStructure();
  statusRow();
  renderDecision();
  updateHint();
  resetExplain();
  dockOn();
  syncTransport();
  if (STATE.nest.on) refreshNest();
}

function loopReplay(ts) {
  const r = STATE.replay;
  if (!r.on || !r.playing) return;
  if (!r.last) r.last = ts;
  // 切到后台再回来 ts 会一次跳好几秒，钳住，否则回来时直接跑到末尾
  const dt = Math.min(ts - r.last, 250);
  r.last = ts;
  r.acc += (dt / 1000) * r.speed;
  if (r.acc >= 1) {
    const step = Math.floor(r.acc);
    r.acc -= step;
    setFrame(r.k + step);
    if (r.k >= STATE.full.bars.length) { pauseReplay(); return; }
  }
  r.raf = requestAnimationFrame(loopReplay);
}

function playReplay() {
  const r = STATE.replay;
  if (!r.on) enterReplay();
  if (r.k >= STATE.full.bars.length) setFrame(r.from);   // 播完了再点＝从头再来
  r.playing = true;
  r.last = 0;
  cancelAnimationFrame(r.raf);
  r.raf = requestAnimationFrame(loopReplay);
  syncTransport();
}

function pauseReplay() {
  const r = STATE.replay;
  r.playing = false;
  cancelAnimationFrame(r.raf);
  r.raf = 0;
  syncTransport();
}

function togglePlay() {
  if (STATE.replay.playing) pauseReplay();
  else playReplay();
}

function stepReplay(d) {
  const r = STATE.replay;
  if (!r.on) return;
  pauseReplay();
  setFrame(r.k + d);
}

function setupReplayUI() {
  const btn = $('replayToggle');
  btn.addEventListener('click', () => {
    if (STATE.replay.on) exitReplay();
    else enterReplay(Number($('rpSpan').value) || 300);
  });

  $('rpPlay').addEventListener('click', togglePlay);
  $('rpPrev').addEventListener('click', () => stepReplay(-1));
  $('rpNext').addEventListener('click', () => stepReplay(1));

  $('rpRange').addEventListener('input', (e) => {
    // 先把值读出来再暂停：pauseReplay 里的 syncTransport 会把滑块位置
    // 按当前帧写回去，读晚了拿到的就是被覆盖的旧值（拖动会"弹回去"）
    const k = Number(e.target.value);
    pauseReplay();
    setFrame(k);
  });

  $('rpSpeed').addEventListener('change', (e) => {
    STATE.replay.speed = Number(e.target.value) || 4;
  });

  $('rpSpan').addEventListener('change', (e) => {
    enterReplay(Number(e.target.value) || 300);
  });

  const follow = $('rpFollow');
  if (follow) follow.addEventListener('click', followLatest);
  $('rpExit').addEventListener('click', () => exitReplay());

  // 空格播放/暂停、左右单步、Esc 退出（Esc 若正锁着解释层，先解解释层）
  document.addEventListener('keydown', (e) => {
    if (!STATE.replay.on) return;
    const tag = (e.target && e.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    if (e.key === ' ') { e.preventDefault(); togglePlay(); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); stepReplay(-1); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); stepReplay(1); }
    else if (e.key === 'End') { e.preventDefault(); followLatest(); }
    else if (e.key === 'Escape' && !STATE.pinned) exitReplay();
  });

  syncTransport();
}

/* ---------------- 区间套 ---------------- */

const NEST_MAX_CHIPS = 40;

function exitNest() {
  STATE.nest.on = false;
  $('nestToggle').classList.remove('on');
  STATE.nest.bands = [];
  STATE.nest.res = null;
  dockOn();
  paintStructure();
}

async function getHigher(code, period) {
  const key = `${code}|${period}`;
  const cache = STATE.nest.cache;
  if (cache.has(key)) return cache.get(key);
  const [barRes, struct] = await Promise.all([
    loadBars(`${DATA_BASE}/kline/${period}/${code}.cb.gz`),
    loadStruct(`${DATA_BASE}/chan/${period}/${code}.json`).catch(() => null),
  ]);
  const pack = { bars: barRes.bars, struct };
  // 只留最近 8 份，切股票不至于把内存吃满
  if (cache.size >= 8) cache.delete(cache.keys().next().value);
  cache.set(key, pack);
  return pack;
}

async function refreshNest() {
  const up = UP[STATE.period];
  const code = STATE.code;
  const stamp = `${code}|${STATE.period}`;
  STATE.nest.key = stamp;

  if (!up) {
    STATE.nest.bands = [];
    STATE.nest.res = { ok: false, reason: '月线已经是最大级别，没有上级别可套', bands: [] };
    paintStructure();
    renderNest();
    return;
  }
  if (!STATE.full.struct) {
    STATE.nest.bands = [];
    STATE.nest.res = { ok: false, reason: '主图结构未生成', bands: [] };
    renderNest();
    return;
  }

  renderNest('loading');
  try {
    const pack = await getHigher(code, up);
    if (STATE.nest.key !== stamp || !STATE.nest.on) return;
    const res = buildNest(
      { dates: STATE.full.bars.map((b) => ymdOf(b.timestamp)), struct: STATE.full.struct },
      { dates: pack.bars.map((b) => ymdOf(b.timestamp)), struct: pack.struct },
    );
    STATE.nest.res = res;
    STATE.nest.bands = res.bands || [];
    paintStructure();
    renderNest();
  } catch (e) {
    STATE.nest.bands = [];
    STATE.nest.res = { ok: false, reason: '上级别数据加载失败：' + e.message, bands: [] };
    paintStructure();
    renderNest();
  }
}

/** 画布上只放「当前筛选条件下」的带子；列表与画布共用同一份筛选结果。 */
function shownNestBands() {
  const all = STATE.nest.bands || [];
  return STATE.nest.onlyHot ? all.filter((b) => b.nested) : all;
}

function focusRange(l0, l1) {
  const n = STATE.bars.length;
  if (!n) return;
  const span = Math.max(24, Math.round((l1 - l0 + 1) * 1.35));
  const w = $('chart').clientWidth || 1200;
  const bar = Math.max(1.2, Math.min(48, (w - 64) / span));
  STATE.chart.setBarSpace(bar);
  // scrollToDataIndex(x) 把 x 顶到右边缘，实测可见区间 = [x-span+1, x]
  STATE.chart.scrollToDataIndex(Math.min(n - 1, l1 + Math.round(span * 0.06)));
}

function renderNest(mode) {
  const box = $('nestList');
  const head = $('nestHead');
  const up = UP[STATE.period];

  if (mode === 'loading') {
    head.innerHTML = `<b>区间套</b> · 正在加载${up ? PERIOD_CN[up] : ''}结构…`;
    box.innerHTML = '';
    return;
  }

  const res = STATE.nest.res;
  if (!res) { head.innerHTML = '<b>区间套</b>'; box.innerHTML = ''; return; }
  if (!res.ok) {
    head.innerHTML = `<b>区间套</b> · <span class="warn">${res.reason}</span>`;
    box.innerHTML = '';
    return;
  }

  const bands = shownNestBands();
  const st = res.stats;
  // 超出次级别数据范围的段单独报，否则几十段「不共振」会被读成「次级别不配合」
  const oor = st.outOfRange
    ? `<span class="warn" title="这些段早于${PERIOD_CN[STATE.period]}数据的起点，无法判定，不计入上面两个数">另有 ${st.outOfRange} 段超出「${PERIOD_CN[STATE.period]}」范围</span>`
    : '';
  head.innerHTML = `<b>区间套</b> · 主图${PERIOD_CN[STATE.period]} ← 上级别${PERIOD_CN[up]}背驰 `
    + `<b>${st.high}</b> 段 · 共振 <b>${st.nested}</b> 段 ${oor}`
    + `<label class="nswitch"><input type="checkbox" id="nestOnlyHot"${STATE.nest.onlyHot ? ' checked' : ''}>仅共振</label>`;

  const bars = STATE.bars;
  const slice = bands.slice(-NEST_MAX_CHIPS);
  box.innerHTML = slice.map((b, i) => {
    const d0 = bars[b.l0] ? fmtDate(ymdOf(bars[b.l0].timestamp)) : '';
    const d1 = bars[b.l1] ? fmtDate(ymdOf(bars[b.l1].timestamp)) : '';
    const kind = b.side > 0 ? '底背驰' : '顶背驰';
    const tag = b.nested ? '<i class="hot">套</i>' : '';
    const pts = b.lowerPoints.length ? `<em>一类点 ${b.lowerPoints.length}</em>` : '';
    return `<button class="nchip${b.nested ? ' hot' : ''}" data-i="${bands.length - slice.length + i}"`
      + ` title="${kind} · 面积比 ${(b.ratio / 100).toFixed(2)} · ${b.trend ? '趋势' : '盘整'}背驰">`
      + `${tag}<span class="nd">${d0} → ${d1}</span>`
      + `<span class="nr">${(b.ratio / 100).toFixed(2)}</span>${pts}</button>`;
  }).join('') || '<span class="nempty">当前没有符合条件的区间</span>';

  // 列表按「筛选后」下标回连到原 band
  box.querySelectorAll('.nchip').forEach((el) => {
    el.addEventListener('click', () => {
      const b = bands[Number(el.dataset.i)];
      if (b) focusRange(b.l0, b.l1);
    });
  });
  const cb = $('nestOnlyHot');
  if (cb) {
    cb.addEventListener('change', () => {
      STATE.nest.onlyHot = cb.checked;
      paintStructure();
      renderNest();
    });
  }
}

async function enterNest() {
  if (!UP[STATE.period]) {
    setStatus('<span class="warn">月线已是最大级别，没有上级别可套（区间套需要两个级别）</span>');
    STATE.nest.on = false;
    $('nestToggle').classList.remove('on');
    return;
  }
  if (STATE.replay.on) exitReplay();
  STATE.nest.on = true;
  $('nestToggle').classList.add('on');
  dockOn();
  await refreshNest();
}

function setupNestUI() {
  $('nestToggle').addEventListener('click', () => {
    if (STATE.nest.on) exitNest();
    else enterNest();
  });
  $('nestClose').addEventListener('click', () => exitNest());
}

function paintNest() {
  const chart = STATE.chart;
  if (!chart || !STATE.nest.on || !STATE.nest.bands.length) return;
  for (const s of makeNestSpecs(shownNestBands(), STATE.bars)) {
    const id = chart.createOverlay({
      name: s.name, points: s.points, extendData: s.extendData,
      lock: true, zLevel: s.zLevel,
    });
    if (id) STATE.overlayIds.push(id);
  }
}

/* ---------------- 搜索 ---------------- */

const HITS_MAX = 12;

function setupSearch() {
  const q = $('q');
  const hits = $('hits');
  let items = [];
  let sel = -1;

  const close = () => { hits.classList.remove('on'); sel = -1; };

  const choose = (s) => {
    q.value = `${s.code}  ${s.name}`;
    close();
    load(s.code, STATE.period);
  };

  function render() {
    const v = q.value.trim().toLowerCase();
    if (!v) { close(); hits.innerHTML = ''; return; }
    // 匹配优先级：代码包含 > 中文名包含 > 拼音首字母前缀（gzmt）> 全拼包含（maotai）
    const found = STATE.symbols
      .filter((s) => s.code.toLowerCase().includes(v)
        || (s.name || '').toLowerCase().includes(v)
        || (s.py || '').startsWith(v)
        || (s.pyf || '').includes(v))
      .slice(0, HITS_MAX);
    items = found;
    sel = found.length ? 0 : -1;
    if (!found.length) {
      hits.innerHTML = '<div class="empty">没有匹配的标的</div>';
      hits.classList.add('on');
      return;
    }
    hits.innerHTML = found.map((s, i) =>
      `<div class="hit${i === sel ? ' sel' : ''}" data-i="${i}">
         <span class="n">${s.name || '—'}</span><span class="c">${s.code}</span>
       </div>`).join('');
    hits.classList.add('on');
  }

  q.addEventListener('input', render);

  q.addEventListener('keydown', (e) => {
    if (!hits.classList.contains('on')) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      sel = Math.min(sel + 1, items.length - 1);
      render();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      sel = Math.max(sel - 1, 0);
      render();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (items[sel]) choose(items[sel]);
      else {
        // 允许输入形如 600519 / 600519.SH / "600519.SH 贵州茅台"
        const m = q.value.trim().toUpperCase().match(/^(\d{6})(?:\.(SH|SZ|BJ))?/);
        if (m) {
          const c = m[2] ? `${m[1]}.${m[2]}`
            : m[1] + (m[1].startsWith('6') ? '.SH' : (m[1].startsWith('8') || m[1].startsWith('4') ? '.BJ' : '.SZ'));
          close();
          load(c, STATE.period);
        }
      }
    } else if (e.key === 'Escape') {
      close();
    }
  });

  hits.addEventListener('mousedown', (e) => {
    const d = e.target.closest('.hit');
    if (d && items[+d.dataset.i]) choose(items[+d.dataset.i]);
  });

  q.addEventListener('blur', () => setTimeout(close, 120));
}

async function loadSymbols() {
  try {
    const r = await fetch(`${DATA_BASE}/meta/symbols.json`);
    STATE.symbols = await r.json();
  } catch {
    STATE.symbols = [];
  }
}

/** 全市场回测统计：非关键路径，失败静默（决策面板回退旧文案），到货后重渲染。 */
async function loadBacktest() {
  try {
    const r = await fetch(`${DATA_BASE}/meta/backtest.json`, { cache: 'no-cache' });
    if (!r.ok) return;
    STATE.backtest = await r.json();
    renderDecision();
  } catch { /* 本地无该文件或网络失败：保持 null */ }
}

/* ---------------- 开关 ---------------- */

function setupTools() {
  document.querySelectorAll('.chip[data-k]').forEach((btn) => {
    btn.classList.toggle('on', !!STATE.show[btn.dataset.k]);
    btn.addEventListener('click', () => {
      if (btn.disabled) return;
      const k = btn.dataset.k;
      STATE.show[k] = !STATE.show[k];
      btn.classList.toggle('on', STATE.show[k]);
      paintStructure();
      updateHint();
    });
  });
}

/** MACD 开关。它不属于 overlay 图层（是独立 pane），所以单独走一条路径。 */
function setupMacdToggle() {
  const btn = $('macdToggle');
  if (!btn) return;
  const on = localStorage.getItem('chan.macd') === '1';
  if (on) showMacd(STATE.chart, 96);
  btn.classList.toggle('on', on);
  btn.addEventListener('click', () => {
    const now = toggleMacd(STATE.chart, 96);
    btn.classList.toggle('on', now);
    localStorage.setItem('chan.macd', now ? '1' : '0');
    // 副图增减改变了主图高度，解释层的像素判定要跟着重算
    if (STATE.chart) STATE.chart.resize();
  });
}

function setupPeriods() {
  document.querySelectorAll('#periods button').forEach((btn) => {
    btn.classList.toggle('on', btn.dataset.p === STATE.period);
    btn.addEventListener('click', () => {
      document.querySelectorAll('#periods button').forEach((b) => b.classList.remove('on'));
      btn.classList.add('on');
      load(STATE.code, btn.dataset.p);
    });
  });
}

/* ---------------- 启动 ---------------- */

(async function boot() {
  try {
    registerChanOverlays(KC);
    // 副图指标要在建图之前注册：v10 的 createIndicator 只认已注册的名字
    registerMacd(KC, () => STATE.bars);
    STATE.chart = initChart();
    setupSearch();
    setupTools();
    setupMacdToggle();
    setupPeriods();
    setupExplain();
    setupDecisionToggle();
    setupReplayUI();
    watchReplayView();
    setupNestUI();
    $('q').value = STATE.code;

    // 容器尺寸变化（窗口缩放、解释层面板开关）都要通知图表重算布局。
    // 用 ResizeObserver 而不是 window.resize：面板宽度变化时窗口尺寸不变，
    // 只监听 window 会漏掉这种情况，表现为右侧 K 线被裁掉一截。
    if (window.ResizeObserver) {
      let pending = 0;
      const ro = new ResizeObserver(() => {
        cancelAnimationFrame(pending);
        pending = requestAnimationFrame(() => STATE.chart && STATE.chart.resize());
      });
      ro.observe(document.querySelector('.chart-wrap'));
    } else {
      window.addEventListener('resize', () => STATE.chart && STATE.chart.resize());
    }

    await loadSymbols();
    loadBacktest(); // 不 await：统计行到货后自行重渲染，不阻塞首屏
    await load(STATE.code, STATE.period);
  } catch (e) {
    fatal(e.message + '\n' + (e.stack || ''));
    $('mask').classList.remove('on');
  }

  // 调试句柄：控制台或回归测试页可直接驱动，避免只能靠点击验证
  window.CHAN = {
    state: STATE,
    load,
    paint: paintStructure,
    overlays: () => STATE.chart.getOverlays(),
    // 回放/区间套的驱动入口：页面冒烟测试直接调这些，不靠点按钮
    enterReplay, exitReplay, setFrame, playReplay, pauseReplay, stepReplay,
    followLatest, replayView: () => STATE.replay.view,
    enterNest, exitNest, focusRange, refreshNest,
    macd: { isOn: () => isMacdOn(STATE.chart), set: (v) => (v ? showMacd(STATE.chart, 96) : hideMacd(STATE.chart)) },
  };
})();
