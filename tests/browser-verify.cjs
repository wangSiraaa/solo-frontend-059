/*
 * 浏览器端三连验（Playwright + 本机 Chromium）：
 *  A. 冷开预算 / 懒加载 / 按键 P95 / 真实键连击终态 / 切车堆增长
 *  B. 无防护慢查询三次倒覆（对照面） vs 防护连击零旧果回写
 *  C. 核台：车次变更升版、旧试算视图卡住、关截止闸、无余票、邻车办证、老凭证封存
 *
 * 运行：NODE_PATH=/tmp/pwcheck/node_modules LD_LIBRARY_PATH=/tmp/chrome-root/usr/lib/aarch64-linux-gnu \
 *       node tests/browser-verify.cjs
 * （脚本会自行 spawn `node server.js`，端口 VERIFY_PORT 默认 3199）
 */
'use strict';
const { spawn } = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const ROOT = path.join(__dirname, '..');
const PORT = process.env.VERIFY_PORT || '3199';
const BASE = `http://127.0.0.1:${PORT}`;
const LIB_PATH = '/tmp/chrome-root/usr/lib/aarch64-linux-gnu:/tmp/chrome-root/lib/aarch64-linux-gnu';
if (fs.existsSync('/tmp/chrome-root/usr/lib/aarch64-linux-gnu')) {
  process.env.LD_LIBRARY_PATH = `${LIB_PATH}:${process.env.LD_LIBRARY_PATH || ''}`;
}

let chromium;
try { ({ chromium } = require('playwright')); }
catch (_) { ({ chromium } = require('/tmp/pwcheck/node_modules/playwright')); }

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond, detail: detail === undefined ? null : detail });
  console.log(`${cond ? '  PASS' : '  FAIL'}  ${name}${detail !== undefined ? `  :: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 12000, interval = 120) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < timeout) {
    try { last = await fn(); if (last) return last; } catch (_) { /* 轮询 */ }
    await sleep(interval);
  }
  throw new Error(`waitFor 超时: ${fn.toString().slice(0, 120)}; last=${JSON.stringify(last)}`);
}

function findChrome() {
  if (process.env.CHROME_BIN && fs.existsSync(process.env.CHROME_BIN)) return process.env.CHROME_BIN;
  const base = path.join(os.homedir(), '.cache', 'ms-playwright');
  if (fs.existsSync(base)) {
    const dir = fs.readdirSync(base).filter((d) => /^chromium-\d+$/.test(d)).sort().pop();
    if (dir) {
      const exe = path.join(base, dir, 'chrome-linux', 'chrome');
      if (fs.existsSync(exe)) return exe;
    }
  }
  return 'chromium';
}

async function waitHealth() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return true;
    } catch (_) { /* 等待 */ }
    await sleep(500);
  }
  throw new Error('server health timeout');
}

async function api(pathName, opts) {
  const r = await fetch(`${BASE}${pathName}`, opts);
  return { status: r.status, json: await r.json().catch(() => null) };
}

