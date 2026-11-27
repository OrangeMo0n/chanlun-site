/**
 * 逐笔回放：把 K 线截断到第 k 根，重算全部结构。
 *
 * 为什么不能「先算全量、再逐根显示」——
 * 那是用未来的数据画过去的图。实测（tools/measure_replay_lag.mjs）：
 * 截断到第 k 根时算出的最后一笔，有 22% 的概率与最终结构不同；
 * 笔中枢有 12%、线段有 31%。这些差异全部集中在**末尾一项**：
 * 同一个截断点上，被改写的项数中位/P90/最大 = 0/1/1，
 * 最早波及的 K 线只到截断点前 1~3 根（线段 6~28 根）。
 *
 * 也就是说「只有尾巴会变」，所以回放时把每个数组的最后一项标成未确认，
 * 其余按实线画 —— 这不是保守起见，是量出来的。
 *
 * 另外实测到一种更狠的情况：前缀里有一项，后来的结构里**根本没有**
 * （平均 0.2~0.8 项/次）。图上画着一条笔，走几根 K 线它就没了。
 * 只标虚线不改语义，但必须让用户看见「虚线＝可能延长，也可能消失」。
 */

import { computeStruct } from './chan.js';

/** 少于这个根数，连一个三笔中枢都凑不出来，回放没有意义。 */
export const MIN_BARS = 60;

/**
 * 在 `bars` 的前 k 根上重算结构，输出与 build.py 导出的 JSON 同构的对象，
 * 以便 makeSpecs / explain / statusRow 全部复用，不需要第二套渲染路径。
 *
 * @param {Array} bars  展示价 K 线（decode.js 的输出，含 timestamp）
 * @param {number} dsp  displayScale
 * @param {number} k    截断根数（含）
 * @returns 结构对象，额外带 provisional / pending / replay 三个字段
 */
export function frameAt(bars, dsp, k, meta = {}) {
  const n = bars.length;
  const kk = Math.max(MIN_BARS, Math.min(Math.floor(k) || 0, n));
  const sub = bars.slice(0, kk);
  if (!sub.length) return null;

  const st = computeStruct(sub, dsp);
  const v = st.view;
  const lastBi = v.bis.length - 1;

  return {
    v: 'chan-v1',
    code: meta.code || '',
    period: meta.period || 'day',
    dsp,
    barsCount: kk,
    firstDate: dateOfBar(sub[0]),
    lastDate: dateOfBar(sub[kk - 1]),
    stats: st.stats,
    fractals: v.fractals,
    bis: v.bis,
    segs: v.segs,
    zhongshus: v.zhongshus,
    zhongshusSeg: v.zhongshusSeg,
    points: v.points,
    divergences: v.divergences,
    // 走势类型也要跟着截断重算：决策面板与操盘演练的评级都读它
    trendBi: v.trendBi,
    trendSeg: v.trendSeg,

    // 每个数组的最后一项都可能被下一根 K 线改写或抹掉
    provisional: {
      bi: lastBi >= 0,
      seg: v.segs.length > 0,
      zs: v.zhongshus.length > 0,
      zsSeg: v.zhongshusSeg.length > 0,
    },
    // 建立在那条未确认笔上的买卖点 / 背驰：画出来，但压暗
    pending: pendingRefs(v, lastBi),
    replay: { k: kk, n },
  };
}

/**
 * 找出引用末尾笔的派生项。
 * 一类/二类点与背驰都挂在笔上（ref = 笔下标），三类点挂在中枢上，不在此列。
 */
function pendingRefs(view, lastBi) {
  const points = [];
  const divs = [];
  if (lastBi < 0) return { points, divs };

  const pts = view.points || [];
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    if ((p[2] === 1 || p[2] === 2) && p[5] === lastBi) points.push(i);
  }
  const dv = view.divergences || [];
  for (let i = 0; i < dv.length; i++) {
    if (dv[i][1] === lastBi) divs.push(i);
  }
  return { points, divs };
}

/** 结构 JSON 里的日期是 20240105 这种整数，K 线对象上是 timestamp。 */
function dateOfBar(b) {
  if (typeof b.date === 'number') return b.date;
  const d = new Date(b.timestamp);
  return d.getUTCFullYear() * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate();
}

/* ---------------- 播放节奏 ---------------- */

/** 可选倍速（根/秒）。8 根/秒以上肉眼已经跟不上，不再提供。 */
export const SPEEDS = [1, 2, 4, 8];

/** 可选的「回放起点」：从末尾往前数多少根。0 = 从头。 */
export const SPANS = [
  { v: 120, label: '最近 120 根' },
  { v: 300, label: '最近 300 根' },
  { v: 800, label: '最近 800 根' },
  { v: 0, label: '全部历史' },
];

/**
 * 步进一帧。返回新的 k 与是否已到末尾。
 * 单独拎出来是为了让「播放到末尾自动停」这条逻辑可测，
 * 不用去驱动 rAF。
 */
export function advance(k, n, playing) {
  if (k >= n) return { k: n, atEnd: true, playing: false };
  const nk = Math.min(k + 1, n);
  return { k: nk, atEnd: nk >= n, playing: playing && nk < n };
}
