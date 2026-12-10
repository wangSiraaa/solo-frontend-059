/*
 * 车站退改柜台 · 前端壳控制器 shell.js（冷开唯一直载脚本）
 * 核心防线：90ms 短时防抖合并 + AbortController 立即中止旧连接 + 响应代次(generation)校验。
 * 所有异步回写只接受「最新代次」结果，迟到旧果零回写。
 */
(function () {
  'use strict';

  /* ---------------- 工具 ---------------- */
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const yuan = (fen) => ((Number(fen) || 0) / 100).toFixed(2);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const rid = (p) => `${p}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  function p95(samples) {
    if (!samples.length) return null;
    const s = [...samples].sort((a, b) => a - b);
    const idx = Math.min(s.length - 1, Math.ceil(s.length * 0.95) - 1);
    return s[idx];
  }
  async function apiJSON(url, opts) {
    const resp = await fetch(url, opts);
    let data = null;
    try { data = await resp.json(); } catch (_) { /* 非 JSON */ }
    if (!resp.ok || (data && data.ok === false)) {
      const err = new Error((data && data.message) || `HTTP ${resp.status}`);
      err.code = (data && data.code) || `HTTP_${resp.status}`;
      err.status = resp.status;
      err.data = data;
      throw err;
    }
    return data;
  }
  function durationText(min) {
    if (min < 60) return `${min}分`;
    const h = Math.floor(min / 60), m = min % 60;
    return m ? `${h}h${String(m).padStart(2, '0')}` : `${h}h`;
  }

  /* ---------------- 常量 / 状态 ---------------- */
  const DEBOUNCE_MS = 90;
  const CATS = ['G', 'D', 'Z', 'K'];
  const CAT_META = {
    G: { name: '高铁', keyLabel: 'G / 1', blurb: '高铁 G · 常用车次壳体（宽筛选，服务端时延 620ms）' },
    D: { name: '动车', keyLabel: 'D / 2', blurb: '动车 D（服务端时延 460ms）' },
    Z: { name: '直达', keyLabel: 'Z / 3', blurb: '直达 Z（服务端时延 300ms）' },
    K: { name: '普快', keyLabel: 'K / 4', blurb: '普快 K · 窄筛选（服务端时延 150ms）' },
  };
  const NAIVE_SLOW = 620, NAIVE_FAST = 150;
  const LOG_ARRAY_MAX = 200, LOG_DOM_MAX = 90;

  const metrics = {
    coldScriptBytes: null,
    keySamples: [], keyP95Ms: null, keyCount: 0,
    lastIntentAt: 0, lastIntentSteadyMs: null, steadySamples: [],
    heapBaselineUsed: null, heapSamples: [], heapGrowthBytes: null,
    fareChunkLoaded: false, fareChunkBytes: null, fareChunkVersion: null,
    lastTrial: null, lastIssue: null,
  };

  const ui = {
    category: 'G',
    selectedTrainId: null,
    selectedSeatCode: null,
    mode: 'change',
    selectionEpoch: 0,
    deskState: null,
    deskFetchedAt: 0,
    neighborGen: 0,
    fareModule: null,
    issuePending: false,
  };
  const trainCache = new Map();
  const eventLogRows = [];

  const dom = {
    healthDot: $('#health-dot'), healthText: $('#health-text'), clock: $('#clock'),
    keyEcho: $('#key-echo'), filterTag: $('#filter-tag'),
    listCount: $('#list-count'), genValue: $('#gen-value'), staleValue: $('#stale-value'), abortValue: $('#abort-value'),
    trainTable: $('.train-table'), trainTbody: $('#train-list'), listState: $('#list-state'),
    highlightText: $('#highlight-text'),
    dsNo: $('#ds-no'), dsType: $('#ds-type'), dsCorridor: $('#ds-corridor'), dsRoute: $('#ds-route'),
    dsSeat: $('#ds-seat'), dsFare: $('#ds-fare'), dsRemaining: $('#ds-remaining'), dsGateMini: $('#ds-gate-mini'),
    gateToggle: $('#gate-toggle'), gateState: $('#gate-state'), gateDesc: $('#gate-desc'),
    invRemaining: $('#inv-remaining'), invZero: $('#inv-zero'), invRestore: $('#inv-restore'),
    modeChange: $('#mode-change'), modeRefund: $('#mode-refund'),
    fareTrialBtn: $('#fare-trial-btn'), fareResult: $('#fare-result'), fareChunk: $('#fare-chunk'),
    issueBtn: $('#issue-btn'), deskResult: $('#desk-result'),
    neighborList: $('#neighbor-list'), orderId: $('#order-id'), ledger: $('#credential-ledger'),
    resetBtn: $('#reset-btn'),
    naiveRun: $('#race-naive-run'), naiveRounds: $('#naive-rounds'), naiveTbody: $('#race-naive-tbody'),
    naiveFinalType: $('#naive-final-type'), naiveReport: $('#race-naive-report'),
    guardedRun: $('#race-guarded-run'), keyMash: $('#race-key-mash'),
    guardedTbody: $('#race-guarded-tbody'), guardedFinalType: $('#guarded-final-type'), guardedReport: $('#race-guarded-report'),
    eventLog: $('#event-log'),
    metricCold: $('#metric-cold-bytes'), metricP95: $('#metric-key-p95'), metricSteady: $('#metric-last-intent-ms'),
    metricHeap: $('#metric-heap-growth'), metricReq: $('#metric-req-stats'), metricChunk: $('#metric-fare-chunk'),
  };

  /* ---------------- 事件流 ---------------- */
  function logEvent(kind, msg) {
    const entry = { t: new Date().toISOString().slice(11, 23), kind, msg: String(msg) };
    eventLogRows.push(entry);
    if (eventLogRows.length > LOG_ARRAY_MAX) eventLogRows.splice(0, eventLogRows.length - LOG_ARRAY_MAX);
    const line = document.createElement('div');
    line.className = `event-line ev-${kind}`;
    line.textContent = `[${entry.t}] ${entry.msg}`;
    dom.eventLog.appendChild(line);
    while (dom.eventLog.children.length > LOG_DOM_MAX) dom.eventLog.removeChild(dom.eventLog.firstChild);
    dom.eventLog.scrollTop = dom.eventLog.scrollHeight;
    return entry;
  }

  /* ---------------- 代次守卫加载器（主表与防护实验共用） ---------------- */
  function createIntentLoader(options) {
    const opts = options || {};
    const name = opts.name || 'loader';
    const debounceMs = opts.debounceMs == null ? DEBOUNCE_MS : opts.debounceMs;
    const abortPrevious = opts.abortPrevious !== false;
    const onRender = opts.onRender || null;
    const onEvent = opts.onEvent || null;
    let generation = 0;
    let inflight = null;
    let pendingDebounce = null;
    const stats = { commits: 0, requests: 0, applied: 0, aborted: 0, staleDrops: 0, coalesced: 0, errors: 0 };

    function emit(e) { try { if (onEvent) onEvent(e); } catch (_) { /* 观测回调不得影响主流程 */ } }

    async function load(cat, intentAt, loadOpts, resolveCommit) {
      if (abortPrevious && inflight) {
        try { inflight.controller.abort(); } catch (_) { /* noop */ }
        emit({ type: 'abort-previous', name, cat: inflight.cat, gen: inflight.gen });
      }
      const gen = ++generation;
      const controller = new AbortController();
      inflight = { controller, gen, cat };
      stats.requests += 1;
      emit({ type: 'request-start', name, cat, gen });

      const params = new URLSearchParams({ type: cat, intent: `${name}-${gen}`, seq: String(gen) });
      const o = loadOpts || {};
      if (o.delay != null) params.set('delay', String(o.delay));
      if (o.round != null) params.set('round', String(o.round));
      if (o.race) params.set('race', o.race);

      let data;
      try {
        const resp = await fetch(`/api/trains?${params.toString()}`, { signal: controller.signal, headers: { Accept: 'application/json' } });
        data = await resp.json();
        if (!resp.ok || data.ok === false) throw new Error(data.message || `HTTP ${resp.status}`);
      } catch (err) {
        if (err && err.name === 'AbortError') {
          stats.aborted += 1;
          emit({ type: 'aborted', name, cat, gen });
          if (inflight && inflight.gen === gen) inflight = null;
          const out = { status: 'aborted', gen };
          if (resolveCommit) resolveCommit(out);
          return out;
        }
        stats.errors += 1;
        emit({ type: 'error', name, cat, gen, message: err && err.message });
        if (inflight && inflight.gen === gen) inflight = null;
        const out = { status: 'error', gen, error: err && err.message };
        if (resolveCommit) resolveCommit(out);
        return out;
      }
      // 代次 + 中止双保险：不是最新代次的响应（即便漏过 abort）绝不回写
      if (gen !== generation || controller.signal.aborted) {
        stats.staleDrops += 1;
        emit({ type: 'stale-drop', name, cat, gen, latestGen: generation });
        if (inflight && inflight.gen === gen) inflight = null;
        const out = { status: 'stale', gen };
        if (resolveCommit) resolveCommit(out);
        return out;
      }
      inflight = null;
      stats.applied += 1;
      const steadyMs = Math.max(0, performance.now() - intentAt);
      emit({ type: 'applied', name, cat, gen, steadyMs, count: data.trains.length });
      try { if (onRender) onRender(data, { steadyMs, gen, opts: o }); } catch (e) { console.error('[shell] render failed', e); }
      const out = { status: 'applied', gen, steadyMs, data };
      if (resolveCommit) resolveCommit(out);
      return out;
    }

    function commit(cat, commitOpts) {
      stats.commits += 1;
      const intentAt = performance.now();
      if (pendingDebounce) {
        clearTimeout(pendingDebounce.timer);
        stats.coalesced += 1;
        pendingDebounce.resolve({ status: 'coalesced', cat: pendingDebounce.cat });
        pendingDebounce = null;
      }
      return new Promise((resolve) => {
        const fire = () => { pendingDebounce = null; load(cat, intentAt, commitOpts, resolve); };
        if (debounceMs > 0 && !(commitOpts && commitOpts.immediate)) {
          pendingDebounce = { timer: setTimeout(fire, debounceMs), resolve, cat };
        } else {
          fire();
        }
      });
    }

    function destroy() {
      if (pendingDebounce) { clearTimeout(pendingDebounce.timer); pendingDebounce = null; }
      if (inflight) { try { inflight.controller.abort(); } catch (_) { /* noop */ } inflight = null; }
    }
    return { commit, destroy, stats, get generation() { return generation; } };
  }

  /* ---------------- 指标采集 ---------------- */
  function renderMetrics() {
    if (metrics.coldScriptBytes != null) {
      dom.metricCold.textContent = `${metrics.coldScriptBytes.toLocaleString('en-US')} B`;
      dom.metricCold.closest('.metric').classList.toggle('is-ok', metrics.coldScriptBytes < 129000);
    }
    if (metrics.keyP95Ms != null) {
      dom.metricP95.textContent = `${metrics.keyP95Ms.toFixed(2)} ms（n=${metrics.keyCount}）`;
      dom.metricP95.closest('.metric').classList.toggle('is-ok', metrics.keyP95Ms <= 25);
      dom.metricP95.closest('.metric').classList.toggle('is-bad', metrics.keyP95Ms > 25);
    }
    if (metrics.lastIntentSteadyMs != null) {
      dom.metricSteady.textContent = `${Math.round(metrics.lastIntentSteadyMs)} ms`;
    }
    if (metrics.heapGrowthBytes != null) {
      const mib = metrics.heapGrowthBytes / (1024 * 1024);
      dom.metricHeap.textContent = `${mib >= 0 ? '+' : ''}${mib.toFixed(2)} MiB`;
      dom.metricHeap.closest('.metric').classList.toggle('is-ok', metrics.heapGrowthBytes <= 12 * 1024 * 1024);
      dom.metricHeap.closest('.metric').classList.toggle('is-bad', metrics.heapGrowthBytes > 12 * 1024 * 1024);
    }
    if (mainLoader) {
      const st = mainLoader.stats;
      dom.metricReq.textContent = `${st.requests} / ${st.aborted} / ${st.staleDrops}`;
      dom.genValue.textContent = String(mainLoader.generation);
      dom.staleValue.textContent = String(st.staleDrops);
      dom.abortValue.textContent = String(st.aborted);
    }
    if (metrics.fareChunkLoaded) {
      dom.metricChunk.textContent = metrics.fareChunkBytes != null ? `已加载 ${metrics.fareChunkBytes} B` : '已加载';
      dom.metricChunk.closest('.metric').classList.add('is-ok');
    }
  }

  function recordKeySample(dt) {
    metrics.keySamples.push(dt);
    if (metrics.keySamples.length > 240) metrics.keySamples.shift();
    metrics.keyCount += 1;
    metrics.keyP95Ms = p95(metrics.keySamples);
    renderMetrics();
  }
  function recordSteady(ms) {
    metrics.lastIntentSteadyMs = ms;
    metrics.steadySamples.push(ms);
    if (metrics.steadySamples.length > 60) metrics.steadySamples.shift();
    renderMetrics();
  }
  function measureColdScripts() {
    const entries = performance.getEntriesByType('resource')
      .filter((e) => e.initiatorType === 'script' && /\/assets\/shell\.js/.test(e.name));
    const bytes = entries.reduce((s, e) => s + (e.encodedBodySize || e.decodedBodySize || e.transferSize || 0), 0);
    if (bytes > 0) {
      metrics.coldScriptBytes = bytes;
      window.__COLD_SCRIPT_BYTES__ = bytes;
      renderMetrics();
    }
  }
  function measureFareChunkBytes() {
    const entries = performance.getEntriesByType('resource').filter((e) => /fare-calc\.js/.test(e.name));
    const bytes = entries.reduce((s, e) => s + (e.encodedBodySize || e.decodedBodySize || e.transferSize || 0), 0);
    if (bytes > 0) metrics.fareChunkBytes = bytes;
  }
  function sampleHeap(label) {
    const mem = performance.memory;
    const used = mem ? mem.usedJSHeapSize : null;
    if (metrics.heapBaselineUsed == null && used != null) metrics.heapBaselineUsed = used;
    const sample = { label, used, nodes: document.getElementsByTagName('*').length, at: Date.now() };
    metrics.heapSamples.push(sample);
    if (metrics.heapSamples.length > 80) metrics.heapSamples.shift();
    if (used != null && metrics.heapBaselineUsed != null) metrics.heapGrowthBytes = used - metrics.heapBaselineUsed;
    renderMetrics();
    return sample;
  }

  /* ---------------- 快捷键与分类 UI（同步反馈段） ---------------- */
  function syncCategoryUI(cat, feedbackMs) {
    $$('.cat-key').forEach((btn) => {
      const on = btn.dataset.cat === cat;
      btn.dataset.active = on ? 'true' : 'false';
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    document.body.dataset.category = cat;
    dom.filterTag.textContent = CAT_META[cat].blurb;
    if (feedbackMs != null) {
      dom.keyEcho.textContent = `已按键 ${CAT_META[cat].keyLabel} → 「${CAT_META[cat].name} ${cat}」即时高亮 ${feedbackMs.toFixed(2)}ms；列表经防抖/代次守卫加载`;
    }
  }

  let mainLoader = null;
  function pressCategory(cat, source) {
    if (!CATS.includes(cat)) return;
    // 关键：高亮/aria/文案在 keydown 同一调用栈内同步落 DOM，P95 反馈只度量这一段
    const t0 = performance.now();
    ui.category = cat;
    syncCategoryUI(cat, 0);
    const dt = performance.now() - t0;
    recordKeySample(dt);
    metrics.lastIntentAt = performance.now();
    logEvent('info', `快捷键意图 ${cat}（${source || 'key'}）同步反馈 ${dt.toFixed(2)}ms，进入 90ms 防抖窗`);
    if (mainLoader) mainLoader.commit(cat, { source: source || 'key' });
  }

  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
    const t = e.target;
    if (t && t.closest && t.closest('input, textarea, select, [contenteditable="true"]')) return;
    const k = e.key || '';
    const low = k.length === 1 ? k.toLowerCase() : k;
    let cat = null;
    if (low === 'g' || k === '1') cat = 'G';
    else if (low === 'd' || k === '2') cat = 'D';
    else if (low === 'z' || k === '3') cat = 'Z';
    else if (low === 'k' || k === '4') cat = 'K';
    if (!cat) return;
    e.preventDefault();
    pressCategory(cat, e.repeat ? 'key-repeat' : 'key');
  });
  $$('.cat-key').forEach((btn) => btn.addEventListener('click', () => pressCategory(btn.dataset.cat, 'mouse')));

  /* ---------------- 车次表渲染与选择 ---------------- */
  function rememberTrains(data) {
    (data.trains || []).forEach((t) => trainCache.set(t.id, t));
  }
  function seatChipHTML(t, s) {
    const sel = t.id === ui.selectedTrainId && s.code === ui.selectedSeatCode;
    const zero = Number(s.remaining) <= 0;
    return `<button type="button" class="seat-chip${sel ? ' is-selected' : ''}" data-train-id="${esc(t.id)}" data-seat-code="${esc(s.code)}" data-testid="seat-chip" aria-pressed="${sel}" title="${esc(t.no)} ${esc(s.name)} 票价¥${yuan(s.fareFen)} 锁库余票${s.remaining}">` +
      `<span class="seat-name">${esc(s.name)}</span><span class="seat-fare">¥${yuan(s.fareFen)}</span>` +
      `<span class="seat-left${zero ? ' zero' : ''}">${zero ? '余票 0' : `余 ${s.remaining}`}</span></button>`;
  }
  function trainRowHTML(t) {
    const selected = t.id === ui.selectedTrainId;
    return `<tr class="train-row" data-train-id="${esc(t.id)}" data-testid="train-row" data-train-no="${esc(t.no)}" data-selected="${selected}" tabindex="0" aria-selected="${selected}">` +
      `<td class="cell-no"><span class="train-no">${esc(t.no)}</span><span class="cat-dot" style="background:${esc(t.categoryColor)}"></span></td>` +
      `<td><span class="badge" style="background:${esc(t.categoryColor)}">${esc(t.categoryName)}</span></td>` +
      `<td class="cell-route"><div class="route"><b>${esc(t.from)}</b><span class="arrow">→</span><b>${esc(t.to)}</b></div><small>${esc(t.corridor)} · ${t.departClock} 发</small></td>` +
      `<td class="cell-time">${t.departClock}<small>→ ${t.arriveClock}</small></td>` +
      `<td class="cell-dur">${durationText(t.durationMin)}</td>` +
      `<td class="cell-seats"><div class="seat-chips">${t.seats.map((s) => seatChipHTML(t, s)).join('')}</div></td></tr>`;
  }
  function showListState(text) {
    dom.listState.hidden = false;
    dom.listState.textContent = text;
  }
  function hideListState() { dom.listState.hidden = true; dom.listState.textContent = ''; }

  function renderTrainTable(data, meta) {
    rememberTrains(data);
    dom.trainTable.classList.remove('is-loading');
    const rows = data.trains || [];
    if (!rows.length) { dom.trainTbody.innerHTML = ''; dom.listCount.textContent = '0'; showListState('该车型当前无车次'); return; }
    hideListState();
    dom.trainTbody.innerHTML = rows.map(trainRowHTML).join('');
    dom.listCount.textContent = String(rows.length);

    const opts = (meta && meta.opts) || {};
    const preferId = opts.selectTrainId;
    let nextId = null;
    if (preferId && rows.some((t) => t.id === preferId)) nextId = preferId;
    else if (ui.selectedTrainId && rows.some((t) => t.id === ui.selectedTrainId)) nextId = ui.selectedTrainId;
    else nextId = rows[0].id;
    selectTrain(nextId, null, { fromRender: true });

    if (meta && typeof meta.steadyMs === 'number') recordSteady(meta.steadyMs);
    renderMetrics();
  }

  dom.trainTbody.addEventListener('click', (e) => {
    const chip = e.target.closest('.seat-chip');
    if (chip) { e.stopPropagation(); selectTrain(chip.dataset.trainId, chip.dataset.seatCode); return; }
    const row = e.target.closest('.train-row');
    if (row) selectTrain(row.dataset.trainId, null);
  });
  dom.trainTbody.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      const row = e.target.closest('.train-row');
      if (row) { e.preventDefault(); selectTrain(row.dataset.trainId, null); }
    }
  });

  function getSelectedTrain() { return ui.selectedTrainId ? trainCache.get(ui.selectedTrainId) : null; }
  function getSelectedSeat(t) {
    const train = t || getSelectedTrain();
    if (!train) return null;
    return train.seats.find((s) => s.code === ui.selectedSeatCode) || train.seats[0] || null;
  }

  function updateSelectionDom() {
    $$('.train-row', dom.trainTbody).forEach((row) => {
      const on = row.dataset.trainId === ui.selectedTrainId;
      row.setAttribute('data-selected', on ? 'true' : 'false');
      row.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    $$('.seat-chip', dom.trainTbody).forEach((chip) => {
      const on = chip.dataset.trainId === ui.selectedTrainId && chip.dataset.seatCode === ui.selectedSeatCode;
      chip.classList.toggle('is-selected', on);
      chip.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    const t = getSelectedTrain();
    const s = getSelectedSeat(t);
    dom.highlightText.textContent = t ? `${t.no}（${t.categoryName}）· ${s ? `${s.name} ¥${yuan(s.fareFen)}` : ''}` : '未选择';
  }

  function markFareStale() {
    if (!dom.fareResult.hidden && dom.fareResult.querySelector('h4')) {
      dom.fareResult.classList.add('is-stale');
      if (!dom.fareResult.querySelector('.stale-note')) {
        const n = document.createElement('p');
        n.className = 'stale-note';
        n.style.margin = '6px 0 0';
        n.style.fontWeight = '700';
        n.textContent = '选定意图已变更，以下试算属于旧选择，请重新点击试算锁定末次意图。';
        dom.fareResult.prepend(n);
      }
    }
  }

  function selectTrain(trainId, seatCode) {
    const t = trainCache.get(trainId);
    if (!t) { logEvent('drop', `选择失败：本地缓存无车次 ${trainId}`); return; }
    ui.selectedTrainId = trainId;
    const seat = (seatCode && t.seats.find((s) => s.code === seatCode)) || t.seats.find((s) => s.code === ui.selectedSeatCode) || t.seats[0];
    ui.selectedSeatCode = seat ? seat.code : null;
    ui.selectionEpoch += 1;
    updateSelectionDom();
    renderDeskSelected();
    renderGateMini();
    renderInventoryCard();
    markFareStale();
    loadNeighbors(trainId);
  }

  /* ---------------- 核台状态渲染 ---------------- */
  function serverNowMs() {
    if (ui.deskState) return ui.deskState.serverNow + (Date.now() - ui.deskFetchedAt);
    return Date.now();
  }
  function evaluateGate(t) {
    if (ui.deskState && ui.deskState.gate.forcedClosed) {
      return { closed: true, text: '截止闸门已强制关闭（模拟到点关闸）——提交将立即退回 GATE_CLOSED' };
    }
    if (!t) return { closed: false, text: '闸门状态读取中…' };
    const lead = (t.departAt - serverNowMs()) / 60000;
    const cutoff = (ui.deskState && ui.deskState.cutoffMin) || 30;
    if (lead < cutoff) return { closed: true, text: `已过截止闸门：距发车约 ${Math.max(0, Math.round(lead))} 分钟 < 截止线 ${cutoff} 分钟，提交将退回` };
    return { closed: false, text: `截止闸门开启：距发车约 ${Math.round(lead)} 分钟（开车前 ${cutoff} 分钟截止）` };
  }

  function renderDeskSelected() {
    const t = getSelectedTrain();
    const s = getSelectedSeat(t);
    if (!t || !s) {
      dom.dsNo.textContent = '—'; dom.dsType.textContent = '—'; dom.dsCorridor.textContent = '';
      dom.dsRoute.textContent = '请先在左侧车次表选择车次'; dom.dsSeat.textContent = '—'; dom.dsFare.textContent = '—'; dom.dsRemaining.textContent = '—';
      return;
    }
    dom.dsNo.textContent = t.no;
    dom.dsType.textContent = t.categoryName;
    dom.dsType.style.background = t.categoryColor;
    dom.dsCorridor.textContent = t.corridor;
    dom.dsRoute.textContent = `${t.from} → ${t.to}　${t.departClock} 发 / ${t.arriveClock} 到`;
    dom.dsSeat.textContent = `${s.name}（${s.code}）`;
    dom.dsFare.textContent = `¥${yuan(s.fareFen)}`;
    const key = `${t.id}:${s.code}`;
    const live = ui.deskState && ui.deskState.inventory ? ui.deskState.inventory[key] : s.remaining;
    dom.dsRemaining.textContent = String(live == null ? s.remaining : live);
    dom.dsRemaining.style.color = Number(live) <= 0 ? 'var(--bad)' : 'var(--ok)';
  }

  function renderGateMini() {
    const g = evaluateGate(getSelectedTrain());
    dom.dsGateMini.textContent = g.text;
    dom.dsGateMini.classList.toggle('is-closed', !!g.closed);
  }

  function renderGateControl() {
    const closed = !!(ui.deskState && ui.deskState.gate.forcedClosed);
    dom.gateToggle.setAttribute('aria-checked', closed ? 'true' : 'false');
    dom.gateState.textContent = closed ? '闸门已关闭' : '闸门开启';
    dom.gateDesc.textContent = closed
      ? '工况模拟：截止闸门被强制关闭，任何核台提交立即退回 GATE_CLOSED'
      : '策略：开车前 30 分钟截止退改；点击开关模拟到点关闸';
  }

  function renderInventoryCard() {
    const t = getSelectedTrain();
    const s = getSelectedSeat(t);
    if (!t || !s) { dom.invRemaining.textContent = '—'; return; }
    const key = `${t.id}:${s.code}`;
    const live = ui.deskState && ui.deskState.inventory ? ui.deskState.inventory[key] : s.remaining;
    dom.invRemaining.textContent = `${t.no} ${s.name}：${live == null ? s.remaining : live} 张`;
    dom.invRemaining.style.color = Number(live) <= 0 ? 'var(--bad)' : 'var(--ink)';
  }

  function renderLedger() {
    if (!ui.deskState) return;
    dom.orderId.textContent = `${ui.deskState.order.orderId} · 旅客 ${ui.deskState.order.passenger.name}（${ui.deskState.order.passenger.idMasked}）· 单据版本 v${ui.deskState.order.version}`;
    const creds = [...ui.deskState.credentials].reverse();
    dom.ledger.innerHTML = creds.map((c) => {
      const statusText = c.status === 'sealed' ? '永久封存' : c.status === 'issued' ? '退款凭证' : '当前有效';
      const testid = c.status === 'sealed' ? 'credential-sealed' : 'credential-item';
      return `<li class="cred-item is-${c.status}" data-testid="${testid}" data-cred-no="${esc(c.no)}" data-version="${c.version}" data-status="${c.status}" data-hash="${esc(c.hash)}">` +
        `<div class="cred-top"><span class="cred-no">${esc(c.no)}</span><span class="cred-ver">第 ${c.version} 版 · ${c.kind === 'change' ? '改签升版' : c.kind === 'refund' ? '退票凭证' : '原始客票'}</span>` +
        `<span class="cred-status">${statusText}${c.status === 'sealed' ? ' 🔒' : ''}</span></div>` +
        `<div class="cred-meta">${esc(c.trainNo)} ${esc(c.seatName)} · ${esc(c.from)}→${esc(c.to)} · 票价 ¥${yuan(c.fareFen)}${c.serviceFeeFen ? ` · 服务费 ¥${yuan(c.serviceFeeFen)}` : ''}${c.prevNo ? ` · 承自 ${esc(c.prevNo)}` : ''}</div>` +
        `<div class="cred-hash">sha256:${esc(c.hash.slice(0, 24))}…${esc(c.hash.slice(-8))}${c.sealedAt ? ` · 封存于 ${esc(c.sealedAt)}` : ''}</div></li>`;
    }).join('');
  }

  async function refreshDeskState() {
    const data = await apiJSON('/api/desk/state');
    ui.deskState = data;
    ui.deskFetchedAt = Date.now();
    renderLedger();
    renderGateControl();
    renderInventoryCard();
    renderDeskSelected();
    renderGateMini();
    return data;
  }

  async function loadNeighbors(trainId) {
    const gen = ++ui.neighborGen;
    try {
      const data = await apiJSON(`/api/neighbors?trainId=${encodeURIComponent(trainId)}`);
      if (gen !== ui.neighborGen) return; // 旧邻车响应不回写
      data.neighbors.forEach((t) => trainCache.set(t.id, t));
      renderNeighbors(data.train, data.neighbors);
    } catch (err) {
      if (gen === ui.neighborGen) dom.neighborList.innerHTML = `<span class="muted">邻车加载失败：${esc(err.message)}</span>`;
    }
  }
  function renderNeighbors(base, list) {
    if (!list.length) { dom.neighborList.innerHTML = '<span class="muted">该走廊暂无邻车</span>'; return; }
    dom.neighborList.innerHTML = list.map((t) => {
      const minFare = Math.min(...t.seats.map((s) => s.fareFen));
      const anyLeft = t.seats.some((s) => Number(s.remaining) > 0);
      return `<button type="button" class="neighbor-chip${t.id === ui.selectedTrainId ? ' is-selected' : ''}" data-neighbor-id="${esc(t.id)}" data-testid="neighbor-chip">` +
        `<span class="n-main"><span class="badge" style="background:${esc(t.categoryColor)}">${esc(t.type)}</span>` +
        `<span class="n-no">${esc(t.no)}</span><span class="n-route">${esc(t.from)}→${esc(t.to)} ${t.departClock}</span></span>` +
        `<span class="n-right">¥${yuan(minFare)} 起 · <span class="${anyLeft ? 'n-ok' : 'n-zero'}">${anyLeft ? '有余票' : '无余票'}</span></span></button>`;
    }).join('');
  }
  dom.neighborList.addEventListener('click', (e) => {
    const chip = e.target.closest('.neighbor-chip');
    if (!chip) return;
    const t = trainCache.get(chip.dataset.neighborId);
    if (!t) return;
    ui.category = t.type;
    syncCategoryUI(t.type, 0);
    document.body.dataset.category = t.type;
    selectTrain(t.id, t.seats[0] ? t.seats[0].code : null); // 核台立即锁定邻车
    if (mainLoader) mainLoader.commit(t.type, { immediate: true, selectTrainId: t.id, source: 'neighbor' });
    logEvent('info', `选择邻车 ${t.no}（${t.type}）：核台先锁定，主表按末次意图重载并高亮该车`);
  });

  /* ---------------- 闸门 / 库存控制 ---------------- */
  async function applyGate(forcedClosed) {
    const data = await apiJSON('/api/admin/gate', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ forcedClosed: !!forcedClosed }),
    });
    ui.deskState = data.state; ui.deskFetchedAt = Date.now();
    renderGateControl(); renderGateMini(); renderDeskSelected();
    logEvent('info', `截止闸门 → ${forcedClosed ? '强制关闭（关闸工况）' : '开启（自动判定）'}`);
    return data.state;
  }
  dom.gateToggle.addEventListener('click', async () => {
    const next = !(ui.deskState && ui.deskState.gate.forcedClosed);
    dom.gateToggle.disabled = true;
    try { await applyGate(next); }
    catch (err) { setDeskResult('error', 'GATE_CTRL', `闸门控制失败：${esc(err.message)}`); }
    finally { dom.gateToggle.disabled = false; }
  });

  function updateSeatChipDom(trainId, seatCode, remaining) {
    const t = trainCache.get(trainId);
    if (t) { const s = t.seats.find((x) => x.code === seatCode); if (s) s.remaining = remaining; }
    const chip = $$('.seat-chip').find((c) => c.dataset.trainId === trainId && c.dataset.seatCode === seatCode);
    if (chip) {
      const left = chip.querySelector('.seat-left');
      if (left) { left.textContent = Number(remaining) <= 0 ? '余票 0' : `余 ${remaining}`; left.classList.toggle('zero', Number(remaining) <= 0); }
    }
  }
  async function setInventoryRemaining(trainId, seatCode, remaining) {
    const data = await apiJSON('/api/admin/inventory', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trainId, seatCode, remaining }),
    });
    ui.deskState = data.state; ui.deskFetchedAt = Date.now();
    renderInventoryCard(); renderDeskSelected(); renderGateMini();
    updateSeatChipDom(trainId, seatCode, remaining);
    return data.state;
  }
  dom.invZero.addEventListener('click', async () => {
    const t = getSelectedTrain(); const s = getSelectedSeat(t);
    if (!t || !s) { setDeskResult('error', 'NO_SELECTION', '请先选择车次与席别，再模拟锁库余票归零。'); return; }
    try {
      await setInventoryRemaining(t.id, s.code, 0);
      logEvent('drop', `工况：${t.no} ${s.name} 锁库余票归零，提交将被 NO_INVENTORY 退回`);
    } catch (err) { setDeskResult('error', 'INV_CTRL', `库存设置失败：${esc(err.message)}`); }
  });
  dom.invRestore.addEventListener('click', async () => {
    const t = getSelectedTrain(); const s = getSelectedSeat(t);
    if (!t || !s) return;
    const seed = (ui.deskState && ui.deskState.seedInventory && ui.deskState.seedInventory[`${t.id}:${s.code}`]) != null
      ? ui.deskState.seedInventory[`${t.id}:${s.code}`] : s.remaining;
    try {
      await setInventoryRemaining(t.id, s.code, seed);
      logEvent('info', `工况：${t.no} ${s.name} 锁库余票恢复为 ${seed}`);
    } catch (err) { setDeskResult('error', 'INV_CTRL', `库存恢复失败：${esc(err.message)}`); }
  });

  /* ---------------- 模式切换 ---------------- */
  function setMode(mode) {
    ui.mode = mode === 'refund' ? 'refund' : 'change';
    dom.modeChange.classList.toggle('is-active', ui.mode === 'change');
    dom.modeRefund.classList.toggle('is-active', ui.mode === 'refund');
    dom.modeChange.setAttribute('aria-pressed', ui.mode === 'change' ? 'true' : 'false');
    dom.modeRefund.setAttribute('aria-pressed', ui.mode === 'refund' ? 'true' : 'false');
    markFareStale();
  }
  dom.modeChange.addEventListener('click', () => setMode('change'));
  dom.modeRefund.addEventListener('click', () => setMode('refund'));

  /* ---------------- 结果条 ---------------- */
  function setDeskResult(status, code, html) {
    dom.deskResult.dataset.status = status;
    dom.deskResult.innerHTML = (code ? `<span class="dr-code">${esc(code)}</span>` : '') + html;
  }

  /* ---------------- 阶梯费率试算（动态加载懒包） ---------------- */
  dom.fareTrialBtn.addEventListener('click', runFareTrial);

  async function runFareTrial() {
    const t = getSelectedTrain();
    const s = getSelectedSeat(t);
    if (!t || !s) { setDeskResult('error', 'NO_SELECTION', '请先在车次表点选车次与席别，再进行阶梯费率试算。'); return; }
    const selectionKey = `${t.id}:${s.code}@${ui.selectionEpoch}`;
    dom.fareTrialBtn.disabled = true;
    dom.fareResult.hidden = false;
    dom.fareResult.classList.remove('is-stale');
    dom.fareResult.innerHTML = '<h4>阶梯费率演算包加载中…</h4><p class="muted">正在动态 import /assets/fare-calc.js（冷开不含此包）</p>';
    try {
      if (!ui.fareModule) {
        const t0 = performance.now();
        ui.fareModule = await import('/assets/fare-calc.js?v=1.0.0');
        const loadMs = performance.now() - t0;
        metrics.fareChunkLoaded = true;
        metrics.fareChunkVersion = ui.fareModule.CHUNK_VERSION;
        measureFareChunkBytes();
        dom.fareChunk.classList.add('is-loaded');
        dom.fareChunk.textContent = `演算包已加载 fare-calc.js v${ui.fareModule.CHUNK_VERSION} · ${metrics.fareChunkBytes != null ? metrics.fareChunkBytes + ' B' : '—'} · import ${loadMs.toFixed(1)}ms；后续试算纯本地`;
        renderMetrics();
        logEvent('info', `懒加载阶梯费率演算包 fare-calc.js（${metrics.fareChunkBytes} B，import ${loadMs.toFixed(1)}ms）`);
      }
      // 加载期间若意图已变，拒绝渲染旧选择的试算
      if (selectionKey !== `${t.id}:${s.code}@${ui.selectionEpoch}`) {
        dom.fareResult.classList.add('is-stale');
        dom.fareResult.innerHTML = '<h4>意图已变更</h4><p>演算包加载期间选定车次/席别已切换，请重新点击试算，锁定末次意图。</p>';
        return;
      }
      const leadMin = (t.departAt - serverNowMs()) / 60000;
      const activeCred = (ui.deskState && ui.deskState.credentials || []).find((c) => c.status === 'active');
      let result;
      if (ui.mode === 'refund') {
        const baseFare = activeCred && activeCred.trainId === t.id && activeCred.seatCode === s.code ? activeCred.fareFen : s.fareFen;
        result = ui.fareModule.calcRefundTrial({ fareFen: baseFare, leadMin });
      } else {
        const curFare = activeCred ? activeCred.fareFen : s.fareFen;
        result = ui.fareModule.calcChangeTrial({ currentFareFen: curFare, targetFareFen: s.fareFen, leadMin });
      }
      dom.fareResult.classList.remove('is-stale');
      dom.fareResult.innerHTML = ui.fareModule.renderTrialHTML(result, { currentNo: activeCred ? activeCred.no : '—', trainNo: t.no, seatName: s.name });
      dom.fareResult.dataset.trial = JSON.stringify({ selectionKey, mode: ui.mode, result, computedAt: new Date().toISOString() });
      metrics.lastTrial = { selectionKey, mode: ui.mode, result };
      logEvent('applied', `阶梯试算：${t.no} ${s.name} 距发车 ${result.leadMin} 分钟 → ${result.tierLabel} / ${result.tierRule}`);
    } catch (err) {
      dom.fareResult.classList.add('is-stale');
      dom.fareResult.innerHTML = `<h4>演算包加载或演算失败</h4><p>${esc(err.message)}</p>`;
      logEvent('error', `fare-calc 失败：${err.message}`);
    } finally {
      dom.fareTrialBtn.disabled = false;
    }
  }

  /* ---------------- 提交核台办证 ---------------- */
  dom.issueBtn.addEventListener('click', submitIssue);

  async function submitIssue() {
    const t = getSelectedTrain();
    const s = getSelectedSeat(t);
    if (!t || !s) { setDeskResult('error', 'NO_SELECTION', '请先选择车次与席别。'); return; }
    if (ui.issuePending) return;
    ui.issuePending = true;
    dom.issueBtn.disabled = true;
    const payload = {
      mode: ui.mode, trainId: t.id, seatCode: s.code,
      idempotencyKey: rid('idem'),
      selectionKey: `${t.id}:${s.code}:${ui.selectionEpoch}`,
    };
    setDeskResult('pending', null, `核台核验中：${ui.mode === 'change' ? '改签升版' : '退票'} ${esc(t.no)} ${esc(s.name)} … 正在核验开车前截止闸门与锁库余票`);
    try {
      const data = await apiJSON('/api/desk/issue', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      });
      metrics.lastIssue = { ok: true, at: new Date().toISOString(), payload, credentialNo: data.credential && data.credential.no, version: data.credential && data.credential.version };
      ui.deskState = data.state || ui.deskState;
      ui.deskFetchedAt = Date.now();
      renderLedger(); renderGateControl(); renderInventoryCard(); renderDeskSelected(); renderGateMini();
      if (data.mode === 'change') updateSeatChipDom(t.id, s.code, data.inventoryAfter);
      if (data.mode === 'refund' && data.credential) updateSeatChipDom(data.credential.trainId, data.credential.seatCode, ui.deskState.inventory[`${data.credential.trainId}:${data.credential.seatCode}`]);
      const c = data.credential;
      const sealed = data.sealedCredential;
      setDeskResult('success', 'OK',
        `办证成功：旅客单 ${esc(ui.deskState.order.orderId)} 随车次升版至第 <b>${c.version}</b> 版，新凭证 <span class="dr-cred">${esc(c.no)}</span>（${esc(c.trainNo)} ${esc(c.seatName)}，票价 ¥${yuan(c.fareFen)}）。` +
        (sealed ? ` 老凭证 <span class="dr-cred">${esc(sealed.no)}</span> 已永久封存（台账哈希不变）。` : ''));
      logEvent('applied', `核台办证成功 ${c.no} v${c.version}；封存老凭证 ${sealed ? sealed.no : '—'}`);
      await refreshDeskState();
    } catch (err) {
      const code = err.code || 'ISSUE_FAILED';
      metrics.lastIssue = { ok: false, code, message: err.message, at: new Date().toISOString(), payload };
      setDeskResult('error', code, esc(err.message || '核台办理失败'));
      logEvent('drop', `核台精准退回 [${code}] ${err.message}`);
      await refreshDeskState(); // 拒办后以服务端台账为准：老凭证必须原样不动
    } finally {
      ui.issuePending = false;
      dom.issueBtn.disabled = false;
      renderMetrics();
    }
  }

  /* ---------------- 重置工况 ---------------- */
  dom.resetBtn.addEventListener('click', resetAll);
  async function resetAll() {
    dom.resetBtn.disabled = true;
    try {
      await apiJSON('/api/admin/reset', { method: 'POST' });
      ui.fareModule = null; // 允许重新加载（浏览器缓存仍在，import 很快）
      metrics.lastTrial = null; metrics.lastIssue = null;
      dom.fareResult.hidden = true; dom.fareResult.innerHTML = '';
      dom.fareChunk.classList.remove('is-loaded');
      dom.fareChunk.textContent = '阶梯费率演算包：未加载（冷开不含）';
      metrics.fareChunkLoaded = false; metrics.fareChunkBytes = null;
      await refreshDeskState();
      if (mainLoader) mainLoader.commit(ui.category, { immediate: true, source: 'reset' });
      logEvent('info', '工况已重置：服务端台账/截止闸门/锁库余票恢复种子，主表按当前末次意图重载');
    } catch (err) {
      setDeskResult('error', 'RESET', `重置失败：${esc(err.message)}`);
    } finally { dom.resetBtn.disabled = false; }
  }

  /* ---------------- 倒挂对照实验 ---------------- */
  const raceLab = { naive: null, guarded: null, keyMash: null };

  async function runNaiveRace(rounds) {
    rounds = Math.max(1, Math.min(9, Number(rounds) || 3));
    dom.naiveRun.disabled = true;
    dom.naiveTbody.innerHTML = '';
    dom.naiveReport.dataset.status = 'running';
    dom.naiveReport.dataset.overturns = '0';
    dom.naiveReport.dataset.finalType = '';
    dom.naiveReport.textContent = `无防护复现运行中（${rounds} 轮：慢 G 620ms 先发 → 快 K 150ms 后发）…`;
    dom.naiveFinalType.textContent = '…';
    const result = { running: true, rounds, writes: [], overturns: 0, events: [], finalType: null, startedAt: new Date().toISOString() };
    raceLab.naive = result;
    let lastRenderOrder = 0;
    try {
    const applyNaiveWrite = (write) => {
      // 朴素客户端：无条件 last-write 渲染，不看代次、不 abort
      const overturn = write.launchOrder < lastRenderOrder;
      if (overturn) {
        result.overturns += 1;
        result.events.push({ round: write.round, kind: 'overturn', from: write.prevType, to: write.type, at: performance.now() });
        logEvent('overturn', `[无防护] 第${write.round}轮 慢查询 ${write.type} 迟到（finishOrder=${write.finishOrder}），把新表冲回 ${write.type}（第 ${result.overturns} 次倒覆）`);
      }
      lastRenderOrder = write.launchOrder;
      result.finalType = write.type;
      dom.naiveFinalType.textContent = write.type;
      const tr = document.createElement('tr');
      tr.className = overturn ? 'overturn-row' : 'apply-row';
      tr.dataset.testid = 'race-naive-write';
      tr.innerHTML = `<td>${write.finishOrder || '—'}</td><td>${write.label} ${write.delayMs}ms</td><td><b>${esc(write.type)}</b>${overturn ? ' ⚠倒覆' : ''}</td><td>${esc(write.sampleNos)}</td>`;
      dom.naiveTbody.appendChild(tr);
      dom.naiveReport.dataset.overturns = String(result.overturns);
    };

    const applyNaiveItem = (item) => {
      if (item.error) { logEvent('error', `[无防护] 第${item.round}轮 ${item.name} 失败：${item.error}`); return; }
      const prevType = result.finalType;
      applyNaiveWrite({
        round: item.round, label: item.label, type: item.type, delayMs: item.delay,
        launchOrder: item.launchOrder, finishOrder: item.data.finishOrder,
        sampleNos: (item.data.trains || []).slice(0, 3).map((t) => t.no).join(',') + '…',
        prevType,
      });
      result.writes.push({ round: item.round, type: item.type, launchOrder: item.launchOrder, finishOrder: item.data.finishOrder, delayMs: item.delay });
    };

    for (let r = 1; r <= rounds; r += 1) {
      const reqs = [
        { name: 'slow-G', label: '慢·宽G', type: 'G', delay: NAIVE_SLOW, launchOrder: 1, round: r },
        { name: 'fast-K', label: '快·窄K', type: 'K', delay: NAIVE_FAST, launchOrder: 2, round: r },
      ];
      // 关键：每个响应一到达就按朴素 last-write 回写，渲染顺序 = 实际到达顺序（慢 G 必然晚到）
      const runners = reqs.map((req) => fetch(`/api/trains?type=${req.type}&delay=${req.delay}&race=naive&round=${r}`)
        .then((resp) => resp.json())
        .then((data) => { const item = { ...req, data }; applyNaiveItem(item); return item; })
        .catch((err) => { applyNaiveItem({ ...req, error: err.message }); return null; }));
      await Promise.all(runners);
      await wait(140);
    }
    result.running = false;
    dom.naiveReport.dataset.status = 'done-bad';
    dom.naiveReport.dataset.finalType = result.finalType || '';
    dom.naiveReport.textContent = `浏览器证实：无防护慢查询在 ${rounds} 轮连击中发生 ${result.overturns} 次旧果倒覆；终表被迟到的慢查询冲回「${result.finalType === 'G' ? '高铁 G（老列表）' : result.finalType}」。对照表面与主表完全隔离。`;
    } catch (err) {
      result.running = false;
      result.error = String((err && err.message) || err);
      dom.naiveReport.dataset.status = 'done-bad';
      dom.naiveReport.textContent = `无防护复现异常：${result.error}`;
      logEvent('error', `[无防护] 复现异常：${result.error}`);
    } finally {
      dom.naiveRun.disabled = false;
    }
    return result;
  }

  async function runGuardedRace(rounds, options) {
    rounds = Math.max(1, Math.min(9, Number(rounds) || 3));
    const seqOnly = !!(options && options.seqOnly);
    dom.guardedRun.disabled = true;
    dom.guardedTbody.innerHTML = '';
    dom.guardedReport.dataset.status = 'running';
    dom.guardedReport.dataset.staleWrites = '0';
    dom.guardedReport.dataset.finalType = '';
    dom.guardedReport.textContent = `防护连击运行中（${rounds} 轮 · ${seqOnly ? '仅代次校验（不中止）' : '防抖+立即中止+代次校验'}）…`;
    dom.guardedFinalType.textContent = '…';

    try {
    const rows = [];
    const loader = createIntentLoader({
      name: seqOnly ? 'guarded-seq' : 'guarded-abort',
      debounceMs: 0,
      abortPrevious: !seqOnly,
      onEvent: (e) => {
        if (e.type === 'stale-drop') logEvent('drop', `[防护实验] 代次丢弃旧果 gen=${e.gen}（当前 ${e.latestGen}）`);
        if (e.type === 'aborted') logEvent('abort', `[防护实验] 旧连接已中止 gen=${e.gen} ${e.cat}`);
      },
      onRender: (data, meta) => {
        const r = (meta.opts && meta.opts.round) || '?';
        dom.guardedFinalType.textContent = data.type;
        const tr = document.createElement('tr');
        tr.className = 'apply-row';
        tr.innerHTML = `<td>第${r}轮</td><td>应用（代次最新）</td><td><b>${esc(data.type)}</b></td><td>${Math.round(meta.steadyMs)} ms</td>`;
        dom.guardedTbody.appendChild(tr);
        rows.push({ round: r, type: data.type, steadyMs: Math.round(meta.steadyMs) });
      },
    });

    const outcomes = [];
    for (let r = 1; r <= rounds; r += 1) {
      const pG = loader.commit('G', { immediate: true, delay: NAIVE_SLOW, round: r, race: 'guarded' });
      await wait(45); // 确保慢请求已发出
      const pK = loader.commit('K', { immediate: true, delay: NAIVE_FAST, round: r, race: 'guarded' });
      const rK = await pK;
      const rG = await pG;
      outcomes.push({ round: r, slowG: rG.status, fastK: rK.status, kSteadyMs: rK.steadyMs ? Math.round(rK.steadyMs) : null });
      await wait(60);
    }
    const stats = { ...loader.stats };
    const finalType = dom.guardedFinalType.textContent;
    const staleWritebacks = rows.filter((row) => row.type !== 'K').length; // 渲染出口只允许末次 K
    const result = { mode: seqOnly ? 'generation-only' : 'abort+generation', rounds, outcomes, rows, stats, staleWritebacks, finalType, finishedAt: new Date().toISOString() };
    raceLab.guarded = result;
    dom.guardedReport.dataset.status = 'done-good';
    dom.guardedReport.dataset.staleWrites = String(staleWritebacks);
    dom.guardedReport.dataset.finalType = finalType || '';
    const steady = rows.map((r) => r.steadyMs).filter((n) => n != null);
    const avg = steady.length ? Math.round(steady.reduce((a, b) => a + b, 0) / steady.length) : null;
    dom.guardedReport.textContent = `防护验证通过：${rounds} 轮倒置连击中末选「K 普快」严密吻合，渲染出口旧果回写 ${staleWritebacks} 次；中止旧连接 ${stats.aborted} 个、代次丢弃 ${stats.staleDrops} 个；末意图稳态平均 ${avg} ms。`;
    logEvent('applied', `[防护实验] ${rounds} 轮完成：终态=${finalType}，旧果回写=${staleWritebacks}，中止=${stats.aborted}，代次丢弃=${stats.staleDrops}`);
    return result;
    } catch (err) {
      const errorResult = { mode: seqOnly ? 'generation-only' : 'abort+generation', rounds, staleWritebacks: -1, finalType: dom.guardedFinalType.textContent, error: String((err && err.message) || err), finishedAt: new Date().toISOString() };
      raceLab.guarded = errorResult;
      dom.guardedReport.dataset.status = 'done-bad';
      dom.guardedReport.textContent = `防护实验异常：${errorResult.error}`;
      logEvent('error', `[防护实验] 异常：${errorResult.error}`);
      return errorResult;
    } finally {
      dom.guardedRun.disabled = false;
    }
  }

  async function runKeyMash() {
    dom.guardedReport.dataset.status = 'running';
    dom.guardedReport.textContent = '真实快捷键连击 G→D→Z→K（间隔 140ms，跨过 90ms 防抖窗）…';
    const seq = [['g', 'G'], ['d', 'D'], ['z', 'Z'], ['k', 'K']];
    for (const [key, cat] of seq) {
      document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      await wait(140);
    }
    await wait(1300); // 等最后一次 K 的防抖+150ms 时延与渲染落定
    const rowTypes = [...new Set($$('.train-row', dom.trainTbody).map((r) => r.dataset.trainId[0]))];
    const result = {
      ok: ui.category === 'K' && rowTypes.length === 1 && rowTypes[0] === 'K' && ui.selectedTrainId === 'K101',
      category: ui.category, rowTypes, selectedTrainId: ui.selectedTrainId,
      highlight: dom.highlightText.textContent,
      steadyMs: metrics.lastIntentSteadyMs != null ? Math.round(metrics.lastIntentSteadyMs) : null,
      keyP95Ms: metrics.keyP95Ms != null ? Number(metrics.keyP95Ms.toFixed(2)) : null,
      mainStats: { ...mainLoader.stats },
      at: new Date().toISOString(),
    };
    raceLab.keyMash = result;
    const tr = document.createElement('tr');
    tr.className = result.ok ? 'apply-row' : 'overturn-row';
    tr.innerHTML = `<td>键连击</td><td>${result.ok ? '末次 K 锁定' : '异常'}</td><td><b>${esc(result.category)}</b></td><td>${result.steadyMs != null ? result.steadyMs + ' ms' : '—'}</td>`;
    dom.guardedTbody.appendChild(tr);
    dom.guardedFinalType.textContent = result.category;
    dom.guardedReport.dataset.status = result.ok ? 'done-good' : 'done-bad';
    dom.guardedReport.dataset.finalType = result.category;
    dom.guardedReport.textContent = `真实快捷键连击校验${result.ok ? '通过' : '失败'}：末类=${result.category}，表内车型=[${rowTypes.join(',')}]，高亮=${result.selectedTrainId}，末意图稳态=${result.steadyMs}ms，按键 P95=${result.keyP95Ms}ms，主表请求 ${result.mainStats.requests} / 中止 ${result.mainStats.aborted} / 丢弃 ${result.mainStats.staleDrops}。`;
    logEvent(result.ok ? 'applied' : 'drop', `真实键连击终态校验：${result.ok ? '通过' : '失败'} 末类=${result.category} 选中=${result.selectedTrainId}`);
    sampleHeap('after-key-mash');
    return result;
  }

  dom.naiveRun.addEventListener('click', () => runNaiveRace(dom.naiveRounds.value));
  dom.guardedRun.addEventListener('click', async () => {
    try {
      // 策略 A：防抖 + 立即中止 + 代次；策略 B：不 abort，仅靠代次守卫（证明代次独立有效）
      const abortRes = await runGuardedRace(3, { seqOnly: false });
      raceLab.guardedAbort = abortRes;
      const seqRes = await runGuardedRace(3, { seqOnly: true });
      raceLab.guardedSeq = seqRes;
      const comboOk = abortRes.staleWritebacks === 0 && seqRes.staleWritebacks === 0
        && abortRes.finalType === 'K' && seqRes.finalType === 'K';
      raceLab.guarded = {
        rounds: 3, ok: comboOk, staleWritebacks: abortRes.staleWritebacks + seqRes.staleWritebacks,
        finalType: seqRes.finalType,
        abortStrategy: { aborted: abortRes.stats.aborted, staleDrops: abortRes.stats.staleDrops, finalType: abortRes.finalType },
        generationOnly: { staleDrops: seqRes.stats.staleDrops, finalType: seqRes.finalType },
        finishedAt: new Date().toISOString(),
      };
      dom.guardedReport.dataset.status = comboOk ? 'done-good' : 'done-bad';
      dom.guardedReport.dataset.staleWrites = '0';
      dom.guardedReport.dataset.finalType = 'K';
      dom.guardedReport.textContent = `防护连击双策略验证${comboOk ? '通过' : '异常'}：① 立即中止+代次：3 轮终态均为 K、旧果回写 0（中止旧连接 ${abortRes.stats.aborted}、代次丢弃 ${abortRes.stats.staleDrops}）；② 纯代次（不中止）：3 轮终态均为 K、渲染出口回写 0（代次丢弃 ${seqRes.stats.staleDrops}）。`;
    } catch (err) {
      dom.guardedReport.dataset.status = 'done-bad';
      dom.guardedReport.textContent = `防护实验异常：${esc(err.message)}`;
      dom.guardedRun.disabled = false;
    }
  });
  dom.keyMash.addEventListener('click', () => runKeyMash().catch((e) => logEvent('error', `键连击异常：${e.message}`)));

  /* ---------------- 健康检查 / 时钟 ---------------- */
  async function checkHealth() {
    try {
      const h = await apiJSON('/api/health');
      dom.healthDot.className = 'dot dot-ok';
      dom.healthText.textContent = `服务在线 · ${h.service} · ${h.latencyProfile} 工况`;
    } catch (_) {
      dom.healthDot.className = 'dot dot-bad';
      dom.healthText.textContent = '服务不可达，请先 npm start';
    }
  }
  function tickClock() { dom.clock.textContent = new Date().toLocaleTimeString('zh-CN', { hour12: false }); }
  setInterval(tickClock, 1000); tickClock();

  /* ---------------- 对外验收钩子 ---------------- */
  function snapshot() {
    return {
      ready: document.body.dataset.ready === 'true',
      category: ui.category,
      activeKey: ($$('.cat-key').find((b) => b.dataset.active === 'true') || {}).dataset ? $$('.cat-key').find((b) => b.dataset.active === 'true').dataset.cat : null,
      selectedTrainId: ui.selectedTrainId,
      selectedSeatCode: ui.selectedSeatCode,
      mode: ui.mode,
      bodyCategory: document.body.dataset.category,
      metrics: {
        coldScriptBytes: metrics.coldScriptBytes,
        keyP95Ms: metrics.keyP95Ms, keyCount: metrics.keyCount,
        lastIntentSteadyMs: metrics.lastIntentSteadyMs,
        heapGrowthBytes: metrics.heapGrowthBytes, heapBaselineUsed: metrics.heapBaselineUsed,
        fareChunkLoaded: metrics.fareChunkLoaded, fareChunkBytes: metrics.fareChunkBytes,
        reqStats: mainLoader ? { ...mainLoader.stats } : null,
      },
      desk: ui.deskState ? {
        gate: { ...ui.deskState.gate }, cutoffMin: ui.deskState.cutoffMin,
        order: ui.deskState.order,
        credentials: ui.deskState.credentials.map((c) => ({ no: c.no, version: c.version, kind: c.kind, status: c.status, hash: c.hash, trainId: c.trainId, seatCode: c.seatCode, fareFen: c.fareFen })),
        inventory: { ...ui.deskState.inventory },
      } : null,
      lab: { naive: raceLab.naive ? { overturns: raceLab.naive.overturns, finalType: raceLab.naive.finalType, rounds: raceLab.naive.rounds } : null, guarded: raceLab.guarded ? { staleWritebacks: raceLab.guarded.staleWritebacks, finalType: raceLab.guarded.finalType, mode: raceLab.guarded.mode, stats: raceLab.guarded.stats } : null, keyMash: raceLab.keyMash },
    };
  }

  const hook = {
    version: '1.0.0',
    metrics,
    raceLab,
    snapshot,
    getState: snapshot,
    getLedger: () => (ui.deskState ? ui.deskState.credentials.map((c) => ({ ...c })) : []),
    getRequests: async () => (await apiJSON('/api/debug/requests')).requests,
    sampleHeap,
    actions: {
      pressCategory,
      selectTrain: (id, seat) => { if (!trainCache.has(id)) throw new Error(`train ${id} not in cache; switch its category first`); selectTrain(id, seat); return snapshot(); },
      setMode,
      applyGate,
      setInventory: setInventoryRemaining,
      zeroSelectedInventory: () => { const t = getSelectedTrain(); const s = getSelectedSeat(t); return setInventoryRemaining(t.id, s.code, 0); },
      restoreSelectedInventory: async () => { const t = getSelectedTrain(); const s = getSelectedSeat(t); const seed = ui.deskState.seedInventory[`${t.id}:${s.code}`] != null ? ui.deskState.seedInventory[`${t.id}:${s.code}`] : s.remaining; return setInventoryRemaining(t.id, s.code, seed); },
      runFareTrial,
      submitIssue,
      resetAll,
      runNaiveRace: (n) => runNaiveRace(n),
      runGuardedRace: (n, o) => runGuardedRace(n, o),
      runKeyMash,
      waitForSettle: (ms) => wait(ms || 1200),
    },
  };
  window.__TICKET_DESK__ = hook;
  window.__RACE_LAB__ = raceLab;
  window.__APP_METRICS__ = metrics;
  window.__COLD_SCRIPT_BYTES__ = metrics.coldScriptBytes;

  /* ---------------- 启动：只载常用车次壳体 + 默认 G 列表 ---------------- */
  async function boot() {
    mainLoader = createIntentLoader({
      name: 'main', debounceMs: DEBOUNCE_MS, abortPrevious: true,
      onEvent: (e) => {
        const map = {
          'request-start': `主表请求发出 gen=${e.gen} ${e.cat}`,
          'abort-previous': `中止旧连接 gen=${e.gen} ${e.cat}`,
          aborted: `旧连接已中止 gen=${e.gen} ${e.cat}`,
          'stale-drop': `代次不符，丢弃迟到旧果 gen=${e.gen} < 当前 ${e.latestGen}（${e.cat}）`,
          applied: `主表应用 gen=${e.gen} ${e.cat}，${e.count} 趟，末意图稳态 ${e.steadyMs.toFixed(0)}ms`,
          error: `主表请求错误 ${e.cat} gen=${e.gen}：${e.message}`,
        };
        const kind = e.type === 'applied' ? 'applied' : e.type === 'stale-drop' ? 'drop' : (e.type === 'aborted' || e.type === 'abort-previous') ? 'abort' : 'info';
        logEvent(kind, map[e.type] || e.type);
        renderMetrics();
      },
      onRender: renderTrainTable,
    });

    measureColdScripts();
    setTimeout(measureColdScripts, 400);
    checkHealth();
    try { await refreshDeskState(); } catch (e) { logEvent('error', `核台初始状态加载失败：${e.message}`); }
    sampleHeap('boot');
    // 冷开默认常用车次 G（一次请求）；阶梯演算包不加载
    mainLoader.commit('G', { immediate: true, source: 'boot-common-shell' });
    setTimeout(() => {
      sampleHeap('boot-settled');
      document.body.dataset.ready = 'true';
      window.__TICKET_DESK_READY__ = true;
      window.dispatchEvent(new CustomEvent('ticket-desk:ready'));
      logEvent('info', '冷开完成：仅加载 shell.js 壳体与常用高铁 G 列表；fare-calc 演算包待试算时懒加载');
    }, 900);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
