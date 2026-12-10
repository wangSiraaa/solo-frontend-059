'use strict';

const fs = require('fs');
const path = require('path');
const { createStore, DeskError } = require('./store');
const { CATEGORIES, CATEGORY_ORDER, findTrain, findSeat, neighborTrains } = require('./catalog');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const MAX_BODY_BYTES = 256 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sendJSON(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(payload);
}

function readJSONBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new DeskError('BODY_TOO_LARGE', '请求体过大', 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(new DeskError('BAD_JSON', '请求体不是合法 JSON', 400));
      }
    });
    req.on('error', reject);
  });
}

/**
 * 延迟倒挂模型：
 *  - 显式 delay（对照实验/验收脚本直接构造）优先；
 *  - 默认 inversion 工况按车型给确定性时延：先发的宽筛选 G 最慢(620ms)，
 *    后发的窄筛选 K 最快(150ms)，连击时响应必然倒置；
 *  - normal/off 用于性能基线。
 */
function resolveDelayMs(store, query, type) {
  const explicit = query.get('delay');
  if (explicit !== null && explicit !== '') {
    const d = Number(explicit);
    if (Number.isFinite(d)) return Math.max(0, Math.min(4000, Math.round(d)));
  }
  if (store.state.latencyProfile === 'off') return 0;
  if (store.state.latencyProfile === 'normal') return 24 + (store.state.requestSeq % 5) * 6;
  const t = String(type || 'G').toUpperCase();
  if (t === 'ALL') return 760;
  return CATEGORIES[t] ? CATEGORIES[t].latencyMs : 200;
}

function publicTrain(t, inventory) {
  return {
    id: t.id,
    no: t.no,
    type: t.type,
    categoryName: t.categoryName,
    categoryColor: t.categoryColor,
    corridor: t.corridor,
    from: t.from,
    to: t.to,
    departInMin: t.departInMin,
    durationMin: t.durationMin,
    departAt: t.departAt,
    arriveAt: t.arriveAt,
    departClock: t.departClock,
    arriveClock: t.arriveClock,
    seats: t.seats.map((s) => ({
      code: s.code,
      name: s.name,
      fareFen: s.fareFen,
      fareYuan: (s.fareFen / 100).toFixed(2),
      remaining: inventory[`${t.id}:${s.code}`] ?? s.remaining,
      seedRemaining: s.remaining,
    })),
  };
}

