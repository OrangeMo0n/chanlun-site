/**
 * 缠论引擎（浏览器端）：pipeline/chan/*.py 的逐行移植。
 *
 * 为什么要有这一份
 * ----------------
 * 离线导出（data/out/chan）只能表达「全量数据算出来的结构」。它无法回答
 * 「图上只画到第 N 根时，当时的结构长什么样」—— 而后者恰恰是出题、回放、
 * 区间套全部依赖的东西（实测随机截断点上笔 44.6% / 线段 48.5% / 笔中枢
 * 61.2% 与全量结构不一致，见 docs/06 §1）。要么在服务端逐题预算，要么把
 * 算法搬到浏览器。后者顺带解锁了逐笔回放与任意截断的结构快照。
 *
 * 口径一致性
 * ----------
 * 这里是**移植**，不是重写：函数名、参数默认值、边界条件、遍历顺序都与
 * Python 版一一对应。任何一处「顺手优化」都会让浏览器算出的结构与离线
 * 导出的结构分叉，而分叉在图上表现为「这条笔的位置差一点点」—— 看不出错，
 * 只是每道题都对不上答案。tools/verify_chan_js.mjs 做逐字段比对。
 *
 * 价格口径
 * --------
 * 内部一律用定点整数（×100），与 Python 相同：浮点比较会让「差一分钱笔
 * 不成立」这类问题变得不可复现。对外输出（结构数组）转展示价。
 * 输入的 K 线是展示价（decode.js 已乘过 displayScale），用 toIntBars 还原
 * 成定点整数 —— 这一步是无损的：展示价本身由整数除以 100 再乘 dsp 得到，
 * 乘回去取整即可复原。
 */

export const CHAN_VERSION = 'chan-v1';
export const PRICE_SCALE = 100;

export const PARAMS = {
  bi: 'old',
  biMinGap: 1,
  zs: 'bi',
  zsSeg: 'seg',
  seg: 'pivot-confirm',
  segConfirm: 1,
  bs: 'macd-area',
  bsRatio: 0.8,
  macd: '12,26,9',
};

export const SCHEMA = {
  // strength 分型力度（覆盖度口径）：顶分型 K3 收盘跌破 K1 最低为正（阴吞，
  // 强）；底分型 K3 收盘升破 K1 最高为正（阳吞，强）。-1<s<0 收盘仍在 K1
  // 区间内（多为中继）。与 build.py 的 SCHEMA 严格同步。
  fractals: ['bar', 'type', 'price', 'strength'],
  bis: ['bar0', 'bar1', 'dir', 'p0', 'p1'],
  zhongshus: ['bar0', 'bar1', 'zd', 'zg', 'n'],
  zhongshusSeg: ['bar0', 'bar1', 'zd', 'zg', 'n'],
  segs: ['bar0', 'bar1', 'dir', 'p0', 'p1'],
  points: ['bar', 'side', 'kind', 'price', 'ratio', 'ref'],
  divergences: ['i', 'j', 'side', 'ratio', 'peakRatio', 'trend'],
  // 走势类型：[type, dir, state, z0, z1]，口径见下方 classifyTrend
  trendBi: ['type', 'dir', 'state', 'z0', 'z1'],
  trendSeg: ['type', 'dir', 'state', 'z0', 'z1'],
  // 每根笔的合并 K 线索引区间 [m0, m1]，与 bis 同下标
  biMerged: ['m0', 'm1'],
};

const DEFAULT_RATIO = 0.8;
const MIN_AREA = 1e-9;
const MIN_RATIO_FLOOR = 0.08;
const SEG_MIN_BI = 3;
const SEG_CONFIRM = 1;
const MACD_FAST = 12;
const MACD_SLOW = 26;
const MACD_SIGNAL = 9;

/* ---------------- 数值 ---------------- */

/**
 * 与 Python round(x, 2) 等价：对 double 的**精确十进制值**做四舍六入五取偶。
 *
 * 不能直接用 Math.round(x*100)/100：一来少了个别 .005 平局的处理，二来
 * x*100 本身会引入一次额外舍入，正落在 0.5 边界上的值会翻到另一边。
 * 这里走 toFixed(20) 拿精确展开，再手工作十进制舍入 —— 只在输出展示价时
 * 调用，几千次的量级不影响性能。
 */
