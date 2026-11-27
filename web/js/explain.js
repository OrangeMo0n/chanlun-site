/**
 * 悬停解释层：把结构数据翻成「凭什么这里成立」。
 *
 * 这里刻意不做成 tooltip，而是右侧常驻面板。原因是教学场景下解释文本
 * 有 8–15 行，跟着鼠标飘的浮层会盖住 K 线本身，而且鼠标一动就消失，
 * 根本读不完。面板 + 十字光标联动，鼠标停哪就解释哪，移开也不闪。
 *
 * 命中优先级（从高到低）：买卖点 > 笔 > 中枢 > 线段 > 分型。
 * 顺序是有理由的：买卖点是全图信息密度最高的东西，必须最好点中；
 * 中枢是一个面，笔是一条线，线在面之上才符合「线比面精确」的直觉。
 */

const COLOR = {
  buy: '#c8443c',
  sell: '#1a5fa8',
  neu: '#6b4fa8',
  zs: '#8a6d3b',
  seg: '#1a5fa8',
  fx: '#8b5cf6',
};

/** 周期名，用于解释「这属于什么级别」。 */
const PERIOD_CN = { day: '日线', week: '周线', month: '月线' };

/* ---------------- 小工具 ---------------- */

function dateOf(bars, i) {
  const b = bars[i];
  if (!b) return '—';
  return new Date(b.timestamp).toISOString().slice(0, 10);
}

const two = (v) => Number(v).toFixed(2);

function pct(a, b) {
  const r = (b / a - 1) * 100;
  return (r > 0 ? '+' : '') + r.toFixed(1) + '%';
}

function span(bars, i0, i1) {
  return `${dateOf(bars, i0)} → ${dateOf(bars, i1)}`;
}

/* ---------------- 命中测试 ---------------- */

/**
 * @param struct 结构 JSON
 * @param idx    十字光标处的 K 线下标（可为小数）
 * @param y      光标的 y 像素（主图 pane 坐标系）
 * @param py     价格 -> y 像素的函数
 * @param vis    当前可见的图层（键与 app 的 STATE.show 一致）。关掉的图层
 *               不参与命中——图上没画的东西被解释出来，只会让人困惑。
 * @returns {{type:string, index:number}|null}
 */
