/**
 * 操盘演练核心逻辑（纯函数，无 DOM 依赖）。
 *
 * 终极目标的具象化练习：给用户一段叠加了缠论结构的走势，随后 150 根
 * K 线逐根揭开，用户在任意位置买入/卖出；走完后给出盈亏，并评判每次
 * 操作是否合理利用了缠论指标。
 *
 * 评判口径（与决策面板同一套判据）：
 *   买入  贴近买点（≤8 根）或底背驰确认 = 合理；本级别下降且无依据 = 逆势；
 *         盘整贴下沿 = 合理、上沿追买 = 追高；
 *   卖出  贴近卖点或顶背驰 = 合理；大跌 8% 之后才卖 = 追杀；
 *         上升趋势中无卖点离场 = 提前离场。
 *
 * 基准：买入持有；以及「事后完美信号」——复盘窗口内所有买卖点按点机械操作。
 */

const KIND = { 1: '一', 2: '二', 3: '三' };

/** 距离容差：操作点距最近信号的笔根数。 */
const TOL = 8;

/**
 * 评判一次买入。st 为该时刻**截断重算**的结构（frameAt 的输出，无前视），
 * i 为操作 K 线下标，bars 为全量 K 线（只取 close）。
 */
export function gradeBuy(st, i, bars) {
  const pts = st.points || [];
  let last = null;
  for (const p of pts) {
    if (p[0] > i) break;
    if (p[1] === 1) last = p;
  }
  if (last && i - last[0] <= TOL)
    return { g: 1, tag: '顺买点', msg: `贴近${KIND[last[2]] || last[2]}类买点入场（${i - last[0]} 根前确认）` };

  let dvBar = -1, dvRatio = 0;
  for (const d of st.divergences || []) {
    const b = st.bis?.[d[1]]?.[1];
    if (d[2] === 1 && b != null && b <= i && b > dvBar) { dvBar = b; dvRatio = d[3]; }
  }
  if (dvBar >= 0 && i - dvBar <= TOL)
    return { g: 1, tag: '顺背驰', msg: `底背驰确认后入场（面积比 ${dvRatio}%）` };

  const t = st.trendSeg || [];
  const zs = st.zhongshus || [];
  const z = zs.length ? zs[zs.length - 1] : null;
  const c = bars[i].close;
  if (t[0] === 1 && t[1] === -1)
    return { g: -1, tag: '逆势', msg: '本级别下降未破坏，且无买点/背驰支撑 —— 缠论口径不接飞刀' };
  if (t[0] === 0 && z) {
    if (c <= z[2] * 1.02) return { g: 1, tag: '贴下沿', msg: '盘整中贴近中枢下沿买入，符合「下沿找买点」' };
    if (c >= z[3] * 1.02) return { g: -1, tag: '追高', msg: '在盘整中枢上沿追买 —— 突破需三类点确认' };
    return { g: 0, tag: '中枢内', msg: '在盘整中枢区间中段买入，位置与方向依据都不足' };
  }
  return { g: 0, tag: '依据不足', msg: '无近期买点/背驰，走势尚未给出明确依据' };
}

/** 评判一次卖出。 */
export function gradeSell(st, i, bars) {
  const pts = st.points || [];
  let last = null;
  for (const p of pts) {
    if (p[0] > i) break;
    if (p[1] === -1) last = p;
  }
  if (last && i - last[0] <= TOL)
    return { g: 1, tag: '顺卖点', msg: `贴近${KIND[last[2]] || last[2]}类卖点离场（${i - last[0]} 根前确认）` };

  let dvBar = -1;
  for (const d of st.divergences || []) {
    const b = st.bis?.[d[1]]?.[1];
    if (d[2] === -1 && b != null && b <= i && b > dvBar) dvBar = b;
  }
  if (dvBar >= 0 && i - dvBar <= TOL)
    return { g: 1, tag: '顺背驰', msg: '顶背驰出现后离场' };

  let peak = bars[i].close;
  for (let j = Math.max(0, i - 15); j < i; j++) peak = Math.max(peak, bars[j].close);
  if (peak > 0 && bars[i].close / peak < 0.92)
    return { g: -1, tag: '追杀', msg: '已从高点回落逾 8% 才卖出 —— 卖点/背驰早已出现' };

  const t = st.trendSeg || [];
  if (t[0] === 1 && t[1] === 1)
    return { g: 0, tag: '提前离场', msg: '本级别上升未破坏、无卖点/背驰，此时离场缺乏结构依据' };
  return { g: 0, tag: '常规离场', msg: '无近期卖点/背驰，按价格行为离场' };
}

