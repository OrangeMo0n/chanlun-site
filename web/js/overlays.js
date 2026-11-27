/**
 * 缠论图形层。
 *
 * 设计要点（这几条是踩过坑换来的，改动前先读）：
 *
 * 1) 一个结构类别只创建一个 overlay 实例，把该类别的所有锚点一次塞进 points。
 *    实测 v10 会完整保留传入的 points，并把全部像素坐标一次性传给
 *    createPointFigures，因此 900 多笔不需要 900 个 overlay。
 *
 * 2) 所有几何都在一个自定义 figure（chanBatch）里一次性画完，避免
 *    每根线创建一个 figure 对象。笔统一中性色，背驰单元（笔/线段）用
 *    橙色加粗单独一个 stroke 批次，压在底色之上。
 *
 * 3) createPointFigures 内部必须吞掉异常。库会静默捕获回调里的报错，
 *    一旦抛错整个类别就完全不渲染，而且控制台可能看不到 —— 这类问题
 *    极难排查，所以这里统一 try/catch 返回空。
 *
 * 4) 坐标一律用回调给的 coordinates（已按当前缩放算好的像素），
 *    不要自己去换算，否则滚动时会出现图形与 K 线不同步。
 */

import { macd, findDivergences } from './chan.js';

const C = {
  // 笔统一用中性色：方向看折线几何一眼可辨，双色反而淹没真正要看的结构
  bi: '#4a5568',
  // 背驰笔/线段高亮：橙色全图唯一，与买卖点红蓝、分型紫青都不撞色
  div: '#e68a00',
  up: '#c8443c',
  down: '#1f8a54',
  seg: '#1a5fa8',
  zsFill: 'rgba(138, 109, 59, 0.06)',
  zsLine: 'rgba(138, 109, 59, 0.55)',
  zsText: 'rgba(120, 95, 50, 0.85)',
  // 段中枢＝本级别中枢，用紫调长虚线区分于笔中枢的棕调短虚线
  zsSegFill: 'rgba(107, 79, 168, 0.045)',
  zsSegLine: 'rgba(107, 79, 168, 0.5)',
  zsSegText: 'rgba(88, 64, 140, 0.85)',
  fxTop: '#8b5cf6',
  fxBottom: '#0d9488',
  // 强分型（strength>0：顶分型阴吞 / 底分型阳吞）。在原色基础上加描边圈，
  // 不换色 —— 分型本身的顶/底语义不能被颜色掩盖，力度用尺寸+描边表达。
  fxStrong: '#e68a00',
  // 事后信号全操作基准（操盘演练结算）：金色三角。与用户 B/S 圆点（红/蓝）
  // 和算法买卖点（红/蓝圈）都不同色，一眼能分出「这是复盘基准不是你的操作」
  tradeRef: '#b8860b',
  // 买卖点单独配色：买=红、卖=蓝。不复用涨跌色（红/绿），否则在下跌末端
  // 标一个红圈会被误读成「这根 K 线是涨的」。蓝与 K 线的绿也能一眼分开。
  bsBuy: '#c8443c',
  bsSell: '#1a5fa8',
  bsBuyBg: '#fff5f4',
  bsSellBg: '#f2f7fc',
};

// zLevel 小的先画（在下层）。段中枢跨度覆盖半个屏幕，压在最底下；
// 笔中枢是精细结构，必须留在段中枢之上。
const Z = { zsSeg: 8, zs: 10, fx: 20, bi: 30, seg: 35, bs: 40 };

let registered = false;

/* ---------------- 批量绘制 figure ---------------- */

function tri(ctx, x, y, dir, size, color) {
  // dir=1 顶分型：三角朝下，挂在最高价上方；dir=-1 底分型：朝上挂在最低价下方
  const h = dir === 1 ? -1 : 1;
  ctx.beginPath();
  ctx.moveTo(x, y + h * 2);
  ctx.lineTo(x - size, y + h * (size * 2 + 2));
  ctx.lineTo(x + size, y + h * (size * 2 + 2));
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
}

