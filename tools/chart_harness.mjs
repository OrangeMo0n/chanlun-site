/**
 * klinecharts 无头测试环境（node）。
 *
 * 图表库本身不需要真实浏览器：它只用 canvas 2d 上下文做绘制，
 * 而绘制结果我们并不检查 —— 我们要检查的是**数据语义**：
 * 换 symbol 之后到底有没有重新拉数据、可见区间落在哪、overlay 有没有真的建出来。
 * 这些都在 JS 的一侧，画布全是空函数也照样成立。
 *
 * 契约（v10.1.0 实测）：
 *   - init 需要全局 ResizeObserver（不少环境没有）
 *   - 所有绘制指令都是 ctx.xxx()，给一组空函数即可
 *   - 数据加载是「回调拉取」，setSymbol / setPeriod / resetData 才会触发
 *
 * 用法：
 *   import { createChart, tick } from './chart_harness.mjs';
 *   const chart = createChart();
 *   chart.setDataLoader({ getBars({ callback }) { callback(bars); } });
 *   chart.setSymbol({ ticker: 'X' });
 *   await tick();
 */

import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

function ctx2d() {
  const noop = () => {};
  return {
    save: noop, restore: noop, beginPath: noop, moveTo: noop, lineTo: noop,
    closePath: noop, stroke: noop, fill: noop, arc: noop, rect: noop,
    fillRect: noop, strokeRect: noop, clearRect: noop, fillText: noop,
    strokeText: noop, setLineDash: noop, translate: noop, scale: noop,
    rotate: noop, clip: noop, drawImage: noop, setTransform: noop,
    quadraticCurveTo: noop, bezierCurveTo: noop, arcTo: noop, ellipse: noop,
    measureText: () => ({ width: 10 }),
    createLinearGradient: () => ({ addColorStop: noop }),
    getImageData: () => ({ data: new Uint8ClampedArray(4) }),
    putImageData: noop,
  };
}

/** 真实一点的 classList：页面逻辑靠它开关面板，假的 no-op 会让断言失效。 */
function makeClassList(el) {
  const set = new Set();
  const sync = () => {
    const v = [...set].join(' ');
    el.className = v;
    if (el.__attrs) el.__attrs.class = v;
  };
  return {
    add: (...cs) => { cs.forEach((c) => set.add(c)); sync(); },
    remove: (...cs) => { cs.forEach((c) => set.delete(c)); sync(); },
    toggle: (c, on) => {
      const want = on === undefined ? !set.has(c) : !!on;
      if (want) set.add(c); else set.delete(c);
      sync();
      return want;
    },
    contains: (c) => set.has(c),
    get length() { return set.size; },
    __set: (v) => { set.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach((c) => set.add(c)); },
  };
}

