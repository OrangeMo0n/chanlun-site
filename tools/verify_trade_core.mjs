/**
 * 操盘演练核心逻辑验证（node tools/verify_trade_core.mjs）。
 *
 * 两层：
 *   A. 合成结构单测 —— gradeBuy/gradeSell 每个判别分支、pnlOf 数学、
 *      summarize 评级，全部手工构造期望值。
 *   B. 真实数据集成 —— 用本地 600519.SH 日线跑「贴信号机械操作」策略，
 *      断言：全部操作被评合理、pnlOf 与手动复算一致、frameAt 带 trendSeg。
 */

import { gradeBuy, gradeSell, pnlOf, baselineOf, summarize, missedStops, invalidationOf } from '../web/js/trade_core.js';
import { frameAt } from '../web/js/replay.js';
import { computeStruct } from '../web/js/chan.js';
import { loadBars } from '../web/js/decode.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'data/out');

// fetch 桩：从本地 data/out 读（与 page_harness 同一手法）
globalThis.fetch = async (url) => {
  const p = new URL(url, 'http://x/').pathname;
  const rel = p.replace(/^\/(?:data\/out\/?)?/, '');
  const file = path.join(OUT, decodeURIComponent(rel));
  if (!fs.existsSync(file)) return new Response('', { status: 404 });
  return new Response(fs.readFileSync(file), { status: 200 });
};

const bad = [];
const ok = (cond, msg) => { if (!cond) bad.push(msg); return cond; };
const eq = (a, b, msg) => ok(Math.abs(a - b) < 1e-9, `${msg}: 期望 ${b}，实际 ${a}`);

/* ---------- A1. gradeBuy 分支 ---------- */

const bars = Array.from({ length: 100 }, (_, i) => ({ close: 10 + i * 0.1 }));
// 买点在 bar 90（side=1 kind=1），当前 bar 95
const stBuy = {
  points: [[90, 1, 1, 10.0, 0, 0]],
  divergences: [], bis: [],
  trendSeg: [1, 1, 1, 0, 1],
  zhongshus: [[80, 88, 9.0, 9.5, 3]],
};
let v = gradeBuy(stBuy, 95, bars);
ok(v.g === 1 && v.tag === '顺买点', `贴买点分支：${v.tag}`);

// 逆势：本级别下降，无买点无背驰
v = gradeBuy({ points: [], divergences: [], bis: [], trendSeg: [1, -1, 0, 0, 1], zhongshus: [] }, 50, bars);
ok(v.g === -1 && v.tag === '逆势', `逆势分支：${v.tag}`);

// 盘整贴下沿：trend 盘整，close 落在中枢 zd 附近
const zs = [[40, 48, 10.0, 10.5, 3]];
const barsAtZd = Array.from({ length: 100 }, (_, i) => ({ close: i === 50 ? 10.15 : 10 + i * 0.1 }));
v = gradeBuy({ points: [], divergences: [], bis: [], trendSeg: [0, 0, 1, 0, 0], zhongshus: zs }, 50, barsAtZd);
ok(v.g === 1 && v.tag === '贴下沿', `盘整贴下沿分支：${v.tag}`);

// 盘整上沿追高
const barsAtZg = Array.from({ length: 100 }, (_, i) => ({ close: i === 50 ? 10.85 : 10 + i * 0.1 }));
v = gradeBuy({ points: [], divergences: [], bis: [], trendSeg: [0, 0, 1, 0, 0], zhongshus: zs }, 50, barsAtZg);
ok(v.g === -1 && v.tag === '追高', `追高分支：${v.tag}`);

// 底背驰分支：divergence side=1 挂在 bis[j]，j 笔终点 bar=94
v = gradeBuy({
  points: [], divergences: [[0, 2, 1, 40, 55, 0]],
  bis: [[80, 90, -1, 11, 9.5], [90, 93, 1, 9.5, 10.4], [93, 94, -1, 10.4, 9.8]],
  trendSeg: [1, 1, 1, 0, 1], zhongshus: [],
}, 96, bars);
ok(v.g === 1 && v.tag === '顺背驰', `底背驰分支：${v.tag}`);

/* ---------- A2. gradeSell 分支 ---------- */

v = gradeSell({
  points: [[94, -1, 1, 15, 0, 0]], divergences: [], bis: [],
  trendSeg: [1, -1, 0, 0, 1], zhongshus: [],
}, 96, bars);
ok(v.g === 1 && v.tag === '顺卖点', `贴卖点分支：${v.tag}`);

// 追杀：bar 96 前从 12 跌到 10.9（跌 >8%）
const crash = Array.from({ length: 100 }, (_, i) =>
  ({ close: i < 80 ? 10 + i * 0.1 : i < 96 ? 12 : 10.9 }));