export function hitTest(struct, idx, y, py, vis) {
  if (!struct || !Number.isFinite(idx) || !Number.isFinite(y)) return null;
  const on = (k) => !vis || vis[k] !== false;

  const at = (price) => {
    const v = py(price);
    return Number.isFinite(v) ? v : null;
  };

  // 0) 分型优先于笔：分型的三角标记就画在笔的端点上，若按「点>线>面」
  //    的通用优先级，只要笔开着就永远点不中分型。分型是小三角，指过去
  //    就是在问这个分型，所以单独提到最前（且只在分型图层可见时）。
  if (on('fx')) {
    const fx0 = struct.fractals || [];
    for (let i = 0; i < fx0.length; i++) {
      if (Math.abs(fx0[i][0] - idx) > 2) continue;
      const yy = at(fx0[i][2]);
      if (yy === null || Math.abs(yy - y) > 14) continue;
      return { type: 'fx', index: i };
    }
  }

  // 1) 买卖点：横向 2.5 根、纵向 30px 内取最近的一个
  const pts = on('bs') ? struct.points || [] : [];
  let best = null;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    if (Math.abs(p[0] - idx) > 2.5) continue;
    const yy = at(p[3]);
    if (yy === null || Math.abs(yy - y) > 30) continue;
    const d = Math.abs(yy - y) + Math.abs(p[0] - idx) * 8;
    if (!best || d < best.d) best = { d, i };
  }
  if (best) return { type: 'point', index: best.i };

  // 2) 笔：光标落在这一笔的横向范围内，且离折线不超过 9px
  const bis = on('bi') ? struct.bis || [] : [];
  for (let k = 0; k < bis.length; k++) {
    const b = bis[k];
    if (idx < b[0] - 0.5 || idx > b[1] + 0.5) continue;
    const w = b[1] - b[0];
    const t = w > 0 ? Math.min(Math.max((idx - b[0]) / w, 0), 1) : 0;
    const yy = at(b[3] + (b[4] - b[3]) * t);
    if (yy === null || Math.abs(yy - y) > 9) continue;
    return { type: 'bi', index: k };
  }

  // 3) 中枢：光标落在矩形之内。
  //    段中枢几乎总是把若干个笔中枢整个罩住，若只按「先查笔中枢」的顺序，
  //    段中枢永远点不到。规则：
  //      a. 指在段中枢的上/下边线上（±6px）→ 判为段中枢，这是它的可见边界，
  //         指边界就是在问这个盒子；
  //      b. 否则取跨度更小的那个（笔中枢），它给出的判断更具体。
  const zsCands = [];
  let segBorder = null;
  for (const [type, arr] of [['zs', struct.zhongshus], ['zsseg', struct.zhongshusSeg]]) {
    if (!on(type)) continue;
    for (let i = 0; i < (arr || []).length; i++) {
      const z = arr[i];
      if (idx < z[0] || idx > z[1]) continue;
      const top = at(z[3]);       // zg -> 上方
      const bot = at(z[2]);       // zd -> 下方
      if (top === null || bot === null) continue;
      if (y < top - 2 || y > bot + 2) continue;
      const w = z[1] - z[0];
      zsCands.push({ type, i, w });
      if (type === 'zsseg' && (Math.abs(y - top) <= 6 || Math.abs(y - bot) <= 6)) {
        if (!segBorder || w < segBorder.w) segBorder = { i, w };
      }
    }
  }
  if (segBorder) return { type: 'zsseg', index: segBorder.i };
  if (zsCands.length) {
    zsCands.sort((a, b) => a.w - b.w);
    return { type: zsCands[0].type, index: zsCands[0].i };
  }

  // 4) 线段
  const segs = on('seg') ? struct.segs || [] : [];
  for (let k = 0; k < segs.length; k++) {
    const s = segs[k];
    if (idx < s[0] - 0.5 || idx > s[1] + 0.5) continue;
    const w = s[1] - s[0];
    const t = w > 0 ? Math.min(Math.max((idx - s[0]) / w, 0), 1) : 0;
    const yy = at(s[3] + (s[4] - s[3]) * t);
    if (yy === null || Math.abs(yy - y) > 12) continue;
    return { type: 'seg', index: k };
  }

  return null;
}

/* ---------------- 解释文本 ---------------- */

/** 找出包含该 K 线的中枢（用于「这笔在中枢里」这类判断）。 */
function zsAround(struct, bar) {
  for (const z of struct.zhongshus || []) {
    if (z[0] <= bar && z[1] >= bar) return z;
  }
  return null;
}

function zsOutcome(struct, bars, z) {
  for (let i = z[1] + 1; i < bars.length; i++) {
    if (bars[i].close > z[3]) return { dir: 1, bar: i, back: firstBack(bars, z, i) };
    if (bars[i].close < z[2]) return { dir: -1, bar: i, back: firstBack(bars, z, i) };
  }
  return null;
}

/** 离开之后有没有再回到区间里。回来了就说明这次「突破」不成立。 */
function firstBack(bars, z, from) {
  for (let i = from + 1; i < bars.length; i++) {
    if (bars[i].close <= z[3] && bars[i].close >= z[2]) return i;
  }
  return -1;
}

function levelNote(struct, unit) {
  const p = PERIOD_CN[struct.period] || '本周期';
  if (struct.period === 'day') {
    return `这是${p}图上的${unit}级别结论。按本项目的近似口径，日线一笔约等于 30 分钟级别的一段走势，` +
      '所以日线的笔级别买卖点，实际操作上对应 30 分钟级别的进出。要看日线级别的买卖点，请切到周线看笔（或看日线的线段背驰——该功能尚未实现）。';
  }
  return `这是${p}图上的${unit}级别结论。级别是递归的：${p}的笔约等于低一级的线段，` +
    `${p}的线段约等于${p}级别本身。判断更大级别，需要切到更高周期。`;
}