export function round2(x) {
  if (!Number.isFinite(x)) return x;
  const neg = x < 0;
  const s = Math.abs(x).toFixed(20);
  const dot = s.indexOf('.');
  const digits = s.slice(0, dot) + s.slice(dot + 1, dot + 3).padEnd(2, '0');
  const head = Number(digits);
  const lead = s.charAt(dot + 3);
  const tail = s.slice(dot + 4);
  let r = head;
  if (lead > '5' || (lead === '5' && /[1-9]/.test(tail))) r += 1;
  else if (lead === '5' && head % 2 === 1) r += 1;   // 平局取偶，与 Python 一致
  const out = r / 100;
  return neg ? -out : out;
}

/** 定点整数 -> 展示价（两位小数），与 build.py 的 _disp 同一口径。 */
export function disp(v, dsp) {
  return round2((v / PRICE_SCALE) * dsp);
}

/** 展示价 -> 定点整数。decode.js 的展示价由整数算出，乘回去取整即可复原。 */
export function toInt(price, dsp) {
  return Math.round((price / dsp) * PRICE_SCALE);
}

/** timestamp(ms, UTC) -> 20230715。图表时区固定 UTC，不会串日期。 */
export function dateOf(ts) {
  const d = new Date(ts);
  return d.getUTCFullYear() * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate();
}

/**
 * 把 decode.js 的 K 线转成引擎内部口径（定点整数 + date）。
 * 返回的每根都带 `date`，出题时的文案要用。
 */
export function toIntBars(bars, dsp) {
  const out = new Array(bars.length);
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    out[i] = {
      date: b.date != null ? b.date : dateOf(b.timestamp),
      open: toInt(b.open, dsp),
      high: toInt(b.high, dsp),
      low: toInt(b.low, dsp),
      close: toInt(b.close, dsp),
      volume: b.volume || 0,
    };
  }
  return out;
}

/* ---------------- 形态学：包含处理 / 分型 / 笔 ---------------- */

/**
 * K 线包含关系合并（morphology.merge_inclusive）。
 * 方向判定用「已合并的前一根」与「当前原始 K 线」的高点比较；
 * 包含时向上取高高、向下取低低。
 */
export function mergeInclusive(bars) {
  if (!bars.length) return [];
  const out = [{
    m: 0, i0: 0, i1: 0,
    hi: bars[0].high, lo: bars[0].low,
    hiB: 0, loB: 0,
    dir: 1,
  }];
  let direction = 1;
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i];
    const last = out[out.length - 1];
    const contained =
      (b.high <= last.hi && b.low >= last.lo) ||
      (b.high >= last.hi && b.low <= last.lo);
    if (contained) {
      if (direction === 1) {
        if (b.high > last.hi) { last.hi = b.high; last.hiB = i; }
        if (b.low > last.lo) { last.lo = b.low; last.loB = i; }
      } else {
        if (b.high < last.hi) { last.hi = b.high; last.hiB = i; }
        if (b.low < last.lo) { last.lo = b.low; last.loB = i; }
      }
      last.i1 = i;
    } else {
      direction = b.high > last.hi ? 1 : -1;
      out.push({
        m: out.length, i0: i, i1: i,
        hi: b.high, lo: b.low,
        hiB: i, loB: i,
        dir: direction,
      });
    }
  }
  return out;
}

/**
 * 顶/底分型（morphology.find_fractals）。type 1=顶 -1=底。
 * strength 分型力度：第三根合并K线的收盘相对第一根K线区间的穿透深度，
 * 越正越强（顶分型阴吞 / 底分型阳吞）。合并K线无收盘，取该组合并的
 * 最后一根原始 K 线（i1）的收盘。bars 未传时恒为 0。
 */
