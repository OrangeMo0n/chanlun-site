/**
 * MACD 副图。
 *
 * 为什么不用库内置的 MACD 指标
 * ---------------------------
 * 背驰判定用的是 `chan/indicator.py` 那一份 MACD（定点整数、EMA 从首根起算）。
 * 库内置 MACD 的 EMA 种子是「前 n 根收盘价的简单平均」，与我们不同，实测同一只
 * 股票 DIF 能差到 1% 量级 —— 界面上出现「图里 DIF 已经和 DEA 交叉了，但背驰
 * 说没交叉」这种事，比不画副图还糟。
 *
 * 所以这里走 registerIndicator 走自定义指标，`calc` 直接返回 chan.js 算好的数组：
 * 图上画的与判定用的是同一组数，不存在口径分歧。代价是数据要由外部在
 * 「喂 K 线」的同一处灌进来（见 app.js 的 getBars），而不是由指标自己算。
 *
 * 只画三条：DIF 线、DEA 线、柱（2×(DIF−DEA)）。
 * 柱用 A 股惯例的红涨绿跌，与 K 线一致；DIF/DEA 用蓝/金，避开涨跌色，
 * 免得被读成「这两条线也是价格」。
 */

const PANE_ID = 'chan_macd';
const NAME = 'CHAN_MACD';

const COLOR = {
  dif: '#1a5fa8',
  dea: '#b8860b',
  up: '#c8443c',
  down: '#1f8a54',
  flat: '#9aa3ab',
};

/** 当前喂进来的 MACD 三列。calc 每次都读这个，所以它是模块级单例。 */
let cache = null;
/** 记录 cache 对应的 bar 根数，用来发现「图与数不同步」。 */
let cacheLen = 0;
let registered = false;
let getter = null;

/**
 * 注册指标。可重复调用。
 * `read` 是读取当前 bars 的函数，calc 在被调用时现场取 —— 这样即使外部
 * 忘了灌数据，也不会画上一次的旧值（旧值长度不匹配时直接返回空，宁可空着）。
 */
export function registerMacd(kc, read) {
  getter = read || getter;
  if (registered) return;
  registered = true;

  kc.registerIndicator({
    name: NAME,
    shortName: 'MACD',
    figures: [
      { key: 'dif', title: 'DIF: ', type: 'line' },
      { key: 'dea', title: 'DEA: ', type: 'line' },
      {
        key: 'macd',
        title: 'MACD: ',
        type: 'bar',
        baseValue: 0,
        // 正柱红、负柱绿。库对每根柱子单独调用这个函数，返回 stroke 表示
        // 「空心描边」（本实现不用），fill 表示实心填充。
        styles: ({ data }) => {
          const v = data && data.current ? data.current.macd : 0;
          const c = v > 0 ? COLOR.up : (v < 0 ? COLOR.down : COLOR.flat);
          return { style: 'fill', color: c, borderColor: c };
        },
      },
    ],
    styles: {
      lines: [
        { color: COLOR.dif, size: 1 },
        { color: COLOR.dea, size: 1 },
      ],
      bars: [{ upColor: COLOR.up, downColor: COLOR.down, noChangeColor: COLOR.flat }],
      // 零轴：背驰看的就是柱在零轴哪一侧、离多远，没有参考线很难读
      horizontalStraightLine: [{ color: 'rgba(0,0,0,0.18)', size: 1, style: 'dashed' }],
    },
    calc: () => {
      if (!getter) return cache || [];
      const n = (getter() || []).length;
      // 长度对不上说明数据换了但 cache 没跟上：宁可不画，也不画错位的柱子
      if (cache && cache.length === n) return cache;
      return [];
    },
  });
}

/** 外部灌数据。与「喂 K 线」放在同一处调用，保证两者永远同源。 */
export function setMacdBars(bars) {
  cacheLen = (bars || []).length;
  cache = null;
  if (!cacheLen) return;
  cache = buildMacd(bars);
}

/**
 * 与 chan.js 的 macd() 同口径（EMA 从首根起算、hist=2×(DIF−DEA)）。
 * 这里重新实现而不是 import，是为了不把整个 chan.js 拉进副图模块的依赖链
 * —— app.js 已经引了 chan.js，但 quiz 页没有，副图不该成为额外负担。
 */
function buildMacd(bars) {
  const n = bars.length;
  const closes = new Float64Array(n);
  for (let i = 0; i < n; i++) closes[i] = bars[i].close;

  const ema = (src, span) => {
    const out = new Float64Array(n);
    if (!n) return out;
    const k = 2 / (span + 1);
    out[0] = src[0];
    for (let i = 1; i < n; i++) out[i] = src[i] * k + out[i - 1] * (1 - k);
    return out;
  };

  const ef = ema(closes, 12);
  const es = ema(closes, 26);
  const dif = new Float64Array(n);
  for (let i = 0; i < n; i++) dif[i] = ef[i] - es[i];
  const dea = ema(dif, 9);

  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = { dif: dif[i], dea: dea[i], macd: 2 * (dif[i] - dea[i]) };
  }
  return out;
}

export function isMacdOn(chart) {
  if (!chart) return false;
  const inds = chart.getIndicators({ paneId: PANE_ID }) || [];
  return inds.some((x) => x.name === NAME);
}

export function showMacd(chart, height = 96) {
  if (!chart) return false;
  if (!isMacdOn(chart)) {
    chart.createIndicator({ name: NAME, paneId: PANE_ID }, false);
  }
  // 面板高度只能建完再设：createIndicator 的第二个参数是 isStack，不是选项
  chart.setPaneOptions({ id: PANE_ID, height, minHeight: 60 });
  return true;
}

export function hideMacd(chart) {
  if (!chart) return false;
  if (isMacdOn(chart)) chart.removeIndicator({ paneId: PANE_ID });
  return true;
}

export function toggleMacd(chart, height) {
  if (isMacdOn(chart)) { hideMacd(chart); return false; }
  showMacd(chart, height);
  return true;
}
