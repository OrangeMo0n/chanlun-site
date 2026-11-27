// 结构 JSON -> overlay 参数 的映射校验。
// 这一层最容易出「开关点了没反应」：name 与 key 不同步、points 数不对、
// zLevel 撞车，都只有真正点开图层才会发现。这里在 node 里直接跑一遍。
//
// 用法: node tools/verify_specs.cjs [结构文件...]
const fs = require('fs');

// overlays.js 是 ESM，但没有 import 依赖（KC 是运行时传入的参数），
// 去掉 export 前缀即可求值，避免为一次校验引入构建链。
const src = fs.readFileSync('web/js/overlays.js', 'utf8').replace(/^export /gm, '');
const { makeSpecs } = new Function(src + '\nreturn { makeSpecs };')();

const files = process.argv.slice(2).length
  ? process.argv.slice(2)
  : ['data/out/chan/day/600519.SH.json',
     'data/out/chan/week/600519.SH.json',
     'data/out/chan/month/600519.SH.json'];

// mode: poly = 折线，N 条线共享 N+1 个端点；rect = 矩形，2N 个角点；point = 逐点标记，N 个
const EXPECT = {
  chanBi: { key: 'bi', mode: 'poly' },
  chanSeg: { key: 'seg', mode: 'poly' },
  chanZs: { key: 'zs', mode: 'rect' },
  chanZsSeg: { key: 'zsseg', mode: 'rect' },
  chanFx: { key: 'fx', mode: 'point' },
  chanBs: { key: 'bs', mode: 'point' },
};

let bad = 0;
for (const f of files) {
  const struct = JSON.parse(fs.readFileSync(f, 'utf8'));
  const bars = Array.from({ length: struct.barsCount }, (_, i) => ({ timestamp: i }));
  const specs = makeSpecs(struct, bars);
  console.log('\n' + f);

  const seen = new Set();
  for (const s of specs) {
    const exp = EXPECT[s.name];
    const note = [];
    if (!exp) { note.push('未登记的 overlay'); }
    else if (s.key !== exp.key) { note.push(`key=${s.key} 应为 ${exp.key}`); }
    seen.add(s.name);

    // 锚点数对账：折线 1+1/N，矩形 2×N
    const srcN = {
      chanBi: (struct.bis || []).length,
      chanSeg: (struct.segs || []).length,
      chanZs: (struct.zhongshus || []).length,
      chanZsSeg: (struct.zhongshusSeg || []).length,
      chanFx: (struct.fractals || []).length,
      chanBs: (struct.points || []).length,
    }[s.name] || 0;
    const want = !exp ? srcN : exp.mode === 'rect' ? srcN * 2
      : exp.mode === 'poly' ? srcN + 1 : srcN;
    if (s.points.length !== want) note.push(`pts=${s.points.length} 应为 ${want}`);
    if (s.points.some((p) => p.timestamp == null || p.value == null)) {
      note.push('存在空锚点');
    }

    if (note.length) bad++;
    console.log(`  ${note.length ? 'FAIL' : 'PASS'}  ${s.name.padEnd(10)} key=${String(s.key).padEnd(6)} `
      + `pts=${String(s.points.length).padEnd(5)} z=${s.zLevel}  ${note.join('; ')}`);
  }

  // 有数据但没生成 spec，说明该图层永远不会出现
  for (const [name, exp] of Object.entries(EXPECT)) {
    const n = {
      chanBi: struct.bis, chanSeg: struct.segs, chanZs: struct.zhongshus,
      chanZsSeg: struct.zhongshusSeg, chanFx: struct.fractals, chanBs: struct.points,
    }[name];
    if (n && n.length && !seen.has(name)) {
      bad++;
      console.log(`  FAIL  ${name} 有 ${n.length} 条数据但未生成 spec`);
    }
  }
}

console.log(`\n${bad === 0 ? '全部通过' : bad + ' 项失败'}`);
process.exit(bad === 0 ? 0 : 1);