export function findFractals(merged, bars = null) {
  const strength = (a, b, ftype) => {
    if (!bars) return 0;
    const span = a.hi - a.lo;
    if (span <= 0) return 0;
    const c3 = bars[b.i1].close;
    return Math.round((ftype === 1 ? (a.lo - c3) : (c3 - a.hi)) / span * 100) / 100;
  };
  const raw = [];
  for (let i = 1; i < merged.length - 1; i++) {
    const a = merged[i - 1], m = merged[i], b = merged[i + 1];
    if (m.hi > a.hi && m.hi > b.hi && m.lo > a.lo && m.lo > b.lo) {
      raw.push({ m: i, type: 1, price: m.hi, bar: m.hiB, hi: m.hi, lo: m.lo,
        strength: strength(a, b, 1) });
    } else if (m.lo < a.lo && m.lo < b.lo && m.hi < a.hi && m.hi < b.hi) {
      raw.push({ m: i, type: -1, price: m.lo, bar: m.loB, hi: m.hi, lo: m.lo,
        strength: strength(a, b, -1) });
    }
  }
  const out = [];
  for (const f of raw) {
    if (out.length && out[out.length - 1].type === f.type) {
      const prev = out[out.length - 1];
      const better = f.type === 1 ? f.price >= prev.price : f.price <= prev.price;
      if (better) out[out.length - 1] = f;
    } else {
      out.push(f);
    }
  }
  return out;
}

/**
 * 老笔（morphology.build_bi）。
 *
 * 历史坑：同向更极端分型替换游标时若不把上一笔终点一并延长，笔与笔之间
 * 会裂开，实测覆盖率从 100% 掉到 69.1%。
 */
export function buildBi(fractals, minGap = 1) {
  const out = [];
  let last = null;
  for (const f of fractals) {
    if (last === null) { last = f; continue; }
    if (f.type === last.type) {
      const better = f.type === 1 ? f.price >= last.price : f.price <= last.price;
      if (better) {
        const tail = out[out.length - 1];
        if (tail && tail.m1 === last.m) {
          tail.m1 = f.m;
          tail.b1 = f.bar;
          tail.p1 = f.price;
        }
        last = f;
      }
      continue;
    }
    if (f.m - last.m - 1 < minGap) continue;
    if (f.type === 1 && f.price <= last.price) continue;
    if (f.type === -1 && f.price >= last.price) continue;
    out.push({
      m0: last.m, m1: f.m,
      b0: last.bar, b1: f.bar,
      dir: f.type === 1 ? 1 : -1,
      p0: last.price, p1: f.price,
    });
    last = f;
  }
  const cleaned = [];
  for (const b of out) {
    if (cleaned.length && b.dir === cleaned[cleaned.length - 1].dir) continue;
    cleaned.push(b);
  }
  return cleaned;
}

/* ---------------- 线段 ---------------- */

function pivotSeries(bis) {
  const xs = [bis[0].p0];
  const dirs = [-bis[0].dir];
  for (const b of bis) { xs.push(b.p1); dirs.push(b.dir); }
  return { xs, dirs };
}

function findPivots(xs, dirs, confirm = SEG_CONFIRM) {
  const n = xs.length;
  const w = confirm * 2;
  const out = [];
  for (let k = w; k < n - w; k++) {
    const d = dirs[k];
    if (d === 1) {
      let ok = true;
      for (let q = 2; q <= w; q += 2) {
        if (!(xs[k] > xs[k - q] && xs[k] > xs[k + q])) { ok = false; break; }
      }
      if (ok) out.push([k, 1]);
    } else if (d === -1) {
      let ok = true;
      for (let q = 2; q <= w; q += 2) {
        if (!(xs[k] < xs[k - q] && xs[k] < xs[k + q])) { ok = false; break; }
      }
      if (ok) out.push([k, -1]);
    }
  }
  return out;
}

function mergeSame(pivots, xs) {
  const out = [];
  for (const [k, t] of pivots) {
    if (out.length && out[out.length - 1][1] === t) {
      const pk = out[out.length - 1][0];
      if ((t === 1 && xs[k] >= xs[pk]) || (t === -1 && xs[k] <= xs[pk])) {
        out[out.length - 1] = [k, t];
      }
      continue;
    }
    out.push([k, t]);
  }
  return out;
}