export function makeEl(tag, w = 1200, h = 600) {
  const el = {
    tagName: tag, style: {}, dataset: {}, children: [],
    __attrs: {}, textContent: '', value: '', checked: false, disabled: false,
    clientWidth: w, clientHeight: h, offsetWidth: w, offsetHeight: h,
    clientLeft: 0, clientTop: 0, width: w, height: h,
    appendChild(c) { el.children.push(c); c.parentNode = el; return c; },
    removeChild(c) { el.children = el.children.filter((x) => x !== c); },
    insertBefore(c) { el.children.push(c); return c; },
    setAttribute(k, v) { el.__attrs[k] = String(v); },
    getAttribute(k) { return el.__attrs[k] == null ? null : el.__attrs[k]; },
    removeAttribute(k) { delete el.__attrs[k]; },
    addEventListener(t, fn) { (el.__handlers || (el.__handlers = {}))[t] = fn; },
    removeEventListener() {},
    /** 触发已绑定的处理函数（冒烟测试用来模拟点击） */
    __fire(t, ev) {
      const fn = el.__handlers && el.__handlers[t];
      if (fn) fn(ev || { target: el, preventDefault() {}, currentTarget: el });
      return !!fn;
    },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: w, height: h, right: w, bottom: h }),
    querySelector(sel) { const r = el.querySelectorAll(sel); return r.length ? r[0] : null; },
    querySelectorAll(sel) {
      const m = String(sel).match(/^\.([\w-]+)$/);
      if (!m) return [];
      return el.children.filter((c) => c.classList && c.classList.contains(m[1]));
    },
    focus() { el.__focused = true; },
    getContext: () => ctx2d(), setPointerCapture() {},
    releasePointerCapture() {}, hasPointerCapture: () => false,
    dispatchEvent() {}, contains: () => false, ownerDocument: null,
  };
  el.classList = makeClassList(el);
  // innerHTML：不解析 DOM，但要把它「生出来的 id」登记进 document，
  // 否则页面代码 render 之后再 $('xxx') 会拿到 null —— 真实浏览器里是有的。
  let html = '';
  Object.defineProperty(el, 'innerHTML', {
    get: () => html,
    set: (v) => {
      html = String(v == null ? '' : v);
      // 给一个粗糙的 textContent：去标签、合并空白。
      // 不这么做，render 出来再断言文案就只能断到空字符串，
      // 「状态栏没内容」这类真问题会被当成测试环境的限制糊过去。
      el.textContent = html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
      el.children = [];
      // 极简「解析」：只认标签、class、id、data-*。
      // 目的不是还原 DOM，而是让 render 之后绑定事件的代码（如
      // box.querySelectorAll('.nchip').forEach(el => el.onclick...)）
      // 在测试里也能真的绑定上 —— 否则点击路径整段没被覆盖。
      const tagRe = /<([a-zA-Z][\w-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
      let m;
      while ((m = tagRe.exec(html))) {
        const tag = m[1].toLowerCase();
        const attrs = m[2] || '';
        const child = makeEl(tag);
        const cls = attrs.match(/class="([^"]*)"/);
        if (cls) child.classList.__set(cls[1]);
        const idm = attrs.match(/id="([^"]*)"/);
        if (idm) {
          child.id = idm[1];
          if (globalThis.document && globalThis.document.__registry) {
            globalThis.document.__registry.set(idm[1], child);
          }
        }
        const dre = /data-([\w-]+)="([^"]*)"/g;
        let d;
        while ((d = dre.exec(attrs))) {
          child.dataset[d[1].replace(/-(\w)/g, (_, c) => c.toUpperCase())] = d[2];
        }
        if (/\schecked(\s|$)/.test(attrs)) child.checked = true;
        const val = attrs.match(/value="([^"]*)"/);
        if (val) child.value = val[1];
        el.children.push(child);
        child.parentNode = el;
      }
    },
  });
  el.ownerDocument = globalThis.document;
  return el;
}

/** 装好全局桩并返回 klinecharts 模块（重复调用只装一次）。 */
export function loadLib() {
  if (globalThis.__kcLoaded) return globalThis.__kcLoaded;
  globalThis.window = globalThis;
  globalThis.devicePixelRatio = 1;
  globalThis.HTMLElement = function () {};
  globalThis.ResizeObserver = function () {
    this.observe = () => {}; this.unobserve = () => {}; this.disconnect = () => {};
  };
  globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0);
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
  const registry = new Map();
  globalThis.document = {
    body: makeEl('body'),
    documentElement: makeEl('html'),
    createElement: (t) => makeEl(t),
    createElementNS: (n, t) => makeEl(t),
    addEventListener() {}, removeEventListener() {},
    querySelector: () => null, querySelectorAll: () => [],
    getElementById: (id) => registry.get(id) || null,
    __registry: registry,
  };
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' });
  const kc = require(path.join(ROOT, 'web/vendor/klinecharts.min.js'));
  globalThis.__kcLoaded = kc;
  return kc;
}

let seq = 0;

/** 在给定容器上建图表实例。 */
export function initChartOn(el, opts = { timezone: 'Etc/UTC' }) {
  const kc = loadLib();
  const chart = kc.init(el, opts);
  if (!chart) throw new Error('图表初始化失败');
  chart.__el = el;
  return chart;
}

/** 建一个独立图表实例；id 会注册进假 document 供 getElementById 找到。 */
export function createChart(w = 1200, h = 600) {
  loadLib();                       // 必须先建好假 document，否则 __registry 还不存在
  const id = `chart_${++seq}`;
  const el = makeEl('div', w, h);
  globalThis.document.__registry.set(id, el);
  globalThis.window.CHAN_CHART = globalThis.window.CHAN_CHART || {};
  return initChartOn(el);
}

/** 等一轮宏任务 + 若干帧：库内部有 requestAnimationFrame 与微任务。 */
export const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

/** 让图表把 n 根 K 线喂进来（模拟一次完整的数据装载）。 */
export async function feed(chart, bars, ticker = 'T') {
  chart.setDataLoader({
    getBars({ callback }) { callback(bars, { forward: false, backward: false }); },
  });
  chart.setSymbol({ ticker, pricePrecision: 2, volumePrecision: 0 });
  chart.setPeriod({ type: 'day', span: 1 });
  await tick();
}
