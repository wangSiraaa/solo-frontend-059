# 车站退改柜台 · 人工退改签核台（fe-sec-059）

售票窗口柜员连敲快捷键在 **高铁 G / 动车 D / 直达 Z / 普快 K** 间急切车次。高峰期后端存在
「先发的宽筛选比后发的窄筛选慢几百毫秒」的**延迟倒挂**：老界面不掐断过时连接、不核响应代次，
早先慢查询迟到后会把桌上车次与票价冲回老列表。

本仓交付一个**零运行时依赖**的本机全栈应用（Node 内置 `http` + 原生 ES/Classic JS 前端）：

- 前端以 **90ms 短时防抖合并 + `AbortController` 立即中止旧连接 + 响应代次（generation）校验**
  三重防线顶住倒挂连击，终态列表、高亮车次、后续试算锁死末次意图，**零迟到旧果回写**；
- 内置**延迟倒挂工况对照台**：同一倒置时延下，可在浏览器中复现「无防护慢查询 3 次倒覆新表」，
  并对照验证防护链路零旧果回写；
- **人工退改签核台**读取选定车次/席别/票价，核验「开车前退改截止闸门」与「锁库余票」：
  闸门关闭或余票归零立即 `GATE_CLOSED` / `NO_INVENTORY` 退回；未到截止且有余票的同走廊邻车照常办证；
  同一旅客单随车次升版出新凭证（v2、v3…），老凭证 **append-only 永久封存**（sha256 内容哈希）；
- 冷开只载 `shell.js` 壳体（实测约 58 KB < 129 000 B），**阶梯费率演算包 `fare-calc.js`（约 4.9 KB）
  仅在点击「阶梯费率试算」时动态 `import`**；按键反馈 P95 实测 ≈ 0.1–5 ms（阈值 25 ms）；
  切车清理后堆增长实测 ≈ −0.1 MiB（阈值 12 MiB）。

## 启动

```bash
npm start          # = node server.js，零依赖，Node >= 18
```

服务默认监听 `PORT`（未设置时为 **3000**），并同时在 `8080 / 5173 / 8000` 提供同一服务，
便于不同验收入口探测；`localhost` 与 `127.0.0.1` 均可达。启动后打开：

- 柜台：<http://127.0.0.1:3000/>
- 健康检查：<http://127.0.0.1:3000/api/health>

## 自检与浏览器三连验

```bash
npm run budget         # 冷开脚本字节 < 129000 且演算包必须懒加载
npm test               # 39 项 Node API/领域自检（随机端口起服务，无需浏览器）
npm run verify:browser # 40 项真实 Chromium 浏览器验收（需 playwright + chromium）
```

`tests/browser-verify.cjs` 会自行 spawn `node server.js`（端口 `VERIFY_PORT`，默认 3199），
覆盖任务要求的三处工况并输出 `PASS/FAIL` 与 `/tmp/browser-verify-result.json`。
在已自备 Playwright/Chromium 的环境中，`npm i -D playwright@1.49.1 && npx playwright install chromium`
后即可运行；本开发容器内的离线 Chromium 与本地库前缀由脚本自动探测。

最近一次完整结果：**Node 自检 39/39、浏览器验收 40/40、预算检查 BUDGET OK**，
浏览器控制台与页面错误均为 0。

## 目录结构

```
server.js                  服务入口（多端口监听、信号关闭）
lib/
  catalog.js               四类车型 × 4 条走廊的确定性车次/席别/票价/余票种子
  fee.js                   阶梯退改费率引擎（服务端权威，分/基点整数运算）
  store.js                 运行态：闸门、锁库、请求日志、旅客单、append-only 凭证台账与办证裁决
  create-app.js             路由 + JSON API + 延迟倒挂模型 + 静态文件/防穿越
public/
  index.html               柜台壳体（快捷键条、车次表、核台、倒挂对照台、指标栏）
  assets/styles.css        全部样式（无外部资源）
  assets/shell.js          冷开唯一直载脚本：代次守卫加载器、键盘反馈、渲染、核台、对照实验、验收钩子
  assets/fare-calc.js      懒加载阶梯费率演算包（ES module，与 lib/fee.js 同表）
scripts/
  check-budget.mjs         129000 B 冷开预算与懒加载约束校验
  selftest.mjs             API/领域端到端自检
tests/
  browser-verify.cjs       Playwright 三连验（A 预算/P95/堆；B 倒挂对照；C 核台四工况+封存）
```

## HTTP API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 服务健康与延迟工况 |
| GET | `/api/config` | 车型快捷键/时延、防抖策略、验收阈值 |
| GET | `/api/trains?type=G\|D\|Z\|K\|ALL&delay=ms&intent=&seq=&round=&race=` | 车次表；默认 inversion 时延 G620/D460/Z300/K150ms，`delay` 可显式构造倒挂 |
| GET | `/api/neighbors?trainId=K101` | 同走廊邻车（全车型） |
| GET | `/api/desk/state` | 闸门、库存、旅客单、凭证台账（含哈希） |
| POST | `/api/desk/trial` | 服务端权威阶梯试算（不改状态） |
| POST | `/api/desk/issue` | 核台办证：`{mode:'change'|'refund', trainId, seatCode, idempotencyKey}` |
| POST | `/api/admin/gate` | `{forcedClosed:true|false}` 模拟关闸/开闸 |
| POST | `/api/admin/inventory` | `{trainId, seatCode, remaining}` 模拟锁库余票归零/恢复 |
| POST | `/api/admin/latency` | `{profile:'inversion'|'normal'|'off'}` |
| POST | `/api/admin/reset` | 恢复全部种子工况 |
| GET | `/api/debug/requests` | 请求环形日志（started/finished/finishOrder，倒挂证据） |

