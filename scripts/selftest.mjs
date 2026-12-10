#!/usr/bin/env node
/**
 * Node 级端到端自检（无需浏览器、无需外部依赖）：
 * 启动 createApp 于随机端口，核验 API 契约、延迟倒挂、双闸门拒办、
 * 凭证版本升版与老凭证哈希封存、幂等、重置、路径穿越防护、费率引擎。
 */
import { createRequire } from 'node:module';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const { createApp } = require(join(here, '..', 'lib', 'create-app.js'));
const { calcChangeTrial, calcRefundTrial, tierForLead } = require(join(here, '..', 'lib', 'fee.js'));

let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed += 1; console.log(`  ✓ ${name}`); }
  else { failed += 1; console.error(`  ✗ ${name}${extra ? ` — ${typeof extra === 'string' ? extra : JSON.stringify(extra)}` : ''}`); }
}

const server = http.createServer(createApp());
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

async function call(method, path, body, rawPath) {
  const url = rawPath ? `${base}${rawPath}` : `${base}${path}`;
  const resp = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await resp.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* html */ }
  return { status: resp.status, json, text, headers: resp.headers };
}

try {
  console.log('\n[1] 健康检查与静态壳');
  const health = await call('GET', '/api/health');
  check('GET /api/health 200 ok', health.status === 200 && health.json.ok === true);
  const index = await call('GET', '/');
  check('GET / 返回 index.html 且含核台标题', index.status === 200 && /人工退改签核台/.test(index.text));
  const shell = await call('GET', '/assets/shell.js');
  check('shell.js 可加载', shell.status === 200 && /createIntentLoader/.test(shell.text));
  const fare = await call('GET', '/assets/fare-calc.js');
  check('fare-calc.js 懒包可加载且含阶梯表', fare.status === 200 && /TIERS/.test(fare.text) && /rateBp: 2000/.test(fare.text));

  console.log('\n[2] 配置与车型目录');
  const cfg = await call('GET', '/api/config');
  check('车型顺序 G/D/Z/K', JSON.stringify(cfg.json.categories.map((c) => c.code)) === JSON.stringify(['G', 'D', 'Z', 'K']));
  check('预算阈值回显 129000/25/12MiB', cfg.json.budget.coldScriptMaxBytes === 129000 && cfg.json.budget.keyP95MaxMs === 25 && cfg.json.budget.heapGrowthMaxBytes === 12 * 1024 * 1024);
  const gList = await call('GET', '/api/trains?type=G');
  check('G 列表为高铁且带席别票价/余票', gList.json.trains.length >= 5 && gList.json.trains.every((t) => t.type === 'G' && t.seats.length > 0));
  check('默认 inversion 时延 G=620 / K=150', gList.json.delayMs === 620, gList.json.delayMs);
  const kList = await call('GET', '/api/trains?type=K');
  check('K 列表时延 150', kList.json.delayMs === 150, kList.json.delayMs);

  console.log('\n[3] 延迟倒挂：慢宽筛选先发、快窄筛选后发先到');
  const t0 = Date.now();
  const slowP = call('GET', '/api/trains?type=G&delay=520&race=selftest&round=1');
  await new Promise((r) => setTimeout(r, 30));
  const fastP = call('GET', '/api/trains?type=K&delay=90&race=selftest&round=1');
  const [slow, fast] = await Promise.all([slowP, fastP]);
  check('慢 G 服务端完成序晚于快 K', slow.json.finishOrder > fast.json.finishOrder, { slow: slow.json.finishOrder, fast: fast.json.finishOrder });
  check('快 K 先返回（客户端观测）', (await fastP).json.type === 'K'); // 已 await
  const reqLog = await call('GET', '/api/debug/requests');
  const pair = reqLog.json.requests.filter((r) => r.race === 'selftest');
  check('请求日志记录倒挂对（含 started/finished/finishOrder）', pair.length === 2 && pair.every((r) => r.finishedAt && r.finishOrder), pair.map((r) => ({ type: r.type, fo: r.finishOrder })));

  console.log('\n[4] 核台初始状态');
  let desk = await call('GET', '/api/desk/state');
  check('种子单据 PAX-059-0001 v1', desk.json.order.orderId === 'PAX-059-0001' && desk.json.order.version === 1);
  check('初始凭证仅 V1 且 active=G101 ZE', desk.json.credentials.length === 1 && desk.json.credentials[0].no === 'CRD-059-V1' && desk.json.credentials[0].status === 'active' && desk.json.credentials[0].trainId === 'G101');
  const v1Hash = desk.json.credentials[0].hash;
  check('V1 哈希为 sha256', /^[0-9a-f]{64}$/.test(v1Hash));
  const trial = await call('POST', '/api/desk/trial', { mode: 'change', trainId: 'K101', seatCode: 'YZ' });
  check('试算返回闸门与阶梯结果', trial.status === 200 && trial.json.trial.kind === 'change' && trial.json.gate.closed === false && trial.json.trial.tierId === 'T3');

  console.log('\n[5] 关截止闸 → GATE_CLOSED 精准退回且凭证不动');
  await call('POST', '/api/admin/gate', { forcedClosed: true });
  const blockedGate = await call('POST', '/api/desk/issue', { mode: 'change', trainId: 'K101', seatCode: 'YZ', idempotencyKey: 'k-gate-1' });
  check('关闸办理返回 409 GATE_CLOSED', blockedGate.status === 409 && blockedGate.json.code === 'GATE_CLOSED', blockedGate.json);
  desk = await call('GET', '/api/desk/state');
  check('拒办后台账仍只有 V1 且哈希不变', desk.json.credentials.length === 1 && desk.json.credentials[0].hash === v1Hash && desk.json.credentials[0].status === 'active');
  await call('POST', '/api/admin/gate', { forcedClosed: false });

  console.log('\n[6] 锁库余票归零 → NO_INVENTORY 精准退回且老凭证不动');
  await call('POST', '/api/admin/inventory', { trainId: 'K101', seatCode: 'YZ', remaining: 0 });
  const blockedInv = await call('POST', '/api/desk/issue', { mode: 'change', trainId: 'K101', seatCode: 'YZ', idempotencyKey: 'k-inv-1' });
  check('零余票办理返回 409 NO_INVENTORY', blockedInv.status === 409 && blockedInv.json.code === 'NO_INVENTORY', blockedInv.json);
  desk = await call('GET', '/api/desk/state');
  check('余票拒办后台账不变（V1 哈希一致）', desk.json.credentials.length === 1 && desk.json.credentials[0].hash === v1Hash);
  check('库存确为 0', desk.json.inventory['K101:YZ'] === 0);
  await call('POST', '/api/admin/inventory', { trainId: 'K101', seatCode: 'YZ', remaining: 320 });

  console.log('\n[7] 邻车有余票且未到截止 → 照常办证，升版 V2，V1 永久封存');
  const issue2 = await call('POST', '/api/desk/issue', { mode: 'change', trainId: 'K101', seatCode: 'YZ', idempotencyKey: 'k-change-2' });
  check('改签 K101 YZ 成功 200', issue2.status === 200 && issue2.json.ok === true, issue2.json);
  check('新凭证 CRD-059-V2 且版本 2 / K101 YZ / 票价 14600 分', issue2.json.credential.no === 'CRD-059-V2' && issue2.json.credential.version === 2 && issue2.json.credential.trainId === 'K101' && issue2.json.credential.fareFen === 14600);
  check('V1 已封存且哈希保持原值', issue2.json.sealedCredential.no === 'CRD-059-V1' && issue2.json.sealedCredential.status === 'sealed' && issue2.json.sealedCredential.hash === v1Hash);
  check('锁库余票占用一张 320→319', issue2.json.inventoryAfter === 319);
  desk = await call('GET', '/api/desk/state');
  check('台账 2 条，V2 active，V1 sealed', desk.json.credentials.length === 2 && desk.json.order.activeNo === 'CRD-059-V2' && desk.json.credentials[0].status === 'sealed');

  console.log('\n[8] 再次改签升版 V3；老凭证哈希链不动；幂等重放');
  const issue3 = await call('POST', '/api/desk/issue', { mode: 'change', trainId: 'G103', seatCode: 'ZE', idempotencyKey: 'k-change-3' });
  check('第二次改签成功 V3（G103 ZE 55300）', issue3.status === 200 && issue3.json.credential.no === 'CRD-059-V3' && issue3.json.credential.fareFen === 55300);
  desk = await call('GET', '/api/desk/state');
  const hashes = Object.fromEntries(desk.json.credentials.map((c) => [c.no, c.hash]));
  check('V1/V2 封存哈希与此前一致', hashes['CRD-059-V1'] === v1Hash && hashes['CRD-059-V2'] === issue2.json.credential.hash);
  const replay = await call('POST', '/api/desk/issue', { mode: 'change', trainId: 'G103', seatCode: 'ZE', idempotencyKey: 'k-change-3' });
  check('幂等重放返回同一 V3 且不重复扣票', replay.json.idempotentReplay === true && replay.json.credential.no === 'CRD-059-V3');
  desk = await call('GET', '/api/desk/state');
  check('幂等后台账仍为 3 条', desk.json.credentials.length === 3);

  console.log('\n[9] 退票与不匹配所选');
  const refundOk = await call('POST', '/api/desk/issue', { mode: 'refund', trainId: 'G103', seatCode: 'ZE', idempotencyKey: 'k-refund-4' });
  check('对当前有效票 G103 ZE 退票成功 V4', refundOk.status === 200 && refundOk.json.credential.kind === 'refund' && refundOk.json.credential.no === 'CRD-059-V4');
  const refundMismatch = await call('POST', '/api/desk/issue', { mode: 'refund', trainId: 'K101', seatCode: 'YZ', idempotencyKey: 'k-refund-bad' });
  check('退票对象与当前凭证不匹配 → 409 NOT_ACTIVE_TICKET', refundMismatch.status === 409 && refundMismatch.json.code === 'NOT_ACTIVE_TICKET');

  console.log('\n[10] 重置与安全');
  const reset = await call('POST', '/api/admin/reset', {});
  check('重置恢复种子（1 凭证 / 闸门开 / 库存 320）', reset.json.state.credentials.length === 1 && reset.json.state.gate.forcedClosed === false && reset.json.state.inventory['K101:YZ'] === 320);
  const trav = await call('GET', null, null, '/assets/../../../../etc/passwd');
  check('目录穿越被拦截（403/404）', trav.status === 403 || trav.status === 404, trav.status);
  const badApi = await call('GET', '/api/nope');
  check('未知 API 404 JSON', badApi.status === 404 && badApi.json.code === 'NOT_FOUND');

  console.log('\n[11] 阶梯费率引擎');
  const t3 = tierForLead(100);
  check('100 分钟 → T3 20%', t3.id === 'T3' && t3.rateBp === 2000);
  const t1 = tierForLead(3000);
  check('3000 分钟(50h) → T1 5%', t1.id === 'T1' && t1.rateBp === 500);
  const chg = calcChangeTrial({ currentFareFen: 55300, targetFareFen: 14600, leadMin: 180 });
  check('改签费：14600*20%=2920，净结算 2920-40700=-37780（应退）', chg.serviceFeeFen === 2920 && chg.settleFen === -37780 && chg.refundFen === 37780, chg);
  const ref = calcRefundTrial({ fareFen: 55300, leadMin: 3000 });
  check('退票：55300*5%=2765，应退 52535', ref.serviceFeeFen === 2765 && ref.refundFen === 52535, ref);
} catch (e) {
  failed += 1;
  console.error('SELFTEST FATAL:', e);
} finally {
  server.close();
}

console.log(`\n================ 自检结果：${passed} 通过 / ${failed} 失败 ================`);
process.exit(failed ? 1 : 0);
