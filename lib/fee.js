'use strict';

/**
 * 阶梯退改费率引擎（服务端权威实现）。
 * 浏览器端懒加载包 public/assets/fare-calc.js 必须与本表保持一致，
 * tests/browser-verify.cjs 会对两边的试算结果做端到端比对。
 *
 * 费率以基点(bp)表示，金额以「分」为单位整数运算。
 */

const TIERS = [
  { id: 'T0', minLeadMin: 8 * 24 * 60, rateBp: 0, label: '开车前 8 天及以上', rule: '免收阶梯服务费' },
  { id: 'T1', minLeadMin: 48 * 60, rateBp: 500, label: '开车前 48 小时 — 8 天', rule: '费率 5%' },
  { id: 'T2', minLeadMin: 24 * 60, rateBp: 1000, label: '开车前 24 — 48 小时', rule: '费率 10%' },
  { id: 'T3', minLeadMin: 0, rateBp: 2000, label: '开车前 24 小时以内', rule: '费率 20%' },
];

function tierForLead(leadMin) {
  const m = Number.isFinite(leadMin) ? Math.max(0, leadMin) : 0;
  return TIERS.find((t) => m >= t.minLeadMin) || TIERS[TIERS.length - 1];
}

function feeFen(fareFen, leadMin) {
  const tier = tierForLead(leadMin);
  return { feeFen: Math.round((fareFen * tier.rateBp) / 10000), rateBp: tier.rateBp, tier };
}

/** 改签试算：阶梯服务费（按新车票价计）+ 新旧票价差额结算 */
function calcChangeTrial({ currentFareFen, targetFareFen, leadMin }) {
  const { feeFen: serviceFeeFen, rateBp, tier } = feeFen(targetFareFen, leadMin);
  const fareDiffFen = targetFareFen - currentFareFen; // 正=补差价，负=退差价
  const settleFen = serviceFeeFen + fareDiffFen; // 柜台净收付（正补收/负应退）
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

/** 退票试算：阶梯服务费 + 应退金额 */
function calcRefundTrial({ fareFen, leadMin }) {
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

function yuan(fen) {
  return (fen / 100).toFixed(2);
}

module.exports = { TIERS, tierForLead, feeFen, calcChangeTrial, calcRefundTrial, yuan };