function segLevelNote(struct) {
  const p = PERIOD_CN[struct.period] || '本周期';
  return `线段由至少三笔构成，所以线段中枢是<b>本级别</b>中枢：${p}图上的线段中枢，` +
    `就是${p}级别的中枢。判断「当前走势是什么级别」「中枢有没有升级」，只能看它——` +
    '笔中枢差一个级别，用它下结论会系统性偏小。';
}

function penLevelNote(struct) {
  const p = PERIOD_CN[struct.period] || '本周期';
  const sub = struct.period === 'day' ? '30 分钟级别'
    : struct.period === 'week' ? '日线级别' : '周线级别';
  return `笔中枢由三笔重叠构成，严格说是<b>次级别</b>中枢，不是本级别。${p}图上的笔中枢，` +
    `对应 ${sub}中枢；用它判断「当前是什么级别的走势」，结论会系统性差一个级别。判断级别请用段中枢。`;
}

const L = {
  h: (v) => ({ t: 'h', v }),
  p: (v) => ({ t: 'p', v }),
  kv: (k, v) => ({ t: 'kv', k, v }),
  note: (v) => ({ t: 'note', v }),
  step: (n, v) => ({ t: 'step', n, v }),
};

/* ---- 买卖点 ---- */

function describePoint(struct, bars, p) {
  const [bar, side, kind, price, ratio, ref] = p;
  const buy = side > 0;
  const bis = struct.bis || [];
  const color = buy ? COLOR.buy : COLOR.sell;
  const lines = [];

  const title = kind === 1 ? '一类买卖点' : kind === 2 ? '二类买卖点' : '三类买卖点';
  const sideCn = buy ? '买' : '卖';

  if (kind === 1) {
    const b = bis[ref];
    const a = bis[ref - 2];
    lines.push(L.h('为什么这里成立'));

    if (b) {
      lines.push(L.step(1, `这是一段${buy ? '下降' : '上升'}笔的终点：${span(bars, b[0], b[1])}，` +
        `价格 ${two(b[3])} → ${two(b[4])}（${pct(b[3], b[4])}）。`));
    }
    if (a && b) {
      lines.push(L.step(2, `与再往前一段同向笔（${span(bars, a[0], a[1])}，${two(a[3])} → ${two(a[4])}）比：` +
        `价格创出${buy ? '新低' : '新高'}，但 MACD ${buy ? '绿' : '红'}柱面积只有它的 ${(ratio / 100).toFixed(2)}，` +
        '低于 0.80 的阈值 → 力度衰竭，构成背驰。'));
      const dv = (struct.divergences || []).find((d) => d[1] === ref);
      if (dv) {
        lines.push(L.step(3, dv[5] === 1
          ? `这两笔的端点不在同一个中枢内，说明是<b>离开中枢</b>之后创新${buy ? '低' : '高'}，属趋势背驰。`
          : '这两笔的端点仍在同一个中枢的覆盖范围内，属中枢震荡中的盘整背驰，可靠性弱于趋势背驰。'));
      }
    }
    lines.push(L.kv('面积比', `${(ratio / 100).toFixed(2)}　（同向 MACD 柱面积之比，越小背驰越强）`));
    lines.push(L.kv('派生的二类点', (struct.points || []).find(
      (q) => q[2] === 2 && q[1] === side && q[0] > bar) ? '已出现' : '尚无'));

    // 事后验证：下一个同向笔有没有击穿这个极值
    const nk = ref + 2;
    if (bis[nk]) {
      const broke = buy ? bis[nk][4] <= price : bis[nk][4] >= price;
      lines.push(L.h('事后验证'));
      lines.push(L.p(broke
        ? `之后的同向笔${buy ? '跌破' : '涨过'}了这个${buy ? '低点' : '高点'}，按定义该背驰已失败、买卖点应被剔除（仍显示说明数据没重算，请报告）。`
        : `之后的同向笔终点 ${two(bis[nk][4])}，没有${buy ? '跌破' : '涨过'} ${two(price)}，` +
          `说明${buy ? '空头' : '多头'}确实没有再创出新${buy ? '低' : '高'}，一类${sideCn}成立。`));
    }
  }

  if (kind === 2) {
    const prior = (struct.points || []).filter(
      (q) => q[2] === 1 && q[1] === side && q[0] < bar).pop();
    const b = bis[ref];
    lines.push(L.h('为什么这里成立'));
    if (prior) {
      lines.push(L.step(1, `前面的一类${sideCn}点在 ${dateOf(bars, prior[0])}，价格 ${two(prior[3])}，面积比 ${(prior[4] / 100).toFixed(2)}。`));
    }
    if (b) {
      lines.push(L.step(2, `一类点之后的第一次回调笔（${span(bars, b[0], b[1])}）终点 ${two(b[4])}，` +
        `${buy ? '高于' : '低于'}一类点的 ${two(prior ? prior[3] : price)}，没有${buy ? '创新低' : '创新高'}。`));
    }
    lines.push(L.p(`${buy ? '空头' : '多头'}第二次进攻未能突破前一个极值，一类${sideCn}得到确认，这个回调终点就是二类${sideCn}点。`));
    lines.push(L.note('二类点的本质是一类点的「事后确认」，位置紧邻一类点，独立信息量有限：实测 20 日超额约 3.7%，只有一类点（8.0%）的一半。'));
  }

  if (kind === 3) {
    const z = (struct.zhongshus || [])[ref];
    lines.push(L.h('为什么这里成立'));
    if (z) {
      lines.push(L.step(1, `前面有一个笔中枢：${span(bars, z[0], z[1])}，区间 ${two(z[2])} – ${two(z[3])}，共 ${z[4]} 笔。`));
      const out = zsOutcome(struct, bars, z);
      if (out) {
        lines.push(L.step(2, `价格在 ${dateOf(bars, out.bar)} 收在${out.dir > 0 ? '中枢上沿 ZG 之上' : '中枢下沿 ZD 之下'}，中枢被${out.dir > 0 ? '向上' : '向下'}离开。`));
      }
      lines.push(L.step(3, `紧随的${buy ? '回落' : '反弹'}笔终点 ${two(price)}，${buy ? '仍高于 ZG' : '仍低于 ZD'} ${two(buy ? z[3] : z[2])}，` +
        `没有回到中枢区间里 → 突破有效，构成三${sideCn}。`));
    }
    lines.push(L.note('三类点与背驰无关（面积比为 0），它确认的是「中枢被有效突破并回抽不破」，所以出现在趋势启动之后，而不是转折点上。'));
  }

  lines.push(L.h('级别'));
  lines.push(L.note(levelNote(struct, '笔')));

  return {
    accent: color,
    badge: `${kind === 1 ? '一' : kind === 2 ? '二' : '三'}${sideCn}`,
    title,
    subtitle: `${dateOf(bars, bar)}　第 ${bar} 根　${two(price)}`,
    lines,
  };
}

