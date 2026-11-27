# 缠论学习平台

A 股全历史 K 线 + 缠论结构标注的教学网站。当前进度：**M8**（形态学 / 买卖点 / 背驰 / 解释层 / 题库 / 逐笔回放 / 多级别区间套 / 30 分钟 3 年下钻 / MACD 副图全部可用，结构计算全部在浏览器端完成）。

- 架构与技术设计：[`docs/00-总体架构与技术设计.md`](docs/00-总体架构与技术设计.md)
- M0 数据底座：[`docs/01-M0-数据底座.md`](docs/01-M0-数据底座.md)
- M1 前端图表层：[`docs/02-M1-前端图表层.md`](docs/02-M1-前端图表层.md)
- M2 线段：[`docs/03-M2-线段.md`](docs/03-M2-线段.md)
- M2 买卖点与背驰：[`docs/04-M2-买卖点与背驰.md`](docs/04-M2-买卖点与背驰.md)
- M3 解释层：[`docs/05-M3-解释层.md`](docs/05-M3-解释层.md)
- M4 内置题库：[`docs/06-M4-题库.md`](docs/06-M4-题库.md)
- M5 实时出题：[`docs/07-M5-实时出题.md`](docs/07-M5-实时出题.md)
- M6 回放与区间套：[`docs/08-M6-回放与区间套.md`](docs/08-M6-回放与区间套.md)
- M7 30 分钟数据 / 回放缩放 / MACD：[`docs/09-M7-30分钟数据与回放缩放.md`](docs/09-M7-30分钟数据与回放缩放.md)
- M8 分钟线数据源与积累策略：[`docs/10-M8-分钟线数据源与积累策略.md`](docs/10-M8-分钟线数据源与积累策略.md)

## 环境

Python 3.11+，**无第三方依赖**（仅标准库）。已验证于 Python 3.13.14。
前端只用浏览器原生能力（ES Module + DecompressionStream），图表引擎自托管，无构建步骤、无 npm。

## 快速开始

```bash
cd chanlun-site

# 1. 抓取全市场日线（约 12 分钟，6 并发；--resume 可断点续跑）
python -m pipeline.build_all --resume

# 2. 生成缠论结构（日/周/月，约 4 分钟）
python -m pipeline.export_chan --all --periods day,week,month

# 3. 生成内置题库（296 题，约 1 分钟）
python -m pipeline.build_quiz

# 4. 起服务
python -m http.server 18080
# 主页面 http://127.0.0.1:18080/web/index.html
# 题库   http://127.0.0.1:18080/web/quiz.html        （内置题库）
#        http://127.0.0.1:18080/web/quiz.html?mode=live  （实时出题，无限量）
```

单只调试：

```bash
python -m pipeline.fetch_one 600519.SH             # 数据校验报告
python -m pipeline.export_chan 600519.SH --verify  # 结构统计
```

深链参数：`?code=000001.SZ&period=week&range=150&show=bi,seg,zs,fx`

## 产出

```
data/out/kline/{period}/{code}.cb.gz    K 线（CHANBAR v2，列优先差分编码）
data/out/chan/{period}/{code}.json      缠论结构（位置数组，已转展示价）
data/out/meta/symbols.json              前端搜索索引
data/out/meta/manifest.json             数据集版本与统计
data/out/quiz/index.json                题库索引（轻量元数据）
data/out/quiz/q/qNNNN.json              一道题一个文件，自带结构快照
data/logs/build_{ts}.json               失败清单
```

实测规模：**K 线 264 MB / 结构 283 MB，合计 35,511 个文件**；题库 296 题约 3 MB。

## 校验

改任何计算口径都要跑完整套，单跑一个不够：

```bash
python tools/verify_quiz.py              # 题库：结构自洽 / 答案可复算 / 文案无脏值
node   tools/verify_quiz_ui.mjs          # 题库：窗口对齐 + overlay 锚点
node   tools/verify_quiz_page.mjs        # 页面冒烟（内置 + 实时两种模式真跑 quiz.js）
node   tools/verify_chan_js.mjs --all    # 前端引擎 vs Python 导出，逐字段全等（约 35 s）
node   tools/verify_live.mjs --n 300     # 实时出题 300 题落盘到 data/quiz_live
python tools/verify_quiz.py data/quiz_live   # 实时题：答案可复算
node   tools/verify_quiz_ui.mjs data/quiz_live  # 实时题：窗口对齐 / 锚点
python tools/verify_points.py            # 买卖点定义与有效性
python tools/verify_zs_seg.py            # 段中枢
node   tools/verify_explain.mjs          # 解释层文案
node   tools/verify_replay.mjs           # 回放：无前视 / 只有末项可变 / 单调 / 标记自洽
node   tools/verify_nest.mjs             # 区间套：映射与暴力解对拍 / 共振可独立复算
node   tools/verify_page_replay.mjs      # 主页面冒烟：真 app.js + 真 klinecharts
node   tools/verify_macd.mjs             # MACD 副图：数值同源 / 长度同步 / 回放跟随
node   tools/verify_min30.mjs            # 30 分钟：时间编码 / 价格对齐 / 结构同步
node   tools/verify_page_min30.mjs       # 30 分钟页面冒烟（含区间套与回放）
```

30 分钟数据要单独抓（同花顺源，按年分页，覆盖最近 3 年约 5900 根）：