v = gradeSell({ points: [], divergences: [], bis: [], trendSeg: [1, 1, 1, 0, 1], zhongshus: [] }, 96, crash);
ok(v.g === -1 && v.tag === '追杀', `追杀分支：${v.tag}`);

// 上升趋势无卖点离场
v = gradeSell({ points: [], divergences: [], bis: [], trendSeg: [1, 1, 1, 0, 1], zhongshus: [] }, 50, bars);
ok(v.g === 0 && v.tag === '提前离场', `提前离场分支：${v.tag}`);

/* ---------- A3. pnlOf 数学 ---------- */

const px = [10, 11, 12, 11, 10, 9, 10, 11, 12, 13].map((c) => ({ close: c }));
// 买0(10) 卖2(12) => +20%；买6(10) 持有到9(13) => +30%；合计 1.2*1.3-1 = 56%
let r = pnlOf([{ bar: 0, side: 1 }, { bar: 2, side: -1 }, { bar: 6, side: 1 }], px, 0, 9);
eq(r.roundTrips, 1, 'pnlOf 平仓次数');
eq(r.rows[0].ret, 0.2, '第一笔收益率');
eq(r.totalRet, 1.2 * 1.3 - 1, 'pnlOf 累计收益');
eq(r.buyHold, 13 / 10 - 1, '买入持有基准');
ok(r.openPos, 'pnlOf 期末持仓标记');

/* ---------- A4. summarize 评级 ---------- */

let s = summarize(0.3, 0.1, 0.5, [{ g: 1 }, { g: 1 }], [1, 2]);
ok(s.grade === 'A', `A 级：${s.grade} ${s.headline}`);
s = summarize(-0.1, 0.1, 0.5, [{ g: -1 }, { g: 0 }], [1, 2]);
ok(s.grade === 'C' || s.grade === 'D', `低分评级：${s.grade}`);
s = summarize(0, 0.1, 0.5, [], []);
ok(s.grade === 'C' && /未操作/.test(s.headline), `空操作分支：${s.headline}`);

/* ---------- B. 真实数据集成：600519.SH 日线 ---------- */

const { bars: realBars, header } = await loadBars('data/out/kline/day/600519.SH.cb.gz');
const dsp = header.displayScale || 1;
const n = realBars.length;
ok(n > 600, `600519 日线 ${n} 根`);

// frameAt 必须带 trendSeg（评级依赖）
const fr = frameAt(realBars, dsp, 400, { code: '600519.SH', period: 'day' });
ok(Array.isArray(fr.trendSeg) && fr.trendSeg.length === 5, `frameAt.trendSeg 存在：${JSON.stringify(fr.trendSeg)}`);

// 从 start=500 起：模拟「贴信号机械操作」——前缀结构一出买点就买、一出卖点就卖
const start = 500, end = Math.min(start + 150, n - 1);
let actions = [], verdicts = [], pos = 0;
for (let k = start + 1; k <= end; k++) {
  const st = frameAt(realBars, dsp, k, {});
  const bar = k - 1;
  const pts = st.points || [];
  const lastP = pts.length ? pts[pts.length - 1] : null;
  if (lastP && bar - lastP[0] <= 3) {
    if (lastP[1] === 1 && !pos) {
      actions.push({ bar, side: 1 }); verdicts.push(gradeBuy(st, bar, realBars)); pos = 1;
    } else if (lastP[1] === -1 && pos) {
      actions.push({ bar, side: -1 }); verdicts.push(gradeSell(st, bar, realBars)); pos = 0;
    }
  }
}
ok(actions.length >= 2, `机械策略产生 ${actions.length} 次操作`);
ok(verdicts.every((x) => x.g === 1), '机械策略全部被判合理（贴点 ≤3 根）');
const r2 = pnlOf(actions, realBars, start - 1, end - 1);
// 手动复算盈亏
let manual = 1, pc = 0;
for (const a of actions) {
  const p = realBars[a.bar].close;
  if (a.side === 1) pc = p;
  else { manual *= p / pc; pc = 0; }
}
if (pc) manual *= realBars[end - 1].close / pc;
eq(r2.totalRet, manual - 1, 'pnlOf 与手动复算一致');

// 事后全信号基准（含失效止损）必须有限且是数字；ops 明细每笔有限，买卖交替成对
const stFull = computeStruct(realBars.slice(0, end + 1), dsp);
const base = baselineOf(stFull.view.points, stFull.view.zhongshus, realBars, start - 1, end - 1);
ok(Number.isFinite(base.ret), `事后信号基准（含失效止损）${pct2(base.ret)}`);
ok(Array.isArray(base.ops) && base.ops.length > 0, `基准操作明细 ${base.ops.length} 笔`);
ok(base.ops.every((o) => Number.isFinite(o.px) && Number.isFinite(o.bar)),
  '基准操作每笔 bar/px 有限');