/* ---- 笔 ---- */

function describeBi(struct, bars, k) {
  const bis = struct.bis || [];
  const b = bis[k];
  if (!b) return null;
  const [b0, b1, dir, p0, p1] = b;
  const up = dir === 1;
  const lines = [];

  lines.push(L.h('这一段走势'));
  lines.push(L.kv('区间', `${span(bars, b0, b1)}　${b1 - b0} 根 K 线`));
  lines.push(L.kv('价位', `${two(p0)} → ${two(p1)}`));
  lines.push(L.kv('幅度', pct(p0, p1)));
  // 合并 K 线数：图上画的是原始 K 线（含分型的合并过程不可见），极值根
  // 之间的原始跨度可能只有 3~4 根，看着「不满足 5 根」——这里直接给出
  // 合并后的口径数，消除这类误读。
  const bm = (struct.biMerged || (struct.view && struct.view.biMerged) || [])[k];
  if (bm) {
    lines.push(L.kv('合并 K 线', `含两端分型共 ${bm[1] - bm[0] + 3} 根（口径：一笔 ≥5 根）`));
  }

  const pf = bis[k - 2];
  if (pf) {
    lines.push(L.kv('前一同向笔', `${span(bars, pf[0], pf[1])}　${two(pf[3])} → ${two(pf[4])}（${pct(pf[3], pf[4])}）`));
  }

  const dv = (struct.divergences || []).find((d) => d[1] === k);
  if (dv) {
    lines.push(L.h('这一笔构成背驰'));
    lines.push(L.p(`价格创出${up ? '新高' : '新低'}，但 MACD 同向柱面积只有前一同向笔的 ${(dv[3] / 100).toFixed(2)}` +
      `（阈值 0.80），力度衰竭。`));
    lines.push(L.p(dv[5] === 1
      ? '两笔端点不在同一个中枢内 → 离开中枢后创新极值，趋势背驰。'
      : '两笔端点仍在同一个中枢内 → 中枢震荡中的盘整背驰。'));
    lines.push(L.kv('峰值比', `${(dv[4] / 100).toFixed(2)}　（MACD 单根最大柱之比，辅助验证面积法）`));
    // 有些背驰没有对应的买卖点：它被后来的同向笔击穿了极值，按定义作废。
    // 不解释这一点，图上会出现「明明标了背驰却没有买点」的矛盾。
    if (!(struct.points || []).some((p) => p[2] === 1 && p[0] === b1)) {
      lines.push(L.note('这条背驰没有派生出买卖点：之后的同向笔击穿了这里的极值，' +
        `说明${up ? '多头最终还是创出新高' : '空头最终还是创出新低'}，该背驰按定义作废。`));
    }
  } else {
    lines.push(L.h('这一笔没有背驰'));
    lines.push(L.p('要么价格没有创出前一同向笔之外的新极值，要么 MACD 面积没有萎缩到 0.8 以下。两者缺一，都不算背驰。'));
    if (pf) {
      const ar = (Math.abs(p1 - p0) / Math.abs(pf[4] - pf[3]));
      lines.push(L.kv('幅度对比', `本笔是前一同向笔的 ${ar.toFixed(2)} 倍（只作参考，判定用的是 MACD 面积）`));
    }
  }

  const segs = struct.segs || [];
  const si = segs.findIndex((s) => s[0] <= b0 && s[1] >= b1);
  if (si >= 0) {
    const s = segs[si];
    const np = bis.filter((q) => q[0] >= s[0] && q[1] <= s[1]).length;
    lines.push(L.h('归属'));
    lines.push(L.p(`属于第 ${si + 1} 段线段（${span(bars, s[0], s[1])}，${s[2] === 1 ? '上升' : '下降'}），` +
      `该段由 ${np} 笔构成，本笔是其中之一。`));
  }

  const z = zsAround(struct, Math.round((b0 + b1) / 2));
  lines.push(L.p(z
    ? `本笔位于笔中枢 ${two(z[2])} – ${two(z[3])} 的区间内（${span(bars, z[0], z[1])}），属于中枢震荡的一部分。`
    : '本笔不在任何笔中枢的覆盖范围内，属于两个中枢之间的连接走势。'));

  return {
    accent: up ? COLOR.buy : '#1f8a54',
    badge: up ? '↑' : '↓',
    title: up ? '上升笔' : '下降笔',
    subtitle: `${span(bars, b0, b1)}　第 ${b0}–${b1} 根`,
    lines,
  };
}