/**
 * 把极值序列整理成可用的线段端点。
 *
 * 规则 2（间隔不足 min_bi）只能丢点，不能「保留更极端者并沿用旧类型」——
 * 那会把高点的价格配上低点的标签，线段笔数变偶数、方向整段错乱。
 */
function cleanPivots(pivots, xs, minBi = SEG_MIN_BI) {
  let out = mergeSame(pivots, xs);
  let changed = true;
  while (changed && out.length >= 2) {
    changed = false;
    for (let idx = 1; idx < out.length; idx++) {
      if (out[idx][0] - out[idx - 1][0] >= minBi) continue;
      out.splice(idx, 1);
      changed = true;
      break;
    }
    if (changed) out = mergeSame(out, xs);
  }
  return out;
}

function argbest(xs, dirs, lo, hi, kind) {
  let best = hi, bestv = xs[hi];
  for (let k = lo; k < hi; k++) {
    if (dirs[k] !== kind) continue;
    const v = xs[k];
    if ((kind === 1 && v > bestv) || (kind === -1 && v < bestv)) { best = k; bestv = v; }
  }
  return best;
}

function refinePivots(piv, xs, dirs, minBi = SEG_MIN_BI) {
  let out = piv.slice();
  let i = 1;
  let guard = 0;
  const n = xs.length;
  while (i < out.length && guard < 4000) {
    guard++;
    const a = out[i - 1][0];
    const b = out[i][0], tb = out[i][1];
    const limit = i + 1 < out.length ? out[i + 1][0] : n - 1;
    const best = argbest(xs, dirs, a + 1, b, tb);
    if (best === b) { i++; continue; }
    if (a + minBi <= best && best <= limit - minBi) {
      out[i] = [best, tb];
      i++;
      continue;
    }
    if (i + 1 < out.length && best > limit - minBi) {
      out[i] = [best, tb];
      out.splice(i + 1, 1);
      out = mergeSame(out, xs);
      i = Math.max(1, i - 1);
      continue;
    }
    i++;
  }
  return out;
}

/** 线段（segment.build_segs）。返回 [{i0,i1,b0,b1,dir,p0,p1,n}]。 */
export function buildSegs(bis, confirm = SEG_CONFIRM, minBi = SEG_MIN_BI) {
  const n = bis.length;
  if (n < minBi) return [];
  const { xs, dirs } = pivotSeries(bis);
  let piv = cleanPivots(findPivots(xs, dirs, confirm), xs, minBi);
  piv = refinePivots(piv, xs, dirs, minBi);
  if (piv.length < 2) return [];

  const out = [];
  for (let a = 0; a < piv.length - 1; a++) {
    const ka = piv[a][0], ta = piv[a][1];
    const kb = piv[a + 1][0];
    const i0 = ka, i1 = kb - 1;
    if (i1 < i0 || i1 >= n) continue;
    out.push({
      i0, i1,
      b0: bis[i0].b0, b1: bis[i1].b1,
      dir: ta === 1 ? -1 : 1,
      p0: xs[ka], p1: xs[kb],
      n: i1 - i0 + 1,
    });
  }
  return out;
}

/* ---------------- 中枢 ---------------- */

/**
 * 中枢（zhongshu.build_zhongshu）：三单元重叠，延伸至第一根完全脱离的单元。
 *
 * b1（右边界）裁到「价格最后一次触及 [ZD, ZG] 的那根 K 线」—— 纯按单元判定
 * 会把离开中枢的突破段也并进矩形，看图非常反直觉。n 仍按单元口径统计。
 */
