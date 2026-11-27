// 前端 .cb.gz 解析逻辑的回归验证（与 web/preview/index.html 中 loadCBgz 等价）
// 用法: node tools/verify_frontend.js data/out/kline/day/600519.SH.cb.gz
const fs = require('fs');
const zlib = require('zlib');

const path = process.argv[2] || 'data/out/kline/day/600519.SH.cb.gz';
const buf = zlib.gunzipSync(fs.readFileSync(path));
const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);

const magic = Buffer.from(ab, 0, 8).toString('latin1');
if (magic !== 'CHANBAR2') throw new Error('magic 不符: ' + magic);

const hlen = new DataView(ab).getUint32(8, true);
const header = JSON.parse(Buffer.from(ab, 12, hlen).toString('utf8'));
const n = header.count;

let off = 12 + hlen;
const col = () => { const a = new Int32Array(ab.slice(off, off + n * 4)); off += n * 4; return a; };
const ddate = col(), open = col(), dh = col(), dl = col(), dc = col(), vol = col();

const dates = new Int32Array(n);
let acc = 0;
for (let i = 0; i < n; i++) { acc = i === 0 ? ddate[0] : acc + ddate[i]; dates[i] = acc; }

const s = header.scale || 100, k = header.displayScale || 1;
const lastClose = (open[n - 1] + dc[n - 1]) / s * k;
const firstClose = (open[0] + dc[0]) / s * k;

const checks = [
  ['magic', magic === 'CHANBAR2'],
  ['header 对齐 (hlen%4==0)', hlen % 4 === 0],
  ['列数一致', [ddate, open, dh, dl, dc, vol].every(c => c.length === n)],
  ['日期首值 = firstDate', dates[0] === header.firstDate],
  ['日期末值 = lastDate', dates[n - 1] === header.lastDate],
  ['日期严格递增', Array.from(dates).every((d, i) => i === 0 || d > dates[i - 1])],
  ['展示末值 ≈ 真实末值', Math.abs(lastClose - header.rawLastClose / s) < 0.02],
  ['无负价格', Array.from(open).every((o, i) => o + dl[i] > 0)],
  ['OHLC 关系成立', Array.from(open).every((o, i) =>
      (o + dl[i]) <= Math.min(o, o + dc[i]) && Math.max(o, o + dc[i]) <= (o + dh[i]))],
];

let bad = 0;
for (const [name, ok] of checks) {
  if (!ok) bad++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
}
console.log(`\n${header.code} ${header.name}  ${n} 根  ${header.firstDate}→${header.lastDate}`);
console.log(`首根收盘 ${firstClose.toFixed(2)}  末根收盘 ${lastClose.toFixed(2)}  (真实价 ${header.rawLastClose / s})`);
console.log(`header 字节 ${hlen}  ${bad === 0 ? '全部通过' : bad + ' 项失败'}`);
process.exit(bad === 0 ? 0 : 1);