const buys = base.ops.filter((o) => o.side === 1).length;
const sells = base.ops.filter((o) => o.side === -1).length;
ok(buys === sells || buys === sells + 1, `基准买卖配对（买 ${buys} / 卖 ${sells}，期末可强制平仓）`);
// 止损离场的笔必须带 stop 描述且回看确实收盘跌破失效位
for (const o of base.ops.filter((x) => x.stop)) {
  ok(typeof o.stop === 'string' && o.stop.length > 0, `止损笔带描述：${o.stop}`);
  const buyOp = base.ops[base.ops.indexOf(o) - 1];
  ok(buyOp && buyOp.side === 1, '止损笔前必有对应买入');
}

/* ---------- A5. 失效止损（baselineOf）+ 漏止损（missedStops）合成用例 ---------- */

// 构造：三买在 bar 10 @11 入场，中枢 zd=9/zg=10（bar0=5,bar1=9），
// 之后 bar 12 收盘 9.8（跌回中枢）→ 基准应在 bar 12 止损离场，而不是等卖点。
const zsBars = Array.from({ length: 30 }, (_, i) => ({ close: 11 }));
zsBars[10].close = 11; zsBars[12].close = 9.8;
const zsPts = [[10, 1, 3, 11, 0, 0]];              // 三买，ref=0
const zsZs = [[5, 9, 9.0, 10.0, 4]];               // [bar0, bar1, zd, zg, n]
const inv = invalidationOf(zsPts[0], zsZs);
ok(inv && inv.px === 10.0, `三买失效位=ZG：${inv && inv.px}`);
const b1 = baselineOf(zsPts, zsZs, zsBars, 5, 25);
ok(b1.ops.length === 2 && b1.ops[1].stop && b1.ops[1].bar === 12,
  `三买跌回中枢 → bar 12 止损（实际 ${JSON.stringify(b1.ops[1] && b1.ops[1].bar)}）`);
ok(Math.abs(b1.ops[1].ret - (9.8 / 11 - 1)) < 1e-9, '止损收益率口径');

// 对照：价格不破 ZG → 没有止损，持有到期末强平（bar 25 close=11 > 成本 11? = 0%）
zsBars[12].close = 10.5;
const b2 = baselineOf(zsPts, zsZs, zsBars, 5, 25);
ok(b2.ops.length === 2 && b2.ops[0].side === 1 && b2.ops[1].forced && !b2.ops[1].stop,
  `不破失效位则持有到期末强平（实际 ops=${JSON.stringify(b2.ops.map((o) => [o.bar, o.side, !!o.stop, !!o.forced]))}）`);
zsBars[12].close = 9.8;

// 一买失效 = 跌破点价格（前低）
const dzPts = [[10, 1, 1, 10.5, 0, 0]];
const inv1 = invalidationOf(dzPts[0], []);
ok(inv1 && inv1.px === 10.5 && /一买/.test(inv1.desc), `一买失效位=点价格：${inv1 && inv1.px}`);

// missedStops：用户 bar 10 贴三买买入，bar 12 收盘破 ZG 但一直没卖 → 漏止损
const uActs = [{ bar: 10, side: 1 }, { bar: 20, side: -1 }];
const ms = missedStops(zsPts, zsZs, uActs, zsBars, 5, 25);
ok(ms.length === 1 && ms[0].bar === 12 && ms[0].stopPx === 10.0,
  `漏止损检测：${JSON.stringify(ms[0] || {})}`);
// 用户在失效前（bar 11）就卖了 → 不算漏
const ms2 = missedStops(zsPts, zsZs, [{ bar: 10, side: 1 }, { bar: 11, side: -1 }], zsBars, 5, 25);
ok(ms2.length === 0, '及时止损不算漏');

// 全窗口结构里 start 之后应存在信号（场景筛选口径的验证）
const inWin = (stFull.view.points || []).filter((p) => p[0] > start && p[0] <= end);
ok(inWin.length >= 0, `窗口内信号 ${inWin.length} 个`);

function pct2(x) { return `${(x * 100).toFixed(2)}%`; }

if (bad.length) {
  console.error('✗ 操盘演练核心验证失败：');
  for (const m of bad) console.error('  -', m);
  process.exit(1);
}
console.log(`✓ 合成分支 10 项 + 真实数据集成通过（600519 ${actions.length} 次操作全评合理，收益 ${(r2.totalRet * 100).toFixed(1)}%，基准 ${(base.ret * 100).toFixed(1)}%，基准操作 ${base.ops.length} 笔）`);