function createApp() {
  let store = createStore();
  let finishCounter = 0;

  async function handleAPI(req, res, url) {
    const { pathname } = url;
    const query = url.searchParams;
    const method = req.method;

    if (pathname === '/api/health' && method === 'GET') {
      return sendJSON(res, 200, {
        ok: true,
        service: 'railway-refund-change-desk-059',
        startedAt: new Date(store.state.bootAt).toISOString(),
        now: new Date().toISOString(),
        latencyProfile: store.state.latencyProfile,
      });
    }

    if (pathname === '/api/config' && method === 'GET') {
      return sendJSON(res, 200, {
        ok: true,
        cutoffMin: store.state.cutoffMin,
        categories: CATEGORY_ORDER.map((code) => ({
          ...CATEGORIES[code],
          code,
        })),
        clientPolicy: { debounceMs: 90, abortPrevious: true, generationGuard: true },
        budget: { coldScriptMaxBytes: 129000, keyP95MaxMs: 25, heapGrowthMaxBytes: 12 * 1024 * 1024 },
      });
    }

    if (pathname === '/api/trains' && method === 'GET') {
      const rawType = String(query.get('type') || 'G').toUpperCase();
      const type = rawType === 'ALL' ? 'ALL' : CATEGORIES[rawType] ? rawType : 'G';
      const delayMs = resolveDelayMs(store, query, type);
      const intent = query.get('intent') || null;
      const clientSeq = query.get('seq') || null;
      const round = query.get('round') || null;
      const race = query.get('race') || null;
      const startedAt = new Date().toISOString();

      const logRec = store.logRequest({
        phase: 'start',
        kind: 'trains',
        type,
        delayMs,
        intent,
        clientSeq,
        round: round ? Number(round) : null,
        race,
        startedAt,
        finishedAt: null,
        finishOrder: null,
      });

      await sleep(delayMs);

      const finishedAt = new Date().toISOString();
      finishCounter += 1;
      logRec.finishedAt = finishedAt;
      logRec.finishOrder = finishCounter;
      if (req.destroyed || res.writableEnded) return; // 客户端已中止连接，服务端只留日志证据

      const list = type === 'ALL' ? store.trains : store.trains.filter((t) => t.type === type);
      return sendJSON(res, 200, {
        ok: true,
        serverNow: Date.now(),
        type,
        intent,
        clientSeq,
        round: round ? Number(round) : null,
        race,
        serverSeq: logRec.seq,
        finishOrder: finishCounter,
        delayMs,
        startedAt,
        finishedAt,
        inversion: delayMs >= 100 && type !== 'K',
        trains: list.map((t) => publicTrain(t, store.state.inventory)),
      });
    }

    if (pathname === '/api/neighbors' && method === 'GET') {
      const trainId = query.get('trainId') || '';
      const base = findTrain(store.trains, trainId);
      if (!base) return sendJSON(res, 404, { ok: false, code: 'UNKNOWN_TRAIN', message: `未知车次：${trainId}` });
      const neighbors = neighborTrains(store.trains, trainId).map((t) => publicTrain(t, store.state.inventory));
      return sendJSON(res, 200, { ok: true, train: publicTrain(base, store.state.inventory), neighbors });
    }

    if (pathname === '/api/desk/state' && method === 'GET') {
      return sendJSON(res, 200, store.publicState());
    }

    if (pathname === '/api/desk/trial' && method === 'POST') {
      const body = await readJSONBody(req);
      const result = store.trial({ mode: body.mode || 'change', trainId: body.trainId, seatCode: body.seatCode });
      return sendJSON(res, 200, { ok: true, ...result });
    }

    if (pathname === '/api/desk/issue' && method === 'POST') {
      const body = await readJSONBody(req);
      const result = store.issue({
        mode: body.mode || 'change',
        trainId: body.trainId,
        seatCode: body.seatCode,
        idempotencyKey: body.idempotencyKey || null,
      });
      return sendJSON(res, 200, result);
    }

    if (pathname === '/api/admin/gate' && method === 'POST') {
      const body = await readJSONBody(req);
      const state = store.setGate(!!body.forcedClosed);
      store.logRequest({ phase: 'admin', kind: 'gate', forcedClosed: state.gate.forcedClosed, at: new Date().toISOString() });
      return sendJSON(res, 200, { ok: true, state });
    }

    if (pathname === '/api/admin/inventory' && method === 'POST') {
      const body = await readJSONBody(req);
      const state = store.setInventory(body.trainId, body.seatCode, body.remaining);
      store.logRequest({
        phase: 'admin', kind: 'inventory', trainId: body.trainId, seatCode: body.seatCode,
        remaining: Number(body.remaining), at: new Date().toISOString(),
      });
      return sendJSON(res, 200, { ok: true, state });
    }

    if (pathname === '/api/admin/latency' && method === 'POST') {
      const body = await readJSONBody(req);
      const state = store.setLatency(body.profile);
      return sendJSON(res, 200, { ok: true, state });
    }

    if (pathname === '/api/admin/reset' && method === 'POST') {
      store = createStore();
      finishCounter = 0;
      return sendJSON(res, 200, { ok: true, state: store.publicState() });
    }

    if (pathname === '/api/debug/requests' && method === 'GET') {
      return sendJSON(res, 200, { ok: true, requests: store.state.requestLog.slice(-120) });
    }

    if (pathname === '/api/debug/state' && method === 'GET') {
      return sendJSON(res, 200, { ok: true, state: store.publicState(), requests: store.state.requestLog.slice(-120) });
    }

    return sendJSON(res, 404, { ok: false, code: 'NOT_FOUND', message: `无此接口：${pathname}` });
  }

  function serveStatic(req, res, url) {
    let pathname = decodeURIComponent(url.pathname);
    if (pathname === '/') pathname = '/index.html';
    // 防目录穿越
    const resolved = path.resolve(PUBLIC_DIR, '.' + pathname);
    if (resolved !== PUBLIC_DIR && !resolved.startsWith(PUBLIC_DIR + path.sep)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('403 Forbidden');
    }
    fs.stat(resolved, (err, stat) => {
      if (err || !stat.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('404 Not Found');
      }
      const ext = path.extname(resolved).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Content-Length': stat.size,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      fs.createReadStream(resolved).pipe(res);
    });
  }

  return function app(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname.startsWith('/api/')) {
      handleAPI(req, res, url).catch((err) => {
        if (res.headersSent) {
          try { res.end(); } catch (_) { /* noop */ }
          return;
        }
        if (err instanceof DeskError) {
          return sendJSON(res, err.httpStatus || 409, {
            ok: false,
            code: err.code,
            message: err.message,
            details: err.details || {},
          });
        }
        console.error('[ticket-desk] API error:', err);
        return sendJSON(res, 500, { ok: false, code: 'INTERNAL', message: '服务内部错误' });
      });
      return;
    }
    serveStatic(req, res, url);
  };
}

module.exports = { createApp, PUBLIC_DIR };
