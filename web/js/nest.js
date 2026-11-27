/**
 * 区间套：上级别的背驰段，落到次级别上找同一方向的背驰。
 *
 * 缠论里「区间套」说的是：大级别出现背驰后，到次级别去定位那段背驰走势，
 * 如果次级别在同一时间区间里也背驰，两个级别的结论指向同一处，
 * 这个位置才值得动手。反过来只有上级别背驰就进场，等于用大级别的信号
 * 去赌一个小级别的入场点，位置会差很多。
 *
 * 实现上就是一个映射 + 一次筛选，没有玄学：
 *   1. 把上级别背驰的 B 段（离极值最近的那一笔）映射成主图上的 K 线区间；
 *   2. 在主图结构里找「同方向、且整笔落在该区间内」的背驰；
 *   3. 有 → 套成立（共振），没有 → 只有上级别背驰。
 *
 * 级别对应关系只往前走一格，因为数据只有日/周/月三档：
 *   主图日线 → 上级别周线（日线正是周线的次级别，链路完整）
 *   主图周线 → 上级别月线（周线是月线的次级别，链路完整）
 *   主图月线 → 没有上级别
 * 所以日线与周线两种视角下，区间套都是真区间套，不是拿同级别凑数。
 */

/** 主图周期 → 上级别周期 */
/**
 * 级别链。30 分钟的上司是日线（日线一笔 ≈ 30 分钟一个走势类型），
 * 这正是区间套「主图级别 ← 上一级别」的定义，不是随便配的对照关系。
 */
export const UP = { min30: 'day', day: 'week', week: 'month', month: null };
export const PERIOD_CN = { min30: '30 分钟', day: '日线', week: '周线', month: '月线' };

/** 第一个 date > v 的下标 */
function upperBound(arr, v) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] <= v) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * 上级别第 i 根 K 线覆盖的主图 K 线区间 [lo, hi]。
 *
 * 周线 bar 的日期是周五，它覆盖的日线是从「上一根周线之后的第一根」到
 * 「日期 ≤ 本周五的最后一根」。用日期二分而不是比例换算，
 * 因为停牌、上市首周这些情况会让两边根数对不上。
 */
export function cover(lowerDates, higherDates, i) {
  const last = lowerDates.length - 1;
  const prev = i > 0 ? higherDates[i - 1] : -Infinity;
  const lo = prev === -Infinity ? 0 : Math.min(upperBound(lowerDates, prev), last);
  const hi = Math.max(lo, Math.min(upperBound(lowerDates, higherDates[i]) - 1, last));
  return [lo, hi];
}

/**
 * @param {object} lower  { dates:number[], struct }  主图（次级别）
 * @param {object} higher { dates:number[], struct }  上级别
 * @returns {{ok:boolean, reason?:string, bands:Array, stats?:object}}
 */
export function buildNest(lower, higher) {
  const ls = lower && lower.struct;
  const hs = higher && higher.struct;
  if (!ls) return { ok: false, reason: '主图结构未生成，无从对照', bands: [] };
  if (!hs) return { ok: false, reason: '上级别结构未生成（该股未覆盖此周期）', bands: [] };

  const ld = lower.dates || [];
  const hd = higher.dates || [];
  if (!ld.length || !hd.length) return { ok: false, reason: '缺少 K 线日期，无法映射级别', bands: [] };

  const hbis = hs.bis || [];
  const hdiv = hs.divergences || [];
  if (!hdiv.length) return { ok: false, reason: '上级别没有背驰段，没有可套的对象', bands: [] };

  const lbis = ls.bis || [];
  const ldiv = ls.divergences || [];
  const lpts = ls.points || [];

  // 次级别只覆盖一段时间（30 分钟由同花顺提供，约 3 年 / 5900 根），
  // 早于这段起点的上级别背驰段根本没有对应 K 线可比，不能算「不共振」——
  // 那会把「没数据」说成「次级别不配合」，是会误导人的结论。
  const loDate = ld[0];
  const hiDate = ld[ld.length - 1];
  let outOfRange = 0;

  const bands = [];
  for (let k = 0; k < hdiv.length; k++) {
    const d = hdiv[k];
    const j = d[1];
    const B = hbis[j];
    if (!B) continue;

    if (hd[B[1]] < loDate || hd[B[0]] > hiDate) { outOfRange++; continue; }

    const [l0, l1] = [cover(ld, hd, B[0])[0], cover(ld, hd, B[1])[1]];
    if (l1 < l0) continue;

    const side = d[2];

    // 次级别里整笔落在区间内的同向背驰
    const lowerDivs = [];
    for (let q = 0; q < ldiv.length; q++) {
      const e = ldiv[q];
      const b = lbis[e[1]];
      if (!b) continue;
      if (e[2] !== side) continue;
      if (b[0] >= l0 && b[1] <= l1) lowerDivs.push(q);
    }

    // 次级别的一类买卖点（背驰点的落地形态），同样要同向且落在区间内
    const lowerPoints = [];
    for (let q = 0; q < lpts.length; q++) {
      const p = lpts[q];
      if (p[2] !== 1 || p[1] !== side) continue;
      if (p[0] >= l0 && p[0] <= l1) lowerPoints.push(q);
    }

    bands.push({
      k,
      // 上级别这一段本身
      hb0: B[0], hb1: B[1],
      side,
      ratio: d[3],
      peak: d[4],
      trend: d[5] === 1,
      l0, l1,
      nested: lowerDivs.length > 0,
      lowerDivs,
      lowerPoints,
    });
  }

  bands.sort((a, b) => a.l1 - b.l1);

  return {
    ok: true,
    bands,
    stats: {
      high: bands.length,
      // 上级别背驰段总数。校验用：high + outOfRange 必须 ≤ 它，
      // 否则说明有段被重复计入或漏算
      highTotal: hdiv.length,
      // 落在次级别数据范围之外、因此无法判定的段数（30 分钟视图下通常不少）
      outOfRange,
      nested: bands.filter((b) => b.nested).length,
      // 共振里最硬的那种：次级别不仅背驰，还落成了一类买卖点
      confirmed: bands.filter((b) => b.lowerPoints.length > 0).length,
    },
  };
}