/* ---- 中枢 ---- */

function describeZs(struct, bars, z, isSeg) {
  const [b0, b1, zd, zg, n] = z;
  const unit = isSeg ? '段' : '笔';
  const lines = [];
  const h = ((zg / zd - 1) * 100).toFixed(1);

  lines.push(L.h('区间'));
  lines.push(L.kv('ZG 上沿', two(zg)));
  lines.push(L.kv('ZD 下沿', two(zd)));
  lines.push(L.kv('高度', `${h}%　跨度 ${b1 - b0} 根　由 ${n} ${unit}重叠`));

  lines.push(L.h('这个区间怎么来的'));
  lines.push(L.p(`取连续 3 ${unit}的价格区间，求交叠部分：ZG = 三者高点的最小值，ZD = 三者低点的最大值。` +
    `之后每来一个${unit}，只要它的价格区间仍与 [ZD, ZG] 有交集，就并入本中枢（中枢延伸），` +
    `ZG/ZD 不再改变——固定口径才能保证同一段行情每次算出的结果一致。`));
  lines.push(L.p(`延伸到第 ${n} ${unit}之后，出现第一个整段落在区间之外的${unit}，本中枢到此结束。`));

  const out = zsOutcome(struct, bars, z);
  lines.push(L.h('之后发生了什么'));
  if (out) {
    const gap = ((bars[out.bar].close / (out.dir > 0 ? zg : zd) - 1) * 100);
    lines.push(L.p(`${dateOf(bars, out.bar)} 收盘 ${two(bars[out.bar].close)}，${out.dir > 0 ? '向上' : '向下'}离开中枢，` +
      `距${out.dir > 0 ? '上' : '下'}沿 ${gap > 0 ? '+' : ''}${gap.toFixed(1)}%。`));
    if (out.back < 0) {
      lines.push(L.p('此后再也没有回到这个区间 —— 这是一次真正的离开，构成趋势。'));
    } else {
      lines.push(L.p(`但 ${dateOf(bars, out.back)} 价格又回到了区间内，说明这次离开没有延续，` +
        '只能算中枢延伸或假突破，不能据此判断趋势成立。'));
    }
    const zi = isSeg ? -1 : (struct.zhongshus || []).indexOf(z);
    const p3 = zi >= 0
      ? (struct.points || []).find((p) => p[2] === 3 && p[5] === zi)
      : null;
    if (p3) {
      lines.push(L.p(`并在 ${dateOf(bars, p3[0])} 派生出三${p3[1] > 0 ? '买' : '卖'}：回抽没有回到区间内，突破被确认。`));
    }
  } else {
    lines.push(L.p('价格至今仍在中枢内震荡，尚未选择方向。'));
  }

  // 走势类型：本中枢是判定「当前走势」用的最后两个中枢之一时，把判定
  // 依据摊开讲。判定口径与 pipeline/chan/trend.py 一致。
  const zsArr = isSeg ? (struct.zhongshusSeg || []) : (struct.zhongshus || []);
  const ziMe = zsArr.indexOf(z);
  const tr = isSeg ? struct.trendSeg : struct.trendBi;
  if (tr && ziMe >= 0 && (ziMe === tr[3] || ziMe === tr[4]) && tr[0] !== -1) {
    const [type, dir, state] = tr;
    const dCn = dir === 1 ? '上升' : dir === -1 ? '下降' : '';
    const kindCn = type === 1 ? '趋势' : '盘整';
    lines.push(L.h('当前走势类型'));
    lines.push(L.kv('结论', `${dCn}${kindCn}${state === 1 ? '（中枢延伸中）' : '（中枢已结束）'}`));
    if (type === 1) {
      const other = zsArr[ziMe === tr[3] ? tr[4] : tr[3]];
      if (other) {
        const im = ziMe === tr[4];   // 本中枢是不是更近的那个
        const rel = im ? '前' : '后';
        lines.push(L.p(`趋势的判定依据是中枢依次同向移动：本中枢（${two(zd)} – ${two(zg)}）与${rel}一个中枢` +
          `（${two(other[2])} – ${two(other[3])}）区间整体${dir === 1 ? '上移' : '下移'}，` +
          `两个区间没有任何重叠，${dir === 1 ? '多头' : '空头'}把震荡平台整个抬${dir === 1 ? '高' : '低'}了一级。`));
      }
    } else {
      lines.push(L.p(`本中枢与相邻中枢的区间存在重叠，按严格口径不构成趋势，当前定性为${kindCn}。` +
        `方向标注「${dCn}」取的是进入本中枢那一${unit}的方向（缠论原文对盘整不分方向，这是教学标注）。`));
    }
    lines.push(L.note(state === 1
      ? '最后一个中枢吞到了最新的笔/段，中枢仍在延伸，走势类型是进行时——后续的延伸或离开都可能改写结论。'
      : '最后一个中枢已经结束，当前处于离开之后的走势里，可能正在酝酿下一个中枢。'));
  }

  lines.push(L.h('级别'));
  lines.push(L.note(isSeg ? segLevelNote(struct) : penLevelNote(struct)));

  return {
    accent: isSeg ? COLOR.neu : COLOR.zs,
    badge: isSeg ? '段' : '笔',
    title: isSeg ? '线段中枢' : '笔中枢',
    subtitle: `${span(bars, b0, b1)}　${two(zd)} – ${two(zg)}`,
    lines,
  };
}