办证错误码（HTTP 409，前端按 code 精准响应）：

- `GATE_CLOSED`：开车前截止闸门关闭（人工强制关闸或已过 `cutoffMin=30` 分钟）；
- `NO_INVENTORY`：改签目标席别锁库余票为 0；
- `NOT_ACTIVE_TICKET`：退票对象不是旅客当前有效凭证；
- 另有 `UNKNOWN_TRAIN / UNKNOWN_SEAT / BAD_MODE` 等 4xx。

拒办路径**不产生任何凭证或库存变动**；成功改签会占用一张目标席别锁库余票、
把当前有效凭证置为 `sealed`（记录封存时间与原因），并签发版本 +1 的新凭证。
凭证记录含不可变字段的 sha256 哈希；服务端没有任何修改/删除凭证的路由。

## 前端防护策略（响应速度 vs 请求数的权衡）

1. **同步反馈段**：`keydown` 监听内同一调用栈更新按键 `data-active/aria-pressed`、
   分类标签与回声文案——P95 预算只度量这一段（实测 < 5 ms），不等网络。
2. **90ms 短时防抖合并**：极快连敲（如 40ms 内 G→D→Z→K）只发出末次 K 一个请求，
   显著降低请求数；防抖窗远小于人工连敲间隔，不牺牲正常切车速度。
3. **立即中止旧连接**：每次实际发出新代次请求时 `AbortController.abort()` 上一条在途请求，
   浏览器不再处理旧响应，服务端日志仍保留完成序作为倒挂证据。
4. **响应代次校验（兜底）**：每个请求携带单调 `generation`，响应到达时若不是最新代次
   （或信号已中止），计入 `staleDrops` 并丢弃，渲染出口只可能写入最新意图。
   对照实验 B 证明：即便完全不 abort（纯代次模式），3 轮慢 G 旧果也全部被丢弃。

## 浏览器内验收钩子

页面加载后暴露：

- `window.__TICKET_DESK__`：`snapshot()` 全量状态/指标、`metrics`（冷开字节、键 P95、
  末意图稳态、堆增长、请求/中止/丢弃计数）、`actions`（`pressCategory / selectTrain /
  applyGate / setInventory / runFareTrial / submitIssue / resetAll /
  runNaiveRace / runGuardedRace / runKeyMash`）、`getLedger()`、`getRequests()`；
- `window.__RACE_LAB__`：`naive`（`overturns/finalType/writes`）、`guarded`、`keyMash`；
- `window.__COLD_SCRIPT_BYTES__`、`window.__APP_METRICS__`、`document.body[data-ready="true"]`。

关键 DOM 锚点均带 `data-testid`：`cat-key-G..K`、`train-row`、`seat-chip`、
`btn-fare-trial`、`fare-result`、`btn-issue`、`desk-result`（`data-status` + `.dr-code`）、
`gate-toggle`/`gate-state`、`inventory-zero`/`inventory-restore`、
`credential-ledger` 中 `credential-sealed`/`credential-item`（`data-hash`）、
`race-vulnerable-run`、`race-naive-report`（`data-overturns/data-final-type`）、
`race-guarded-run`、`race-guarded-report`（`data-stale-writes/data-final-type`）、
`race-key-mash`、各 `metric-*`。

## 手工复现路径

1. `npm start` 后打开页面，连敲 `g d z k`（或 `1 2 3 4`）：按键即时高亮，
   终表稳定停在普快 K，指标栏「旧果丢弃/中止」与「末意图→稳态耗时」实时更新。
2. 滚到「延迟倒挂连击工况」，点 **运行无防护复现 ×3**：左侧对照面可见 3 行红色
   `⚠倒覆`，报告显示「发生 3 次旧果倒覆；终表冲回高铁 G」——主表不受影响。
3. 点 **运行防护连击 ×3**（自动跑「中止+代次」与「纯代次」两组）：报告
   `stale=0 / final=K`；再点 **真实快捷键 G→D→Z→K 连击** 校验主表。
4. 核台选 K101 硬座 → 点「阶梯费率试算」（此时才出现 `fare-calc.js` 网络请求）→
   「提交核台」得 `CRD-059-V2`，V1 进入封存台账。
5. 打开「截止闸门」开关后提交 → `GATE_CLOSED`；点「模拟余票归零」后提交 → `NO_INVENTORY`；
   两种拒办后台账哈希均不变。恢复后点邻车 D311 → 提交 → V3 正常出证、V2 封存。
