/**
 * 实时出题回归（node tools/verify_live.mjs）
 *
 * 实时题没有进过 build_quiz.py 那一整套漏斗，所以它必须自己证明「现场算出来的
 * 题目是自洽的」。做法不是再写一套判据（那只能证明两边写法一致），而是把
 * 实时题落成与内置题库完全相同的目录结构，然后交给同一个验卷器
 * tools/verify_quiz.py —— 它从结构快照独立复算答案，是这道题「题面 ↔ 图 ↔ 答案」
 * 是否同一套数据的唯一验收手段。
 *
 * 用法：
 *   node tools/verify_live.mjs                 # 生成 120 题并落盘到 data/quiz_live
 *   node tools/verify_live.mjs --n 400         # 更多样本
 *   node tools/verify_live.mjs --seed 7        # 换一套随机
 *
 * 之后跑（两道都要，分别验"答案能复算"和"能画对"）：
 *   python tools/verify_quiz.py data/quiz_live
 *   node   tools/verify_quiz_ui.mjs data/quiz_live
 */

import fs from 'node:fs';
import zlib from 'node:zlib';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'data/out');

const argv = process.argv.slice(2);
const arg = (k, d) => {
  const i = argv.indexOf(k);
  return i >= 0 ? argv[i + 1] : d;
};
const N = Number(arg('--n', 120));
const SEED = Number(arg('--seed', 20261109));
// 落在 data/out 之外：这是测试产物，不该跟着数据集一起上 R2
const DIR = path.resolve(ROOT, String(arg('--out', 'data/quiz_live')));

/* ---------------- 把 fetch 指到本地磁盘 ---------------- */

const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opt) => {
  const rel = String(url).replace(/^https?:\/\/[^/]+/, '').replace(/^\/+/, '');
  const file = path.isAbsolute(rel) ? rel : path.join(OUT, rel.replace(/^data\/out\//, ''));
  try {
    const buf = fs.readFileSync(file);
    const name = path.basename(file);
    const type = name.endsWith('.json') ? 'application/json' : 'application/octet-stream';
    return {
      ok: true,
      status: 200,
      headers: new Map([['content-type', type]]),
      arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
      json: async () => JSON.parse(buf.toString('utf8')),
      text: async () => buf.toString('utf8'),
    };
  } catch {
    return { ok: false, status: 404, arrayBuffer: async () => { throw new Error('404'); } };
  }
};
if (!globalThis.DecompressionStream) {
  globalThis.DecompressionStream = class {
    constructor() { throw new Error('node 版本过低，需要 18+'); }
  };
}

const { createLiveSource, TYPE_CN } = await import(
  pathToFileURL(path.join(ROOT, 'web/js/live.js')).href
);

/* ---------------- 出题 ---------------- */

const src = createLiveSource({ dataBase: '/data/out', seed: SEED });
const info = await src.init();
console.log(`可用标的： ${Object.entries(info.stocks).map(([p, n]) => `${p} ${n}`).join(' · ')}`);
console.log(`实时出题 ${N} 题（seed=${SEED}）…`);

const t0 = Date.now();
const qs = [];
const byType = {};
const tryLog = [];
for (let k = 0; k < N; k++) {
  const s = Date.now();
  const q = await src.next();
  tryLog.push(Date.now() - s);
  byType[q.typeCn] = (byType[q.typeCn] || 0) + 1;
  qs.push(q);
}
const ms = Date.now() - t0;
tryLog.sort((a, b) => a - b);
console.log(`生成完毕 ${qs.length} 题 · 合计 ${(ms / 1000).toFixed(1)}s`
  + ` · 单题中位 ${tryLog[Math.floor(tryLog.length / 2)]}ms`
  + ` · P90 ${tryLog[Math.floor(tryLog.length * 0.9)]}ms · 最大 ${tryLog[tryLog.length - 1]}ms`);
console.log('题型分布： ' + Object.entries(byType).map(([k, v]) => `${k} ${v}`).join('  '));

/* ---------------- 落盘成与内置题库相同的结构 ---------------- */

fs.rmSync(DIR, { recursive: true, force: true });
fs.mkdirSync(path.join(DIR, 'q'), { recursive: true });
const index = [];
qs.forEach((q, i) => {
  q.id = `L${String(i + 1).padStart(4, '0')}`;
  fs.writeFileSync(path.join(DIR, 'q', `${q.id}.json`),
    JSON.stringify(q), 'utf8');
  index.push({
    id: q.id, seq: i + 1, type: q.type, typeCn: q.typeCn,
    code: q.code, name: q.name, period: q.period, stem: q.stem,
  });
});
fs.writeFileSync(path.join(DIR, 'index.json'),
  JSON.stringify({ v: 1, total: index.length, items: index }), 'utf8');

// 源码里带 live 标记与 id，验卷器不认 id 前缀，这里只提示别把它当正式题库
console.log(`\n已落盘 ${DIR}`);
console.log('下一步： python tools/verify_quiz.py data/quiz_live');
console.log('        node   tools/verify_quiz_ui.mjs data/quiz_live');
console.log(`（题目 id 形如 L0001，与内置题库的 qNNNN 区分开）`);
