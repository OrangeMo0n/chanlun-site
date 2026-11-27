/**
 * 主页面（web/index.html + web/js/app.js）的无头运行环境。
 *
 * 关键取舍：元素**从真实 index.html 里解析出来**，不是手写一份。
 * 手写的话，app.js 里写错一个 id 也能"跑通"，而真实浏览器会直接白屏 ——
 * 这种错误只有让 DOM 与静态页面同源才抓得住。
 *
 * 图表用真的 klinecharts（见 chart_harness.mjs），因此
 * setSymbol 之后到底有没有重新拉数据、overlay 有没有真的建出来，
 * 验的都是库的真实行为，不是我们对库的假设。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadLib, makeEl, initChartOn } from './chart_harness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HERE = path.dirname(fileURLToPath(import.meta.url));

/** 从 html 里扫出带 id 的元素，连同 data-* 一起还原。 */
function parseIds(html) {
  const out = [];
  const re = /<([a-zA-Z][\w-]*)([^>]*\sid="([^"]+)"[^>]*)>/g;
  let m;
  while ((m = re.exec(html))) {
    const tag = m[1].toLowerCase();
    const attrs = m[2];
    const id = m[3];
    const dataset = {};
    const dre = /data-([\w-]+)="([^"]*)"/g;
    let d;
    while ((d = dre.exec(attrs))) dataset[d[1].replace(/-(\w)/g, (_, c) => c.toUpperCase())] = d[2];
    out.push({ tag, id, dataset, attrs });
  }
  return out;
}

export function mountPage(opt = {}) {
  const kc = loadLib();
  const html = fs.readFileSync(path.join(ROOT, 'web/index.html'), 'utf8');
  const els = new Map();

  const doc = globalThis.document;
  doc.__registry.clear();

  for (const spec of parseIds(html)) {
    const el = makeEl(spec.tag);
    el.id = spec.id;
    el.dataset = spec.dataset;
    if (spec.tag === 'input') el.value = '';
    els.set(spec.id, el);
    doc.__registry.set(spec.id, el);
  }
  if (!els.has('chart')) throw new Error('index.html 里没有 #chart');

  const wrap = makeEl('div');
  wrap.classList.add('chart-wrap');
  const wrapInner = makeEl('div');
  wrap.appendChild(wrapInner);
  doc.querySelector = (sel) => (sel === '.chart-wrap' ? wrap : null);

  const chips = [...els.values()].filter((e) => e.tagName === 'button' && e.dataset.k);
  const periods = [...els.values()].filter((e) => e.tagName === 'button' && e.dataset.p);
  doc.querySelectorAll = (sel) => {
    if (sel === '.chip[data-k]' || sel === '[data-k]') return chips;
    if (sel === '#periods button') return periods;
    return [];
  };

  // 键年板事件挂在 document 上，得留个入口能触发
  doc.__handlers = {};
  doc.addEventListener = (t, fn) => { doc.__handlers[t] = fn; };
  doc.removeEventListener = () => {};
  doc.__fire = (t, ev) => {
    const fn = doc.__handlers[t];
    if (fn) fn(ev || { target: { tagName: 'BODY' }, preventDefault() {} });
    return !!fn;
  };

  globalThis.window = globalThis;
  globalThis.window.klinecharts = kc;
  // app.js 在最外层挂了 window.addEventListener('error'/'unhandledrejection')，
  // 桩环境里 window 就是 globalThis，得补上这两个入口
  globalThis.addEventListener = () => {};
  globalThis.removeEventListener = () => {};
  globalThis.location = { search: opt.search || '' };
  globalThis.localStorage = {
    _m: new Map(),
    getItem(k) { return this._m.has(k) ? this._m.get(k) : null; },
    setItem(k, v) { this._m.set(k, String(v)); },
    removeItem(k) { this._m.delete(k); },
  };
  // 用 16ms 近似一帧：回放的节流是「按真实时间累积」的，
  // 用 0ms 会把 rAF 变成忙等，反而测不出节流有没有生效
  globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 16);
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);

  const dataBase = path.join(ROOT, 'data/out');
  globalThis.fetch = async (url) => {
    const p = new URL(url, 'http://x/').pathname;
    const rel = p.replace(/^\/(?:data\/out\/?)?/, '');
    const file = path.join(dataBase, decodeURIComponent(rel));
    if (!fs.existsSync(file)) return new Response('', { status: 404 });
    return new Response(fs.readFileSync(file), { status: 200 });
  };

  // 页面代码里 KC.init('chart') 走的还是 getElementById，图表容器已经在册
  doc.getElementById = (id) => doc.__registry.get(id) || null;

  return {
    els,
    doc,
    wrap,
    html,
    /** 真实图表实例在 app.js 里创建，这里只把容器交出去 */
    attachChart(opts) { return initChartOn(els.get('chart'), opts); },
  };
}

/** 导入 app.js 并等它把 window.CHAN 挂上。 */
export async function bootApp(timeoutMs = 15000) {
  const t0 = Date.now();
  await import(pathToFileURL(path.join(ROOT, 'web/js/app.js')).href);
  while (Date.now() - t0 < timeoutMs) {
    if (globalThis.window.CHAN && globalThis.window.CHAN.state.chart) return globalThis.window.CHAN;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('app.js 启动超时（window.CHAN 未挂载）');
}

export { ROOT, HERE };