export function buildZhongshu(units, bars, minBi = 3) {
  const out = [];
  const n = units.length;
  const rng = (u) => [Math.min(u.p0, u.p1), Math.max(u.p0, u.p1)];
  let i = 0;
  while (i + minBi - 1 < n) {
    const seg = units.slice(i, i + minBi);
    let zg = Infinity, zd = -Infinity;
    for (const b of seg) {
      const [lo, hi] = rng(b);
      if (hi < zg) zg = hi;
      if (lo > zd) zd = lo;
    }
    if (zg <= zd) { i++; continue; }

    let j = i + minBi;
    while (j < n) {
      const [lo, hi] = rng(units[j]);
      if (hi >= zd && lo <= zg) j++;
      else break;
    }

    const startB = units[i].b0;
    const endB = units[j - 1].b1;
    let last = null;
    const stop = Math.min(endB, bars.length - 1);
    for (let k = startB; k <= stop; k++) {
      if (bars[k].high >= zd && bars[k].low <= zg) last = k;
    }
    if (last === null) last = units[i + minBi - 1].b1;

    out.push({
      b0: startB,
      b1: Math.max(last, startB),
      n: j - i,
      zd, zg,
      dir: units[i].dir,
      i0: i,
      i1: j - 1,
    });
    i = j;
  }
  return out;
}

/* ---------------- 走势类型 ---------------- */

/**
 * 与 pipeline/chan/trend.py 同口径：
 *   趋势  最近两个中枢区间整体同向移动（后中枢 ZD > 前中枢 ZG 为上升，
 *         后中枢 ZG < 前中枢 ZD 为下降），区间重叠不构成趋势；
 *   盘整  仅一个中枢，或区间重叠。dir 取进入最后中枢那一笔/段的方向。
 *   state 1=最后中枢吞到最后一个单元（延伸中） 0=已结束 -1=无中枢。
 * 返回 [type, dir, state, z0, z1]：type 1=趋势 0=盘整 -1=无法判定；
 * z0/z1 是参与判定的中枢下标。
 */
export function classifyTrend(zs, nUnits) {
  if (!zs || zs.length === 0) return [-1, 0, -1, -1, -1];
  const z1 = zs[zs.length - 1];
  const state = z1.i1 >= nUnits - 1 ? 1 : 0;
  const k = zs.length - 1;
  if (zs.length === 1) return [0, z1.dir, state, -1, k];
  const z0 = zs[k - 1];
  if (z1.zd > z0.zg) return [1, 1, state, k - 1, k];
  if (z1.zg < z0.zd) return [1, -1, state, k - 1, k];
  return [0, z1.dir, state, k - 1, k];
}

/* ---------------- MACD / 背驰 ---------------- */

function ema(values, n) {
  if (!values.length) return [];
  const k = 2 / (n + 1);
  const out = [values[0]];
  for (let i = 1; i < values.length; i++) out.push(values[i] * k + out[i - 1] * (1 - k));
  return out;
}

/** MACD 12/26/9，hist = 2×(DIF−DEA)（A 股惯例的 2 倍柱）。 */
export function macd(bars, fast = MACD_FAST, slow = MACD_SLOW, signal = MACD_SIGNAL) {
  const closes = bars.map((b) => b.close);
  const ef = ema(closes, fast);
  const es = ema(closes, slow);
  const dif = closes.map((_, i) => ef[i] - es[i]);
  const dea = ema(dif, signal);
  return { dif, dea, hist: dif.map((d, i) => 2 * (d - dea[i])) };
}

/** [b0,b1] 内与方向同号的柱面积绝对值之和。只累加同向柱。 */
export function area(hist, b0, b1, direction) {
  if (!hist || !hist.length) return 0;
  const lo = Math.max(0, b0);
  const hi = Math.min(b1, hist.length - 1);
  if (hi < lo) return 0;
  let s = 0;
  if (direction > 0) {
    for (let k = lo; k <= hi; k++) if (hist[k] > 0) s += hist[k];
  } else {
    for (let k = lo; k <= hi; k++) if (hist[k] < 0) s -= hist[k];
  }
  return s;
}

export function peak(hist, b0, b1, direction) {
  if (!hist || !hist.length) return 0;
  const lo = Math.max(0, b0);
  const hi = Math.min(b1, hist.length - 1);
  let best = 0;
  for (let k = lo; k <= hi; k++) {
    const h = hist[k] * (direction > 0 ? 1 : -1);
    if (h > best) best = h;
  }
  return best;
}