/* ---- 线段 ---- */

function describeSeg(struct, bars, k) {
  const s = (struct.segs || [])[k];
  if (!s) return null;
  const [b0, b1, dir, p0, p1] = s;
  const up = dir === 1;
  const lines = [];
  const bis = (struct.bis || []).filter((b) => b[0] >= b0 && b[1] <= b1);

  lines.push(L.h('这一段线段'));
  lines.push(L.kv('区间', `${span(bars, b0, b1)}　${b1 - b0} 根 K 线`));
  lines.push(L.kv('价位', `${two(p0)} → ${two(p1)}`));
  lines.push(L.kv('幅度', pct(p0, p1)));
  lines.push(L.kv('包含笔数', `${bis.length} 笔`));

  lines.push(L.h('怎么定出来的'));
  lines.push(L.p('本项目的线段不用特征序列，改用「笔级极值 + 端点精修」：先取笔的端点里满足' +
    '「比左右各一笔都更极端」的点，再合并同类相邻点，最后把终点吸附到区间内的真实极值。' +
    '特征序列法在震荡市会把极值归属判错（实测万科出现 +64% 的越界段），三次尝试均失败后放弃。'));

  const zs = (struct.zhongshusSeg || []).find((z) => z[0] <= b0 && z[1] >= b1);
  if (zs) {
    lines.push(L.p(`本段大部分落在段中枢 ${two(zs[2])} – ${two(zs[3])}（${span(bars, zs[0], zs[1])}）之内，` +
      '属于该本级别中枢的震荡段。'));
  } else {
    lines.push(L.p('本段不在任何段中枢的覆盖范围内，属于本级别的趋势段——离开中枢、不再回来。'));
  }

  lines.push(L.h('级别'));
  lines.push(L.note('线段背驰（本级别背驰）尚未实现：段数太少（茅台日线 30 年只有 120 段），' +
    '段级 MACD 面积比的统计意义不足。需要判断本级别背驰时，切到周线看笔背驰，' +
    '周线一笔在级别上接近日线一段。'));

  return {
    accent: COLOR.seg,
    badge: up ? '↑段' : '↓段',
    title: up ? '上升线段' : '下降线段',
    subtitle: `${span(bars, b0, b1)}　${two(p0)} → ${two(p1)}`,
    lines,
  };
}

