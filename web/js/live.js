/**
 * 实时出题（浏览器端）：pipeline/build_quiz.py 的出题逻辑移植。
 *
 * 分工
 * ----
 * 内置 300 题是「可复现、可分享、离线可看」的固定卷子：题目自带结构快照，
 * 不依赖 K 线文件，加载快，适合当作业和教材配套。但它只有 300 道，做过一遍
 * 就没了；题型也固定在七种。
 *
 * 实时题是「无限量、每次都新」的练习：浏览器里现算结构、现出题。因为
 * web/js/chan.js 与 Python 引擎逐字段一致（tools/verify_chan_js.mjs，
 * 全量 17,751 个标的、2,308 万根 K 线零差异），实时题和内置题用的是同一套
 * 判据，不存在「两边答案口径不同」的问题。
 *
 * 关键约束（照抄 build_quiz.py，改动前先读那里）
 * ------------------------------------------------
 * 1) 必须**在截断序列上重算结构**。用全量结构回答「只画到第 N 根」的图，
 *    随机截断点上笔 44.6% / 线段 48.5% / 笔中枢 61.2% 与图上不是同一套。
 * 2) 窗口左端吸附到笔的起点，否则要么裁剪出错的几何、要么左边空一截。
 * 3) 展示价舍入后 ZG ≤ ZD 的题直接弃（全市场约 0.7%），矩形退化成一条线。
 * 4) 宁可不出一题，也不出半对半错的题。
 */

import { computeStruct, disp, area } from './chan.js';
import { loadBars } from './decode.js';

export const PERIOD_WIN = { day: 300, week: 200, month: 120 };
export const PERIOD_MIN_BARS = { day: 900, week: 260, month: 130 };
const PERIOD_LEVEL = {
  day: ['日线', '30分钟', '周线'],
  week: ['周线', '日线', '月线'],
  month: ['月线', '周线', '季线'],
};

export const TYPE_CN = {
  trend: '走势类型', level: '级别判断', point: '买卖点',
  zs: '中枢区间', bi: '笔的判定', fx: '分型识别', div: '背驰判断',
};

// 题型配比（与内置题库同比例），按权重装袋后洗牌，保证不会连续十几题同类型
const MIX = { trend: 6, level: 5, point: 5, zs: 4, bi: 4, fx: 3, div: 3 };
const PERIOD_MIX = { day: 3, week: 1, month: 1 };

const MARGIN = 3;      // 目标至少离窗口右端 3 根，避免问到还在走的单元
const CTX = 60;        // 目标左侧至少留 60 根上下文
const CACHE_BARS = 24; // K 线缓存只留几十只，够连答几十题，不至于吃满内存
const CACHE_STRUCT = 8;

/* ---------------- 小工具 ---------------- */