/**
 * 盈亏。actions = [{bar, side}]（side 1=买 -1=卖，按 bar 升序）。
 * 成交价一律取当根收盘；单持仓、只做多。
 */
export function pnlOf(actions, bars, startBar, endBar) {
  let pos = 0, cost = 0, mult = 1; // mult: 累计收益率乘子（每笔全仓）
  const rows = [];
  for (const a of actions) {
    const px = bars[a.bar].close;
    if (a.side === 1 && pos === 0) { pos = 1; cost = px; }
    else if (a.side === -1 && pos === 1) {
      const r = px / cost - 1;
      mult *= 1 + r;
      rows.push({ buy: cost, sell: px, ret: r });
      pos = 0;
    }
  }
  const last = bars[endBar].close;
  const openRet = pos ? last / cost - 1 : 0;
  const totalRet = (mult * (1 + openRet)) - 1;
  return {
    rows, openPos: pos === 1, cost,
    roundTrips: rows.length,
    totalRet,
    buyHold: last / bars[startBar].close - 1,
  };
}

/**
 * 买入点的失效条件（与决策面板/回测同一口径）：
 *   三买 = 收盘跌回中枢（跌破 ZG）；一/二买 = 收盘跌破点价格（前低）。
 * p 为 view.points 行 [bar, side, kind, price, ratio, ref]（ref 指向 zhongshus）。
 * 返回 { px, desc } 或 null（非买点/中枢缺失且无兜底价）。
 */
export function invalidationOf(p, zhongshus) {
  if (p[1] !== 1) return null;
  if (p[2] === 3) {
    const z = (zhongshus || [])[p[5]];
    if (z) return { px: z[3], desc: '三买失效 · 收盘跌回中枢' };
  }
  if (p[2] === 1 || p[2] === 2 || p[2] === 3)
    return { px: p[3], desc: `${KIND[p[2]] || ''}买失效 · 跌破前低` };
  return null;
}

/**
 * 理论全操作基准（含失效止损）。复盘窗口内：
 *   开仓：出现买点（一/二/三类）即按当根收盘买入；
 *   平仓：出现卖点，或持仓买点触发失效条件——先到先出。
 * 这才是缠论口径的完整操作规则：买点只是入场依据，失效即离场。
 * 返回 { ret, ops }：ops 逐笔操作（卖出带 ret；止损离场带 stop 描述），
 * 期末仍持仓强制按末日收盘平仓（forced）。
 */
export function baselineOf(points, zhongshus, bars, startBar, endBar) {
  const buyAt = new Map(), sellAt = new Map();
  for (const p of points) {
    const b = p[0];
    if (b <= startBar || b > endBar) continue;
    if (p[1] === 1) { if (!buyAt.has(b)) buyAt.set(b, p); }
    else if (p[1] === -1) { if (!sellAt.has(b)) sellAt.set(b, p); }
  }
  let pos = 0, cost = 0, mult = 1, stop = null;
  const ops = [];
  for (let b = startBar + 1; b <= endBar; b++) {
    const px = bars[b].close;
    if (pos) {
      const sp = sellAt.get(b);
      if (sp) {
        mult *= px / cost; pos = 0;
        ops.push({ bar: b, side: -1, kind: sp[2], px, ret: px / cost - 1 });
      } else if (stop && px < stop.px) {
        mult *= px / cost; pos = 0;
        ops.push({ bar: b, side: -1, kind: 0, px, ret: px / cost - 1, stop: stop.desc });
      }
      continue;
    }
    const bp = buyAt.get(b);
    if (bp) {
      pos = 1; cost = px;
      stop = invalidationOf(bp, zhongshus);
      ops.push({ bar: b, side: 1, kind: bp[2], px });
    }
  }
  if (pos) {
    const px = bars[endBar].close;
    mult *= px / cost;
    ops.push({ bar: endBar, side: -1, kind: 0, px, ret: px / cost - 1, forced: true });
  }
  return { ret: mult - 1, ops };
}

