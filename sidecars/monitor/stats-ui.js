/**
 * Embedded Usage Statistics tab controller for Context Monitor.
 * Mounts inside `#cm-tab-usage` in `index.html` and loads `/api/stats` lazily
 * only when the user clicks the Usage tab.
 */
(() => {
  const sharedUi = globalThis.__ContextMonitorUiUtils || {};
  const esc = sharedUi.esc || ((s) => String(s ?? ''));
  const fmtExact = sharedUi.fmtExact || ((n) => String(Math.round(Number(n) || 0)));
  const niceScaleMax = sharedUi.niceScaleMax || ((v) => Math.max(1, Number(v) || 1));

  const CURRENCY_SYMBOLS = { USD: '$', PHP: '₱', EUR: '€' };

  function fmtCompact(n) {
    const v = Math.max(0, Number(n) || 0);
    if (v >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(1).replace(/\.0$/, '')}B`;
    if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
    if (v >= 1_000) return `${(v / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
    return String(Math.round(v));
  }

  function fmtMoney(usdAmount, currency, fxRates) {
    const cur = CURRENCY_SYMBOLS[currency] ? currency : 'USD';
    const rate = Number(fxRates?.[cur]) || 1;
    const val = Math.max(0, (Number(usdAmount) || 0) * rate);
    const sym = CURRENCY_SYMBOLS[cur];
    if (val >= 1000) {
      return `${sym}${val.toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;
    }
    if (val >= 100) {
      return `${sym}${val.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    }
    if (val > 0 && val < 0.01) {
      return `${sym}${val.toFixed(4)}`;
    }
    return `${sym}${val.toFixed(2)}`;
  }

  function fmtShortDate(dateKey) {
    if (!dateKey || !/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return dateKey || '';
    const [y, m, d] = dateKey.split('-').map(Number);
    const dt = new Date(y, m - 1, d);
    return dt.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  }

  function fmtRelativeTime(tsMs) {
    if (!tsMs) return '';
    const diffSec = Math.max(0, Math.floor((Date.now() - tsMs) / 1000));
    if (diffSec < 60) return 'just now';
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
    return `${Math.floor(diffSec / 86400)}d ago`;
  }

  function createStatsUi(env = {}) {
    const win = env.window ?? (typeof window !== 'undefined' ? window : undefined);
    const doc = env.document ?? win?.document ?? (typeof document !== 'undefined' ? document : undefined);
    if (!win || !doc) throw new Error('createStatsUi requires window and document');

    const rootEl = env.rootEl ?? doc.getElementById('cm-tab-usage');
    const getFetch =
      typeof env.getFetch === 'function'
        ? env.getFetch
        : () =>
            env.fetch ??
            (win.sidecar?.fetch ? win.sidecar.fetch.bind(win.sidecar) : win.fetch?.bind(win));
    const getConvId =
      typeof env.getConvId === 'function'
        ? env.getConvId
        : () => win.sidecar?.conversationId || '';
    const setT = env.setTimeout ?? win.setTimeout?.bind(win) ?? setTimeout;
    const clearT = env.clearTimeout ?? win.clearTimeout?.bind(win) ?? clearTimeout;
    const now = typeof env.now === 'function' ? env.now : () => Date.now();

    const $ = (id) => doc.getElementById(id);

    const state = {
      active: false,
      loadedOnce: false,
      lastFetchMs: 0,
      stats: null,
      activeWorkspacePath: '',
      scanning: false,
      progress: { scanned: 0, total: 0 },
      error: '',
      range: '7d',
      customStart: '',
      customEnd: '',
      project: 'all',
      currency: 'USD',
      metric: 'tokens',
      tab: 'models',
      sort: 'tokens',
      expandedKeys: new Set(),
    };

    let pollTimer = 0;
    let reqSeq = 0;
    let destroyed = false;

    function hideTooltip() {
      const tip = $('stats-tooltip');
      if (tip) tip.classList.add('hidden');
    }

    function showTooltip(html, anchorEl, clientX, clientY) {
      const tip = $('stats-tooltip');
      if (!tip || !html) return;
      tip.innerHTML = html;
      tip.classList.remove('hidden');
      tip.style.left = '0px';
      tip.style.top = '0px';
      const rect = tip.getBoundingClientRect();
      const margin = 8;
      const vw = win.innerWidth || 600;
      const vh = win.innerHeight || 600;
      let x;
      let y;
      if (Number.isFinite(clientX) && Number.isFinite(clientY)) {
        x = clientX - rect.width / 2;
        y = clientY - rect.height - 12;
        if (y < margin) y = clientY + 14;
      } else if (anchorEl) {
        const ar = anchorEl.getBoundingClientRect();
        x = ar.left + ar.width / 2 - rect.width / 2;
        y = ar.top - rect.height - 8;
        if (y < margin) y = ar.bottom + 8;
      } else {
        return;
      }
      x = Math.max(margin, Math.min(vw - rect.width - margin, x));
      y = Math.max(margin, Math.min(vh - rect.height - margin, y));
      tip.style.left = `${Math.round(x)}px`;
      tip.style.top = `${Math.round(y)}px`;
    }

    async function fetchStats({ forceRefresh = false } = {}) {
      if (destroyed) return;
      const fetchFn = getFetch();
      if (!fetchFn) return;

      clearT(pollTimer);
      pollTimer = 0;
      const mySeq = ++reqSeq;
      const refreshBtn = $('stats-refresh-btn');
      if (forceRefresh && refreshBtn) refreshBtn.classList.add('spinning');

      const qs = new URLSearchParams();
      qs.set('range', state.range);
      qs.set('project', state.project);
      if (state.range === 'custom') {
        if (state.customStart) qs.set('startDate', state.customStart);
        if (state.customEnd) qs.set('endDate', state.customEnd);
      }
      if (forceRefresh) qs.set('forceRefresh', '1');
      const convId = getConvId();
      if (convId) qs.set('conversationId', convId);

      try {
        const res = await fetchFn(`/api/stats?${qs.toString()}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (destroyed || mySeq !== reqSeq) return;

        state.loadedOnce = true;
        state.lastFetchMs = now();
        state.scanning = Boolean(data.scanning);
        state.progress = data.progress || { scanned: 0, total: 0 };
        state.error = data.error || '';
        if (data.activeWorkspacePath) state.activeWorkspacePath = data.activeWorkspacePath;

        if (data.stats) {
          state.stats = data.stats;
          if (data.stats.meta?.preferences?.currency) {
            state.currency = data.stats.meta.preferences.currency;
          }
          if (!state.customStart) state.customStart = data.stats.meta?.startDate || '';
          if (!state.customEnd) state.customEnd = data.stats.meta?.endDate || '';
        }

        render();

        if (state.scanning && state.active) {
          pollTimer = setT(() => fetchStats({ forceRefresh: false }), 750);
        }
      } catch (err) {
        if (destroyed || mySeq !== reqSeq) return;
        state.scanning = false;
        state.error = err?.message || 'Failed to load usage statistics';
        render();
      } finally {
        if (refreshBtn && !state.scanning) refreshBtn.classList.remove('spinning');
      }
    }

    async function persistCurrency(currency) {
      state.currency = currency;
      render();
      const fetchFn = getFetch();
      if (!fetchFn) return;
      try {
        await fetchFn('/api/stats/preferences', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ currency }),
        });
      } catch {
        // Ignore preference save error; UI already updated.
      }
    }

    function renderToolbar() {
      if (!rootEl) return;
      for (const btn of rootEl.querySelectorAll('[data-currency]')) {
        btn.classList.toggle('active', btn.dataset.currency === state.currency);
      }
      for (const btn of rootEl.querySelectorAll('[data-range]')) {
        btn.classList.toggle('active', btn.dataset.range === state.range);
      }
      for (const btn of rootEl.querySelectorAll('[data-metric]')) {
        btn.classList.toggle('active', btn.dataset.metric === state.metric);
      }
      for (const btn of rootEl.querySelectorAll('[data-stats-tab]')) {
        const active = btn.dataset.statsTab === state.tab;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', active ? 'true' : 'false');
      }
      for (const btn of rootEl.querySelectorAll('[data-sort]')) {
        btn.classList.toggle('active', btn.dataset.sort === state.sort);
      }

      const customDates = $('stats-custom-dates');
      if (customDates) {
        customDates.classList.toggle('hidden', state.range !== 'custom');
        const sIn = $('stats-start-date');
        const eIn = $('stats-end-date');
        if (sIn && state.customStart && !sIn.value) sIn.value = state.customStart;
        if (eIn && state.customEnd && !eIn.value) eIn.value = state.customEnd;
      }

      const sel = $('stats-project-select');
      const projects = state.stats?.projects || [];
      if (sel) {
        const desiredHtml = [
          `<option value="all">All projects (${projects.length})</option>`,
          ...projects.map(
            (p) =>
              `<option value="${esc(p.key)}">${esc(p.name)}${
                p.existsOnDisk === false ? ' [deleted]' : ''
              } (${p.sessionCount})</option>`
          ),
        ].join('');
        if (sel.innerHTML !== desiredHtml) {
          sel.innerHTML = desiredHtml;
        }
        sel.value = state.project;
      }

      const thisProjBtn = $('stats-this-project-btn');
      if (thisProjBtn) {
        const match =
          state.activeWorkspacePath &&
          projects.find((p) => p.key === state.activeWorkspacePath);
        if (match) {
          thisProjBtn.classList.remove('hidden');
          thisProjBtn.classList.toggle('active', state.project === match.key);
          thisProjBtn.textContent =
            state.project === match.key ? `✓ ${match.name}` : `This: ${match.name}`;
          thisProjBtn.dataset.projectKey = match.key;
        } else {
          thisProjBtn.classList.add('hidden');
        }
      }
    }

    function renderActivity(stats) {
      const act = stats.activity;
      const fx = stats.meta.fxRates;
      const gran = act.granularity;
      const titleEl = $('activity-title');
      const subEl = $('activity-subtitle');

      if (titleEl) {
        titleEl.textContent =
          gran === '15m'
            ? 'Rolling 5-hour activity'
            : gran === 'hourly'
              ? 'Hourly activity'
              : 'Daily activity';
      }
      if (subEl) {
        const metricLabel =
          state.metric === 'steps'
            ? 'Model steps'
            : state.metric === 'cost'
              ? `Estimated API cost (${state.currency})`
              : 'Total tokens';
        subEl.textContent = gran === '15m' ? `${metricLabel} · 15-min intervals` : metricLabel;
      }

      const buckets = act.buckets || [];
      const rawMax =
        state.metric === 'steps'
          ? act.maxSteps
          : state.metric === 'cost'
            ? act.maxCostUsd * (Number(fx?.[state.currency]) || 1)
            : act.maxTokens;
      const yMax =
        state.metric === 'cost'
          ? Math.max(0.01, niceScaleMax(rawMax * 100) / 100)
          : niceScaleMax(rawMax);

      const fmtY = (val) => {
        if (state.metric === 'cost') {
          const sym = CURRENCY_SYMBOLS[state.currency] || '$';
          return `${sym}${val >= 10 ? Math.round(val) : val.toFixed(2)}`;
        }
        return fmtCompact(val);
      };

      const yMaxEl = $('act-y-max');
      const yMidEl = $('act-y-mid');
      if (yMaxEl) yMaxEl.textContent = fmtY(yMax);
      if (yMidEl) yMidEl.textContent = fmtY(yMax / 2);

      const barsEl = $('activity-bars');
      if (barsEl) {
        barsEl.innerHTML = buckets
          .map((b, i) => {
            const val =
              state.metric === 'steps'
                ? b.steps
                : state.metric === 'cost'
                  ? b.costUsd * (Number(fx?.[state.currency]) || 1)
                  : b.totalTokens;
            const pct = yMax > 0 ? Math.min(100, (val / yMax) * 100) : 0;
            const isZero = val <= 0;
            return `<button type="button" class="act-bar-col${
              isZero ? ' zero' : ''
            }" data-bucket-idx="${i}" aria-label="${esc(
              b.label
            )}"><span class="act-bar-fill" style="height:${
              isZero ? 0 : Math.max(3, pct).toFixed(1)
            }%"></span></button>`;
          })
          .join('');
      }

      const xEl = $('activity-x');
      if (xEl) {
        if (buckets.length === 0) {
          xEl.innerHTML = '';
        } else if (gran === '15m') {
          const mid = buckets[Math.floor(buckets.length / 2)]?.label || '';
          xEl.innerHTML = `<span>${esc(buckets[0].label)}</span><span>${esc(mid)}</span><span>Now</span>`;
        } else if (gran === 'hourly') {
          xEl.innerHTML = `<span>00:00</span><span>12:00</span><span>23:00</span>`;
        } else {
          const first = fmtShortDate(buckets[0].dateKey);
          const last = fmtShortDate(buckets[buckets.length - 1].dateKey);
          xEl.innerHTML = `<span>${esc(first)}</span><span>${esc(last)}</span>`;
        }
      }
    }

    function renderComposition(stats) {
      const comp = stats.tokenComposition || [];
      const total = stats.summary.tokens.total || 0;
      const totalEl = $('comp-total-label');
      if (totalEl) totalEl.textContent = `${fmtCompact(total)} total`;

      const labels = {
        input: 'Input',
        output: 'Output + reasoning',
        cacheRead: 'Cache reads',
        cacheWrite: 'Cache writes',
      };

      const track = $('comp-track');
      if (track) {
        track.innerHTML = comp
          .filter((c) => c.tokens > 0)
          .map(
            (c) =>
              `<div class="comp-seg ${esc(c.key)}" style="width:${Math.max(
                0.5,
                c.pct
              )}%" title="${esc(labels[c.key] || c.key)}: ${fmtExact(c.tokens)} (${c.pct}%)"></div>`
          )
          .join('');
      }

      const legend = $('comp-legend');
      if (legend) {
        legend.innerHTML = comp
          .map(
            (c) =>
              `<span class="comp-item"><span class="comp-dot ${esc(
                c.key
              )}"></span><span class="muted">${esc(
                labels[c.key] || c.key
              )}</span><strong class="mono">${fmtCompact(
                c.tokens
              )}</strong><span class="muted">· ${c.pct}%</span></span>`
          )
          .join('');
      }
    }

    function renderBreakdown(stats) {
      const list = $('breakdown-list');
      if (!list) return;
      const fx = stats.meta.fxRates;
      const cur = state.currency;
      const byCost = state.sort === 'cost';

      if (state.tab === 'models') {
        const rows = [...(stats.models || [])].sort((a, b) =>
          byCost
            ? b.costUsd - a.costUsd || b.totalTokens - a.totalTokens
            : b.totalTokens - a.totalTokens || b.costUsd - a.costUsd
        );
        if (!rows.length) {
          list.innerHTML = `<div class="muted small">No model calls recorded in this filter.</div>`;
          return;
        }
        const maxVal = Math.max(...rows.map((r) => (byCost ? r.costUsd : r.totalTokens)), 1e-9);
        list.innerHTML = rows
          .map((m) => {
            const key = `m:${m.key}`;
            const expanded = state.expandedKeys.has(key);
            const pct = Math.max(2, ((byCost ? m.costUsd : m.totalTokens) / maxVal) * 100);
            const famCls = m.family.toLowerCase();
            const badgeLetter =
              m.family === 'Gemini' ? 'G' : m.family === 'Claude' ? 'C' : m.family === 'OpenAI' ? 'O' : '•';
            return `
              <div class="bk-item">
                <button type="button" class="bk-row-btn" data-expand-key="${esc(key)}" aria-expanded="${expanded}">
                  <div class="bk-row-top">
                    <div class="bk-left">
                      <span class="bk-badge ${esc(famCls)}">${badgeLetter}</span>
                      <span class="bk-name">${esc(m.baseName)}</span>
                      ${m.effort ? `<span class="bk-pill">${esc(m.effort)}</span>` : ''}
                      <span class="small muted">${esc(m.providerLabel)}</span>
                    </div>
                    <div class="bk-right mono">
                      <strong>${fmtCompact(m.totalTokens)}</strong>
                      <span class="muted">· ${fmtMoney(m.costUsd, cur, fx)}</span>
                    </div>
                  </div>
                  <div class="bk-bar-track"><div class="bk-bar-fill" style="width:${pct.toFixed(1)}%"></div></div>
                </button>
                ${
                  expanded
                    ? `<div class="bk-detail">
                        <div class="bk-metrics-grid">
                          <div class="bk-metric"><span class="bk-metric-k">Steps</span><span class="bk-metric-v">${fmtExact(m.steps)}</span></div>
                          <div class="bk-metric"><span class="bk-metric-k">Input</span><span class="bk-metric-v">${fmtCompact(m.inputTokens)}</span></div>
                          <div class="bk-metric"><span class="bk-metric-k">Output</span><span class="bk-metric-v">${fmtCompact(m.outputTokens)}</span></div>
                          <div class="bk-metric"><span class="bk-metric-k">Reasoning</span><span class="bk-metric-v">${fmtCompact(m.reasoningTokens)}</span></div>
                          <div class="bk-metric"><span class="bk-metric-k">Cache read</span><span class="bk-metric-v">${fmtCompact(m.cacheReadTokens)} (${m.cacheHitRatePct}%)</span></div>
                          <div class="bk-metric"><span class="bk-metric-k">Cache saved</span><span class="bk-metric-v">${fmtMoney(m.cacheSavingsUsd, cur, fx)}</span></div>
                          <div class="bk-metric"><span class="bk-metric-k">Stream TPS</span><span class="bk-metric-v">${m.avgStreamingTps ? `${m.avgStreamingTps} tok/s` : '—'}</span></div>
                          <div class="bk-metric"><span class="bk-metric-k">Median TTFT</span><span class="bk-metric-v">${m.medianTtftSec !== null ? `${m.medianTtftSec}s` : '—'}</span></div>
                        </div>
                      </div>`
                    : ''
                }
              </div>`;
          })
          .join('');
        return;
      }

      if (state.tab === 'projects') {
        const rows = [...(stats.projectBreakdown || [])].sort((a, b) =>
          byCost
            ? b.costUsd - a.costUsd || b.totalTokens - a.totalTokens
            : b.totalTokens - a.totalTokens || b.costUsd - a.costUsd
        );
        if (!rows.length) {
          list.innerHTML = `<div class="muted small">No projects recorded in this filter.</div>`;
          return;
        }
        const maxVal = Math.max(...rows.map((r) => (byCost ? r.costUsd : r.totalTokens)), 1e-9);
        list.innerHTML = rows
          .map((p) => {
            const key = `p:${p.key}`;
            const expanded = state.expandedKeys.has(key);
            const pct = Math.max(2, ((byCost ? p.costUsd : p.totalTokens) / maxVal) * 100);
            const topModelsStr = (p.topModels || [])
              .map((m) => `${m.label} (${fmtCompact(m.totalTokens)})`)
              .join(' · ');
            return `
              <div class="bk-item">
                <button type="button" class="bk-row-btn" data-expand-key="${esc(key)}" aria-expanded="${expanded}">
                  <div class="bk-row-top">
                    <div class="bk-left">
                      <span class="bk-badge project">📁</span>
                      <span class="bk-name" title="${esc(p.path || p.name)}">${esc(p.name)}</span>
                      ${p.existsOnDisk === false ? `<span class="bk-pill deleted">deleted</span>` : ''}
                      <span class="small muted">${p.sessions} chats</span>
                    </div>
                    <div class="bk-right mono">
                      <strong>${fmtCompact(p.totalTokens)}</strong>
                      <span class="muted">· ${fmtMoney(p.costUsd, cur, fx)}</span>
                    </div>
                  </div>
                  <div class="bk-bar-track"><div class="bk-bar-fill" style="width:${pct.toFixed(1)}%"></div></div>
                </button>
                ${
                  expanded
                    ? `<div class="bk-detail">
                        <div class="bk-metrics-grid">
                          <div class="bk-metric"><span class="bk-metric-k">Sessions</span><span class="bk-metric-v">${p.sessions} (+${p.subagents} sub)</span></div>
                          <div class="bk-metric"><span class="bk-metric-k">Steps</span><span class="bk-metric-v">${fmtExact(p.steps)}</span></div>
                          <div class="bk-metric"><span class="bk-metric-k">Cache hit</span><span class="bk-metric-v">${p.cacheHitRatePct}%</span></div>
                          <div class="bk-metric"><span class="bk-metric-k">Cache saved</span><span class="bk-metric-v">${fmtMoney(p.cacheSavingsUsd, cur, fx)}</span></div>
                        </div>
                        ${topModelsStr ? `<div class="bk-sub-meta">Top models: ${esc(topModelsStr)}</div>` : ''}
                        <div class="bk-detail-actions">
                          <span class="small muted mono">${esc(p.path || 'No workspace bound')}</span>
                          <button type="button" class="bk-action-btn" data-filter-project="${esc(p.key)}">
                            ${state.project === p.key ? 'Show all projects' : 'Filter to project'}
                          </button>
                        </div>
                      </div>`
                    : ''
                }
              </div>`;
          })
          .join('');
        return;
      }

      const rows = [...(stats.sessions || [])].sort((a, b) =>
        byCost
          ? b.costUsd - a.costUsd || b.totalTokens - a.totalTokens
          : b.totalTokens - a.totalTokens || b.costUsd - a.costUsd
      );
      if (!rows.length) {
        list.innerHTML = `<div class="muted small">No sessions recorded in this filter.</div>`;
        return;
      }
      const maxVal = Math.max(...rows.map((r) => (byCost ? r.costUsd : r.totalTokens)), 1e-9);
      list.innerHTML = rows
        .map((s) => {
          const key = `s:${s.conversationId}`;
          const expanded = state.expandedKeys.has(key);
          const pct = Math.max(2, ((byCost ? s.costUsd : s.totalTokens) / maxVal) * 100);
          return `
            <div class="bk-item">
              <button type="button" class="bk-row-btn" data-expand-key="${esc(key)}" aria-expanded="${expanded}">
                <div class="bk-row-top">
                  <div class="bk-left">
                    <span class="bk-badge session">#</span>
                    <span class="bk-name" title="${esc(s.title)}">${esc(s.title)}</span>
                    ${s.isSubagent ? `<span class="bk-pill">subagent</span>` : ''}
                    ${s.archivedDeleted ? `<span class="bk-pill">archived</span>` : ''}
                    <span class="bk-pill${s.cacheHitRatePct >= 80 ? ' good' : ''}">${s.cacheHitRatePct}% cache</span>
                  </div>
                  <div class="bk-right mono">
                    <strong>${fmtCompact(s.totalTokens)}</strong>
                    <span class="muted">· ${fmtMoney(s.costUsd, cur, fx)}</span>
                  </div>
                </div>
                <div class="bk-bar-track"><div class="bk-bar-fill" style="width:${pct.toFixed(1)}%"></div></div>
              </button>
              ${
                expanded
                  ? `<div class="bk-detail">
                      <div class="bk-metrics-grid">
                        <div class="bk-metric"><span class="bk-metric-k">Project</span><span class="bk-metric-v">${esc(s.projectName)}</span></div>
                        <div class="bk-metric"><span class="bk-metric-k">Top model</span><span class="bk-metric-v">${esc(s.topModel)}</span></div>
                        <div class="bk-metric"><span class="bk-metric-k">Steps / Prompts</span><span class="bk-metric-v">${s.steps} / ${s.prompts}</span></div>
                        <div class="bk-metric"><span class="bk-metric-k">Cache saved</span><span class="bk-metric-v">${fmtMoney(s.cacheSavingsUsd, cur, fx)}</span></div>
                        <div class="bk-metric"><span class="bk-metric-k">Input</span><span class="bk-metric-v">${fmtCompact(s.inputTokens)}</span></div>
                        <div class="bk-metric"><span class="bk-metric-k">Output</span><span class="bk-metric-v">${fmtCompact(s.outputTokens)}</span></div>
                        <div class="bk-metric"><span class="bk-metric-k">Cache read</span><span class="bk-metric-v">${fmtCompact(s.cacheReadTokens)}</span></div>
                        <div class="bk-metric"><span class="bk-metric-k">Last active</span><span class="bk-metric-v">${esc(fmtRelativeTime(s.lastTimestampMs))}</span></div>
                      </div>
                      <div class="bk-detail-actions">
                        <span class="small muted mono">${esc(s.conversationId)}</span>
                        <button type="button" class="bk-action-btn" data-copy-id="${esc(s.conversationId)}">Copy ID</button>
                      </div>
                    </div>`
                  : ''
              }
            </div>`;
        })
        .join('');
    }

    function render() {
      if (!rootEl) return;
      renderToolbar();

      const scanBanner = $('stats-scan-banner');
      const scanText = $('stats-scan-text');
      if (scanBanner && scanText) {
        scanBanner.classList.toggle('hidden', !state.scanning);
        if (state.scanning) {
          const { scanned, total } = state.progress;
          scanText.textContent =
            total > 0
              ? `Scanning local Antigravity history… ${scanned} / ${total}`
              : 'Scanning local Antigravity history…';
        }
      }

      const errBanner = $('stats-error-banner');
      if (errBanner) {
        errBanner.classList.toggle('hidden', !state.error);
        errBanner.textContent = state.error;
      }

      const content = $('stats-content');
      const empty = $('stats-empty');
      const stats = state.stats;

      if (!stats) {
        if (content) content.classList.add('hidden');
        if (empty) empty.classList.add('hidden');
        return;
      }

      const s = stats.summary;
      const e = stats.efficiency;
      const fx = stats.meta.fxRates;
      const cur = state.currency;

      const updatedEl = $('stats-updated');
      if (updatedEl) {
        const t = new Date(stats.meta.generatedAtMs).toLocaleTimeString([], {
          hour: '2-digit',
          minute: '2-digit',
        });
        updatedEl.textContent = `Updated ${t} · ${stats.meta.range.toUpperCase()}`;
      }

      const hasAnyData = s.steps > 0 || s.prompts > 0;
      if (content) content.classList.toggle('hidden', !hasAnyData);
      if (empty) empty.classList.toggle('hidden', hasAnyData);

      if (hasAnyData) {
        const setText = (id, text) => {
          const el = $(id);
          if (el) el.textContent = text;
        };

        setText('kpi-sessions', fmtExact(s.sessions));
        setText('kpi-sessions-sub', `Subagents: ${fmtExact(s.subagents)}`);

        setText('kpi-prompts', fmtExact(s.prompts));
        setText('kpi-prompts-sub', `Steps: ${fmtExact(s.steps)}`);

        setText('kpi-tokens', fmtCompact(s.tokens.total));
        setText(
          'kpi-tokens-sub',
          `In ${fmtCompact(s.tokens.input)} · Out ${fmtCompact(s.tokens.output)} · Cache ${fmtCompact(
            s.tokens.cacheRead
          )}`
        );

        setText('kpi-cost', fmtMoney(s.apiCostUsd, cur, fx));
        setText(
          'kpi-cost-sub',
          `Uncached eq: ${fmtMoney(s.apiCostUsd + s.cacheSavingsUsd, cur, fx)}`
        );

        setText('kpi-savings', fmtMoney(s.cacheSavingsUsd, cur, fx));
        setText('kpi-savings-pct', `${s.cacheSavingsPct}% saved`);
        setText('kpi-savings-sub', `${fmtCompact(s.tokens.cacheRead)} cached tokens`);

        setText('kpi-active-days', fmtExact(s.activeDays));
        setText(
          'kpi-streak-sub',
          `Streak: ${s.currentStreakDays}d · Best ${s.longestStreakDays}d`
        );

        setText('eff-cache-hit', `${e.cacheHitRatePct}%`);
        setText('eff-cost-session', fmtMoney(e.costPerSessionUsd, cur, fx));
        setText('eff-tokens-session', `${fmtCompact(e.tokensPerSession)} tok / session`);
        setText('eff-cost-million', fmtMoney(e.costPerMillionTokensUsd, cur, fx));
        setText('eff-steps-session', String(e.stepsPerSession));
        setText(
          'eff-prompts-session',
          s.sessions > 0 ? `${(s.prompts / s.sessions).toFixed(1)} prompts / chat` : '—'
        );
        setText('eff-reasoning-share', `${e.reasoningSharePct}%`);
        setText('eff-reasoning-sub', `${fmtCompact(s.tokens.reasoning)} thinking tok`);
        setText('eff-speed-tps', e.avgStreamingTps ? `${e.avgStreamingTps} tok/s` : '—');
        setText(
          'eff-speed-ttft',
          e.medianTtftSec !== null ? `Median TTFT ${e.medianTtftSec}s` : 'No timing telemetry'
        );

        renderActivity(stats);
        renderComposition(stats);
        renderBreakdown(stats);
      }

      const footerMeta = $('stats-footer-meta');
      if (footerMeta) {
        footerMeta.textContent = `100% local · read-only · Prices ${stats.meta.pricingUpdatedAt}`;
      }
      const footerScan = $('stats-footer-scan');
      if (footerScan) {
        footerScan.textContent = `${stats.meta.sqliteConversations} DBs + ${stats.meta.archivedDeletedConversations} archived · ${stats.meta.scanDurationMs}ms`;
      }
    }

    function onRootClick(ev) {
      const target = ev.target?.closest?.('button');
      if (!target) return;

      if (target.dataset.currency) {
        persistCurrency(target.dataset.currency);
        return;
      }
      if (target.dataset.range) {
        state.range = target.dataset.range;
        if (state.range !== 'custom') {
          fetchStats();
        } else {
          renderToolbar();
        }
        return;
      }
      if (target.id === 'stats-apply-dates') {
        state.customStart = $('stats-start-date')?.value || '';
        state.customEnd = $('stats-end-date')?.value || '';
        fetchStats();
        return;
      }
      if (target.id === 'stats-refresh-btn') {
        fetchStats({ forceRefresh: true });
        return;
      }
      if (target.id === 'stats-this-project-btn') {
        const pKey = target.dataset.projectKey || '';
        if (pKey) {
          state.project = state.project === pKey ? 'all' : pKey;
          fetchStats();
        }
        return;
      }
      if (target.dataset.metric) {
        state.metric = target.dataset.metric;
        render();
        return;
      }
      if (target.dataset.statsTab) {
        state.tab = target.dataset.statsTab;
        render();
        return;
      }
      if (target.dataset.sort) {
        state.sort = target.dataset.sort;
        render();
        return;
      }
      if (target.dataset.expandKey) {
        const k = target.dataset.expandKey;
        if (state.expandedKeys.has(k)) state.expandedKeys.delete(k);
        else state.expandedKeys.add(k);
        render();
        return;
      }
      if (target.dataset.filterProject) {
        const pKey = target.dataset.filterProject;
        state.project = state.project === pKey ? 'all' : pKey;
        fetchStats();
        return;
      }
      if (target.dataset.copyId) {
        const id = target.dataset.copyId;
        win.navigator?.clipboard?.writeText?.(id).catch(() => {});
        const prev = target.textContent;
        target.textContent = 'Copied';
        setT(() => {
          target.textContent = prev;
        }, 1100);
      }
    }

    const projSelect = $('stats-project-select');
    const onProjectChange = () => {
      state.project = projSelect?.value || 'all';
      fetchStats();
    };

    const barsEl = $('activity-bars');
    const showBarTip = (btn, ev) => {
      const idx = Number(btn?.dataset?.bucketIdx);
      const b = state.stats?.activity?.buckets?.[idx];
      if (!b) return;
      const fx = state.stats.meta.fxRates;
      const cur = state.currency;
      const html = `
        <div class="tt-title">${esc(
          state.stats.activity.granularity === 'daily'
            ? fmtShortDate(b.dateKey)
            : `${fmtShortDate(b.dateKey)} · ${b.label}`
        )}</div>
        <div class="tt-row"><span>Steps / Prompts</span><span class="mono">${fmtExact(b.steps)} / ${fmtExact(b.prompts)}</span></div>
        <div class="tt-row"><span>Total tokens</span><span class="mono">${fmtCompact(b.totalTokens)}</span></div>
        <div class="tt-row"><span>Input / Output</span><span class="mono">${fmtCompact(b.inputTokens)} / ${fmtCompact(b.outputTokens)}</span></div>
        <div class="tt-row"><span>Cache reads</span><span class="mono">${fmtCompact(b.cacheReadTokens)}</span></div>
        <div class="tt-row"><span>API est. cost</span><span class="mono">${fmtMoney(b.costUsd, cur, fx)}</span></div>
        <div class="tt-row"><span>Saved by cache</span><span class="mono">${fmtMoney(b.cacheSavingsUsd, cur, fx)}</span></div>
      `;
      showTooltip(html, btn, ev?.clientX, ev?.clientY);
    };

    const onBarsPointerMove = (ev) => {
      const btn = ev.target?.closest?.('.act-bar-col');
      if (btn) showBarTip(btn, ev);
      else hideTooltip();
    };
    const onBarsFocusIn = (ev) => {
      const btn = ev.target?.closest?.('.act-bar-col');
      if (btn) showBarTip(btn, null);
    };

    if (rootEl) rootEl.addEventListener('click', onRootClick);
    projSelect?.addEventListener('change', onProjectChange);
    barsEl?.addEventListener('pointermove', onBarsPointerMove);
    barsEl?.addEventListener('pointerleave', hideTooltip);
    barsEl?.addEventListener('focusin', onBarsFocusIn);
    barsEl?.addEventListener('focusout', hideTooltip);

    function activate() {
      state.active = true;
      const stale = !state.loadedOnce || now() - state.lastFetchMs >= 60_000;
      if (stale) {
        fetchStats();
      } else {
        render();
      }
    }

    function deactivate() {
      state.active = false;
      clearT(pollTimer);
      pollTimer = 0;
      hideTooltip();
    }

    function destroy() {
      destroyed = true;
      state.active = false;
      clearT(pollTimer);
      pollTimer = 0;
      hideTooltip();
      if (rootEl) rootEl.removeEventListener('click', onRootClick);
      projSelect?.removeEventListener('change', onProjectChange);
      barsEl?.removeEventListener('pointermove', onBarsPointerMove);
      barsEl?.removeEventListener('pointerleave', hideTooltip);
      barsEl?.removeEventListener('focusin', onBarsFocusIn);
      barsEl?.removeEventListener('focusout', hideTooltip);
    }

    return {
      activate,
      deactivate,
      fetchStats,
      render,
      hideTooltip,
      getState: () => state,
      destroy,
    };
  }

  globalThis.__ContextMonitorStatsUi = { createStatsUi, fmtCompact, fmtMoney };
})();