function drawBatch(ctx, attrs) {
  const { segs, rects, tris, rings, dots, labels } = attrs;
  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  if (segs) {
    for (const g of segs) {
      const list = g.list;
      if (!list || !list.length) continue;
      ctx.strokeStyle = g.color;
      ctx.lineWidth = g.width || 1;
      ctx.setLineDash(g.dash || []);
      ctx.beginPath();
      for (let i = 0; i < list.length; i++) {
        const s = list[i];
        ctx.moveTo(s[0], s[1]);
        ctx.lineTo(s[2], s[3]);
      }
      ctx.stroke();
    }
    ctx.setLineDash([]);
  }

  if (rects) {
    for (const r of rects) {
      if (r.fill) {
        ctx.fillStyle = r.fill;
        ctx.fillRect(r.x, r.y, r.w, r.h);
      }
      if (r.stroke) {
        ctx.strokeStyle = r.stroke;
        ctx.lineWidth = r.width || 1;
        ctx.setLineDash(r.dash || []);
        ctx.strokeRect(r.x + 0.5, r.y + 0.5, Math.max(r.w - 1, 0), Math.max(r.h - 1, 0));
        ctx.setLineDash([]);
      }
    }
  }

  if (tris) {
    for (const t of tris) tri(ctx, t.x, t.y, t.d, t.s || 4, t.color);
  }

  // 强分型描边圈（分型图层的力度分级，琥珀色不占用顶/底的原色语义）
  if (rings) {
    ctx.lineWidth = 1.2;
    for (const r of rings) {
      ctx.beginPath();
      ctx.arc(r.x, r.y, r.r || 7, 0, Math.PI * 2);
      ctx.strokeStyle = r.color || C.fxStrong;
      ctx.stroke();
    }
  }

  if (dots) {
    for (const d of dots) {
      // 未确认的买卖点整体压暗：位置照画（那是当前图上唯一的信息），
      // 但不该和已确认的点一样醒目 —— 它下一根 K 线就可能不成立
      ctx.globalAlpha = d.alpha == null ? 1 : d.alpha;
      ctx.beginPath();
      ctx.arc(d.x, d.y, d.r || 5, 0, Math.PI * 2);
      ctx.fillStyle = d.fill || '#fff';
      ctx.fill();
      ctx.strokeStyle = d.stroke || C.bsBuy;
      ctx.lineWidth = d.lw || 1.6;
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }

  if (labels) {
    ctx.textBaseline = 'alphabetic';
    for (const l of labels) {
      ctx.font = `${l.weight || 500} ${l.size || 10}px -apple-system,"Segoe UI","Microsoft YaHei",system-ui,sans-serif`;
      ctx.fillStyle = l.color || C.zsText;
      ctx.textAlign = l.align || 'left';
      ctx.fillText(l.text, l.x, l.y);
    }
  }

  ctx.restore();
}

/* ---------------- 结构 -> 图形 ---------------- */

/** 笔 / 线段：坐标序列本身就是折线端点，统一中性色 + 背驰单元橙色高亮。 */
function figsBi(cs, ext, bound, opt) {
  // 背驰单元下标（divIdx 为数组，经 extendData 传递；在此转 Set 便于查询）
  const divSet = ext.divIdx && ext.divIdx.length ? new Set(ext.divIdx) : null;
  const base = [], baseDash = [], div = [], divDash = [];
  const W = bound.width;
  // 回放时最后一段结构还没确认：从这一对起点改画虚线。
  // 它可能被后面的 K 线延长，也可能整个消失，实线会给人「已成定局」的错觉。
  const dashFrom = Number.isInteger(ext.dashFrom) ? ext.dashFrom : -1;
  for (let i = 0; i + 1 < cs.length; i++) {
    const a = cs[i], b = cs[i + 1];
    // 整段在视口外就跳过，减少无谓的 canvas 指令
    if ((a.x < -40 && b.x < -40) || (a.x > W + 40 && b.x > W + 40)) continue;
    const s = [a.x, a.y, b.x, b.y];
    const dashed = dashFrom >= 0 && i >= dashFrom;
    // 第 i 段折线 = 第 i 个笔/线段单元；背驰单元整体换色加粗，不与底色叠加
    if (divSet && divSet.has(i)) (dashed ? divDash : div).push(s);
    else (dashed ? baseDash : base).push(s);
  }
  const w = opt.width || 1;
  const out = [
    { list: base, color: opt.color || C.bi, width: w },
  ];
  if (baseDash.length) out.push({ list: baseDash, color: opt.color || C.bi, width: w, dash: [5, 4] });
  // 背驰高亮最后入栈，压在底色之上；比底色粗一档，即使与线段重叠也能分辨
  if (div.length) out.push({ list: div, color: C.div, width: w + 0.8 });
  if (divDash.length) out.push({ list: divDash, color: C.div, width: w + 0.8, dash: [5, 4] });
  return { segs: out };
}

/**
 * 中枢：每两个坐标构成一个矩形的左上/右下角。
 *
 * opt 用于区分两套中枢（笔中枢＝次级别，段中枢＝本级别）：
 *   fill/line/text 配色，width 线宽，dash 虚线节奏，prefix 标签前缀。
 * 段中枢只给极淡填充 + 长虚线边框，避免它在视觉上压掉笔中枢——
 * 它跨度动辄 200+ 根，铺满半个屏幕。
 */
function figsZs(cs, ext, bound, opt) {
  const st = opt || {};
  const fill = st.fill ?? C.zsFill;
  const line = st.line ?? C.zsLine;
  const textColor = st.text ?? C.zsText;
  const width = st.width ?? 1;
  const dash = st.dash ?? [4, 3];
  const prefix = st.prefix ?? '';

  const rects = [], labels = [];
  const W = bound.width;
  const total = Math.floor(cs.length / 2);
  for (let k = 0; k * 2 + 1 < cs.length; k++) {
    const a = cs[2 * k], b = cs[2 * k + 1];
    const x = Math.min(a.x, b.x);
    const w = Math.abs(b.x - a.x);
    const y = Math.min(a.y, b.y);
    const h = Math.abs(b.y - a.y);
    if (w < 1) continue;
    if (x + w < -40 || x > W + 40) continue;
    // 极窄中枢（价格带只有几分钱，展示价舍入后 ZG≈ZD）在像素上会是 0 高。
    // 它是一条真实存在的价格带，不能直接丢弃，给它最小 1.5px 并保持中心位。
    const hh = Math.max(h, 1.5);
    const yTop = y + h / 2 - hh / 2;
    // 未确认的中枢（回放中最后一个）边框改虚线，填充也再淡一档
    const pend = ext.dashLast && k === total - 1;
    rects.push({
      x, y: yTop, w, h: hh,
      fill: pend ? 'rgba(138, 109, 59, 0.025)' : fill,
      stroke: line,
      width,
      dash: pend ? [3, 3] : dash,
    });
    // 只在矩形足够大时标 ZG/ZD，否则数字会糊成一片，反而看不出结构
    if (w > 108 && h > 26 && ext.showLabel !== false) {
      // 段中枢把笔数换成段数，这是它与笔中枢最实质的差别，值得直接标出来
      const tag = prefix || '';
      const top = (ext.zg[k] ?? 0).toFixed(2);
      const bot = (ext.zd[k] ?? 0).toFixed(2);
      labels.push({ x: x + 6, y: y + 12, text: tag + top, color: textColor, size: 10 });
      labels.push({ x: x + 6, y: y + h - 5, text: tag + bot, color: textColor, size: 10 });
    }
  }
  return { rects, labels };
}

/**
 * 分型：顶三角朝下、底三角朝上。strength>0（顶分型阴吞 / 底分型阳吞）
 * 视为强分型，外加琥珀色描边圈 —— 强分型大概率延伸成笔，弱分型多为中继。
 */
function figsFx(cs, ext, bound) {
  const types = ext.types || [];
  const strengths = ext.strengths || [];
  const W = bound.width;
  const tris = [];
  const rings = [];
  for (let i = 0; i < cs.length; i++) {
    const p = cs[i];
    if (p.x < -20 || p.x > W + 20) continue;
    const d = types[i] === 1 ? 1 : -1;
    tris.push({ x: p.x, y: p.y, d, s: 4, color: d === 1 ? C.fxTop : C.fxBottom });
    if ((strengths[i] || 0) > 0) rings.push({ x: p.x, y: p.y, r: 7 });
  }
  return { tris, rings };
}

/**
 * 用户成交标记：买入=红色实心圆挂 K 线下方（B），卖出=蓝色实心圆挂上方（S）。
 * 颜色语义与买卖点图层一致（买红卖蓝），但用字母标签区分「人的操作」
 * 与「算法信号」—— 两者画在一起时必须能一眼分开。
 */
function figsTrade(cs, ext, bound) {
  const sides = ext.sides || [];
  const refFlags = ext.refFlags || [];
  const W = bound.width;
  const dots = [], labels = [], tris = [];
  for (let i = 0; i < cs.length; i++) {
    const p = cs[i];
    if (p.x < -20 || p.x > W + 20) continue;
    const buy = sides[i] === 1;
    // 事后信号基准点：金色三角，偏移更远（±30），与用户 B/S 圆点（±14）分层
    if (refFlags[i]) {
      tris.push({ x: p.x, y: p.y + (buy ? 30 : -30), d: buy ? 1 : -1, s: 5.5, color: C.tradeRef });
      continue;
    }
    dots.push({
      x: p.x, y: p.y + (buy ? 14 : -14), r: 5,
      fill: buy ? C.bsBuyBg : C.bsSellBg,
      stroke: buy ? C.bsBuy : C.bsSell, lw: 1.6,
    });
    labels.push({
      x: p.x, y: p.y + (buy ? 18 : -10), text: buy ? 'B' : 'S',
      color: buy ? C.bsBuy : C.bsSell, size: 9, align: 'center',
    });
  }
  return { dots, labels, tris };
}

/**
 * 买卖点：三层视觉分级。
 *
 * 笔级别买卖点很密（茅台日线 6,038 根有 199 个，平均 30 根一个），
 * 全部同尺寸同标签会糊成一片。做法：
 *   一类 = 大实心圆 + 标签（含 MACD 面积比），它是背驰点，信息量最大
 *   二类 = 中空心圆 + 标签，是一类成立的事后确认
 *   三类 = 小点，不配标签，它是中枢突破确认，数量最多
 * 标签统一做间距避让：与上一个标签像素距离不足 26px 就不画，
 * 圆点始终保留。放大后才出现文字，缩小时只剩点位分布。
 */
function figsBs(cs, ext, bound) {
  const W = bound.width;
  const dots = [], labels = [];
  const sides = ext.sides || [], kinds = ext.kinds || [], ratios = ext.ratios || [];
  const pend = ext.pending || [];
  let lastLabelX = -1e9;

  for (let i = 0; i < cs.length; i++) {
    const p = cs[i];
    if (p.x < -30 || p.x > W + 30) continue;
    const side = sides[i] || 1;
    const kind = kinds[i] || 1;
    const buy = side > 0;
    const color = buy ? C.bsBuy : C.bsSell;

    const r = kind === 1 ? 7 : kind === 2 ? 5.5 : 3.6;
    dots.push({
      x: p.x, y: p.y, r,
      fill: kind === 1 ? (buy ? C.bsBuyBg : C.bsSellBg) : '#ffffff',
      stroke: color,
      lw: kind === 1 ? 2 : 1.4,
      alpha: pend[i] ? 0.4 : 1,
    });

    if (kind > 1) continue;                    // 只有一类配文字
    if (pend[i]) continue;                     // 未确认的点不配文字，免得被当成定论
    // 实测二类/三类的事后超额只有一类的一半（见 docs/04），文字只会抢走
    // 一类的注意力；它们的点位用小圆点表示，需要细看时放大即可
    if (p.x - lastLabelX < 26) continue;
    let text = `${kind}${buy ? '买' : '卖'}`;
    if (kind === 1 && ratios[i] > 0) {
      text += ` ${(ratios[i] / 100).toFixed(2)}`;   // MACD 面积比，越小背驰越强
    }
    labels.push({
      x: p.x + r + 3, y: p.y + 4, text, color, size: 10.5, weight: 600,
    });
    lastLabelX = p.x;
  }
  return { dots, labels };
}

/* ---------------- 注册 ---------------- */

// 题目高亮：题库要指一段区间或一根 K 线，但结构层全关掉时也得看得见。
// 阴影铺满整个 pane 高度，所以不依赖价格坐标，只借两个锚点拿 x 像素。
const HL = {
  band: 'rgba(217, 155, 28, 0.09)',
  bandEdge: 'rgba(200, 140, 20, 0.42)',
  mark: '#b8860b',
};

function figsBand(cs, ext, bound) {
  if (!cs || cs.length < 2) return {};
  const x0 = Math.min(cs[0].x, cs[1].x);
  const x1 = Math.max(cs[0].x, cs[1].x);
  const h = bound.height || 420;
  return {
    rects: [{ x: x0, y: 0, w: Math.max(x1 - x0, 1), h, fill: HL.band, stroke: null }],
    segs: [{
      list: [[x0, 0, x0, h], [x1, 0, x1, h]],
      color: HL.bandEdge, width: 1, dash: [3, 3],
    }],
  };
}

/**
 * 区间套竖带。
 *
 * 每个上级别背驰段画成一条铺满 pane 高的竖条：横轴是时间区间，纵轴不占地。
 * 不画成矩形块的原因是它标的是「一段时间」，跟价格高低无关；
 * 画成块状会和中枢混在一起，看起来像第三个中枢。
 *
 * 共振（次级别同向也背驰）用红色，只上级别背驰用蓝灰 —— 前者是可用位置，
 * 后者只是提醒「这里值得去次级别看看」。
 */
const NEST = {
  cool: 'rgba(26, 95, 168, 0.05)',
  coolEdge: 'rgba(26, 95, 168, 0.34)',
  coolText: 'rgba(26, 95, 168, 0.9)',
  hot: 'rgba(200, 68, 60, 0.07)',
  hotEdge: 'rgba(200, 68, 60, 0.5)',
  hotText: '#c8443c',
};

function figsNest(cs, ext, bound) {
  const h = bound.height || 420;
  const W = bound.width;
  const hot = ext.hot || [];
  const tags = ext.tags || [];
  const rects = [], segs = [], labels = [];
  for (let k = 0; k * 2 + 1 < cs.length; k++) {
    const a = cs[2 * k], b = cs[2 * k + 1];
    const x0 = Math.min(a.x, b.x);
    const x1 = Math.max(a.x, b.x);
    if (x1 < -40 || x0 > W + 40) continue;
    const isHot = !!hot[k];
    rects.push({
      x: x0, y: 0, w: Math.max(x1 - x0, 1), h,
      fill: isHot ? NEST.hot : NEST.cool, stroke: null,
    });
    segs.push({
      list: [[x0, 0, x0, h], [x1, 0, x1, h]],
      color: isHot ? NEST.hotEdge : NEST.coolEdge,
      width: isHot ? 1.2 : 1,
      dash: [4, 3],
    });
    // 太窄的带子不标字，否则一排标签会糊成色块
    if (x1 - x0 > 40 && tags[k]) {
      labels.push({
        x: x0 + 3, y: 14, text: tags[k], size: 10, weight: 600,
        color: isHot ? NEST.hotText : NEST.coolText,
      });
    }
  }
  return { rects, segs, labels };
}

function figsMark(cs, ext, bound) {
  if (!cs || !cs.length) return {};
  const x = cs[0].x;
  const h = bound.height || 420;
  return {
    segs: [{ list: [[x, 0, x, h]], color: HL.mark, width: 1.3, dash: [5, 4] }],
    labels: [{
      x, y: 15, text: ext.text || '？', color: HL.mark,
      size: 11, weight: 600, align: 'center',
    }],
  };
}

function overlayDef(builder, opt) {
  return {
    totalStep: 2,
    needDefaultPointFigure: false,
    needDefaultXAxisFigure: false,
    needDefaultYAxisFigure: false,
    lock: true,
    createPointFigures({ coordinates, overlay, bounding }) {
      try {
        const ext = overlay.extendData || {};
        const attrs = builder(coordinates, ext, bounding || { width: 1200 }, opt);
        return { type: 'chanBatch', attrs, ignoreEvent: true };
      } catch (e) {
        // 见文件头第 3 条：这里的异常必须吞掉，否则整类图形消失
        return [];
      }
    },
  };
}

export function registerChanOverlays(KC) {
  if (registered) return;
  registered = true;

  KC.registerFigure({
    name: 'chanBatch',
    draw: drawBatch,
    checkEventOn: () => false,
  });

  KC.registerOverlay({ name: 'chanBi', ...overlayDef(figsBi, { color: C.bi, width: 1.4 }) });
  KC.registerOverlay({ name: 'chanSeg', ...overlayDef(figsBi, { color: C.seg, width: 2.2 }) });
  KC.registerOverlay({ name: 'chanZs', ...overlayDef(figsZs) });
  KC.registerOverlay({
    name: 'chanZsSeg',
    ...overlayDef(figsZs, {
      fill: C.zsSegFill, line: C.zsSegLine, text: C.zsSegText,
      width: 1.4, dash: [9, 5], prefix: '段 ',
    }),
  });
  KC.registerOverlay({ name: 'chanFx', ...overlayDef(figsFx) });
  KC.registerOverlay({ name: 'chanBs', ...overlayDef(figsBs) });
  // 操盘演练的用户成交标记（B/S 圆点），独立于算法买卖点图层
  KC.registerOverlay({ name: 'chanTrade', ...overlayDef(figsTrade) });
  // 题目高亮压在最底层，只提供空间参照，不能遮住任何结构
  KC.registerOverlay({ name: 'chanBand', ...overlayDef(figsBand) });
  // 区间套竖带压在高亮层之上、所有结构之下
  KC.registerOverlay({ name: 'chanNest', ...overlayDef(figsNest) });
  KC.registerOverlay({ name: 'chanMark', ...overlayDef(figsMark) });
}

/* ---------------- 题目高亮 ---------------- */

/**
 * 把题目里的 band / mark 转成 overlay 参数。
 * band 与 mark 都是**窗口相对**的 K 线下标（题目快照里已减过 w0）。
 * 锚点价格取该根 K 线的收盘价，保证锚点一定落在可视范围内 ——
 * 高亮层本身用不到 y 坐标，但没有可见锚点时整层不会被渲染。
 */
export function makeHighlightSpecs(hl, bars) {
  const specs = [];
  if (!hl || !bars || !bars.length) return specs;
  const at = (i) => bars[Math.max(0, Math.min(bars.length - 1, i))];

  if (hl.band && hl.band[1] > hl.band[0]) {
    const a = at(hl.band[0]);
    const b = at(hl.band[1]);
    specs.push({
      name: 'chanBand', key: 'band', zLevel: 5,
      points: [{ timestamp: a.timestamp, value: a.close },
               { timestamp: b.timestamp, value: b.close }],
      extendData: {},
    });
  }

  if (hl.mark != null) {
    const m = at(hl.mark);
    specs.push({
      name: 'chanMark', key: 'mark', zLevel: 6,
      points: [{ timestamp: m.timestamp, value: m.close }],
      extendData: { text: hl.text || '？' },
    });
  }
  return specs;
}

/* ---------------- 结构数据 -> overlay 参数 ---------------- */

/**
 * 区间套竖带的 overlay 参数。
 *
 * 每个 band 给两个锚点（区间两端那两根 K 线），纵坐标取收盘价 ——
 * 竖带本身是满高的，价格只是为了让锚点落在可视范围内，
 * 取一个不在窗口里的价格会导致整条带子被裁掉。
 */
export function makeNestSpecs(bands, bars) {
  if (!bands || !bands.length || !bars || !bars.length) return [];
  const at = (i) => bars[Math.max(0, Math.min(bars.length - 1, i))];
  const points = [];
  const hot = [];
  const tags = [];
  for (const b of bands) {
    const a = at(b.l0);
    const z = at(b.l1);
    points.push({ timestamp: a.timestamp, value: a.close });
    points.push({ timestamp: z.timestamp, value: z.close });
    hot.push(b.nested ? 1 : 0);
    tags.push(b.nested ? '套' : '');
  }
  return [{
    name: 'chanNest', key: 'nest', points,
    extendData: { hot, tags }, zLevel: 4,
  }];
}

export function makeSpecs(struct, bars) {
  const specs = [];
  if (!struct) return specs;

  const ts = (i) => (bars[i] ? bars[i].timestamp : null);
  // 回放中的结构带 provisional / pending：末项未确认，派生点压暗。
  // 静态导出没有这两个字段，取值全为 false，行为与改造前完全一致。
  const dash = struct.provisional || {};
  const pendSet = new Set((struct.pending && struct.pending.points) || []);
  const pendPoints = (struct.points || []).map((_, i) => (pendSet.has(i) ? 1 : 0));

  const bis = struct.bis || [];
  // 背驰笔：导出结构自带 divergences（j = 背驰笔在 bis 里的下标）。
  // 老缓存没有该字段时降级为空集，只是不高亮，不影响其余绘制。
  const biDivIdx = (struct.divergences || []).map((d) => d[1]);
  if (bis.length) {
    const points = [{ timestamp: ts(bis[0][0]), value: bis[0][3] }];
    const dirs = [];
    for (const b of bis) {
      points.push({ timestamp: ts(b[1]), value: b[4] });
      dirs.push(b[2]);
    }
    specs.push({
      name: 'chanBi', key: 'bi', points,
      extendData: { dirs, divIdx: biDivIdx, dashFrom: dash.bi ? bis.length - 1 : -1 },
      zLevel: Z.bi,
    });
  }

  const segs = struct.segs || [];
  // 背驰线段：导出结构只含笔级别背驰，段级别在渲染时按同一面积法现算
  // （segs × ~400 的量级，MACD 一次 O(n)，开销可忽略）。bars 缺 close 时降级。
  let segDivIdx = [];
  try {
    if (segs.length && bars.length && bars[0] && bars[0].close != null) {
      const { hist } = macd(bars);
      const units = segs.map((s) => ({ b0: s[0], b1: s[1], dir: s[2], p0: s[3], p1: s[4] }));
      segDivIdx = findDivergences(units, hist).map((d) => d.j);
    }
  } catch (e) { /* 见文件头第 3 条：降级为无高亮，不让整层消失 */ }
  if (segs.length) {
    const points = [{ timestamp: ts(segs[0][0]), value: segs[0][3] }];
    const dirs = [];
    for (const s of segs) {
      points.push({ timestamp: ts(s[1]), value: s[4] });
      dirs.push(s[2]);
    }
    specs.push({
      name: 'chanSeg', key: 'seg', points,
      extendData: { dirs, divIdx: segDivIdx, dashFrom: dash.seg ? segs.length - 1 : -1 },
      zLevel: Z.seg,
    });
  }

  const zs = struct.zhongshus || [];
  if (zs.length) {
    const points = [];
    const zg = [], zd = [];
    for (const z of zs) {
      points.push({ timestamp: ts(z[0]), value: z[3] });
      points.push({ timestamp: ts(z[1]), value: z[2] });
      zg.push(z[3]); zd.push(z[2]);
    }
    specs.push({
      name: 'chanZs', key: 'zs', points,
      extendData: { zg, zd, dashLast: dash.zs }, zLevel: Z.zs,
    });
  }

  // 段中枢：三段重叠，对应「本级别」中枢。老版本结构文件没有该字段，
  // 此处按空数组降级，不能因为缺字段就整体不画。
  const zsSeg = struct.zhongshusSeg || [];
  if (zsSeg.length) {
    const points = [];
    const zg = [], zd = [], ns = [];
    for (const z of zsSeg) {
      points.push({ timestamp: ts(z[0]), value: z[3] });
      points.push({ timestamp: ts(z[1]), value: z[2] });
      zg.push(z[3]); zd.push(z[2]); ns.push(z[4]);
    }
    specs.push({
      name: 'chanZsSeg', key: 'zsseg', points,
      extendData: { zg, zd, ns, dashLast: dash.zsSeg }, zLevel: Z.zsSeg,
    });
  }

  const fx = struct.fractals || [];
  if (fx.length) {
    specs.push({
      name: 'chanFx',
      key: 'fx',
      points: fx.map((f) => ({ timestamp: ts(f[0]), value: f[2] })),
      extendData: { types: fx.map((f) => f[1]), strengths: fx.map((f) => f[3] || 0) },
      zLevel: Z.fx,
    });
  }

  const pts = struct.points || [];
  if (pts.length) {
    specs.push({
      name: 'chanBs',
      key: 'bs',
      points: pts.map((p) => ({ timestamp: ts(p[0]), value: p[3] })),
      extendData: {
        sides: pts.map((p) => p[1]),
        kinds: pts.map((p) => p[2]),
        ratios: pts.map((p) => p[4] || 0),
        pending: pendPoints,
      },
      zLevel: Z.bs,
    });
  }

  // 成交标记（操盘演练）。actions = 用户操作（[{bar, side}]），refOps = 事后
  // 信号全操作基准（结算后才填入，[{bar, side, kind}]）。两组点合成一个
  // overlay，用 refFlags 区分：圆点 B/S = 你的操作，金色三角 = 基准操作。
  const acts = struct.actions || [];
  const refs = struct.refOps || [];
  if (acts.length || refs.length) {
    const all = [
      ...acts.map((a) => ({ bar: a.bar, side: a.side, ref: false })),
      ...refs.map((r) => ({ bar: r.bar, side: r.side, ref: true })),
    ].sort((a, b) => a.bar - b.bar);
    // 同一根 K 线用户和基准都操作时，合成标记会重叠 —— 基准让位（不画），
    // 结算列表里看得到全部基准操作
    const dedup = all.filter((a, i) => !(a.ref && all.some((b, j) => j !== i && !b.ref && b.bar === a.bar)));
    specs.push({
      name: 'chanTrade', key: 'trade',
      points: dedup.map((a) => ({ timestamp: ts(a.bar), value: bars[a.bar].close })),
      extendData: {
        sides: dedup.map((a) => a.side),
        refFlags: dedup.map((a) => a.ref),
      },
      zLevel: 45,
    });
  }

  return specs;
}
