'use strict';

const crypto = require('crypto');
const {
  CUTOFF_MIN,
  buildTrains,
  findTrain,
  findSeat,
} = require('./catalog');
const { calcChangeTrial, calcRefundTrial } = require('./fee');

/** 核台业务错误：携带稳定 code，前端据此精准响应 */
class DeskError extends Error {
  constructor(code, message, httpStatus = 409, details = {}) {
    super(message);
    this.name = 'DeskError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function hashRecord(payload) {
  return crypto.createHash('sha256').update(canonical(payload)).digest('hex');
}

function nowIso() {
  return new Date().toISOString();
}

function createStore() {
  const bootAt = Date.now();
  const trains = buildTrains(bootAt);

  // 锁库余票：key = `${trainId}:${seatCode}` -> 当前可用余票
  const inventory = {};
  const seedInventory = {};
  for (const t of trains) {
    for (const s of t.seats) {
      const key = `${t.id}:${s.code}`;
      inventory[key] = s.remaining;
      seedInventory[key] = s.remaining;
    }
  }

  // 同一旅客单：林晓 PAX-059-0001，初始持有 G101 二等座 v1 凭证
  const passenger = { orderId: 'PAX-059-0001', name: '林晓', idType: '身份证', idMasked: '110101********2218' };
  const g101 = findTrain(trains, 'G101');
  const ze = findSeat(g101, 'ZE');

  const v1Immutable = {
    no: 'CRD-059-V1',
    orderId: passenger.orderId,
    version: 1,
    kind: 'ticket',
    passenger: { ...passenger },
    trainId: g101.id,
    trainNo: g101.no,
    type: g101.type,
    corridor: g101.corridor,
    from: g101.from,
    to: g101.to,
    departAt: g101.departAt,
    arriveAt: g101.arriveAt,
    seatCode: ze.code,
    seatName: ze.name,
    fareFen: ze.fareFen,
    serviceFeeFen: 0,
    settleFen: ze.fareFen,
    prevNo: null,
    issuedAt: new Date(bootAt - 1000 * 60 * 12).toISOString(),
  };
  const credentialV1 = {
    ...v1Immutable,
    hash: hashRecord(v1Immutable),
    status: 'active',
    sealedAt: null,
    sealReason: null,
  };

  const state = {
    bootAt,
    now: Date.now(),
    cutoffMin: CUTOFF_MIN,
    gate: { forcedClosed: false }, // 工况模拟开关：true = 人工强制关闭截止闸门
    latencyProfile: 'inversion', // inversion | normal | off
    requestSeq: 0,
    requestLog: [], // 环形请求日志（先发/后到倒挂证据）
    inventory,
    seedInventory,
    order: {
      orderId: passenger.orderId,
      passenger,
      version: 1,
      activeNo: credentialV1.no,
    },
    credentials: [credentialV1], //  append-only 凭证台账（含永久封存的老凭证）
    idempotency: new Map(),
  };

  function logRequest(entry) {
    state.requestSeq += 1;
    const record = { seq: state.requestSeq, ...entry };
    state.requestLog.push(record);
    if (state.requestLog.length > 300) state.requestLog.splice(0, state.requestLog.length - 300);
    return record;
  }

  function gateStateFor(train, at = Date.now()) {
    if (state.gate.forcedClosed) {
      return { closed: true, reason: 'FORCED_CLOSED', message: '截止闸门已被人工强制关闭（模拟到点关闸/停办）' };
    }
    const leadMin = (train.departAt - at) / 60000;
    if (leadMin < state.cutoffMin) {
      return {
        closed: true,
        reason: 'CUTOFF_PASSED',
        message: `距发车仅 ${Math.max(0, Math.round(leadMin))} 分钟，已过开车前 ${state.cutoffMin} 分钟退改截止闸门`,
        leadMin: Math.round(leadMin),
        cutoffMin: state.cutoffMin,
      };
    }
    return {
      closed: false,
      reason: 'OPEN',
      message: `闸门开启：距发车 ${Math.round(leadMin)} 分钟，满足开车前 ${state.cutoffMin} 分钟截止要求`,
      leadMin: Math.round(leadMin),
      cutoffMin: state.cutoffMin,
    };
  }

  function publicState() {
    return {
      ok: true,
      serverNow: Date.now(),
      bootAt: state.bootAt,
      cutoffMin: state.cutoffMin,
      gate: { ...state.gate },
      latencyProfile: state.latencyProfile,
      order: JSON.parse(JSON.stringify(state.order)),
      credentials: JSON.parse(JSON.stringify(state.credentials)),
      inventory: { ...state.inventory },
      seedInventory: { ...state.seedInventory },
    };
  }

  function trial({ mode, trainId, seatCode }) {
    const train = findTrain(trains, trainId);
    if (!train) throw new DeskError('UNKNOWN_TRAIN', `未知车次：${trainId}`, 404);
    const seat = findSeat(train, seatCode);
    if (!seat) throw new DeskError('UNKNOWN_SEAT', `车次 ${trainId} 无席别 ${seatCode}`, 404);
    const now = Date.now();
    const leadMin = (train.departAt - now) / 60000;
    const active = state.credentials.find((c) => c.no === state.order.activeNo);
    if (mode === 'refund') {
      const base = active && active.trainId === train.id && active.seatCode === seat.code ? active : { fareFen: seat.fareFen };
      return { mode: 'refund', train: trainSummary(train), seat: { ...seat }, gate: gateStateFor(train, now), trial: calcRefundTrial({ fareFen: base.fareFen, leadMin }) };
    }
    const currentFareFen = active ? active.fareFen : seat.fareFen;
    return {
      mode: 'change',
      train: trainSummary(train),
      seat: { ...seat },
      gate: gateStateFor(train, now),
      currentCredentialNo: state.order.activeNo,
      trial: calcChangeTrial({ currentFareFen, targetFareFen: seat.fareFen, leadMin }),
    };
  }

  function issue(payload) {
    const { mode = 'change', trainId, seatCode, idempotencyKey } = payload || {};
    if (idempotencyKey && state.idempotency.has(idempotencyKey)) {
      return { ...state.idempotency.get(idempotencyKey), idempotentReplay: true };
    }

    const train = findTrain(trains, trainId);
    if (!train) throw new DeskError('UNKNOWN_TRAIN', `未知车次：${trainId}`, 404);
    const seat = findSeat(train, seatCode);
    if (!seat) throw new DeskError('UNKNOWN_SEAT', `车次 ${trainId} 无席别 ${seatCode}`, 404);

    const now = Date.now();
    const gate = gateStateFor(train, now);
    if (gate.closed) {
      const err = new DeskError('GATE_CLOSED', `退回：${gate.message}`, 409, { gate, trainId, seatCode });
      // 拒办不产生任何凭证/库存变动
      throw err;
    }

    const key = `${train.id}:${seat.code}`;
    const remaining = state.inventory[key];
    if (mode === 'change') {
      if (remaining === undefined) throw new DeskError('UNKNOWN_SEAT', `锁库中无 ${key} 席位`, 404);
      if (remaining <= 0) {
        throw new DeskError('NO_INVENTORY', `退回：${train.no} ${seat.name} 锁库余票归零，无法办理改签`, 409, {
          trainId, seatCode, remaining: 0,
        });
      }
    }

    const active = state.credentials.find((c) => c.no === state.order.activeNo);
    if (!active) throw new DeskError('NO_ACTIVE_CREDENTIAL', '旅客单没有有效凭证，无法办理', 409);

    const leadMin = (train.departAt - now) / 60000;
    let result;

    if (mode === 'change') {
      const calc = calcChangeTrial({ currentFareFen: active.fareFen, targetFareFen: seat.fareFen, leadMin });
      // 锁库余票占用一张
      state.inventory[key] = remaining - 1;

      // 老凭证永久封存（append-only 台账中只改 status/sealedAt/sealReason 三个封存字段）
      active.status = 'sealed';
      active.sealedAt = nowIso();
      active.sealReason = `随旅客单升版改签至 ${train.no} ${seat.name}，原退改凭证永久封存`;

      const version = state.order.version + 1;
      const no = `CRD-059-V${version}`;
      const immutable = {
        no,
        orderId: state.order.orderId,
        version,
        kind: 'change',
        passenger: { ...state.order.passenger },
        trainId: train.id,
        trainNo: train.no,
        type: train.type,
        corridor: train.corridor,
        from: train.from,
        to: train.to,
        departAt: train.departAt,
        arriveAt: train.arriveAt,
        seatCode: seat.code,
        seatName: seat.name,
        fareFen: seat.fareFen,
        serviceFeeFen: calc.serviceFeeFen,
        settleFen: calc.settleFen,
        fareDiffFen: calc.fareDiffFen,
        prevNo: active.no,
        issuedAt: nowIso(),
      };
      const credential = { ...immutable, hash: hashRecord(immutable), status: 'active', sealedAt: null, sealReason: null };
      state.credentials.push(credential);
      state.order.version = version;
      state.order.activeNo = no;

      result = {
        ok: true,
        mode: 'change',
        credential,
        sealedCredential: JSON.parse(JSON.stringify(active)),
        calculation: calc,
        inventoryAfter: state.inventory[key],
        ledger: JSON.parse(JSON.stringify(state.credentials)),
        state: publicState(),
      };
    } else if (mode === 'refund') {
      if (active.trainId !== train.id || active.seatCode !== seat.code) {
        throw new DeskError(
          'NOT_ACTIVE_TICKET',
          `退票对象必须是旅客当前有效凭证（${active.trainNo} ${active.seatName}）；当前选定 ${train.no} ${seat.name} 不匹配`,
          409,
          { activeNo: active.no, selected: { trainId, seatCode } },
        );
      }
      const calc = calcRefundTrial({ fareFen: active.fareFen, leadMin });
      // 退票后席位回库
      const oldKey = `${active.trainId}:${active.seatCode}`;
      state.inventory[oldKey] = (state.inventory[oldKey] || 0) + 1;

      active.status = 'sealed';
      active.sealedAt = nowIso();
      active.sealReason = '退票办结，原凭证永久封存';

      const version = state.order.version + 1;
      const no = `CRD-059-V${version}`;
      const immutable = {
        no,
        orderId: state.order.orderId,
        version,
        kind: 'refund',
        passenger: { ...state.order.passenger },
        trainId: active.trainId,
        trainNo: active.trainNo,
        type: active.type,
        corridor: active.corridor,
        from: active.from,
        to: active.to,
        departAt: active.departAt,
        arriveAt: active.arriveAt,
        seatCode: active.seatCode,
        seatName: active.seatName,
        fareFen: active.fareFen,
        serviceFeeFen: calc.serviceFeeFen,
        settleFen: -calc.refundFen,
        refundFen: calc.refundFen,
        prevNo: active.no,
        issuedAt: nowIso(),
      };
      const credential = { ...immutable, hash: hashRecord(immutable), status: 'issued', sealedAt: null, sealReason: null };
      state.credentials.push(credential);
      state.order.version = version;
      state.order.activeNo = no;

      result = {
        ok: true,
        mode: 'refund',
        credential,
        sealedCredential: JSON.parse(JSON.stringify(active)),
        calculation: calc,
        inventoryAfter: state.inventory[oldKey],
        ledger: JSON.parse(JSON.stringify(state.credentials)),
        state: publicState(),
      };
    } else {
      throw new DeskError('BAD_MODE', `未知办理模式：${mode}`, 400);
    }

    if (idempotencyKey) state.idempotency.set(idempotencyKey, result);
    return result;
  }

  function setGate(forcedClosed) {
    state.gate.forcedClosed = !!forcedClosed;
    return publicState();
  }

  function setInventory(trainId, seatCode, remaining) {
    const train = findTrain(trains, trainId);
    if (!train) throw new DeskError('UNKNOWN_TRAIN', `未知车次：${trainId}`, 404);
    const seat = findSeat(train, seatCode);
    if (!seat) throw new DeskError('UNKNOWN_SEAT', `车次 ${trainId} 无席别 ${seatCode}`, 404);
    const n = Number(remaining);
    if (!Number.isFinite(n) || n < 0) throw new DeskError('BAD_INVENTORY', '余票必须是非负整数', 400);
    state.inventory[`${trainId}:${seatCode}`] = Math.floor(n);
    return publicState();
  }

  function setLatency(profile) {
    if (!['inversion', 'normal', 'off'].includes(profile)) {
      throw new DeskError('BAD_PROFILE', `未知延迟工况：${profile}`, 400);
    }
    state.latencyProfile = profile;
    return publicState();
  }

  return {
    state,
    trains,
    logRequest,
    gateStateFor,
    publicState,
    trial,
    issue,
    setGate,
    setInventory,
    setLatency,
  };
}

function trainSummary(t) {
  return {
    id: t.id, no: t.no, type: t.type, categoryName: t.categoryName, categoryColor: t.categoryColor,
    corridor: t.corridor, from: t.from, to: t.to, departInMin: t.departInMin, durationMin: t.durationMin,
    departAt: t.departAt, arriveAt: t.arriveAt, departClock: t.departClock, arriveClock: t.arriveClock,
  };
}

module.exports = { createStore, DeskError, hashRecord, canonical, trainSummary };