/* ---- 分型 ---- */

function describeFx(struct, bars, k) {
  const f = (struct.fractals || [])[k];
  if (!f) return null;
  const [bar, type, price] = f;
  const top = type === 1;
  const b = bars[bar], l = bars[bar - 1], r = bars[bar + 1];
  const lines = [
    L.h('判定'),
    L.p(top
      ? '顶分型要求中间那根 K 线的高点是相邻三根里最高的，并且低点也高于左右两根。'
      : '底分型要求中间那根 K 线的低点是相邻三根里最低的，并且高点也低于左右两根。'),
  ];

  if (b && l && r && Number.isFinite(b.high) && Number.isFinite(l.high) && Number.isFinite(r.high)) {
    lines.push(L.kv('三根高点', `${two(l.high)} / ${two(b.high)} / ${two(r.high)}`));
    lines.push(L.kv('三根低点', `${two(l.low)} / ${two(b.low)} / ${two(r.low)}`));
    // 顶分型：中间那根的高点必须是三根最高，低点也必须最高（否则它是「被包含」的）
    // 底分型：两点都必须最低。写成 min 是错的——低点比的是「谁更高」，不是「谁更低」。
    const okHigh = top ? b.high >= Math.max(l.high, r.high) : b.high <= Math.min(l.high, r.high);
    const okLow = top ? b.low >= Math.max(l.low, r.low) : b.low <= Math.min(l.low, r.low);
    if (okHigh && okLow) {
      lines.push(L.p('原始 K 线三根已经完全满足分型定义，不需要做包含合并。'));
    } else {
      lines.push(L.p(`原始三根并不严格满足（高点${okHigh ? '满足' : '不满足'}、低点${okLow ? '满足' : '不满足'}），` +
        '说明这里有<b>包含关系</b>：一根 K 线完全罩住了另一根。必须先按方向把它们合并成一根，' +
        '再在新的序列上找分型 —— 这里的价位是合并后的极值，所以图上可能与你直接看到的那根不完全一致。'));
    }
  }

  // 分型力度（覆盖度口径）：strength>0 = 第三根收盘已越过第一根区间边界
  // （顶分型阴吞 / 底分型阳吞），反向动能实打实落地，大概率延伸成笔；
  // 收盘仍在区间内则多为中继，常被同向更极端分型替换（build_bi 的替换机制）。
  const s = f[3] || 0;
  lines.push(L.kv('力度', s > 0
    ? `强分型（${top ? '阴吞' : '阳吞'}，s=${s.toFixed(2)}）：第三根收盘已越过第一根的${top ? '最低价' : '最高价'}，大概率延伸成笔`
    : `弱分型（s=${s.toFixed(2)}）：第三根收盘仍在第一根K线区间内，多为中继`));

  lines.push(L.p('分型是笔的端点候选，但不是每个分型都能成笔：还要满足顶底交替，以及与上一端点之间至少隔一根独立 K 线。'));
  lines.push(L.note('笔、线段、中枢都建立在这套合并后的分型序列上，所以分型判错会一路传导下去 —— ' +
    '这也是为什么包含处理必须放在整条流水线的最前面。'));

  return {
    accent: COLOR.fx,
    badge: top ? '顶' : '底',
    title: top ? '顶分型' : '底分型',
    subtitle: `${dateOf(bars, bar)}　第 ${bar} 根　${two(price)}`,
    lines,
  };
}