async function main() {
  const server = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  server.stdout.on('data', (d) => { serverLog += d; });
  server.stderr.on('data', (d) => { serverLog += d; });
  const stopServer = () => { try { server.kill('SIGTERM'); } catch (_) { /* noop */ } };

  const browser = await chromium.launch({
    executablePath: findChrome(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--js-flags=--expose-gc', '--enable-precise-memory-info'],
  });
  const consoleErrors = [];
  const pageErrors = [];
  const context = await browser.newContext({ viewport: { width: 1440, height: 950 } });
  const page = await context.newPage();
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => pageErrors.push(e.message));

  try {
    await waitHealth();
    console.log('\n===== A. 冷开预算 / 懒加载 / 按键 P95 =====');
    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await waitFor(() => page.$('[data-testid="train-row"]'), 15000);
    await waitFor(() => page.evaluate(() => document.body.dataset.ready === 'true'), 5000);
    await sleep(500);

    const cold = await page.evaluate(() => {
      const es = performance.getEntriesByType('resource').filter((e) => e.initiatorType === 'script');
      return {
        entries: es.map((e) => ({ name: e.name.split('/').pop(), bytes: e.encodedBodySize || e.decodedBodySize || e.transferSize || 0 })),
        global: window.__COLD_SCRIPT_BYTES__,
        fareLoaded: window.__TICKET_DESK__.metrics.fareChunkLoaded,
      };
    });
    const coldTotal = cold.entries.reduce((s, e) => s + e.bytes, 0);
    console.log('  冷开脚本资源:', JSON.stringify(cold.entries), '合计', coldTotal);
    check('冷开脚本合计 < 129000 B', coldTotal < 129000, `${coldTotal} B`);
    check('冷开仅 shell.js，fare-calc 未加载', cold.entries.every((e) => e.name === 'shell.js') && cold.fareLoaded === false);
    check('全局读数 __COLD_SCRIPT_BYTES__ 存在且 < 129000', typeof cold.global === 'number' && cold.global < 129000, cold.global);

    // 独立 P95 探针：合成 keydown 并在 dispatch 同步段计时
    const probe = await page.evaluate(() => new Promise((resolve) => {
      const samples = []; const cats = ['g', 'd', 'z', 'k']; let i = 0;
      const p95 = (s) => { const a = [...s].sort((x, y) => x - y); return a[Math.min(a.length - 1, Math.ceil(a.length * 0.95) - 1)]; };
      const step = () => {
        if (i >= 40) return resolve({ p95: p95(samples), max: Math.max(...samples), n: samples.length });
        const t0 = performance.now();
        document.dispatchEvent(new KeyboardEvent('keydown', { key: cats[i % 4], bubbles: true, cancelable: true }));
        samples.push(performance.now() - t0); i += 1;
        setTimeout(step, 12);
      };
      step();
    }));
    await sleep(1200); // 等探针末次 K 的防抖+加载落定
    const appP95 = await page.evaluate(() => window.__TICKET_DESK__.metrics.keyP95Ms);
    console.log('  按键反馈探针 P95 =', probe.p95.toFixed(3), 'ms max =', probe.max.toFixed(3), '; 应用内 P95 =', appP95);
    check('合成键同步反馈 P95 <= 25ms', probe.p95 <= 25, `${probe.p95.toFixed(3)} ms`);
    check('应用记录按键 P95 <= 25ms', appP95 != null && appP95 <= 25, `${appP95} ms`);

    console.log('\n===== B. 延迟倒挂三连：无防护倒覆 vs 防护零回写 =====');
    await page.click('[data-testid="race-vulnerable-run"]');
    await waitFor(() => page.$('#race-naive-report[data-status="done-bad"]'), 20000);
    const naive = await page.evaluate(() => window.__RACE_LAB__.naive);
    const naiveRows = await page.$$eval('[data-testid="race-naive-table"] tr.overturn-row', (els) => els.length);
    const naiveReport = await page.$eval('#race-naive-report', (el) => ({ status: el.dataset.status, overturns: el.dataset.overturns, final: el.dataset.finalType, text: el.textContent }));
    console.log('  无防护结果:', JSON.stringify({ overturns: naive.overturns, finalType: naive.finalType, domOverturnRows: naiveRows }));
    check('无防护慢查询 3 轮恰好 3 次倒覆', naive.overturns === 3 && naiveReport.overturns === '3' && naiveRows === 3, { overturns: naive.overturns, dom: naiveRows });
    check('无防护终表被冲回老高铁 G', naive.finalType === 'G' && naiveReport.final === 'G');

    const guardedAbort = await page.evaluate(() => window.__TICKET_DESK__.actions.runGuardedRace(3, { seqOnly: false }));
    check('防护(中止+代次) 3 轮渲染出口零旧果回写且终态 K', guardedAbort.staleWritebacks === 0 && guardedAbort.finalType === 'K', { stale: guardedAbort.staleWritebacks, final: guardedAbort.finalType, stats: guardedAbort.stats });
    check('防护轮次中慢 G 均被中止、快 K 均应用', guardedAbort.outcomes.every((o) => o.slowG === 'aborted' && o.fastK === 'applied'), guardedAbort.outcomes);
    const guardedSeq = await page.evaluate(() => window.__TICKET_DESK__.actions.runGuardedRace(3, { seqOnly: true }));
    check('纯代次守卫(不中止) 同样零回写，3 个旧果被代次丢弃', guardedSeq.staleWritebacks === 0 && guardedSeq.finalType === 'K' && guardedSeq.stats.staleDrops === 3, guardedSeq.stats);

    await page.click('[data-testid="race-guarded-run"]');
    await waitFor(() => page.$('#race-guarded-report[data-status="done-good"]'), 20000);
    const gReport = await page.$eval('#race-guarded-report', (el) => ({ status: el.dataset.status, stale: el.dataset.staleWrites, final: el.dataset.finalType, text: el.textContent }));
    check('防护按钮双策略 combo 报告 done-good / stale=0 / final=K', gReport.status === 'done-good' && gReport.stale === '0' && gReport.final === 'K', gReport.text.slice(0, 160));

    console.log('\n===== C. 真实快捷键连击（可信输入）与末意图稳态 =====');
    await page.evaluate(() => window.__TICKET_DESK__.actions.resetAll());
    await waitFor(() => page.$('[data-testid="train-row"][data-train-id="K101"]'), 10000);
    const mashKeys = ['g', 'd', 'z', 'k'];
    for (const k of mashKeys) { await page.keyboard.press(k); await sleep(130); }
    const mashFinal = await waitFor(() => page.evaluate(() => {
      const ids = [...document.querySelectorAll('[data-testid="train-row"]')].map((r) => r.dataset.trainId);
      const active = document.querySelector('.cat-key[data-active="true"]');
      const snap = window.__TICKET_DESK__.snapshot();
      return ids.length >= 4 && ids.every((id) => id[0] === 'K') && active && active.dataset.cat === 'K' ? { ids, selected: snap.selectedTrainId, steady: snap.metrics.lastIntentSteadyMs, p95: snap.metrics.keyP95Ms } : null;
    }), 10000);
    console.log('  真实键连击终态:', JSON.stringify(mashFinal));
    check('真实 G→D→Z→K 连击后表内全部为 K 且高亮 K101', mashFinal.ids.every((id) => id[0] === 'K') && mashFinal.selected === 'K101', mashFinal);
    check('末意图→稳态耗时已记录且 < 1500ms', typeof mashFinal.steady === 'number' && mashFinal.steady > 0 && mashFinal.steady < 1500, `${mashFinal.steady} ms`);

    console.log('\n===== D. 切车清理后堆增长 =====');
    const gcType = await page.evaluate(() => typeof window.gc);
    await page.evaluate(() => { if (typeof window.gc === 'function') window.gc(); });
    await sleep(300);
    const heapBase = await page.evaluate(() => performance.memory ? performance.memory.usedJSHeapSize : null);
    const nodeBase = await page.evaluate(() => document.getElementsByTagName('*').length);
    const cycleCats = ['G', 'D', 'Z', 'K', 'G', 'D', 'Z', 'K'];
    for (const c of cycleCats) { await page.keyboard.press(c.toLowerCase()); await sleep(260); }
    await sleep(1600);
    await page.evaluate(() => { if (typeof window.gc === 'function') window.gc(); });
    await sleep(500);
    const heapAfter = await page.evaluate(() => performance.memory ? performance.memory.usedJSHeapSize : null);
    const nodeAfter = await page.evaluate(() => document.getElementsByTagName('*').length);
    const heapGrowth = heapBase != null && heapAfter != null ? heapAfter - heapBase : null;
    console.log(`  gc=${gcType} heap ${heapBase} -> ${heapAfter} growth=${heapGrowth} (${heapGrowth != null ? (heapGrowth / 1048576).toFixed(2) + ' MiB' : 'n/a'}); DOM nodes ${nodeBase} -> ${nodeAfter}`);
    check('切车 8 轮清理后堆增长 <= 12 MiB', heapGrowth != null && heapGrowth <= 12 * 1024 * 1024, `${(heapGrowth / 1048576).toFixed(2)} MiB`);
    check('DOM 节点数无失控增长（< 4000）', nodeAfter < 4000, nodeAfter);

    // ---------- 第二页面：核台四工况 + 旧视图卡住 ----------
    console.log('\n===== E. 退改核台：试算懒加载/旧视图卡住/变更/关闸/无票/邻车/封存 =====');
    const page2 = await context.newPage();
    const p2Errors = [];
    page2.on('pageerror', (e) => p2Errors.push(e.message));
    await page2.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await waitFor(() => page2.$('[data-testid="train-row"][data-train-id="G101"]'), 15000);
    await waitFor(() => page2.evaluate(() => document.body.dataset.ready === 'true'), 5000);

    // E0 冷开页面同样不含演算包
    const e0 = await page2.evaluate(() => window.__TICKET_DESK__.metrics.fareChunkLoaded);
    check('核台页冷开未加载演算包', e0 === false);

    // E1 旧试算视图卡住：人为拖慢 fare-calc chunk，加载中切换意图
    await page2.click('[data-testid="seat-chip"][data-train-id="G101"][data-seat-code="ZE"]');
    await page2.route('**/assets/fare-calc.js*', async (route) => { await sleep(650); await route.continue(); });
    await page2.click('[data-testid="btn-fare-trial"]');
    await waitFor(() => page2.$eval('#fare-result', (el) => el.textContent.includes('加载中')), 5000);
    await page2.keyboard.press('k'); // 立即切到 K 末次意图
    await waitFor(() => page2.$('[data-testid="train-row"][data-train-id="K101"]'), 10000);
    await page2.click('[data-testid="seat-chip"][data-train-id="K101"][data-seat-code="YZ"]');
    const staleMsg = await waitFor(() => page2.$eval('#fare-result', (el) => el.textContent.includes('意图已变更') ? el.textContent : null), 8000);
    check('演算包加载期间切换意图，旧试算不回写（显示意图已变更）', !!staleMsg && !/柜台应|净结算/.test(staleMsg), staleMsg.slice(0, 80));
    await page2.unroute('**/assets/fare-calc.js*');

    // E2 重新试算锁定 K101 YZ，并与服务端权威试算比对
    await page2.click('[data-testid="btn-fare-trial"]');
    await waitFor(() => page2.$eval('#fare-result', (el) => el.textContent.includes('阶梯服务费') ? true : false), 8000);
    const trialClient = await page2.evaluate(() => JSON.parse(document.getElementById('fare-result').dataset.trial));
    const chunkMeta = await page2.evaluate(() => ({ loaded: window.__TICKET_DESK__.metrics.fareChunkLoaded, bytes: window.__TICKET_DESK__.metrics.fareChunkBytes, ver: window.__TICKET_DESK__.metrics.fareChunkVersion }));
    const serverTrial = await api('/api/desk/trial', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: 'change', trainId: 'K101', seatCode: 'YZ' }) });
    check('懒包已加载且记录字节/版本', chunkMeta.loaded === true && chunkMeta.bytes > 0 && chunkMeta.ver === '1.0.0', chunkMeta);
    check('前端阶梯试算与服务端一致（服务费/档位）', trialClient.result.serviceFeeFen === serverTrial.json.trial.serviceFeeFen && trialClient.result.tierId === serverTrial.json.trial.tierId, { client: trialClient.result.serviceFeeFen, server: serverTrial.json.trial.serviceFeeFen, tier: trialClient.result.tierId });
    const fareCard = await page2.$eval('[data-testid="metric-fare-chunk"]', (el) => el.textContent);
    check('指标卡显示演算包已加载', /已加载/.test(fareCard), fareCard);

    // E3 车次变更：V1 -> V2，老凭证封存哈希不变
    const ledgerBefore = await page2.evaluate(() => window.__TICKET_DESK__.getLedger().map((c) => ({ no: c.no, hash: c.hash, status: c.status })));
    const h1 = ledgerBefore[0].hash;
    check('初始台账仅 V1', ledgerBefore.length === 1 && ledgerBefore[0].no === 'CRD-059-V1' && ledgerBefore[0].status === 'active');
    await page2.click('[data-testid="btn-issue"]');
    await waitFor(() => page2.$('#desk-result[data-status="success"]'), 10000);
    const issueText2 = await page2.$eval('#desk-result', (el) => el.textContent);
    check('K101 改签办证成功并出新凭证 V2', /CRD-059-V2/.test(issueText2) && /K101/.test(issueText2), issueText2.slice(0, 160));
    await waitFor(() => page2.$('[data-testid="credential-sealed"][data-cred-no="CRD-059-V1"]'), 5000);
    const ledgerAfter2 = await page2.evaluate(() => window.__TICKET_DESK__.getLedger().map((c) => ({ no: c.no, hash: c.hash, status: c.status, train: c.trainId })));
    check('V1 永久封存且哈希未变；V2 active 指向 K101', ledgerAfter2.length === 2 && ledgerAfter2[0].no === 'CRD-059-V1' && ledgerAfter2[0].status === 'sealed' && ledgerAfter2[0].hash === h1 && ledgerAfter2[1].no === 'CRD-059-V2' && ledgerAfter2[1].status === 'active' && ledgerAfter2[1].train === 'K101', ledgerAfter2);
    const sealedDomHash = await page2.$eval('[data-testid="credential-sealed"][data-cred-no="CRD-059-V1"]', (el) => el.dataset.hash);
    check('封存 DOM 上哈希与台账一致', sealedDomHash === h1);

    // E4 关截止闸 -> GATE_CLOSED，台账不动
    await page2.click('[data-testid="gate-toggle"]');
    await waitFor(() => page2.$('#gate-toggle[aria-checked="true"]'), 5000);
    const gateLabel = await page2.$eval('#gate-state', (el) => el.textContent);
    check('闸开关切到关闭态', /关闭/.test(gateLabel), gateLabel);
    const hashesAtGate = await page2.evaluate(() => window.__TICKET_DESK__.getLedger().map((c) => `${c.no}:${c.hash}`).join('|'));
    await page2.click('[data-testid="btn-issue"]');
    await waitFor(() => page2.$('#desk-result[data-status="error"] .dr-code'), 8000);
    const gateCode = await page2.$eval('#desk-result .dr-code', (el) => el.textContent);
    const gateResultText = await page2.$eval('#desk-result', (el) => el.textContent);
    check('关截止闸提交精准退回 GATE_CLOSED', gateCode === 'GATE_CLOSED' && /截止闸门|退回/.test(gateResultText), gateCode);
    const ledgerAtGate = await page2.evaluate(() => window.__TICKET_DESK__.getLedger().map((c) => `${c.no}:${c.hash}`).join('|'));
    check('关闸拒办后老凭证台账（含哈希）完全不动', ledgerAtGate === hashesAtGate);
    await page2.click('[data-testid="gate-toggle"]');
    await waitFor(() => page2.$('#gate-toggle[aria-checked="false"]'), 5000);

    // E5 锁库余票归零 -> NO_INVENTORY，台账不动
    await page2.click('[data-testid="inventory-zero"]');
    await waitFor(async () => /：0 张/.test(await page2.$eval('#inv-remaining', (el) => el.textContent)), 5000);
    const hashesAtInv = await page2.evaluate(() => window.__TICKET_DESK__.getLedger().map((c) => `${c.no}:${c.hash}`).join('|'));
    await page2.click('[data-testid="btn-issue"]');
    await waitFor(() => page2.$('#desk-result[data-status="error"] .dr-code'), 8000);
    const invCode = await page2.$eval('#desk-result .dr-code', (el) => el.textContent);
    const invResultText = await page2.$eval('#desk-result', (el) => el.textContent);
    check('余票归零提交精准退回 NO_INVENTORY', invCode === 'NO_INVENTORY' && /余票归零/.test(invResultText), invCode);
    const ledgerAtInv = await page2.evaluate(() => window.__TICKET_DESK__.getLedger().map((c) => `${c.no}:${c.hash}`).join('|'));
    check('无票拒办后老凭证台账完全不动', ledgerAtInv === hashesAtInv);
    await page2.click('[data-testid="inventory-restore"]');
    await waitFor(async () => /：320 张/.test(await page2.$eval('#inv-remaining', (el) => el.textContent)), 5000);

    // E6 邻车 D311（同走廊、未到截止、有余票）照常办证 -> V3，V2 封存
    await waitFor(() => page2.$('[data-neighbor-id="D311"]'), 8000);
    await page2.click('[data-neighbor-id="D311"]');
    await waitFor(() => page2.$eval('#ds-no', (el) => el.textContent === 'D311'), 8000);
    await waitFor(() => page2.$('[data-testid="train-row"][data-train-id="D311"]'), 8000);
    await page2.click('[data-testid="seat-chip"][data-train-id="D311"][data-seat-code="ZE"]');
    const dsFare = await page2.$eval('#ds-fare', (el) => el.textContent);
    check('核台读取邻车 D311 二等座票价 ¥429.00', dsFare === '¥429.00', dsFare);
    await page2.click('[data-testid="btn-issue"]');
    await waitFor(() => page2.$('#desk-result[data-status="success"]'), 10000);
    const issueText3 = await page2.$eval('#desk-result', (el) => el.textContent);
    check('邻车 D311 有余票照常办证出 V3', /CRD-059-V3/.test(issueText3) && /D311/.test(issueText3), issueText3.slice(0, 160));
    const ledgerAfter3 = await page2.evaluate(() => window.__TICKET_DESK__.getLedger().map((c) => ({ no: c.no, hash: c.hash, status: c.status, train: c.trainId })));
    check('V2 随升版永久封存且哈希不变；V3 active=D311', ledgerAfter3.length === 3 && ledgerAfter3[1].no === 'CRD-059-V2' && ledgerAfter3[1].status === 'sealed' && ledgerAfter3[1].hash === ledgerAfter2[1].hash && ledgerAfter3[2].no === 'CRD-059-V3' && ledgerAfter3[2].status === 'active' && ledgerAfter3[2].train === 'D311', ledgerAfter3);
    check('最早 V1 封存哈希历经全部工况仍不变', ledgerAfter3[0].hash === h1);

    // E7 退票路径：对当前有效 V3(D311 ZE) 退票 -> V4，V3 封存
    await page2.click('[data-testid="mode-refund"]');
    await page2.click('[data-testid="btn-issue"]');
    await waitFor(() => page2.$('#desk-result[data-status="success"]'), 10000);
    const refundText = await page2.$eval('#desk-result', (el) => el.textContent);
    check('退票办结出退款凭证 V4 并封存 V3', /CRD-059-V4/.test(refundText), refundText.slice(0, 160));
    const ledgerFinal = await page2.evaluate(() => window.__TICKET_DESK__.getLedger().map((c) => ({ no: c.no, status: c.status, kind: c.kind, hash: c.hash })));
    check('台账 4 版：V1/V2/V3 封存，V4 退款凭证', ledgerFinal.length === 4 && ['V1', 'V2', 'V3'].every((v, i) => ledgerFinal[i].status === 'sealed') && ledgerFinal[3].no === 'CRD-059-V4' && ledgerFinal[3].kind === 'refund', ledgerFinal.map((c) => `${c.no}:${c.status}`));

    // E8 服务端权威台账与前端一致；凭证无任何改写接口
    const serverState = await api('/api/desk/state');
    const serverHashes = serverState.json.credentials.map((c) => `${c.no}:${c.hash}`).join('|');
    const clientHashes = ledgerFinal.map((c) => `${c.no}:${c.hash}`).join('|');
    check('前端台账哈希与服务端权威状态完全一致', serverHashes === clientHashes);
    const mutate = await api('/api/credentials/CRD-059-V1', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'active' }) });
    check('老凭证不存在可改写路由（404），永久封存由 append-only 保证', mutate.status === 404);
    check('核台页无未捕获页面错误', p2Errors.length === 0, p2Errors);

    check('主页无未捕获页面错误', pageErrors.length === 0, pageErrors);
    const meaningfulConsole = consoleErrors.filter((t) => !/favicon|Failed to load resource.*favicon/.test(t));
    check('主页无 console error', meaningfulConsole.length === 0, meaningfulConsole.slice(0, 5));

    await context.close();
    await browser.close();
  } catch (e) {
    console.error('\nBROWSER VERIFY FATAL:', e && e.stack || e);
    try { await page.screenshot({ path: '/tmp/browser-verify-fatal.png', fullPage: true }); } catch (_) { /* noop */ }
    results.push({ name: 'suite', ok: false, detail: String(e && e.message || e) });
  } finally {
    stopServer();
  }

  const failed = results.filter((r) => !r.ok);
  const summary = { total: results.length, passed: results.length - failed.length, failed: failed.length, results, serverLogTail: serverLog.slice(-800) };
  fs.writeFileSync('/tmp/browser-verify-result.json', JSON.stringify(summary, null, 2));
  console.log(`\n================ 浏览器三连验：${summary.passed} 通过 / ${summary.failed} 失败 ================`);
  if (failed.length) { console.log('失败项：', failed.map((f) => f.name)); process.exit(1); }
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(2); });
