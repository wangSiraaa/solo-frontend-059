/*
 * 阶梯费率演算包（懒加载 chunk）
 * 仅在柜员点击「阶梯费率试算」时由 shell.js 动态 import，冷开不下载、不解析。
 * 费率表与服务端 lib/fee.js 保持一致；tests/browser-verify.cjs 做端到端比对。
 */

export const CHUNK_ID = 'fare-calc';
export const CHUNK_VERSION = '1.0.0';

export const TIERS = [
  { id: 'T0', minLeadMin: 8 * 24 * 60, rateBp: 0, label: '开车前 8 天及以上', rule: '免收阶梯服务费' },
  { id: 'T1', minLeadMin: 48 * 60, rateBp: 500, label: '开车前 48 小时 — 8 天', rule: '费率 5%' },
  { id: 'T2', minLeadMin: 24 * 60, rateBp: 1000, label: '开车前 24 — 48 小时', rule: '费率 10%' },
  { id: 'T3', minLeadMin: 0, rateBp: 2000, label: '开车前 24 小时以内', rule: '费率 20%' },
];

export function tierForLead(leadMin) {
  const m = Number.isFinite(leadMin) ? Math.max(0, leadMin) : 0;
  return TIERS.find((t) => m >= t.minLeadMin) || TIERS[TIERS.length - 1];
}

export function feeFen(fareFen, leadMin) {
  const tier = tierForLead(leadMin);
  return { feeFen: Math.round((fareFen * tier.rateBp) / 10000), rateBp: tier.rateBp, tier };
}

/** 改签试算：阶梯服务费（按目标席别票价）+ 新旧票价差额 */
export function calcChangeTrial({ currentFareFen, targetFareFen, leadMin }) {
  const { feeFen: serviceFeeFen, rateBp, tier } = feeFen(targetFareFen, leadMin);
  const fareDiffFen = targetFareFen - currentFareFen;
  const settleFen = serviceFeeFen + fareDiffFen;
  return {
    kind: 'change',
    leadMin: Math.max(0, Math.round(leadMin)),
    tierId: tier.id,
    tierLabel: tier.label,
    tierRule: tier.rule,
    rateBp,
    currentFareFen,
    targetFareFen,
    serviceFeeFen,
    fareDiffFen,
    collectFen: Math.max(0, settleFen),
    refundFen: Math.max(0, -settleFen),
    settleFen,
  };
}

/** 退票试算 */
export function calcRefundTrial({ fareFen, leadMin }) {
  const { feeFen: serviceFeeFen, rateBp, tier } = feeFen(fareFen, leadMin);
  return {
    kind: 'refund',
    leadMin: Math.max(0, Math.round(leadMin)),
    tierId: tier.id,
    tierLabel: tier.label,
    tierRule: tier.rule,
    rateBp,
    fareFen,
    serviceFeeFen,
    refundFen: fareFen - serviceFeeFen,
  };
}

export function yuan(fen) {
  return ((Number(fen) || 0) / 100).toFixed(2);
}

export function yuanSafe(fen) {
  return ((Number(fen) || 0) / 100).toFixed(2);
}

function row(label, value, cls) {
  return `<tr><td>${label}</td><td class="${cls || ''}">${value}</td></tr>`;
}

function leadText(min) {
  const h = Math.floor(min / 60);
  const m = min % 60;
  if (h >= 24) return `${Math.floor(h / 24)} 天 ${h % 24} 小时`;
  return `${h} 小时 ${m} 分`;
}

/** 生成试算结果 HTML（内容全部来自本机数据与本包纯函数，无外部请求） */
export function renderTrialHTML(result, context) {
  const head = `<h4>阶梯费率试算结果${context && context.selectionKey ? ` <span class="muted" style="font-weight:400">（意图 ${context.selectionKey}）</span>` : ''}</h4>
    <span class="fare-tier">${result.tierLabel} · ${result.tierRule}</span>
    <table>`;
  if (result.kind === 'change') {
    const diffText = result.fareDiffFen >= 0
      ? `+¥${yuanSafe(result.fareDiffFen)}（升舱/高票价补差）`
      : `−¥${yuanSafe(-result.fareDiffFen)}（降档退差）`;
    const total = result.collectFen > 0
      ? `柜台应补收 <b>¥${yuanSafe(result.collectFen)}</b>`
      : `柜台应退还 <b>¥${yuanSafe(result.refundFen)}</b>`;
    return head +
      row('选定目标', `${context.trainNo} ${context.seatName} · 票价 ¥${yuanSafe(result.targetFareFen)}`) +
      row('距发车', leadText(result.leadMin)) +
      row('适用阶梯费率', `${(result.rateBp / 100).toFixed(0)}%（${result.tierLabel}）`) +
      row('阶梯服务费', `¥${yuanSafe(result.serviceFeeFen)}`) +
      row('现持凭证', `${context.currentNo} · 票价 ¥${yuanSafe(result.currentFareFen)}`) +
      row('新旧票价差额', diffText) +
      `<tr class="fare-total"><td>净结算</td><td>${total}</td></tr>` +
      `</table><p class="muted" style="margin:7px 0 0;font-size:11px">试算为前端演算包结果；提交核台时以服务端权威核验（截止闸门 + 锁库余票）为准。</p>`;
  }
  return head +
    row('退票凭证', `${context.currentNo} · ${context.trainNo} ${context.seatName}`) +
    row('原票价', `¥${yuanSafe(result.fareFen)}`) +
    row('距发车', leadText(result.leadMin)) +
    row('适用阶梯费率', `${(result.rateBp / 100).toFixed(0)}%（${result.tierLabel}）`) +
    row('阶梯服务费', `−¥${yuanSafe(result.serviceFeeFen)}`) +
    `<tr class="fare-total"><td>应退金额</td><td>¥${yuanSafe(result.refundFen)}</td></tr>` +
    `</table><p class="muted" style="margin:7px 0 0;font-size:11px">试算为前端演算包结果；提交核台时以服务端权威核验为准。</p>`;
}