/* ---------------- 对外入口 ---------------- */

/**
 * 回放中最后一个截断点的结构还没确认，解释里必须说清楚。
 *
 * 否则会出现最糟的读法：用户看到「一类买点成立 / 之后没跌破，说明空头
 * 确实衰竭」，当成结论记下来，走一根 K 线之后这条笔连同买点一起消失了。
 * 卡片本身说的是「当前图上为什么这么画」，那就要把「当前还没定」也讲出来。
 */
function pendingNote(struct, biRef) {
  if (!struct.provisional || !struct.provisional.bi) return null;
  const last = (struct.bis || []).length - 1;
  if (biRef !== last) return null;
  return L.note('⚠ 这一笔是回放当前的最后一笔，尚未确认：下一根 K 线可能把它延长，'
    + '也可能让它整个消失。挂在它上面的买卖点与背驰同理 —— 未确认的东西不能当结论。');
}

export function describe(struct, bars, hit) {
  if (!struct || !hit) return null;
  let card = null;
  let biRef = -1;
  switch (hit.type) {
    case 'point': {
      const p = struct.points[hit.index];
      card = describePoint(struct, bars, p);
      if (p && (p[2] === 1 || p[2] === 2)) biRef = p[5];
      break;
    }
    case 'bi':
      card = describeBi(struct, bars, hit.index);
      biRef = hit.index;
      break;
    case 'seg': card = describeSeg(struct, bars, hit.index); break;
    case 'zs': card = describeZs(struct, bars, struct.zhongshus[hit.index], false); break;
    case 'zsseg': card = describeZs(struct, bars, struct.zhongshusSeg[hit.index], true); break;
    case 'fx': card = describeFx(struct, bars, hit.index); break;
    default: return null;
  }
  if (card) {
    const note = pendingNote(struct, biRef);
    if (note) card.lines.push(note);
  }
  return card;
}

/** 空状态提示：区分「没结构」和「没指到东西」。 */
export function emptyHint(struct) {
  if (!struct) return '该周期没有结构数据，只能看 K 线。';
  return '把鼠标移到笔、中枢、买卖点上，这里会解释它凭什么成立。';
}