/**
 * 结算用：用户哪些回合「贴买点入场后，失效条件已触发却没离场」。
 * actions 为用户操作（buy/sell 交替）；买卖点用全量结构（事后口径，结算备注用）。
 * 返回 [{ bar, buyBar, stopPx, desc }]。
 */
export function missedStops(points, zhongshus, actions, bars, startBar, endBar) {
  const out = [];
  for (let i = 0; i < actions.length; i++) {
    const a = actions[i];
    if (a.side !== 1 || a.bar <= startBar) continue;
    let lp = null;
    for (const p of points) {
      if (p[0] > a.bar) break;
      if (p[1] === 1) lp = p;
    }
    if (!lp || a.bar - lp[0] > TOL) continue;
    const inv = invalidationOf(lp, zhongshus);
    if (!inv) continue;
    const sellA = actions[i + 1];
    const exitBar = Math.min(sellA && sellA.side === -1 ? sellA.bar : endBar, endBar);
    for (let b = a.bar + 1; b <= exitBar; b++) {
      if (bars[b].close < inv.px) {
        out.push({ bar: b, buyBar: a.bar, stopPx: inv.px, desc: inv.desc });
        break;
      }
    }
  }
  return out;
}

/** 总评。verdicts = gradeBuy/gradeSell 的返回值数组。 */
export function summarize(totalRet, buyHold, baselineRet, verdicts, actions) {
  let score = 0, good = 0, bad = 0;
  for (const v of verdicts) {
    score += v.g;
    if (v.g > 0) good++;
    else if (v.g < 0) bad++;
  }
  if (!actions.length) {
    return { grade: buyHold > 0 ? 'C' : 'A', good, bad, score: 0, notes: [],
      headline: '全程未操作'
        + (buyHold > 0 ? '，行情上涨但没吃到 —— 会看结构却不下手，等于白看'
          : '，行情下跌，空仓躲过了下跌 —— 这本身就是一个正确的缠论决策（不参与下跌段）') };
  }
  const beats = totalRet - buyHold;
  let grade, headline;
  if (score >= 2 && totalRet >= buyHold) { grade = 'A'; headline = '操作纪律与收益兼得：入场离场都贴着结构走'; }
  else if (score >= 2) { grade = 'B'; headline = '操作合理但收益不佳 —— 结构对了，行情没给'; }
  else if (score >= 0 && beats >= 0) { grade = 'B'; headline = '有收益，但多次操作缺少缠论依据，尚在「凭感觉」阶段'; }
  else if (score >= 0) { grade = 'C'; headline = '缺少依据的操作没能换来收益，先练「只在买点/背驰处动手」'; }
  else { grade = 'D'; headline = '多次逆势/追杀式操作 —— 回到决策面板把「级别 + 最近信号」看全再动手'; }
  const notes = [];
  if (verdicts.some((v) => v.tag === '逆势')) notes.push('存在逆势买入：本级别下降未破坏时不该接，等底背驰或一类买点');
  if (verdicts.some((v) => v.tag === '追高')) notes.push('存在中枢上沿追买：盘整市里这是最容易吃亏的位置');
  if (verdicts.some((v) => v.tag === '追杀')) notes.push('存在追杀式卖出：卖点与顶背驰通常先于大跌出现');
  if (verdicts.some((v) => v.tag === '顺买点' || v.tag === '顺背驰') && verdicts.some((v) => v.tag === '顺卖点' || v.tag === '顺背驰'))
    notes.push('买点入、卖点出，方向与位置都对上了缠论口径');
  return { grade, good, bad, score, headline, notes };
}