/**
 * 面积法背驰（beichi.find_divergences）。
 *
 * 两个条件必须同时成立：新极值 + 面积比 < 阈值。
 * 只看价格新低会把「越跌越猛」的主跌段全标成买点；只看面积萎缩会把所有
 * 横盘缩量都标成背驰。
 *
 * 趋势/盘整的分类判据是「A、B 两个端点是否都被同一个中枢的 K 线区间覆盖」
 * （早期写成「中枢区间与 [i, j] 有交集」近乎恒真，实测 81 个背驰全被判成趋势）。
 */
export function findDivergences(units, hist, ratioTh = DEFAULT_RATIO, zhongshus = null) {
  const out = [];
  const n = units.length;
  if (n < 3 || !hist || !hist.length) return out;
  const spans = (zhongshus || []).map((z) => [z.b0, z.b1]);

  for (let i = 0; i < n - 2; i++) {
    const j = i + 2;
    const a = units[i], b = units[j];
    const d = a.dir;
    if (b.dir !== d) continue;

    const newExt = d > 0 ? b.p1 > a.p1 : b.p1 < a.p1;
    if (!newExt) continue;

    const arA = area(hist, a.b0, a.b1, d);
    const arB = area(hist, b.b0, b.b1, d);
    if (arA <= MIN_AREA || arB <= MIN_AREA) continue;
    const r = arB / arA;
    if (r >= ratioTh || r < MIN_RATIO_FLOOR) continue;

    const pkA = peak(hist, a.b0, a.b1, d);
    const pkB = peak(hist, b.b0, b.b1, d);
    const pkR = pkA > MIN_AREA ? pkB / pkA : 0;

    // 必须**两个端点**都落在同一个中枢的 K 线区间内才算盘整背驰。
    // 只判一个端点会退化：中枢在笔序列上连续铺满，任意相邻两笔总能碰到某个
    // 中枢，实测茅台 81 个背驰会被判成 81 个趋势背驰，分类完全失效。
    const inside = spans.some(([lo, hi]) => lo <= a.b1 && hi >= b.b1);
    out.push({
      i, j, side: -d, ratio: r, peakRatio: pkR,
      kind: inside ? 'consolidation' : 'trend',
    });
  }
  return out;
}

/* ---------------- 三类买卖点 ---------------- */

function nextSameDir(bis, idx, side) {
  const d = -side;
  for (let k = idx + 2; k < bis.length; k += 2) {
    if (bis[k].dir === d) return k;
  }
  return -1;
}

function validateClass1(bis, c1) {
  const keep = [];
  for (const p of c1) {
    const k = nextSameDir(bis, p.bi, p.side);
    if (k < 0) { keep.push(p); continue; }
    const broke = p.side > 0 ? bis[k].p1 <= p.price : bis[k].p1 >= p.price;
    if (!broke) keep.push(p);
  }
  return keep;
}

/**
 * 三类买卖点（points.build_points）。
 *
 * 三类的脱离方向必须按**价格位置**判（lo > zg / hi < zd），不能按笔方向：
 * 向上突破后第一笔可以是回落笔而整笔仍站在 ZG 之上，按 dir 判会整批漏掉。
 */