```bash
# 一次性回填 3 年（约 50 分钟，9 req/s）
python -m pipeline.fetch_all_ths --period min30 --mode backfill --rate 9 --workers 24
python -m pipeline.export_chan --all --periods min30

# 每天收盘后：增量（1 请求/只，约 12 分钟），本地存档越攒越长
python -m pipeline.fetch_all_ths --period min30,min5 --mode incremental --rate 8
python -m pipeline.export_chan --all --periods min30
```

> 东财 `klt=30` 硬上限 256 根且历史区间返回空，新浪 `datalen` 上限 1023（128 日）。
> 同花顺 `41` 按年分页可拿 3 年，代价是不复权 —— 必须用日线后复权因子逐日校正，
> 整段乘常数会在除权日造出假分型。5 分钟只有 `last` 页 140 根，无法回填历史。
> 细节、限速阈值与复权推导见 `docs/10`。

`verify_page_replay.mjs` 会把 `web/index.html` 解析成桩 DOM，再把真实的
klinecharts 装在 node 里跑 —— 换数据、建 overlay、可见区间都能断言，
不必开浏览器。

## 目录

```
pipeline/
├── config.py          常量与口径开关
├── eastmoney.py       东财接口客户端（K线 / 列表 / 分红）
├── adjust.py          自建后复权（不复权 + 除权因子递推）
├── normalize.py       校验（OHLC 关系、非正价、异常涨跌）
├── barfmt.py          CHANBAR v2 读写
├── resample.py        日线 -> 周/月线聚合
├── fetch_one.py       单股数据验收
├── build_all.py       全市场并发构建
├── export_chan.py     结构导出 CLI
└── chan/
    ├── morphology.py  包含处理 / 分型 / 笔
    ├── segment.py     线段（笔级极值 + 端点精修）
    ├── zhongshu.py    中枢（笔中枢与段中枢共用）
    ├── indicator.py   MACD 12/26/9 与面积/峰值
    ├── beichi.py      面积法背驰 + 趋势/盘整分类
    ├── points.py      三类买卖点
    └── build.py       结构 JSON 序列化

web/
├── index.html         主页面（任意股票、任意级别画结构）
├── quiz.html          题库页（内置题库 / 实时出题）
├── css/{app,quiz}.css
├── vendor/            klinecharts v10.1.0（自托管）
└── js/
    ├── decode.js      .cb.gz 解码
    ├── chan.js        缠论引擎（pipeline/chan 的逐行移植，浏览器端）
    ├── overlays.js    缠论图形层（笔/段/中枢/分型/买卖点/高亮）
    ├── explain.js     悬停解释层
    ├── live.js        实时出题（build_quiz 的出题逻辑移植）
    ├── replay.js      逐笔回放：截断重算 + 未确认标记
    ├── nest.js        区间套：级别映射 + 共振判定
    ├── macd.js        MACD 副图（自定义指标，与背驰判定同源）
    ├── quiz.js        题库页装配
    └── app.js         主页面装配

tools/                 全部是校验脚本，没有一个是「用一次就扔」的临时文件
├── verify_chan_js.mjs 前端引擎与 Python 导出逐字段比对
├── verify_live.mjs    实时出题落盘（交给 verify_quiz.py 复算）
├── verify_quiz*.py/js 题库三层校验
├── verify_{replay,nest,macd}.mjs  回放、区间套、MACD 副图
├── verify_page_replay.mjs     主页面无头冒烟
├── chart_harness.mjs / page_harness.mjs  无头运行图表与页面的夹具
├── verify_{points,zs_seg,explain,specs,frontend}  各层专项校验
└── measure_*.py/js    口径取值的实测脚本（回退余量、中枢跨度、回放修订深度等）
```

## 部署（已上线）

页面与数据分开，两条域：

| 项 | 值 |
|---|---|
| 前端 | Cloudflare Pages 项目 `chan` → **chan.flowale.com**（15 个文件） |
| 数据 | R2 桶 `chan-data`（apac）→ **cdata.flowale.com**（52,210 文件 / 1,017 MB） |

- 数据基址写在 `web/index.html`：`window.CHAN_DATA_BASE='https://cdata.flowale.com'`；
  本地开发不受影响（URL 加 `?data=` 可覆盖）。
- 上传：`python -m pipeline.deploy_data`（mtime 增量 + 写熔断：当月 R2 写超 60 万次自动拒绝）。
  凭证从 `pipeline/r2_credentials.local.json` 读（不入库）。
- 同步节奏：本地每天 16:30 采集照跑；R2 每周一 17:30 增量同步（月写 ≈23 万次，免费额度 23%）。
- 不把数据放 Pages 的原因：5.2 万文件远超其单次部署 2 万文件上限。

## 四条必须知道的口径

1. **线段用笔级极值**而非特征序列（原因与量化残差见 `docs/03` §2、§4）。
2. **计算用自建后复权**。行情源自带的复权都不可用：前复权会出现负价格，后复权的日收益率失真率 69.8%（详见 `docs/01` §1）。
3. **展示用等比缩放**。`displayPrice = hfqPrice × displayScale`，最新价等于真实价，形态与计算序列完全一致（等比缩放保序）。
4. **跳空自愈**。超过涨跌停上限的单日跳空必然是未记录的股本变动（典型是股改送股），用因子吸收，不当作真实下跌。
5. **结构下标一律是原始 K 线下标**。合并 K 线索引只在算法内部使用，导出时已转换，混用会导致整幅图错位。

---

*本项目为技术分析学习工具，所有结构标注由程序自动计算，不构成投资建议。*