function mulberry32(a) {
  return function rnd() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled(arr, rnd) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** 与 Python f"{x}" 一致的数字写法：整数会带 .0，其余原样。 */
const num = (v) => (Number.isInteger(v) ? v.toFixed(1) : String(v));

function fd(d, period) {
  const s = String(d);
  if (period === 'month') return `${s.slice(0, 4)}-${s.slice(4, 6)}`;
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
}

/* ---------------- 窗口 ---------------- */

/** 窗口左端吸附到笔的起点（build_quiz.snap_window）。 */
export function snapWindow(bis, N, win) {
  const target = N - win + 1;
  const lim = N - CTX - 40;
  for (const b of bis) {
    if (b.b0 >= target && b.b0 <= lim) return b.b0;
  }
  return null;
}

/** 结构裁到窗口内，下标改为窗口相对坐标（build_quiz.clip_struct）。 */
export function clipStruct(st, w0, N, dsp) {
  const W = N - w0;
  const cb = (x) => {
    const x0 = x.b0 - w0, x1 = x.b1 - w0;
    if (x0 < 0 || x1 > W) return null;
    return [x0, x1, x.dir, disp(x.p0, dsp), disp(x.p1, dsp)];
  };
  const cz = (x) => {
    const x0 = x.b0 - w0, x1 = x.b1 - w0;
    if (x0 < 0 || x1 > W) return null;
    return [x0, x1, disp(x.zd, dsp), disp(x.zg, dsp), x.n];
  };
  return {
    bis: st.bis.map(cb).filter(Boolean),
    segs: st.segs.map(cb).filter(Boolean),
    zhongshus: st.zs.map(cz).filter(Boolean),
    zhongshusSeg: st.zsSeg.map(cz).filter(Boolean),
    fractals: st.fractals.filter((f) => f.bar >= w0 && f.bar <= N)
      .map((f) => [f.bar - w0, f.type, disp(f.price, dsp)]),
    points: st.pts.filter((p) => p.bar >= w0 && p.bar <= N)
      .map((p) => [p.bar - w0, p.side, p.kind, disp(p.price, dsp), p.ratio]),
  };
}

/* ---------------- 七种题型 ---------------- */

function qTrend(st, bars, w0, N, dsp, period) {
  const zs = st.zs.filter((z) => z.b1 <= N - MARGIN && z.b0 >= w0 + CTX);
  if (zs.length < 2) return null;
  const a = zs[zs.length - 2], b = zs[zs.length - 1];
  let ans;
  if (b.zd > a.zg) ans = 0;
  else if (b.zg < a.zd) ans = 1;
  else ans = 2;

  const pa = disp(a.zg, dsp), pb = disp(b.zd, dsp);
  const grid = (z) => `${num(disp(z.zd, dsp))} – ${num(disp(z.zg, dsp))}`;
  const span = (z) => `${fd(bars[z.b0].date, period)} 至 ${fd(bars[z.b1].date, period)}`;

  let judge;
  if (ans === 0) {
    judge = `后一个中枢的最低点 ${num(pb)} 高于前一个中枢的最高点 ${num(pa)}，`
      + '两个中枢的区间完全不重叠，且后一个整体抬高 —— 上涨趋势。';
  } else if (ans === 1) {
    judge = `后一个中枢的最高点 ${num(pb)} 低于前一个中枢的最低点 ${num(pa)}，`
      + '两个中枢的区间完全不重叠，且后一个整体下移 —— 下跌趋势。';
  } else {
    judge = `后一个中枢的价格带 ${grid(b)} 与前一个中枢的 ${grid(a)} 有重叠，`
      + '两个中枢没有形成明确的抬升或下移 —— 按本项目口径判为盘整。';
  }

  return {
    stem: '这段走势属于哪一种类型？',
    options: ['上涨趋势', '下跌趋势', '盘整'],
    answer: ans,
    show: { bi: true, seg: false, zs: false, zsseg: false, fx: false, bs: false },
    reveal: { bi: true, seg: true, zs: true, zsseg: false, fx: false, bs: false },
    band: null,
    explain: [
      { t: 'h', v: '判定依据：最近两个笔中枢的区间关系' },
      { t: 'kv', k: `前一个中枢（${span(a)}）`, v: grid(a) },
      { t: 'kv', k: `后一个中枢（${span(b)}）`, v: grid(b) },
      { t: 'p', v: judge },
      { t: 'note', v: '中枢的区间在形成时就由前三笔固定下来，之后延伸不再改变，'
        + '所以这个比较在任何时点得到的结论都一致。' },
      { t: 'note', v: '注意：这里比较的是<b>笔中枢</b>，它严格说是次级别中枢。'
        + '判断更大级别的走势，要看线段中枢或切到更高周期。' },
    ],
  };
}

function qLevel(st, bars, w0, N, dsp, period, rnd) {
  const pool = [];
  for (const z of st.zs) {
    if (z.b1 <= N - MARGIN && z.b0 >= w0 + CTX && z.n >= 3) pool.push(['bi', z]);
  }
  for (const z of st.zsSeg) {
    if (z.b1 <= N - MARGIN && z.b0 >= w0 + CTX && z.n >= 3) pool.push(['seg', z]);
  }
  if (!pool.length) return null;
  const [kind, z] = pool[Math.floor(rnd() * pool.length)];

  const [cur, sub, big] = PERIOD_LEVEL[period];
  const ans = kind === 'bi' ? 1 : 0;
  const nUnit = z.n;   // b1 被裁到「最后触及价格带」的 K 线，不能再按区间数单元

  const judge = kind === 'bi'
    ? `这个矩形的价格带由<b>连续 3 笔</b>的重叠部分确定（之后延伸至共 ${nUnit} 笔）。`
      + `三笔重叠构成的是<b>次级别</b>中枢：${cur}图上的笔，对应${sub}级别的一段走势。`
    : `这个矩形的价格带由<b>连续 3 段线段</b>的重叠部分确定（之后延伸至共 ${nUnit} 段）。`
      + `三段重叠构成的是<b>本级别</b>中枢：${cur}图上的线段，就是${cur}级别本身的走势。`;

  return {
    stem: '图中这个中枢属于哪个级别？',
    options: [`本级别（${cur}级别中枢）`, `次级别（${sub}级别中枢）`, `更大一级（${big}级别中枢）`],
    answer: ans,
    show: { bi: true, seg: true, zs: true, zsseg: false, fx: false, bs: false },
    reveal: { bi: true, seg: true, zs: true, zsseg: true, fx: false, bs: false },
    band: [z.b0 - w0, z.b1 - w0],
    explain: [
      { t: 'h', v: '判定依据：构成中枢的单元是什么' },
      { t: 'kv', k: '中枢价格带', v: `${num(disp(z.zd, dsp))} – ${num(disp(z.zg, dsp))}` },
      { t: 'kv', k: '中枢跨度',
        v: `${fd(bars[z.b0].date, period)} 至 ${fd(bars[z.b1].date, period)}`
          + `（共 ${nUnit} ${kind === 'bi' ? '笔' : '段'}）` },
      { t: 'p', v: judge },
      { t: 'note', v: '这是本项目的核心口径，也是最容易搞混的地方：中枢的定义是'
        + '「三个连续<b>次级别走势类型</b>重叠」，不是「三笔」。'
        + '笔是线段的次级别，所以笔中枢是次级别中枢；'
        + '线段才是当前级别的走势类型，段中枢才是本级别中枢。' },
    ],
  };
}

function qPoint(st, bars, w0, N, dsp, period) {
  const pool = st.pts.filter((p) => w0 + CTX <= p.bar && p.bar <= N - MARGIN);
  if (!pool.length) return null;
  const p = pool[Math.floor(pool.length / 2)];
  const kind = p.kind, side = p.side, ref = p.ref;
  const sideCn = side > 0 ? '买' : '卖';
  const ans = kind - 1;

  const lines = [{ t: 'h', v: `判定依据：${'一二三'[kind - 1]}类${sideCn}点的定义` }];
  if (kind === 1) {
    const dv = st.divs.find((d) => d.j === ref);
    if (dv) {
      const a = st.bis[dv.i], b = st.bis[dv.j];
      lines.push(
        { t: 'kv', k: '对比的两笔',
          v: `${fd(bars[a.b0].date, period)}→${fd(bars[a.b1].date, period)}`
            + `（${num(disp(a.p0, dsp))}→${num(disp(a.p1, dsp))}）` },
        { t: 'kv', k: '本笔',
          v: `${fd(bars[b.b0].date, period)}→${fd(bars[b.b1].date, period)}`
            + `（${num(disp(b.p0, dsp))}→${num(disp(b.p1, dsp))}）` },
        { t: 'kv', k: 'MACD 同向柱面积比', v: `${dv.ratio.toFixed(2)}（阈值 0.80）` },
        { t: 'p', v: `本笔价格创出新${side > 0 ? '低' : '高'}，`
          + `但 MACD 同向柱面积只有前一笔的 ${dv.ratio.toFixed(2)}，低于 0.80 —— `
          + `力度衰竭，构成${side > 0 ? '底' : '顶'}背驰。` },
        { t: 'p', v: dv.kind === 'trend'
          ? '两笔端点不在同一个中枢内，属<b>趋势背驰</b>，可靠性最强。'
          : '两笔端点仍在同一个中枢的覆盖范围内，属<b>盘整背驰</b>，可靠性弱于趋势背驰。' },
      );
    }
  } else if (kind === 2) {
    lines.push(
      { t: 'p', v: '二类点是「一类点的确认」：一类点出现后价格第一次回调，'
        + '回落不破一类点的极值。图中这个位置是回调的终点，'
        + `低点${side > 0 ? '高于' : '低于'}此前一类${sideCn}点的极值，所以成立。` },
      { t: 'note', v: '二类点的信息量弱于一类点：它只是把一类点再确认一次，'
        + '位置往往紧挨着一类点，实战里单独看它的意义不大。' },
    );
  } else {
    const z = st.zs[ref];
    if (z) {
      const gate = num(disp(side > 0 ? z.zg : z.zd, dsp));
      const here = num(disp(p.price, dsp));
      lines.push(
        { t: 'kv', k: '被突破的中枢',
          v: `${num(disp(z.zd, dsp))} – ${num(disp(z.zg, dsp))}` },
        { t: 'kv', k: '回抽的端点',
          v: `${here}（中枢${side > 0 ? '上' : '下'}沿 ${gate}）` },
        { t: 'p', v: `价格${side > 0 ? '向上' : '向下'}离开中枢后回抽，`
          + `回抽的端点 ${here} ${side > 0 ? '仍高于' : '仍低于'}`
          + `中枢${side > 0 ? '上' : '下'}沿 ${gate}，`
          + `没有回到中枢区间内 —— 突破被回抽确认，构成三${sideCn}。` },
        { t: 'note', v: '三类点的关键是「回抽不回中枢」。如果回抽又回到区间里，'
          + '那只是中枢延伸，不构成三类点。' },
      );
    }
  }

  return {
    stem: `虚线标记的位置是一个${sideCn}点。按缠论定义，它属于第几类${sideCn}点？`,
    options: [`一类${sideCn}点`, `二类${sideCn}点`, `三类${sideCn}点`],
    answer: ans,
    show: { bi: true, seg: false, zs: true, zsseg: false, fx: false, bs: false },
    reveal: { bi: true, seg: false, zs: true, zsseg: false, fx: false, bs: true },
    band: null,
    mark: p.bar - w0,
    markSide: side,
    explain: lines,
  };
}

/**
 * 中枢区间题：刻意扫全窗口挑**价格带最宽**的那个中枢，而不是随机挑。
 * 三个高点常常只差一两分钱，价格带窄时四个选项在图上根本分不开，题目会
 * 退化成「凭像素读价」。命中率从 44% 提到九成以上，也顺带保证图最好看。
 */
function qZs(st, bars, w0, N, dsp, period) {
  const pool = [];
  for (const z of st.zs) {
    if (z.n < 3 || z.b1 > N - MARGIN || z.b0 < w0 + CTX) continue;
    const seg = st.bis.slice(z.i0, z.i0 + 3);
    if (seg.length < 3) continue;
    const hi = Math.max(...seg.map((b) => Math.max(b.p0, b.p1)));
    const lo = Math.min(...seg.map((b) => Math.min(b.p0, b.p1)));
    pool.push({ z, seg, w: Math.min(hi - z.zg, z.zd - lo) });
  }
  pool.sort((x, y) => y.w - x.w);

  let chosen = null;
  for (const it of pool) {
    const { z, seg } = it;
    const zg = disp(z.zg, dsp), zd = disp(z.zd, dsp);
    const hi = Math.max(...seg.map((b) => Math.max(b.p0, b.p1)));
    const lo = Math.min(...seg.map((b) => Math.min(b.p0, b.p1)));
    const opts = [zg, zd, disp(hi, dsp), disp(lo, dsp)];
    if (new Set(opts).size < 4 || zg <= zd) continue;
    // 四个选项在图上必须真的能区分，否则这题考的是目测而不是定义
    const sv = opts.slice().sort((a, b) => a - b);
    let minGap = Infinity;
    for (let k = 0; k < 3; k++) minGap = Math.min(minGap, sv[k + 1] - sv[k]);
    if (minGap < zg * 0.006) continue;
    chosen = { z, seg, zg, zd, hi, lo, opts };
    break;
  }
  if (!chosen) return null;
  const { z, seg, zg, zd, hi, lo, opts } = chosen;

  const rows = seg.map((b, k) => ({
    t: 'kv',
    k: `第 ${k + 1} 笔（${fd(bars[b.b0].date, period)}→${fd(bars[b.b1].date, period)}）`,
    v: `${num(disp(Math.min(b.p0, b.p1), dsp))} – ${num(disp(Math.max(b.p0, b.p1), dsp))}`,
  }));

  return {
    stem: '阴影区间内这三笔形成了中枢，它的上沿 ZG 是多少？',
    options: opts.map((v) => v.toFixed(2)),
    answer: 0,
    show: { bi: true, seg: false, zs: false, zsseg: false, fx: false, bs: false },
    reveal: { bi: true, seg: false, zs: true, zsseg: false, fx: false, bs: false },
    band: [z.b0 - w0, z.b1 - w0],
    explain: [
      { t: 'h', v: '判定依据：ZG = min(前三笔的高点)' },
      ...rows,
      { t: 'p', v: `三笔高点的最小值 = <b>ZG ${num(zg)}</b>（中枢上沿）；`
        + `三笔低点的最大值 = ZD ${num(zd)}（中枢下沿）。` },
      { t: 'p', v: `另外两个选项是常见误选：${num(disp(hi, dsp))} 是这三笔的最高点，`
        + `${num(disp(lo, dsp))} 是这三笔的最低点 —— 它们都只是区间极值，不是重叠区的边界。` },
      { t: 'note', v: '中枢取的是<b>公共重叠</b>部分，所以是「高点取最小、低点取最大」，'
        + '不是取极值。这一点搞反，画出来的中枢会大一整圈。' },
    ],
  };
}

/** 笔的判定：正例=真笔，负例=顶底之间不足 1 根独立 K 线。 */
function qBi(st, bars, w0, N, dsp, period, rnd) {
  const fx = st.fractals;
  const pos = [], neg = [];
  const biset = new Set(st.bis.map((b) => `${b.b0}|${b.b1}`));
  for (let k = 0; k < fx.length - 1; k++) {
    const a = fx[k], b = fx[k + 1];
    if (a.bar < w0 + CTX || b.bar > N - MARGIN) continue;
    const gap = b.m - a.m - 1;
    if (gap < 1) neg.push([a, b]);
    else if (biset.has(`${a.bar}|${b.bar}`)) pos.push([a, b]);
  }
  if (!pos.length && !neg.length) return null;
  const useNeg = neg.length > 0 && (!pos.length || rnd() < 0.3);
  const [a, b] = useNeg ? neg[Math.floor(neg.length / 2)] : pos[Math.floor(pos.length / 2)];

  const ta = a.type === 1 ? '顶' : '底';
  const tb = b.type === 1 ? '顶' : '底';
  let ans, judge;
  if (useNeg) {
    ans = 2;
    judge = `两个分型之间只隔着 ${b.m - a.m - 1} 根独立 K 线。`
      + '成笔要求顶底之间<b>至少 1 根独立 K 线</b>（合并后索引差 ≥ 2），'
      + '这里不满足，所以<b>不构成笔</b>。';
  } else {
    ans = b.type === 1 ? 0 : 1;
    judge = `这是一个${ta}分型接${tb}分型，方向${ans === 0 ? '向上' : '向下'}；`
      + `两者之间隔着 ${b.m - a.m - 1} 根独立 K 线，满足「至少 1 根」的要求；`
      + `且${ans === 0 ? '顶高于底' : '底低于顶'}，所以构成一笔。`;
  }

  return {
    stem: '阴影区间的两端是两个分型。这一段构成一笔吗？若构成，方向是什么？',
    options: ['向上笔', '向下笔', '不构成笔'],
    answer: ans,
    show: { bi: false, seg: false, zs: false, zsseg: false, fx: false, bs: false },
    reveal: { bi: true, seg: false, zs: false, zsseg: false, fx: true, bs: false },
    band: [a.bar - w0, b.bar - w0],
    explain: [
      { t: 'h', v: '判定依据：方向 + 间隔 + 价格关系' },
      { t: 'kv', k: `左端（${fd(bars[a.bar].date, period)}）`,
        v: `${ta}分型 ${num(disp(a.price, dsp))}` },
      { t: 'kv', k: `右端（${fd(bars[b.bar].date, period)}）`,
        v: `${tb}分型 ${num(disp(b.price, dsp))}` },
      { t: 'kv', k: '中间的独立 K 线', v: `${b.m - a.m - 1} 根（要求 ≥ 1）` },
      { t: 'p', v: judge },
      { t: 'note', v: '「独立 K 线」是包含合并<b>之后</b>的根数，不是原始 K 线根数。'
        + '原始图上数出 3 根，合并后可能只剩 1 根，这也是假笔最常见的来源。' },
    ],
  };
}

function qFx(st, bars, w0, N, dsp, period, rnd) {
  const merged = st.merged;
  const one2one = merged.map((m) => m.i0 === m.i1);
  const fmap = new Map(st.fractals.map((f) => [f.m, f]));

  const pos = [], neg = [];
  for (let m = 1; m < merged.length - 1; m++) {
    const bar = merged[m].i0;
    if (bar < w0 + CTX || bar > N - MARGIN) continue;
    // 有包含关系时，图上「三根」与合并后不是一一对应，会歧义，直接跳过
    if (!(one2one[m - 1] && one2one[m] && one2one[m + 1])) continue;
    const a = merged[m - 1], mid = merged[m], c = merged[m + 1];
    if (fmap.has(m)) { pos.push(m); continue; }
    // 负例必须是「外包线」：一个方向更极端、另一个方向也更极端
    const topOnly = mid.hi > a.hi && mid.hi > c.hi;
    const botOnly = mid.lo < a.lo && mid.lo < c.lo;
    if (topOnly && mid.lo < Math.min(a.lo, c.lo)) neg.push([m, 'top']);
    else if (botOnly && mid.hi > Math.max(a.hi, c.hi)) neg.push([m, 'bot']);
  }
  if (!pos.length) return null;
  const useNeg = neg.length > 0 && rnd() < 0.35;

  let m, ans, judge;
  if (useNeg) {
    const [mm, which] = neg[Math.floor(neg.length / 2)];
    m = mm;
    ans = 2;
    const a = merged[m - 1], mid = merged[m], c = merged[m + 1];
    if (which === 'top') {
      judge = `中间这根的高点 ${num(disp(mid.hi, dsp))} 确实是三根里最高的，`
        + `但它的低点 ${num(disp(mid.lo, dsp))} 比左右两根都低 —— `
        + '顶分型要求<b>高点更高、低点也更高</b>，只满足一半，所以不是分型。';
    } else {
      judge = `中间这根的低点 ${num(disp(mid.lo, dsp))} 确实是三根里最低的，`
        + `但它的高点 ${num(disp(mid.hi, dsp))} 比左右两根都高 —— `
        + '底分型要求<b>低点更低、高点也更低</b>，只满足一半，所以不是分型。';
    }
  } else {
    m = pos[Math.floor(pos.length / 2)];
    const f = fmap.get(m);
    ans = f.type === 1 ? 0 : 1;
    const a = merged[m - 1], mid = merged[m], c = merged[m + 1];
    judge = ans === 0
      ? `中间这根高点 ${num(disp(mid.hi, dsp))} 高于左右两根，`
        + `低点 ${num(disp(mid.lo, dsp))} 也高于左右两根 —— 顶分型。`
      : `中间这根低点 ${num(disp(mid.lo, dsp))} 低于左右两根，`
        + `高点 ${num(disp(mid.hi, dsp))} 也低于左右两根 —— 底分型。`;
  }

  const a = merged[m - 1], mid = merged[m], c = merged[m + 1];
  return {
    stem: '阴影里这三根 K 线，中间那根是什么分型？',
    options: ['顶分型', '底分型', '都不是（不满足分型定义）'],
    answer: ans,
    show: { bi: false, seg: false, zs: false, zsseg: false, fx: false, bs: false },
    reveal: { bi: true, seg: false, zs: false, zsseg: false, fx: true, bs: false },
    band: [a.i0 - w0, c.i1 - w0],
    explain: [
      { t: 'h', v: '判定依据：中间根与左右两根的高低点关系' },
      { t: 'kv', k: '三根高点',
        v: `${num(disp(a.hi, dsp))} / ${num(disp(mid.hi, dsp))} / ${num(disp(c.hi, dsp))}` },
      { t: 'kv', k: '三根低点',
        v: `${num(disp(a.lo, dsp))} / ${num(disp(mid.lo, dsp))} / ${num(disp(c.lo, dsp))}` },
      { t: 'p', v: judge },
      { t: 'note', v: '分型必须<b>高低点同时</b>满足。只看高点就把「外包线」判成顶分型，'
        + '是初学最常见的错。这三根在做包含处理前后是一一对应的，'
        + '所以图上数出的根数就是算法用的根数。' },
    ],
  };
}

function qDiv(st, bars, w0, N, dsp, period, rnd) {
  const bis = st.bis, hist = st.hist;
  const pool = [];
  for (const d of st.divs) {
    const a = bis[d.i], b = bis[d.j];
    if (a.b0 >= w0 + CTX && b.b1 <= N - MARGIN) {
      pool.push([d.i, d.j, d.kind === 'trend' ? 'trend' : 'cons']);
    }
  }
  const poolKeys = new Set(pool.map((x) => `${x[0]}|${x[1]}`));
  const negatives = [];
  for (let i = 0; i < bis.length - 2; i++) {
    const a = bis[i], b = bis[i + 2];
    if (a.b0 < w0 + CTX || b.b1 > N - MARGIN) continue;
    if (a.dir !== b.dir) continue;
    if (poolKeys.has(`${i}|${i + 2}`)) continue;
    const arA = area(hist, a.b0, a.b1, a.dir);
    const arB = area(hist, b.b0, b.b1, b.dir);
    if (arA <= 0 || arB <= 0) continue;
    negatives.push([i, i + 2, arB / arA]);
  }
  if (!pool.length && !negatives.length) return null;

  const useNeg = negatives.length > 0 && (!pool.length || rnd() < 0.35);
  const [i, j] = useNeg
    ? negatives[Math.floor(negatives.length / 2)].slice(0, 2)
    : pool[Math.floor(pool.length / 2)].slice(0, 2);

  const a = bis[i], b = bis[j];
  const arA = area(hist, a.b0, a.b1, a.dir);
  const arB = area(hist, b.b0, b.b1, b.dir);
  const up = b.dir > 0;
  const newExt = up ? b.p1 > a.p1 : b.p1 < a.p1;
  const r = Math.round((arB / arA) * 100) / 100;

  let ans, judge;
  if (!newExt) {
    ans = 2;
    judge = `本笔终点 ${num(disp(b.p1, dsp))} 并没有${up ? '突破' : '跌破'}前一笔的 `
      + `${num(disp(a.p1, dsp))}，价格没有创出新${up ? '高' : '低'}。`
      + '背驰的定义要求<b>先创新极值</b>，这一条不满足，所以不构成背驰。';
  } else if (r >= 0.8) {
    ans = 2;
    judge = `价格虽然创出新${up ? '高' : '低'}，但 MACD 同向柱面积比是 ${r.toFixed(2)}，`
      + '不低于 0.80 的阈值 —— 力度没有衰竭，这是<b>加速</b>而不是背驰。';
  } else {
    const hit = pool.find((x) => x[0] === i && x[1] === j);
    const kind = hit ? hit[2] : 'cons';
    ans = kind === 'trend' ? 0 : 1;
    judge = `价格创出新${up ? '高' : '低'}（${num(disp(a.p1, dsp))} → `
      + `${num(disp(b.p1, dsp))}），而 MACD 同向柱面积只有前一笔的 ${r.toFixed(2)}，`
      + '低于 0.80 —— 新极值 + 力度衰竭，两条同时成立，构成背驰。'
      + (kind === 'trend'
        ? '两笔端点不在同一个中枢内，属<b>趋势背驰</b>。'
        : '两笔端点仍在同一个中枢的覆盖范围内，属<b>盘整背驰</b>，可靠性弱于趋势背驰。');
  }

  return {
    stem: `图中标注的两笔同向（${up ? '上涨' : '下跌'}）。`
      + `前一笔的 MACD 同向柱面积为 ${Math.round(arA)}，本笔为 ${Math.round(arB)}（同一口径的相对单位）。`
      + '本笔是否构成背驰？',
    options: ['构成趋势背驰', '构成盘整背驰', '不构成背驰'],
    answer: ans,
    show: { bi: true, seg: false, zs: true, zsseg: false, fx: false, bs: false },
    reveal: { bi: true, seg: false, zs: true, zsseg: false, fx: false, bs: false },
    band: [a.b0 - w0, b.b1 - w0],
    // 与内置题库同构：verify_quiz.py 的第 2 层（答案可复算）要靠它交叉验证
    meta: { ratio: r, newExt: !!newExt,
      kind: ans === 0 ? 'trend' : ans === 1 ? 'cons' : 'none' },
    explain: [
      { t: 'h', v: '判定依据：两个条件必须同时成立' },
      { t: 'kv', k: '条件一 · 创新极值',
        v: `前笔终点 ${num(disp(a.p1, dsp))} → 本笔终点 ${num(disp(b.p1, dsp))}`
          + `（${newExt ? '是' : '否'}）` },
      { t: 'kv', k: '条件二 · 面积比',
        v: `${Math.round(arB)} / ${Math.round(arA)} = ${r.toFixed(2)}（要求 < 0.80）` },
      { t: 'p', v: judge },
      { t: 'note', v: '只看价格新低会把「越跌越猛」的主跌段全标成买点；只看面积萎缩会把所有'
        + '横盘缩量都标成背驰。两个条件缺一不可，这正是面积法相对单纯看价格的价值。' },
    ],
  };
}

const BUILDERS = {
  trend: qTrend, level: qLevel, point: qPoint,
  zs: qZs, bi: qBi, fx: qFx, div: qDiv,
};

/* ---------------- 出题源 ---------------- */

/**
 * 创建一个实时出题源。
 *
 * opt.dataBase  数据基址（默认同源 /data/out）
 * opt.seed      随机种子。给定种子时同一题的股票/窗口可复现，便于把某道题
 *               的链接发出去对照（页面会把它写回 URL）。
 */
export function createLiveSource({ dataBase = '/data/out', seed = 0 } = {}) {
  const base = String(dataBase).replace(/\/+$/, '');
  const rnd = mulberry32((seed | 0) || ((Date.now() ^ 0x5f3759df) & 0x7fffffff));
  const barsCache = new Map();
  const structCache = new Map();
  const pools = {};
  let symbols = null;
  let bag = [];
  let periodBag = [];
  let counter = 0;
  let lastErr = null;

  function refillBag() {
    bag = [];
    for (const [t, w] of Object.entries(MIX)) for (let i = 0; i < w; i++) bag.push(t);
    bag = shuffled(bag, rnd);
  }
  function refillPeriod() {
    periodBag = [];
    for (const [p, w] of Object.entries(PERIOD_MIX)) for (let i = 0; i < w; i++) periodBag.push(p);
    periodBag = shuffled(periodBag, rnd);
  }

  async function loadSymbols() {
    if (symbols) return symbols;
    const res = await fetch(`${base}/meta/symbols.json`, { cache: 'force-cache' });
    if (!res.ok) throw new Error(`股票列表加载失败：HTTP ${res.status}`);
    symbols = await res.json();
    const est = (s, p) => (p === 'day' ? s.bars : Math.floor(s.bars / (p === 'week' ? 5 : 21)));
    for (const p of Object.keys(PERIOD_WIN)) {
      pools[p] = symbols.filter((s) => s.bars >= PERIOD_MIN_BARS[p]
        && est(s, p) >= PERIOD_WIN[p] + 80);
    }
    return symbols;
  }

  async function getBars(code, period) {
    const key = `${code}|${period}`;
    if (barsCache.has(key)) {
      const v = barsCache.get(key);
      barsCache.delete(key);
      barsCache.set(key, v);          // 命中即提到队尾（LRU）
      return v;
    }
    const p = loadBars(`${base}/kline/${period}/${code}.cb.gz`).then((r) => ({
      bars: r.bars,
      dsp: r.header.displayScale || 1,
    }));
    barsCache.set(key, p);
    if (barsCache.size > CACHE_BARS) barsCache.delete(barsCache.keys().next().value);
    return p;
  }

  function getStruct(code, period, N, bars, dsp) {
    const key = `${code}|${period}|${N}`;
    if (structCache.has(key)) {
      const v = structCache.get(key);
      structCache.delete(key);
      structCache.set(key, v);
      return v;
    }
    // 截断重算：题目问的是「只画到第 N 根时」的结构，不是全量结构
    const st = computeStruct(bars.slice(0, N + 1), dsp);
    structCache.set(key, st);
    if (structCache.size > CACHE_STRUCT) structCache.delete(structCache.keys().next().value);
    return st;
  }

  async function attempt(period, qtype) {
    const pool = pools[period];
    if (!pool || !pool.length) return null;
    const sym = pool[Math.floor(rnd() * pool.length)];
    const { bars, dsp } = await getBars(sym.code, period);
    const win = PERIOD_WIN[period];
    if (bars.length < win + 62 + CTX) return null;

    const lo = win + 60;
    const N = lo + Math.floor(rnd() * Math.max(bars.length - 2 - lo, 1));
    const st = getStruct(sym.code, period, N, bars, dsp);
    const w0 = snapWindow(st.bis, N, win);
    if (w0 == null) return null;

    const q = BUILDERS[qtype](st, bars, w0, N, dsp, period, rnd);
    if (!q) return null;

    const snap = clipStruct(st, w0, N, dsp);
    // 展示价舍入后 ZG ≤ ZD：矩形退化成一条线，题目不可解
    if (snap.zhongshus.concat(snap.zhongshusSeg).some((z) => z[3] <= z[2])) return null;
    if (!snap.bis.length) return null;

    // 选项整体打乱，答案索引随之移动
    const order = shuffled([...q.options.keys()], rnd);
    q.options = order.map((i) => q.options[i]);
    q.answer = order.indexOf(q.answer);

    counter += 1;
    return {
      ...q,
      id: `live-${counter}`,
      live: true,
      type: qtype,
      typeCn: TYPE_CN[qtype],
      code: sym.code,
      name: sym.name,
      period,
      w0,
      w1: N,
      struct: snap,
    };
  }

  return {
    seed,
    async init() {
      await loadSymbols();
      if (!bag.length) refillBag();
      if (!periodBag.length) refillPeriod();
      return {
        stocks: Object.fromEntries(Object.entries(pools).map(([p, v]) => [p, v.length])),
      };
    },
    /** 现场出一题。失败会换股票/题型重试，连续失败才抛错。 */
    async next(tries = 40) {
      await this.init();
      lastErr = null;
      for (let t = 0; t < tries; t++) {
        if (!bag.length) refillBag();
        if (!periodBag.length) refillPeriod();
        const qtype = bag[bag.length - 1];
        const period = periodBag[periodBag.length - 1];
        try {
          const q = await attempt(period, qtype);
          if (q) {
            bag.pop();
            periodBag.pop();
            return q;
          }
        } catch (e) {
          // 单只股票取数失败（文件缺失/网络抖动）不该让整页停下来，换一只继续
          lastErr = e;
        }
        bag.pop();
        periodBag.pop();
      }
      throw new Error(`实时出题连续 ${tries} 次没有成功${lastErr ? `：${lastErr.message}` : ''}`);
    },
  };
}