export function buildPoints(bis, zsBi, divs) {
  const n = bis.length;
  const c1raw = [];
  for (const d of divs) {
    const j = d.j;
    if (j >= n) continue;
    const b = bis[j];
    c1raw.push({
      bar: b.b1, side: d.side, kind: 1, price: b.p1,
      ratio: Math.trunc(d.ratio * 100),   // 向下取整：ratio 严格 < 0.8，四舍五入会显示 0.80
      bi: j, ref: j,
    });
  }
  const c1 = validateClass1(bis, c1raw);

  const c2 = [];
  for (const p of c1) {
    const k = nextSameDir(bis, p.bi, p.side);
    if (k < 0) continue;
    const b = bis[k];
    const ok = p.side > 0 ? b.p1 > p.price : b.p1 < p.price;
    if (ok) c2.push({ bar: b.b1, side: p.side, kind: 2, price: b.p1, ratio: 0, bi: k, ref: k });
  }

  const c3 = [];
  for (let zi = 0; zi < zsBi.length; zi++) {
    const z = zsBi[zi];
    const k = (z.i1 != null ? z.i1 : -1) + 1;
    if (k >= n) continue;
    const leave = bis[k];
    const lo = Math.min(leave.p0, leave.p1);
    const hi = Math.max(leave.p0, leave.p1);
    if (lo > z.zg) {
      for (let t = k; t < Math.min(k + 3, n); t++) {
        const b = bis[t];
        if (b.dir === -1) {
          if (b.p1 > z.zg) c3.push({ bar: b.b1, side: 1, kind: 3, price: b.p1, ratio: 0, bi: t, ref: zi });
          break;
        }
      }
    } else if (hi < z.zd) {
      for (let t = k; t < Math.min(k + 3, n); t++) {
        const b = bis[t];
        if (b.dir === 1) {
          if (b.p1 < z.zd) c3.push({ bar: b.b1, side: -1, kind: 3, price: b.p1, ratio: 0, bi: t, ref: zi });
          break;
        }
      }
    }
  }

  // 同一根 K 线上同时成立多类时只留类号小的（一类 > 二类 > 三类）
  const best = new Map();
  for (const p of c1.concat(c2, c3)) {
    const cur = best.get(p.bar);
    if (!cur || p.kind < cur.kind) best.set(p.bar, p);
  }
  return [...best.values()].sort((x, y) => x.bar - y.bar);
}

/* ---------------- 汇总 ---------------- */

/**
 * 在给定 K 线上重算全部结构。`bars` 为展示价数组（decode.js 的输出），
 * `dsp` 为 displayScale。返回值与 build.py 导出的 JSON 同构（价格已转展示价），
 * 另外附带内部量（merged/hist/原始结构）供出题与解释层使用。
 */
export function computeStruct(bars, dsp) {
  const ib = toIntBars(bars, dsp);
  const merged = mergeInclusive(ib);
  const fractals = findFractals(merged, ib);
  const bis = buildBi(fractals);
  const segs = buildSegs(bis);
  const zs = buildZhongshu(bis, ib);
  const zsSeg = buildZhongshu(segs, ib);
  const { hist } = macd(ib);
  const divs = findDivergences(bis, hist, DEFAULT_RATIO, zs);
  const pts = buildPoints(bis, zs, divs);

  return {
    bars: ib,
    merged, fractals, bis, segs, zs, zsSeg, hist, divs, pts,
    // 对外（画图 / 出题快照）的展示价版本，字段顺序与 SCHEMA 一致
    view: {
      fractals: fractals.map((f) => [f.bar, f.type, disp(f.price, dsp), f.strength || 0]),
      bis: bis.map((b) => [b.b0, b.b1, b.dir, disp(b.p0, dsp), disp(b.p1, dsp)]),
      segs: segs.map((s) => [s.b0, s.b1, s.dir, disp(s.p0, dsp), disp(s.p1, dsp)]),
      zhongshus: zs.map((z) => [z.b0, z.b1, disp(z.zd, dsp), disp(z.zg, dsp), z.n]),
      zhongshusSeg: zsSeg.map((z) => [z.b0, z.b1, disp(z.zd, dsp), disp(z.zg, dsp), z.n]),
      points: pts.map((p) => [p.bar, p.side, p.kind, disp(p.price, dsp), p.ratio, p.ref]),
      divergences: divs.map((d) => [d.i, d.j, d.side, Math.trunc(d.ratio * 100),
        Math.trunc(d.peakRatio * 100), d.kind === 'trend' ? 1 : 0]),
      trendBi: classifyTrend(zs, bis.length),
      trendSeg: classifyTrend(zsSeg, segs.length),
      biMerged: bis.map((b) => [b.m0, b.m1]),
    },
    stats: {
      merged: merged.length,
      fractals: fractals.length,
      bis: bis.length,
      segs: segs.length,
      zhongshus: zs.length,
      zhongshusSeg: zsSeg.length,
      divergences: divs.length,
      points: pts.length,
    },
  };
}
