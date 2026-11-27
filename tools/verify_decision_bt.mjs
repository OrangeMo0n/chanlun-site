/**
 * 决策面板回测统计行冒烟：
 * 1) backtest.json 加载后 dc-note 显示「全市场 N 信号实测」；
 * 2) 拿到的胜率数字与 backtest.json 里的 buy1.win20 一致；
 * 3) 免责声明与二三类区间都在。
 *
 * 注：page_harness 的 DOM shim 未实现 textContent，断言一律走 innerHTML。
 *
 * 用法： node tools/verify_decision_bt.mjs
 */
import { mountPage, bootApp } from './page_harness.mjs';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const bt = JSON.parse(readFileSync(join(ROOT, 'data/out/meta/backtest.json'), 'utf-8'));

const bad = [];
const ok = (cond, msg) => { if (!cond) bad.push(msg); return cond; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const page = mountPage({ search: '?code=600519.SH&period=day' });
const C = await bootApp();
const $ = (id) => page.doc.getElementById(id);
await sleep(1500); // loadBacktest 是不 await 的，留出到达时间

ok(!$('fatal').textContent, `运行期报错：${$('fatal').textContent.slice(0, 300)}`);
ok(!!C.state.backtest, 'STATE.backtest 没加载到（决策面板会回退旧文案）');

const panel = $('decision');
ok(panel && !panel.hidden, '决策面板不可见');
const html = panel ? panel.innerHTML : '';
ok(/全市场 .+ 信号实测/.test(html), `统计行没出现（面板尾部：${html.slice(-150)}）`);
const expect = Math.round(bt.groups.buy1.win20 * 100);
ok(html.includes(`胜率 ${expect}%`), `统计行胜率与 backtest.json 不符：期望 ${expect}%`);
ok(html.includes('不构成投资建议'), '统计行丢了免责声明');
ok(html.includes('二三类'), '统计行缺二三类区间');
// 旧文案不应再出现（有实测数据时）
ok(!html.includes('未经回测验证'), '有实测数据仍显示旧文案');

if (bad.length) {
  console.error('✗ 决策面板回测统计行验证失败：');
  for (const m of bad) console.error('  -', m);
  process.exit(1);
}
console.log(`✓ 决策面板统计行 OK（一类买 T+20 胜率 ${expect}%，样本 ${bt.totalSamples}）`);
