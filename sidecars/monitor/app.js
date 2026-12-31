(() => {
  const POLL_MS = 1200;
  const STALE_AFTER_MS = POLL_MS * 4;
  const MAX_BACKOFF_MS = 5000;

  const sharedUi = globalThis.__ContextMonitorUiUtils || {};
  const {
    fmtGuideTokens,
    fmtExact,
    esc,
    niceScaleMax,
    fmtDuration,
    fmtClock,
    fmtBytes,
    fmtSignedTokens,
    fmtSignedExact,
  } = sharedUi;

  function fmtDelta(d, compacted) {
    const n = Number(d) || 0;
    if (compacted) return n < 0 ? `Shrank by ${fmtGuideTokens(Math.abs(n))}` : 'Compacted';
    if (!n) return 'No change';
    return n > 0 ? `+${fmtGuideTokens(n)} added` : `-${fmtGuideTokens(Math.abs(n))}`;
  }

  function cacheTier(pct) {
    if (pct >= 70) return 'good';
    if (pct >= 30) return 'mid';
    return 'cold';
  }

  const helpers = {
    fmtTokens: fmtGuideTokens,
    fmtGuideTokens,
    fmtExact,
    fmtSignedTokens,
    fmtSignedExact,
    fmtDelta,
    fmtBytes,
    fmtClock,
    fmtDuration,
    esc,
    cacheTier,
    niceScaleMax,
  };

  function createMonitorApp(env = {}) {
    const win = env.window ?? (typeof window !== 'undefined' ? window : undefined);
    const doc = env.document ?? win?.document ?? (typeof document !== 'undefined' ? document : undefined);
    if (!win || !doc) {
      throw new Error('createMonitorApp requires window and document');
    }

    const loc = env.location ?? win.location ?? (typeof location !== 'undefined' ? location : { search: '' });
    const nav = env.navigator ?? win.navigator ?? (typeof navigator !== 'undefined' ? navigator : undefined);
    const fetchFn = env.fetch ?? win.fetch?.bind(win) ?? (typeof fetch !== 'undefined' ? fetch : undefined);
    const getStyle = env.getComputedStyle ?? win.getComputedStyle?.bind(win) ?? (typeof getComputedStyle !== 'undefined' ? getComputedStyle : undefined);
    const MutationObs = env.MutationObserver ?? win.MutationObserver ?? (typeof MutationObserver !== 'undefined' ? MutationObserver : undefined);
    const SearchParams = env.URLSearchParams ?? win.URLSearchParams ?? URLSearchParams;
    const setT = env.setTimeout ?? win.setTimeout?.bind(win) ?? setTimeout;
    const clearT = env.clearTimeout ?? win.clearTimeout?.bind(win) ?? clearTimeout;
    const setInt = env.setInterval ?? win.setInterval?.bind(win) ?? setInterval;
    const clearInt = env.clearInterval ?? win.clearInterval?.bind(win) ?? clearInterval;
    const raf = env.requestAnimationFrame ?? win.requestAnimationFrame?.bind(win) ?? ((fn) => setT(fn, 16));
    const caf = env.cancelAnimationFrame ?? win.cancelAnimationFrame?.bind(win) ?? clearT;
    const now = env.now ?? (() => Date.now());
    const log = env.console ?? console;
    const chartGuides =
      'chartGuides' in env
        ? env.chartGuides
        : win.__ContextMonitorChartGuides ?? globalThis.__ContextMonitorChartGuides ?? null;
    const calmSummary =
      'calmSummary' in env
        ? env.calmSummary
        : win.__ContextMonitorCalmSummary ?? globalThis.__ContextMonitorCalmSummary ?? null;
    const headsUp =
      'headsUp' in env
        ? env.headsUp
        : win.__ContextMonitorHeadsUp ?? globalThis.__ContextMonitorHeadsUp ?? null;
    const changeNote =
      'changeNote' in env
        ? env.changeNote
        : win.__ContextMonitorChangeNote ?? globalThis.__ContextMonitorChangeNote ?? null;
    const updaterMod =
      'updaterUi' in env
        ? env.updaterUi
        : win.__ContextMonitorUpdater ?? globalThis.__ContextMonitorUpdater ?? null;
    const budgetMod =
      'budgetUi' in env
        ? env.budgetUi
        : win.__ContextMonitorBudgetUi ?? globalThis.__ContextMonitorBudgetUi ?? null;
    const cockpitMod =
      'cockpitUi' in env
        ? env.cockpitUi
        : win.__ContextMonitorCockpitUi ?? globalThis.__ContextMonitorCockpitUi ?? null;
    const statsMod =
      'statsUi' in env
        ? env.statsUi
        : win.__ContextMonitorStatsUi ?? globalThis.__ContextMonitorStatsUi ?? null;

    const $ = (id) => doc.getElementById(id);
    const params = new SearchParams(loc?.search || '');

    const isHidden = () =>
      Boolean(doc.hidden || win.innerWidth === 0 || win.innerHeight === 0);

    let destroyed = false;
    let activeConv = '';
    let renderedConvId = '';
    let etag = '';
    let lastSnap = null;
    let pollTimer = 0;
    let pollInFlight = false;
    let repollQueued = false;
    let wasHidden = isHidden();
    let lastOk = 0;
    let consecutiveErrors = 0;
    let lastErr = '';
    let tooltipEl = null;
    let activeTip = null;
    let restoringFocus = false;
    let reconcilingDom = false;
    let repliesOpen = false;
    let spikesOnly = false;
    let showAllSteps = false;
    let activeMainTab = 'context';
    let activeCategoryFilter = null;
    let hoveredSegKey = null;
    let hoveredSwarmModel = null;
    let hoveredGuideKey = null;
    let workerPickerOpen = false;
    let inspectedHelperId = null;
    let inspectedHelperSnap = null;
    let helperFetchSeq = 0;
    let copyTimer = 0;
    let highlightTimer = 0;
    let freshnessTimer = 0;
    let resizeRaf = 0;
    let themeObserver = null;

    const stepByTurn = new Map();
    const nodeKeys = new WeakMap();
    const barParts = new WeakMap();
    const rowParts = new WeakMap();

    const CHART_SEG_ORDER = [
      'tool_results',
      'assistant',
      'system_tools',
      'subagent',
      'user_input',
      'checkpoint',
    ];

    function isSpikeStep(s) {
      if (!s) return false;
      if (s.compacted || s.modelSwitched) return true;
      if ((Number(s.delta) || 0) >= 5_000) return true;
      const hit = Number(s.cacheHitPct) || 0;
      const tot = Number(s.totalContext) || 0;
      return hit < 30 && tot >= 20_000;
    }

    const getConvId = () => win.sidecar?.conversationId || params.get('conversationId') || '';
    const getDisplaySnap = () =>
      inspectedHelperId && inspectedHelperSnap?.hasData ? inspectedHelperSnap : lastSnap;

    const updaterUi = updaterMod?.createUpdaterUi
      ? updaterMod.createUpdaterUi({
          window: win,
          document: doc,
          navigator: nav,
          location: loc,
          getFetch: () => (win.sidecar?.fetch ? win.sidecar.fetch.bind(win.sidecar) : fetchFn),
          setTimeout: setT,
          clearTimeout: clearT,
          onOpen: () => {
            hideTooltip();
            budgetUi?.close?.(false);
            cockpitUi?.close?.(false);
          },
          onTriggerPoll: () => {
            if (destroyed) return;
            if (pollInFlight) {
              repollQueued = true;
              return;
            }
            poll();
          },
          onReload: env.onReload,
        })
      : null;

    const budgetUi = budgetMod?.createBudgetUi
      ? budgetMod.createBudgetUi({
          window: win,
          document: doc,
          getFetch: () => (win.sidecar?.fetch ? win.sidecar.fetch.bind(win.sidecar) : fetchFn),
          getConvId,
          onRequestSettingsTab: () => switchMainTab('settings'),
          onApiConfigChanged: (cfg) => cockpitUi?.syncApiConfig?.(cfg),
          onTriggerPoll: () => {
            if (destroyed) return;
            etag = '';
            if (pollInFlight) {
              repollQueued = true;
              return;
            }
            poll();
          },
        })
      : null;

    const cockpitUi = cockpitMod?.createCockpitUi
      ? cockpitMod.createCockpitUi({
          window: win,
          document: doc,
          navigator: nav,
          getFetch: () => (win.sidecar?.fetch ? win.sidecar.fetch.bind(win.sidecar) : fetchFn),
          getConvId,
          now,
          setTimeout: setT,
          clearTimeout: clearT,
          onOpen: () => {
            hideTooltip();
            updaterUi?.close?.(false);
          },
          onRequestHandoffTab: () => switchMainTab('handoff'),
          onRequestSettingsTab: () => switchMainTab('settings'),
          onTriggerPoll: () => {
            if (destroyed) return;
            etag = '';
            if (pollInFlight) {
              repollQueued = true;
              return;
            }
            poll();
          },
        })
      : null;

    const statsUi = statsMod?.createStatsUi
      ? statsMod.createStatsUi({
          window: win,
          document: doc,
          rootEl: $('cm-tab-usage'),
          getFetch: () => (win.sidecar?.fetch ? win.sidecar.fetch.bind(win.sidecar) : fetchFn),
          getConvId,
          setTimeout: setT,
          clearTimeout: clearT,
          now,
        })
      : null;

    function switchMainTab(nextTab) {
      const target =
        nextTab === 'usage'
          ? 'usage'
          : nextTab === 'handoff'
            ? 'handoff'
            : nextTab === 'settings'
              ? 'settings'
              : 'context';
      if (target === activeMainTab) return;
      activeMainTab = target;
      const isContext = target === 'context';
      const isHandoff = target === 'handoff';
      const isUsage = target === 'usage';
      const isSettings = target === 'settings';

      $('cm-tab-context')?.classList.toggle('hidden', !isContext);
      $('cm-tab-handoff')?.classList.toggle('hidden', !isHandoff);
      $('cm-tab-usage')?.classList.toggle('hidden', !isUsage);
      $('cm-tab-settings')?.classList.toggle('hidden', !isSettings);
      $('cm-shell')?.classList.toggle('is-usage-wide', isUsage);

      const ctxBtn = $('tab-btn-context');
      const hoBtn = $('tab-btn-handoff');
      const useBtn = $('tab-btn-usage');
      const setBtn = $('tab-btn-settings');
      ctxBtn?.classList.toggle('active', isContext);
      ctxBtn?.setAttribute('aria-selected', String(isContext));
      hoBtn?.classList.toggle('active', isHandoff);
      hoBtn?.setAttribute('aria-selected', String(isHandoff));
      useBtn?.classList.toggle('active', isUsage);
      useBtn?.setAttribute('aria-selected', String(isUsage));
      setBtn?.classList.toggle('active', isSettings);
      setBtn?.setAttribute('aria-selected', String(isSettings));

      if (isUsage) {
        hideTooltip();
        updaterUi?.close?.(false);
        budgetUi?.deactivateSettingsTab?.();
        cockpitUi?.deactivateHandoffTab?.();
        statsUi?.activate?.();
      } else if (isHandoff) {
        hideTooltip();
        updaterUi?.close?.(false);
        budgetUi?.deactivateSettingsTab?.();
        statsUi?.deactivate?.();
        cockpitUi?.activateHandoffTab?.();
      } else if (isSettings) {
        hideTooltip();
        updaterUi?.close?.(false);
        statsUi?.deactivate?.();
        cockpitUi?.deactivateHandoffTab?.();
        budgetUi?.activateSettingsTab?.();
      } else {
        statsUi?.deactivate?.();
        cockpitUi?.deactivateHandoffTab?.();
        budgetUi?.deactivateSettingsTab?.();
        renderFreshness();
      }
    }

    function onTabBtnContextClick() {
      switchMainTab('context');
    }

    function onTabBtnHandoffClick() {
      switchMainTab('handoff');
    }

    function onTabBtnUsageClick() {
      switchMainTab('usage');
    }

    function onTabBtnSettingsClick() {
      switchMainTab('settings');
    }
    // calls insertBefore when a child is out of position, preserving hover and focus.
    function reconcileChildren(parent, items, getKey, createNode, updateNode) {
      if (!parent) return;
      const existing = new Map();
      const children = Array.from(parent.children);
      const desiredKeys = new Set(items.map((it, idx) => getKey(it, idx)));

      for (const child of children) {
        const k = nodeKeys.get(child);
        if (k === undefined || !desiredKeys.has(k) || existing.has(k)) {
          child.remove();
        } else {
          existing.set(k, child);
        }
      }

      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const key = getKey(item, i);
        let node = existing.get(key);
        if (!node) {
          node = createNode(item, i);
          nodeKeys.set(node, key);
        }
        updateNode(node, item, i);
        const current = parent.children[i] || null;
        if (current !== node) {
          parent.insertBefore(node, current);
        }
      }
    }

    function isElementVisible(el) {
      if (!el || !el.isConnected) return false;
      let cur = el;
      while (cur && cur.nodeType === 1) {
        if (cur.classList?.contains('hidden')) return false;
        cur = cur.parentElement;
      }
      return true;
    }

    function describeElement(el) {
      if (!el || el.nodeType !== 1) return null;
      if (el.id) return { id: el.id };
      if (el.dataset?.tt) {
        return {
          tt: el.dataset.tt,
          turn: el.dataset.turn ?? '',
          ttIdx: el.dataset.ttIdx ?? '',
          segKey: el.dataset.segKey ?? '',
          workerId: el.dataset.workerId ?? '',
          modelKey: el.dataset.modelKey ?? '',
        };
      }
      if (el.dataset?.agentId) {
        return { agentId: el.dataset.agentId };
      }
      return null;
    }

    function sameDesc(a, b) {
      if (!a || !b) return false;
      if (a.id || b.id) return a.id === b.id;
      if (a.agentId || b.agentId) return a.agentId === b.agentId;
      return (
        a.tt === b.tt &&
        a.turn === b.turn &&
        a.ttIdx === b.ttIdx &&
        a.segKey === b.segKey &&
        a.workerId === b.workerId &&
        a.modelKey === b.modelKey
      );
    }

    function resolveElement(desc) {
      if (!desc) return null;
      if (desc.id) return $(desc.id);
      if (desc.agentId) return doc.querySelector(`[data-agent-id="${desc.agentId}"]`);
      if (!desc.tt) return null;
      let selector = `[data-tt="${desc.tt}"]`;
      if (desc.turn !== '') selector += `[data-turn="${desc.turn}"]`;
      if (desc.ttIdx !== '') selector += `[data-tt-idx="${desc.ttIdx}"]`;
      if (desc.segKey !== '') selector += `[data-seg-key="${desc.segKey}"]`;
      if (desc.workerId !== '') selector += `[data-worker-id="${desc.workerId}"]`;
      if (desc.modelKey !== '') selector += `[data-model-key="${desc.modelKey}"]`;
      return doc.querySelector(selector);
    }

    // Sync light/dark data-theme from host CSS variables (same pattern as native sidecars).
    function syncTheme() {
      if (!doc.documentElement) return;
      const probe = doc.createElement('span');
      probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #f7f7f8)';
      doc.documentElement.appendChild(probe);
      const c = getStyle ? String(getStyle(probe)?.color || '') : '';
      probe.remove();
      const nums = (c.match(/[\d.]+/g) || []).map(Number);
      if (nums.length < 3) return;
      const scale = c.startsWith('color(') ? 1 : 255;
      const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      doc.documentElement.dataset.theme = lum < 0.5 ? 'dark' : 'light';
    }

    syncTheme();
    if (typeof MutationObs === 'function' && doc.documentElement) {
      themeObserver = new MutationObs(syncTheme);
      themeObserver.observe(doc.documentElement, {
        attributes: true,
        attributeFilter: ['style'],
      });
    }

    // Clickable conversation ID copy
    function restoreConvIdLabel() {
      const btn = $('conv-id');
      if (!btn) return;
      const id = lastSnap?.conversationId || getConvId();
      btn.textContent = id ? id.slice(0, 8) : '';
      btn.classList.remove('copied');
    }

    async function copyConvId() {
      const id = lastSnap?.conversationId || getConvId();
      const btn = $('conv-id');
      if (!id || !btn) return;
      let ok = false;
      try {
        if (nav?.clipboard?.writeText) {
          await nav.clipboard.writeText(id);
          ok = true;
        }
      } catch {
        ok = false;
      }
      if (!ok && doc.body) {
        const ta = doc.createElement('textarea');
        ta.value = id;
        ta.setAttribute('readonly', '');
        ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
        doc.body.appendChild(ta);
        ta.select?.();
        try {
          ok = Boolean(doc.execCommand?.('copy'));
        } catch {
          ok = false;
        }
        ta.remove();
      }
      if (!ok || destroyed) return;
      clearT(copyTimer);
      btn.textContent = 'Copied';
      btn.classList.add('copied');
      copyTimer = setT(() => {
        if (!destroyed) restoreConvIdLabel();
      }, 1200);
    }

    // Shared floating tooltip with viewport clamping
    function getTooltipEl() {
      if (!tooltipEl) tooltipEl = $('cm-tooltip');
      return tooltipEl;
    }

    function hideTooltip() {
      const el = getTooltipEl();
      if (el) el.classList.add('hidden');
      activeTip = null;
      setHoveredGuide(null);
    }

    function positionTooltip(clientX, clientY, anchorEl) {
      const el = getTooltipEl();
      if (!el || el.classList.contains('hidden')) return;
      const hasCoords = Number.isFinite(clientX) && Number.isFinite(clientY);
      if (!hasCoords && !anchorEl) return;
      const margin = 8;
      const vw = win.innerWidth;
      const vh = win.innerHeight;
      // Reset prior edge coordinates before measuring so max-width does not wrap against an old left/top.
      el.style.left = '0px';
      el.style.top = '0px';
      const rect = el.getBoundingClientRect();

      let x;
      let y;
      if (hasCoords) {
        x = clientX - rect.width / 2;
        y = clientY - rect.height - 12;
        if (y < margin) y = clientY + 14;
      } else {
        const ar = anchorEl.getBoundingClientRect();
        x = ar.left + ar.width / 2 - rect.width / 2;
        y = ar.top - rect.height - 8;
        if (y < margin) y = ar.bottom + 8;
      }

      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      x = Math.max(margin, Math.min(vw - rect.width - margin, x));
      y = Math.max(margin, Math.min(vh - rect.height - margin, y));
      el.style.left = `${Math.round(x)}px`;
      el.style.top = `${Math.round(y)}px`;
    }

    function buildTooltipHtml(target) {
      const key = target.dataset?.tt;
      if (!key) return '';
      const displaySnap = getDisplaySnap();
      if (key === 'guide-heavy' || key === 'guide-compact') {
        if (!displaySnap?.hasData || !chartGuides?.buildGuideTooltipHtml) return '';
        const thresholds = chartGuides.resolveGuideThresholds(displaySnap);
        return chartGuides.buildGuideTooltipHtml(key, displaySnap, thresholds);
      }
      if (!calmSummary?.buildTooltipHtml) return '';
      const step = target.dataset?.turn != null ? stepByTurn.get(Number(target.dataset.turn)) : undefined;
      return calmSummary.buildTooltipHtml(key, {
        snap: displaySnap,
        rootSnap: lastSnap,
        step,
        doc,
        segKey: target.dataset?.segKey || '',
        workerId: target.dataset?.workerId || '',
        modelKey: target.dataset?.modelKey || '',
        colorIdx: Number(target.dataset?.colorIdx) || 0,
        activeCategoryFilter,
        activeAgentId: inspectedHelperId || 'main',
      });
    }

    function showTooltipFor(target, clientX, clientY, trigger) {
      if (!isElementVisible(target)) {
        hideTooltip();
        return;
      }
      const html = buildTooltipHtml(target);
      if (!html) {
        hideTooltip();
        return;
      }
      const el = getTooltipEl();
      if (!el) return;
      const pos = Number.isFinite(clientX) && Number.isFinite(clientY)
        ? { x: clientX, y: clientY }
        : null;
      activeTip = {
        target,
        desc: describeElement(target),
        trigger: trigger || (pos ? 'pointer' : 'focus'),
        pos,
      };
      if (el.innerHTML !== html) el.innerHTML = html;
      el.classList.remove('hidden');
      positionTooltip(pos?.x, pos?.y, target);
    }

    function resolveVisibleTipTarget() {
      if (!activeTip) return null;
      const resolved = activeTip.target?.isConnected
        ? activeTip.target
        : resolveElement(activeTip.desc);
      if (!resolved || !isElementVisible(resolved)) {
        hideTooltip();
        return null;
      }
      activeTip.target = resolved;
      return resolved;
    }

    function syncActiveTooltip() {
      if (!activeTip) return;
      const tipEl = getTooltipEl();
      if (!tipEl || tipEl.classList.contains('hidden')) {
        activeTip = null;
        return;
      }

      const resolved = resolveVisibleTipTarget();
      if (!resolved) return;

      const html = buildTooltipHtml(resolved);
      if (!html) {
        hideTooltip();
        return;
      }
      if (tipEl.innerHTML !== html) tipEl.innerHTML = html;
      const pos = activeTip.trigger === 'pointer' ? activeTip.pos : null;
      positionTooltip(pos?.x, pos?.y, resolved);
    }

    function toElement(node) {
      if (!node) return null;
      return node.nodeType === 1 ? node : node.parentElement || null;
    }

    function setHoveredSegment(segKey) {
      const next = segKey || null;
      if (next === hoveredSegKey) return;
      hoveredSegKey = next;
      const barEl = $('ctx-bar');
      if (!barEl) return;
      if (next) {
        barEl.setAttribute('data-has-hover', 'true');
      } else {
        barEl.removeAttribute('data-has-hover');
      }
      for (const child of Array.from(barEl.children)) {
        const isHit = Boolean(next && child.dataset?.segKey === next);
        child.classList.toggle('is-hovered', isHit);
      }
    }

    function setHoveredSwarmModel(modelKey) {
      const next = modelKey || null;
      if (next === hoveredSwarmModel) return;
      hoveredSwarmModel = next;
      const barEl = $('swarm-model-bar');
      if (!barEl) return;
      if (next) {
        barEl.setAttribute('data-has-hover', 'true');
      } else {
        barEl.removeAttribute('data-has-hover');
      }
      for (const child of Array.from(barEl.children)) {
        const isHit = Boolean(next && child.dataset?.modelKey === next);
        child.classList.toggle('is-hovered', isHit);
      }
    }

    function setHoveredGuide(guideKey) {
      const next = guideKey === 'guide-heavy' || guideKey === 'guide-compact' ? guideKey : null;
      if (next === hoveredGuideKey) return;
      hoveredGuideKey = next;
      const heavyLine = $('guide-line-heavy');
      const compactLine = $('guide-line-compact');
      if (heavyLine) {
        heavyLine.classList.toggle('is-highlighted', next === 'guide-heavy');
        heavyLine.classList.toggle('is-dimmed', next === 'guide-compact');
      }
      if (compactLine) {
        compactLine.classList.toggle('is-highlighted', next === 'guide-compact');
        compactLine.classList.toggle('is-dimmed', next === 'guide-heavy');
      }
    }

    function onPointerOver(e) {
      const eventEl = toElement(e.target);
      const stepRow = eventEl?.closest?.('.step-row[data-turn]');
      if (stepRow) {
        setLinkedBar(Number(stepRow.dataset.turn));
      } else if (!eventEl?.closest?.('.steps-list')) {
        setLinkedBar(null);
      }

      const segBtn = eventEl?.closest?.('.ctx-seg[data-seg-key]');
      setHoveredSegment(segBtn ? segBtn.dataset.segKey : null);

      const swarmSeg = eventEl?.closest?.('.swarm-seg[data-model-key]');
      setHoveredSwarmModel(swarmSeg ? swarmSeg.dataset.modelKey : null);

      const guideBtn = eventEl?.closest?.('.guide-key[data-tt]');
      setHoveredGuide(guideBtn ? guideBtn.dataset.tt : null);

      const target = eventEl?.closest?.('[data-tt]');
      if (!target || updaterUi?.isOpen?.() || budgetUi?.isOpen?.() || cockpitUi?.isOpen?.()) {
        if (activeTip?.trigger === 'pointer') hideTooltip();
        return;
      }
      showTooltipFor(target, e.clientX, e.clientY, 'pointer');
    }

    function onPointerMove(e) {
      if (!activeTip || activeTip.trigger !== 'pointer') return;
      const eventEl = toElement(e.target);
      if (!eventEl || !activeTip.target.contains(eventEl)) {
        const next = eventEl?.closest?.('[data-tt]');
        if (next) {
          showTooltipFor(next, e.clientX, e.clientY, 'pointer');
        } else {
          hideTooltip();
        }
        return;
      }
      if (Number.isFinite(e.clientX) && Number.isFinite(e.clientY)) {
        activeTip.pos = { x: e.clientX, y: e.clientY };
      }
      positionTooltip(activeTip.pos?.x, activeTip.pos?.y, activeTip.target);
    }

    function onPointerOut(e) {
      const eventEl = toElement(e.target);
      const relatedEl = toElement(e.relatedTarget);
      const outRow = eventEl?.closest?.('.step-row[data-turn]');
      if (outRow && !relatedEl?.closest?.(`.step-row[data-turn="${outRow.dataset.turn}"]`)) {
        const nextRow = relatedEl?.closest?.('.step-row[data-turn]');
        setLinkedBar(nextRow ? Number(nextRow.dataset.turn) : null);
      }

      const outSeg = eventEl?.closest?.('.ctx-seg[data-seg-key]');
      if (outSeg) {
        const nextSeg = relatedEl?.closest?.('.ctx-seg[data-seg-key]');
        setHoveredSegment(nextSeg ? nextSeg.dataset.segKey : null);
      }

      const outSwarm = eventEl?.closest?.('.swarm-seg[data-model-key]');
      if (outSwarm) {
        const nextSwarm = relatedEl?.closest?.('.swarm-seg[data-model-key]');
        setHoveredSwarmModel(nextSwarm ? nextSwarm.dataset.modelKey : null);
      }

      const outGuide = eventEl?.closest?.('.guide-key[data-tt]');
      if (outGuide) {
        const nextGuide = relatedEl?.closest?.('.guide-key[data-tt]');
        setHoveredGuide(nextGuide ? nextGuide.dataset.tt : null);
      }

      if (!activeTip || activeTip.trigger !== 'pointer') return;
      const related = relatedEl?.closest?.('[data-tt]');
      if (!related) hideTooltip();
    }

    function onFocusIn(e) {
      if (restoringFocus) return;
      if (updaterUi?.isOpen?.() || budgetUi?.isOpen?.() || cockpitUi?.isOpen?.()) return;
      const eventEl = toElement(e.target);
      const segBtn = eventEl?.closest?.('.ctx-seg[data-seg-key]');
      if (segBtn) setHoveredSegment(segBtn.dataset.segKey);
      const swarmSeg = eventEl?.closest?.('.swarm-seg[data-model-key]');
      if (swarmSeg) setHoveredSwarmModel(swarmSeg.dataset.modelKey);
      const guideBtn = eventEl?.closest?.('.guide-key[data-tt]');
      if (guideBtn) setHoveredGuide(guideBtn.dataset.tt);
      const target = eventEl?.closest?.('[data-tt]');
      if (!target) return;
      if (activeTip?.trigger === 'pointer' && activeTip.target === target) return;
      showTooltipFor(target, undefined, undefined, 'focus');
    }

    function onFocusOut(e) {
      if (restoringFocus || reconcilingDom) return;
      const eventEl = toElement(e.target);
      const relatedEl = toElement(e.relatedTarget);
      const outSeg = eventEl?.closest?.('.ctx-seg[data-seg-key]');
      if (outSeg) {
        const nextSeg = relatedEl?.closest?.('.ctx-seg[data-seg-key]');
        setHoveredSegment(nextSeg ? nextSeg.dataset.segKey : null);
      }
      const outSwarm = eventEl?.closest?.('.swarm-seg[data-model-key]');
      if (outSwarm) {
        const nextSwarm = relatedEl?.closest?.('.swarm-seg[data-model-key]');
        setHoveredSwarmModel(nextSwarm ? nextSwarm.dataset.modelKey : null);
      }
      const outGuide = eventEl?.closest?.('.guide-key[data-tt]');
      if (outGuide) {
        const nextGuide = relatedEl?.closest?.('.guide-key[data-tt]');
        setHoveredGuide(nextGuide ? nextGuide.dataset.tt : null);
      }
      if (!activeTip || activeTip.trigger !== 'focus') return;
      if (eventEl?.closest?.('[data-tt]') !== activeTip.target) return;
      if (!relatedEl || !activeTip.target.contains(relatedEl)) {
        hideTooltip();
      }
    }

    function onKeyDown(e) {
      if (e.key === 'Escape') {
        if (cockpitUi?.isOpen?.()) {
          cockpitUi.close(true);
          return;
        }
        if (budgetUi?.isOpen?.()) {
          budgetUi.close(true);
          return;
        }
        if (updaterUi?.isOpen?.()) {
          updaterUi.close(true);
          return;
        }
        if (activeTip) hideTooltip();
      }
    }

    // Chart <-> Step linking
    function setLinkedBar(turnNum) {
      doc.querySelectorAll('.bar-col.bar-linked').forEach((el) => el.classList.remove('bar-linked'));
      if (turnNum == null) return;
      const bar = doc.querySelector(`.bar-col[data-turn="${turnNum}"]`);
      if (bar) bar.classList.add('bar-linked');
    }

    function clearStepHighlights() {
      clearT(highlightTimer);
      highlightTimer = 0;
      doc.querySelectorAll('.step-row.step-highlight').forEach((el) => el.classList.remove('step-highlight'));
    }

    function clearDynamicLists() {
      const wrap = $('chart-wrap');
      const list = $('steps-list');
      const xAxis = $('chart-axis-x');
      if (wrap) reconcileChildren(wrap, [], (s) => String(s.turnNum), createBarNode, () => {});
      if (list) reconcileChildren(list, [], (s) => String(s.turnNum), createStepRowNode, () => {});
      if (xAxis) xAxis.textContent = '';
      chartGuides?.clearChartGuides?.(doc);
    }

    function blurDashboardFocus() {
      const dash = $('dashboard');
      const active = doc.activeElement;
      if (dash && active && active !== doc.body && active !== doc.documentElement && dash.contains(active)) {
        active.blur?.();
      }
    }

    function resetConversationState(ensureEmptyVisible = false) {
      hideTooltip();
      setLinkedBar(null);
      clearStepHighlights();
      blurDashboardFocus();
      clearDynamicLists();
      headsUp?.clearHeadsUpBanner?.(doc);
      changeNote?.clearChangeNote?.(doc);
      $('watchdog-banner')?.classList.add('hidden');
      $('dashboard')?.classList.add('hidden');
      renderedConvId = '';
      lastSnap = null;
      activeCategoryFilter = null;
      hoveredSegKey = null;
      hoveredSwarmModel = null;
      setHoveredGuide(null);
      workerPickerOpen = false;
      inspectedHelperId = null;
      inspectedHelperSnap = null;
      helperFetchSeq += 1;
      stepByTurn.clear();
      if (ensureEmptyVisible) {
        const emptyCard = $('empty-state');
        if (emptyCard) {
          emptyCard.classList.remove('is-error');
          emptyCard.classList.remove('hidden');
        }
        const emptyIcon = emptyCard?.querySelector('.empty-icon');
        if (emptyIcon) emptyIcon.textContent = '◎';
        const emptyHeading = $('empty-heading');
        if (emptyHeading) emptyHeading.textContent = 'Waiting for first reply';
        const emptySub = $('empty-sub');
        if (emptySub) {
          emptySub.textContent =
            'Chat space and fast-memory status will appear automatically as soon as the model responds.';
        }
        const emptyDetail = $('empty-error-detail');
        if (emptyDetail) {
          emptyDetail.textContent = '';
          emptyDetail.classList.add('hidden');
        }
      }
    }

    function captureFocusDesc() {
      const active = doc.activeElement;
      if (!active || active === doc.body || active === doc.documentElement) return null;
      return describeElement(active);
    }

    function restoreFocusIfNeeded(desc) {
      if (!desc) return;
      const target = resolveElement(desc);
      if (!target || !isElementVisible(target)) {
        const active = doc.activeElement;
        if (active && active !== doc.body && active !== doc.documentElement) {
          const activeDesc = describeElement(active);
          if (activeDesc && sameDesc(activeDesc, desc)) {
            active.blur?.();
          }
        }
        return;
      }
      if (doc.activeElement !== target) {
        restoringFocus = true;
        try {
          target.focus({ preventScroll: true });
        } finally {
          restoringFocus = false;
        }
      }
    }

    function jumpToStep(turnNum) {
      const displaySnap = getDisplaySnap();
      if (!displaySnap?.steps?.length) return;
      let needRender = false;
      if (!repliesOpen) {
        repliesOpen = true;
        needRender = true;
      }
      if (activeCategoryFilter) {
        const targetStep = stepByTurn.get(turnNum);
        const matchesFilter = Boolean(targetStep?.categoryDeltas?.[activeCategoryFilter] > 0);
        if (!matchesFilter) {
          activeCategoryFilter = null;
          needRender = true;
        }
      }
      if (spikesOnly) {
        const targetStep = stepByTurn.get(turnNum);
        if (!isSpikeStep(targetStep)) {
          spikesOnly = false;
          needRender = true;
        }
      }
      let row = doc.querySelector(`.step-row[data-turn="${turnNum}"]`);
      if (!row && !showAllSteps && displaySnap.steps.length > 20) {
        showAllSteps = true;
        needRender = true;
      }
      if (needRender) {
        reconcilingDom = true;
        try {
          if (displaySnap?.hasData) {
            const hasLearnedHeadsUp = Boolean(headsUp?.isLearnedHeadsUpActive?.(displaySnap));
            calmSummary?.renderSummaryCard?.(doc, displaySnap, hasLearnedHeadsUp, {
              rootSnap: lastSnap,
              activeAgentId: inspectedHelperId || 'main',
              activeCategoryFilter,
              hoveredSegKey,
              hoveredSwarmModel,
              workerPickerOpen,
            });
            renderChart(displaySnap.steps, displaySnap);
          }
          renderSteps(displaySnap.steps);
        } finally {
          reconcilingDom = false;
        }
        row = doc.querySelector(`.step-row[data-turn="${turnNum}"]`);
      }
      if (!row) return;
      clearStepHighlights();
      row.classList.add('step-highlight');
      const reducedMotion = Boolean(win.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
      row.scrollIntoView?.({ block: 'nearest', behavior: reducedMotion ? 'auto' : 'smooth' });
      highlightTimer = setT(() => {
        if (!destroyed) row.classList.remove('step-highlight');
      }, 1600);
    }

    function applyCategoryFilter(nextKey) {
      const displaySnap = getDisplaySnap();
      if (!displaySnap?.hasData) return;
      const prevFocusDesc = captureFocusDesc();
      activeCategoryFilter = nextKey || null;
      if (activeCategoryFilter && !repliesOpen) {
        repliesOpen = true;
      }
      reconcilingDom = true;
      try {
        const hasLearnedHeadsUp = Boolean(headsUp?.isLearnedHeadsUpActive?.(displaySnap));
        calmSummary?.renderSummaryCard?.(doc, displaySnap, hasLearnedHeadsUp, {
          rootSnap: lastSnap,
          activeAgentId: inspectedHelperId || 'main',
          activeCategoryFilter,
          hoveredSegKey,
          hoveredSwarmModel,
          workerPickerOpen,
        });
        renderChart(displaySnap.steps, displaySnap);
        renderSteps(displaySnap.steps);
      } finally {
        reconcilingDom = false;
      }
      restoreFocusIfNeeded(prevFocusDesc);
      syncActiveTooltip();
    }

    function onCtxBarClick(e) {
      const segBtn = toElement(e.target)?.closest?.('.ctx-seg[data-seg-key]');
      if (!segBtn) return;
      const key = segBtn.dataset.segKey;
      if (!key) return;
      applyCategoryFilter(activeCategoryFilter === key ? null : key);
    }

    function onStepsFilterChipClick() {
      if (!activeCategoryFilter) return;
      applyCategoryFilter(null);
    }

    async function loadInspectedHelper(helperId) {
      const seq = ++helperFetchSeq;
      try {
        const qs = new SearchParams();
        qs.set('conversationId', helperId);
        const f = win.sidecar?.fetch ? win.sidecar.fetch.bind(win.sidecar) : fetchFn;
        if (typeof f !== 'function') return;
        const res = await f(`/api/context?${qs.toString()}`, { method: 'GET' });
        if (!res.ok) return;
        const data = await res.json();
        if (destroyed || seq !== helperFetchSeq || inspectedHelperId !== helperId) return;
        if (data && data.hasData) {
          inspectedHelperSnap = data;
          if (lastSnap) {
            renderActiveView();
          }
        }
      } catch {
        // Keep main view on helper fetch failure.
      }
    }

    function selectInspectedAgent(agentId) {
      if (!agentId || !lastSnap?.hasData) return;
      if (agentId === 'main') {
        if (!inspectedHelperId && !workerPickerOpen) return;
        inspectedHelperId = null;
        inspectedHelperSnap = null;
        workerPickerOpen = false;
        activeCategoryFilter = null;
        hoveredSegKey = null;
        helperFetchSeq += 1;
        hideTooltip();
        renderActiveView();
        return;
      }
      if (inspectedHelperId === agentId) {
        if (workerPickerOpen) {
          workerPickerOpen = false;
          calmSummary?.renderWorkerStrip?.(doc, lastSnap, inspectedHelperId, false);
        }
        return;
      }
      inspectedHelperId = agentId;
      inspectedHelperSnap = null;
      workerPickerOpen = false;
      activeCategoryFilter = null;
      hoveredSegKey = null;
      hideTooltip();
      calmSummary?.renderWorkerStrip?.(doc, lastSnap, inspectedHelperId, false);
      void loadInspectedHelper(agentId);
    }

    function onWorkerStripClick(e) {
      const pill = toElement(e.target)?.closest?.('.worker-pill[data-agent-id]');
      if (!pill || !lastSnap?.hasData) return;
      const agentId = pill.dataset.agentId;
      if (!agentId) return;
      if (agentId === '__more__') {
        workerPickerOpen = !workerPickerOpen;
        hideTooltip();
        calmSummary?.renderWorkerStrip?.(doc, lastSnap, inspectedHelperId || 'main', workerPickerOpen);
        return;
      }
      selectInspectedAgent(agentId);
    }

    function onWorkerPickerClick(e) {
      const item = toElement(e.target)?.closest?.('.worker-picker-item[data-agent-id]');
      if (!item) return;
      selectInspectedAgent(item.dataset.agentId);
    }

    function onInspectBackClick() {
      selectInspectedAgent('main');
    }

    function onChartClick(e) {
      const bar = toElement(e.target)?.closest?.('.bar-col[data-turn]');
      if (bar) jumpToStep(Number(bar.dataset.turn));
    }

    function onChartKeyDown(e) {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const bar = toElement(e.target)?.closest?.('.bar-col[data-turn]');
      if (!bar) return;
      e.preventDefault();
      jumpToStep(Number(bar.dataset.turn));
    }

    function onSpikesToggleClick() {
      const displaySnap = getDisplaySnap();
      if (!displaySnap?.steps?.length) return;
      const prevFocusDesc = captureFocusDesc();
      spikesOnly = !spikesOnly;
      if (spikesOnly && !repliesOpen) {
        repliesOpen = true;
      }
      reconcilingDom = true;
      try {
        renderSteps(displaySnap.steps);
      } finally {
        reconcilingDom = false;
      }
      restoreFocusIfNeeded(prevFocusDesc);
      syncActiveTooltip();
    }

    function onRepliesToggleClick() {
      const displaySnap = getDisplaySnap();
      if (!displaySnap?.steps?.length) return;
      const prevFocusDesc = captureFocusDesc();
      repliesOpen = !repliesOpen;
      reconcilingDom = true;
      try {
        renderSteps(displaySnap.steps);
      } finally {
        reconcilingDom = false;
      }
      restoreFocusIfNeeded(prevFocusDesc);
      syncActiveTooltip();
    }

    function onStepsToggleClick() {
      const displaySnap = getDisplaySnap();
      if (!displaySnap?.steps?.length) return;
      const prevFocusDesc = captureFocusDesc();
      showAllSteps = !showAllSteps;
      reconcilingDom = true;
      try {
        renderSteps(displaySnap.steps);
      } finally {
        reconcilingDom = false;
      }
      restoreFocusIfNeeded(prevFocusDesc);
      syncActiveTooltip();
    }

    function renderFreshness() {
      calmSummary?.renderFreshness?.(doc, getDisplaySnap(), now());
    }

    function createBarNode() {
      const col = doc.createElement('div');
      col.className = 'bar-col';
      col.setAttribute('tabindex', '0');
      col.dataset.tt = 'bar';

      const markersEl = doc.createElement('div');
      markersEl.className = 'bar-markers';
      const compactedDot = doc.createElement('span');
      compactedDot.className = 'bar-marker compacted-dot';
      compactedDot.setAttribute('aria-hidden', 'true');
      const switchDot = doc.createElement('span');
      switchDot.className = 'bar-marker switch-dot';
      switchDot.setAttribute('aria-hidden', 'true');

      const stackEl = doc.createElement('div');
      stackEl.className = 'bar-stack';
      const reusedEl = doc.createElement('div');
      reusedEl.className = 'seg-reused';
      const freshEl = doc.createElement('div');
      freshEl.className = 'seg-fresh';

      stackEl.appendChild(reusedEl);
      stackEl.appendChild(freshEl);

      const catSegs = {};
      for (const key of CHART_SEG_ORDER) {
        const segEl = doc.createElement('div');
        segEl.className = `seg-cat seg-${key}`;
        segEl.style.display = 'none';
        stackEl.appendChild(segEl);
        catSegs[key] = segEl;
      }

      const freshOverlayEl = doc.createElement('div');
      freshOverlayEl.className = 'bar-fresh-overlay';
      freshOverlayEl.setAttribute('aria-hidden', 'true');
      freshOverlayEl.style.display = 'none';
      stackEl.appendChild(freshOverlayEl);

      const cachedVeilEl = doc.createElement('div');
      cachedVeilEl.className = 'bar-cached-veil';
      cachedVeilEl.setAttribute('aria-hidden', 'true');
      cachedVeilEl.style.display = 'none';
      stackEl.appendChild(cachedVeilEl);

      const cacheRailEl = doc.createElement('span');
      cacheRailEl.className = 'bar-cache-rail';
      cacheRailEl.setAttribute('aria-hidden', 'true');
      cacheRailEl.style.display = 'none';

      col.appendChild(stackEl);
      col.appendChild(cacheRailEl);

      barParts.set(col, {
        markersEl,
        compactedDot,
        switchDot,
        stackEl,
        reusedEl,
        freshEl,
        catSegs,
        freshOverlayEl,
        cachedVeilEl,
        cacheRailEl,
      });
      return col;
    }

    function resolveChartCacheStyle(snap) {
      const raw = String(snap?.budget?.config?.chartCacheStyle || lastSnap?.budget?.config?.chartCacheStyle || '');
      if (raw === 'minimal_rail' || raw === 'prefix_cut') return raw;
      return 'frost_rail';
    }

    function updateBarNode(col, s, scaleMax, hasBreakdown = false, chartStyle = 'frost_rail') {
      const parts = barParts.get(col);
      const rawTotal = Number(s.totalContext);
      const safeTotal = Number.isFinite(rawTotal) && rawTotal > 0 ? rawTotal : 0;
      const safeScale = Number.isFinite(scaleMax) && scaleMax > 0 ? scaleMax : 1;
      const totalH = Math.max(3, Math.min(100, (safeTotal / safeScale) * 100));
      const rawCached = Number(s.cacheReadTokens);
      const safeCached = Number.isFinite(rawCached) && rawCached > 0 ? rawCached : 0;
      const reusedShare = safeTotal > 0 ? Math.min(100, Math.max(0, (safeCached / safeTotal) * 100)) : 0;
      const freshShare = 100 - reusedShare;

      const hitNum = Number(s.cacheHitPct);
      const safeHit = Number.isFinite(hitNum) ? hitNum : reusedShare;
      const isColdMiss = Boolean(
        hasBreakdown && safeHit < 30 && (s.turnNum > 1 || safeTotal >= 20_000)
      );

      col.classList.toggle('compacted-bar', Boolean(s.compacted));
      col.classList.toggle('switch-bar', Boolean(s.modelSwitched));
      col.classList.toggle('bar-cache-miss', isColdMiss);
      const catMatch = Boolean(activeCategoryFilter && (Number(s.categoryDeltas?.[activeCategoryFilter]) || 0) > 0);
      col.classList.toggle('bar-cat-match', catMatch);
      col.classList.toggle('bar-cat-dim', Boolean(activeCategoryFilter && !catMatch));
      const turnStr = String(s.turnNum);
      if (col.dataset.turn !== turnStr) col.dataset.turn = turnStr;
      const label = `Reply ${s.turnNum}: ${fmtExact(safeTotal)} tokens, ${safeHit}% reused`;
      if (col.getAttribute('aria-label') !== label) col.setAttribute('aria-label', label);

      const {
        markersEl,
        compactedDot,
        switchDot,
        stackEl,
        reusedEl,
        freshEl,
        catSegs,
        freshOverlayEl,
        cachedVeilEl,
        cacheRailEl,
      } = parts;
      if (s.compacted || s.modelSwitched) {
        if (markersEl.parentNode !== col) col.insertBefore(markersEl, stackEl);
        if (s.compacted) {
          if (markersEl.firstChild !== compactedDot) {
            markersEl.insertBefore(compactedDot, markersEl.firstChild);
          }
        } else if (compactedDot.parentNode === markersEl) {
          compactedDot.remove();
        }
        if (s.modelSwitched) {
          if (switchDot.parentNode !== markersEl) markersEl.appendChild(switchDot);
        } else if (switchDot.parentNode === markersEl) {
          switchDot.remove();
        }
      } else if (markersEl.parentNode === col) {
        markersEl.remove();
      }

      stackEl.style.height = `${totalH.toFixed(2)}%`;

      const bd = hasBreakdown && s.categoryBreakdown && typeof s.categoryBreakdown === 'object'
        ? s.categoryBreakdown
        : null;
      let bdSum = 0;
      if (bd) {
        for (const key of CHART_SEG_ORDER) {
          const val = Number(bd[key]);
          if (Number.isFinite(val) && val > 0) bdSum += val;
        }
      }

      if (bd && bdSum > 0) {
        reusedEl.style.display = 'none';
        freshEl.style.display = 'none';
        for (const key of CHART_SEG_ORDER) {
          const el = catSegs[key];
          const val = Number(bd[key]);
          if (Number.isFinite(val) && val > 0) {
            el.style.display = '';
            el.style.height = `${((val / bdSum) * 100).toFixed(2)}%`;
          } else {
            el.style.display = 'none';
            el.style.height = '0%';
          }
        }

        // Apply selected unified cache encoding style
        if (chartStyle === 'frost_rail') {
          if (freshShare > 1) {
            freshOverlayEl.style.display = '';
            freshOverlayEl.style.height = `${Math.min(100, freshShare).toFixed(2)}%`;
          } else {
            freshOverlayEl.style.display = 'none';
            freshOverlayEl.style.height = '0%';
          }
          cachedVeilEl.style.display = 'none';
          cachedVeilEl.style.height = '0%';
        } else if (chartStyle === 'prefix_cut') {
          freshOverlayEl.style.display = 'none';
          freshOverlayEl.style.height = '0%';
          if (reusedShare > 1) {
            cachedVeilEl.style.display = '';
            cachedVeilEl.style.height = `${Math.min(100, reusedShare).toFixed(2)}%`;
          } else {
            cachedVeilEl.style.display = 'none';
            cachedVeilEl.style.height = '0%';
          }
        } else {
          // minimal_rail: solid bars with zero hatch/veil
          freshOverlayEl.style.display = 'none';
          freshOverlayEl.style.height = '0%';
          cachedVeilEl.style.display = 'none';
          cachedVeilEl.style.height = '0%';
        }

        const showRail = chartStyle === 'frost_rail' || chartStyle === 'minimal_rail';
        if (showRail) {
          const railTier = safeHit >= 70 ? 'is-hit' : safeHit >= 30 ? 'is-partial' : 'is-miss';
          const railCls = `bar-cache-rail ${railTier}`;
          if (cacheRailEl.className !== railCls) cacheRailEl.className = railCls;
          cacheRailEl.style.display = '';
        } else {
          cacheRailEl.style.display = 'none';
        }
      } else {
        reusedEl.style.display = '';
        freshEl.style.display = '';
        reusedEl.style.height = `${reusedShare.toFixed(2)}%`;
        freshEl.style.height = `${freshShare.toFixed(2)}%`;
        for (const key of CHART_SEG_ORDER) {
          const el = catSegs[key];
          el.style.display = 'none';
          el.style.height = '0%';
        }
        freshOverlayEl.style.display = 'none';
        cachedVeilEl.style.display = 'none';
        cacheRailEl.style.display = 'none';
      }
    }

    function renderChartLegend(legendEl, hasBreakdown, chartStyle) {
      if (!legendEl) return;
      let html;
      if (!hasBreakdown) {
        html =
          '<span class="leg-item"><span class="swatch reused"></span>Reused</span>' +
          '<span class="leg-item"><span class="swatch fresh"></span>New</span>';
      } else if (chartStyle === 'minimal_rail') {
        html =
          '<span class="leg-sep">Cache rail:</span>' +
          '<span class="leg-item"><span class="swatch hit"></span>Hit</span>' +
          '<span class="leg-item"><span class="swatch partial"></span>Partial</span>' +
          '<span class="leg-item"><span class="swatch miss"></span>Miss</span>';
      } else if (chartStyle === 'prefix_cut') {
        html =
          '<span class="leg-item"><span class="swatch prefix-cut"></span>Fresh top</span>' +
          '<span class="leg-item"><span class="swatch miss"></span>Miss</span>';
      } else {
        html =
          '<span class="leg-item"><span class="swatch fresh-hatch"></span>Fresh</span>' +
          '<span class="leg-sep">· Rail:</span>' +
          '<span class="leg-item"><span class="swatch hit"></span>Hit</span>' +
          '<span class="leg-item"><span class="swatch partial"></span>Partial</span>' +
          '<span class="leg-item"><span class="swatch miss"></span>Miss</span>';
      }
      if (legendEl.innerHTML !== html) legendEl.innerHTML = html;
      legendEl.classList.remove('hidden');
    }

    function renderChart(steps, snap = lastSnap) {
      const wrap = $('chart-wrap');
      const stageEl = $('chart-stage');
      const railLabelEl = $('chart-rail-label');
      const railBgEl = $('chart-rail-bg');
      const yMaxEl = $('chart-y-max');
      const yMidEl = $('chart-y-mid');
      const xAxisEl = $('chart-axis-x');
      const legendEl = $('chart-legend');
      const chartSteps = Array.isArray(steps) ? steps.slice(-40) : [];
      if (!chartSteps.length) {
        reconcileChildren(wrap, [], (s) => String(s.turnNum), createBarNode, () => {});
        yMaxEl.textContent = '0';
        yMidEl.textContent = '0';
        xAxisEl.textContent = '';
        stageEl?.classList.remove('has-cache-rail');
        railLabelEl?.classList.add('hidden');
        railBgEl?.classList.add('hidden');
        renderChartLegend(legendEl, false, 'frost_rail');
        chartGuides?.clearChartGuides?.(doc);
        return;
      }

      const hasBreakdown = chartSteps.some(
        (s) => s?.categoryBreakdown && typeof s.categoryBreakdown === 'object' && Object.keys(s.categoryBreakdown).length > 0
      );
      const chartStyle = resolveChartCacheStyle(snap);
      const showRail = hasBreakdown && (chartStyle === 'frost_rail' || chartStyle === 'minimal_rail');
      stageEl?.classList.toggle('has-cache-rail', showRail);
      railLabelEl?.classList.toggle('hidden', !showRail);
      railBgEl?.classList.toggle('hidden', !showRail);
      wrap?.setAttribute('data-chart-style', hasBreakdown ? chartStyle : 'legacy');
      renderChartLegend(legendEl, hasBreakdown, chartStyle);

      const thresholds = chartGuides?.resolveGuideThresholds?.(snap) || null;
      const layout = chartGuides?.computeChartLayout?.(chartSteps, thresholds) || null;
      const rawFallbackMax = Math.max(
        ...chartSteps.map((s) => {
          const t = Number(s?.totalContext);
          return Number.isFinite(t) && t > 0 ? t : 0;
        }),
        1
      );
      const rawScaleMax = layout ? layout.scaleMax : niceScaleMax(rawFallbackMax);
      const scaleMax = Number.isFinite(rawScaleMax) && rawScaleMax > 0 ? rawScaleMax : 1;
      yMaxEl.textContent = fmtGuideTokens(scaleMax);
      yMidEl.textContent = fmtGuideTokens(scaleMax / 2);

      reconcileChildren(
        wrap,
        chartSteps,
        (s) => String(s.turnNum),
        createBarNode,
        (node, s) => updateBarNode(node, s, scaleMax, hasBreakdown, chartStyle)
      );

      const first = chartSteps[0].turnNum;
      const last = chartSteps[chartSteps.length - 1].turnNum;
      const leftText = `Reply #${first}`;
      const rightText = first === last ? 'click bar to jump' : `Reply #${last}`;
      if (xAxisEl.children.length !== 2) {
        xAxisEl.textContent = '';
        xAxisEl.appendChild(doc.createElement('span'));
        xAxisEl.appendChild(doc.createElement('span'));
      }
      if (xAxisEl.children[0].textContent !== leftText) xAxisEl.children[0].textContent = leftText;
      if (xAxisEl.children[1].textContent !== rightText) xAxisEl.children[1].textContent = rightText;

      if (chartGuides && layout && thresholds) {
        chartGuides.renderChartGuides(doc, layout, thresholds);
      }
    }

    function createChipNode() {
      return doc.createElement('span');
    }

    function updateChipNode(chipEl, spec) {
      if (chipEl.className !== spec.cls) chipEl.className = spec.cls;
      if (chipEl.textContent !== spec.text) chipEl.textContent = spec.text;
      if (spec.title != null) {
        if (chipEl.getAttribute('title') !== spec.title) chipEl.setAttribute('title', spec.title);
      } else if (chipEl.hasAttribute('title')) {
        chipEl.removeAttribute('title');
      }
      if (spec.tt) {
        if (chipEl.getAttribute('tabindex') !== '0') chipEl.setAttribute('tabindex', '0');
        if (chipEl.dataset.tt !== spec.tt) chipEl.dataset.tt = spec.tt;
        if (chipEl.dataset.turn !== spec.turn) chipEl.dataset.turn = spec.turn;
        if (spec.ttIdx != null) {
          if (chipEl.dataset.ttIdx !== spec.ttIdx) chipEl.dataset.ttIdx = spec.ttIdx;
        } else if ('ttIdx' in chipEl.dataset) {
          delete chipEl.dataset.ttIdx;
        }
      } else {
        if (chipEl.hasAttribute('tabindex')) chipEl.removeAttribute('tabindex');
        if ('tt' in chipEl.dataset) delete chipEl.dataset.tt;
        if ('turn' in chipEl.dataset) delete chipEl.dataset.turn;
        if ('ttIdx' in chipEl.dataset) delete chipEl.dataset.ttIdx;
      }
    }

    function createStepRowNode() {
      const row = doc.createElement('div');
      row.className = 'step-row';

      const head = doc.createElement('div');
      head.className = 'step-head';
      const headLeft = doc.createElement('div');
      headLeft.className = 'step-head-left';

      const numEl = doc.createElement('span');
      numEl.className = 'step-num';
      const totalEl = doc.createElement('span');
      totalEl.className = 'step-total';
      const deltaEl = doc.createElement('span');
      deltaEl.className = 'step-delta';
      const clockEl = doc.createElement('span');
      clockEl.className = 'small muted';

      headLeft.appendChild(numEl);
      headLeft.appendChild(totalEl);
      headLeft.appendChild(clockEl);

      const hitEl = doc.createElement('span');
      hitEl.className = 'hit-badge';
      hitEl.setAttribute('tabindex', '0');
      hitEl.dataset.tt = 'hit';

      head.appendChild(headLeft);
      head.appendChild(hitEl);

      const metrics = doc.createElement('div');
      metrics.className = 'step-metrics';
      const cachedEl = doc.createElement('span');
      const freshEl = doc.createElement('span');
      const outEl = doc.createElement('span');
      metrics.appendChild(cachedEl);
      metrics.appendChild(freshEl);
      metrics.appendChild(outEl);

      const signalsEl = doc.createElement('div');
      signalsEl.className = 'step-signals';

      row.appendChild(head);
      row.appendChild(metrics);

      rowParts.set(row, {
        headLeft,
        numEl,
        totalEl,
        deltaEl,
        clockEl,
        hitEl,
        cachedEl,
        freshEl,
        outEl,
        signalsEl,
      });
      return row;
    }

    function updateStepRowNode(row, s) {
      const parts = rowParts.get(row);
      const turnStr = String(s.turnNum);
      if (row.dataset.turn !== turnStr) row.dataset.turn = turnStr;

      const numText = `#${s.turnNum}`;
      if (parts.numEl.textContent !== numText) parts.numEl.textContent = numText;

      const totalText = fmtGuideTokens(s.totalContext);
      if (parts.totalEl.textContent !== totalText) parts.totalEl.textContent = totalText;

      const deltaInfo = calmSummary?.formatStepDelta
        ? calmSummary.formatStepDelta(s)
        : { text: '', cls: 'step-delta' };
      if (deltaInfo.text) {
        if (parts.deltaEl.className !== deltaInfo.cls) parts.deltaEl.className = deltaInfo.cls;
        if (parts.deltaEl.textContent !== deltaInfo.text) parts.deltaEl.textContent = deltaInfo.text;
        if (parts.deltaEl.parentNode !== parts.headLeft) {
          parts.headLeft.insertBefore(parts.deltaEl, parts.clockEl);
        }
      } else if (parts.deltaEl.parentNode === parts.headLeft) {
        parts.deltaEl.remove();
      }

      const clockText = fmtClock(s.createdAt);
      if (parts.clockEl.textContent !== clockText) parts.clockEl.textContent = clockText;

      const hitInfo = calmSummary?.formatHitBadge
        ? calmSummary.formatHitBadge(s, lastSnap?.burnCurrency)
        : { text: `${(Number(s.cacheHitPct) || 0).toFixed(0)}% reused`, cls: 'hit-badge cold' };
      if (parts.hitEl.className !== hitInfo.cls) parts.hitEl.className = hitInfo.cls;
      if (parts.hitEl.dataset.turn !== turnStr) parts.hitEl.dataset.turn = turnStr;
      if (typeof hitInfo.html === 'string') {
        if (parts.hitEl.innerHTML !== hitInfo.html) parts.hitEl.innerHTML = hitInfo.html;
      } else if (parts.hitEl.textContent !== hitInfo.text) {
        parts.hitEl.textContent = hitInfo.text;
      }

      const metricsInfo = calmSummary?.formatStepMetrics
        ? calmSummary.formatStepMetrics(s, lastSnap?.burnCurrency)
        : {
            reused: `${fmtGuideTokens(s.cacheReadTokens)} reused`,
            fresh: ` · ${fmtGuideTokens(s.freshTokens)} new`,
            out: ` · ${fmtGuideTokens(s.outputTokens)} reply`,
          };
      if (parts.cachedEl.textContent !== metricsInfo.reused) parts.cachedEl.textContent = metricsInfo.reused;
      if (parts.freshEl.textContent !== metricsInfo.fresh) parts.freshEl.textContent = metricsInfo.fresh;
      if (parts.outEl.textContent !== metricsInfo.out) parts.outEl.textContent = metricsInfo.out;

      const chips = calmSummary?.buildStepChips ? calmSummary.buildStepChips(s) : [];
      if (chips.length > 0) {
        if (parts.signalsEl.parentNode !== row) row.appendChild(parts.signalsEl);
        reconcileChildren(parts.signalsEl, chips, (c) => c.key, createChipNode, updateChipNode);
      } else {
        reconcileChildren(parts.signalsEl, [], (c) => c.key, createChipNode, updateChipNode);
        if (parts.signalsEl.parentNode === row) parts.signalsEl.remove();
      }
    }

    function renderSteps(steps) {
      const list = $('steps-list');
      const toggleBtn = $('steps-toggle');
      const repliesMeta = $('replies-meta');
      const repliesToggle = $('replies-toggle');
      const stepsBody = $('steps-body');
      const filterChip = $('steps-filter-chip');
      const spikesBtn = $('steps-spikes-btn');
      const displaySnap = getDisplaySnap();

      const safeSteps = Array.isArray(steps) ? steps : [];
      const catFiltered = activeCategoryFilter
        ? safeSteps.filter((s) => (Number(s?.categoryDeltas?.[activeCategoryFilter]) || 0) > 0)
        : safeSteps;
      const spikeCount = catFiltered.filter(isSpikeStep).length;
      if (spikesOnly && spikeCount === 0) spikesOnly = false;
      const filteredSteps = spikesOnly ? catFiltered.filter(isSpikeStep) : catFiltered;
      const reversed = [...filteredSteps].reverse();
      const totalCount = displaySnap?.modelSteps || safeSteps.length;
      const limit = showAllSteps ? reversed.length : 20;
      const recent = reversed.slice(0, limit);

      if (spikesBtn) {
        if (spikeCount > 0) {
          const label = `Spikes (${spikeCount})`;
          if (spikesBtn.textContent !== label) spikesBtn.textContent = label;
          spikesBtn.classList.remove('hidden');
          spikesBtn.classList.toggle('is-active', spikesOnly);
          spikesBtn.setAttribute('aria-pressed', String(spikesOnly));
        } else {
          spikesBtn.classList.add('hidden');
          spikesBtn.classList.remove('is-active');
          spikesBtn.setAttribute('aria-pressed', 'false');
        }
      }

      if (filterChip) {
        if (activeCategoryFilter) {
          const segLabel =
            calmSummary?.SEGMENT_META?.[activeCategoryFilter]?.label || activeCategoryFilter;
          const chipHtml =
            `<span class="seg-dot seg-${esc(activeCategoryFilter)}"></span>` +
            `${esc(segLabel)} (${filteredSteps.length}) ×`;
          if (filterChip.innerHTML !== chipHtml) filterChip.innerHTML = chipHtml;
          filterChip.classList.remove('hidden');
        } else {
          filterChip.classList.add('hidden');
          if (filterChip.textContent) filterChip.textContent = '';
        }
      }

      if (repliesMeta) {
        const metaInfo = calmSummary?.formatRepliesMeta
          ? calmSummary.formatRepliesMeta(displaySnap)
          : { text: `(${totalCount})` };
        if (metaInfo && typeof metaInfo === 'object' && typeof metaInfo.html === 'string') {
          if (repliesMeta.innerHTML !== metaInfo.html) repliesMeta.innerHTML = metaInfo.html;
        } else {
          const metaText = typeof metaInfo === 'string' ? metaInfo : `(${totalCount})`;
          if (repliesMeta.textContent !== metaText) repliesMeta.textContent = metaText;
        }
      }
      if (repliesToggle) {
        const label = repliesOpen ? 'Hide' : 'Show';
        if (repliesToggle.textContent !== label) repliesToggle.textContent = label;
        repliesToggle.setAttribute('aria-expanded', String(repliesOpen));
      }
      stepsBody?.classList.toggle('hidden', !repliesOpen);

      if (toggleBtn) {
        if (reversed.length > 20) {
          toggleBtn.classList.remove('hidden');
          toggleBtn.textContent = showAllSteps ? 'Show 20' : `Show all (${reversed.length})`;
        } else {
          toggleBtn.classList.add('hidden');
        }
      }

      reconcileChildren(
        list,
        recent,
        (s) => String(s.turnNum),
        createStepRowNode,
        updateStepRowNode
      );
    }

    function renderWatchdogBanner(snap) {
      const banner = $('watchdog-banner');
      const copyEl = $('watchdog-copy');
      const cancelBtn = $('watchdog-cancel-btn');
      if (!banner || !copyEl) return;
      const wd = snap?.watchdog;
      if (!wd || !wd.enabled) {
        banner.classList.add('hidden');
        return;
      }
      const stalledWorkers = Array.isArray(wd.stalledWorkers) ? wd.stalledWorkers : [];
      if (!wd.stalled && stalledWorkers.length === 0) {
        banner.classList.add('hidden');
        return;
      }

      let targetId = '';
      let msg = '';
      if (wd.stalled) {
        targetId = snap.conversationId || getConvId();
        msg = `Chat stalled (${fmtDuration(wd.silentSec)} silent while RUNNING) — likely stuck on a tool or stream.`;
      } else {
        const top = stalledWorkers[0];
        targetId = top.id;
        const extra = stalledWorkers.length > 1 ? ` (+${stalledWorkers.length - 1} more)` : '';
        msg = `Zombie worker: ${top.role}${top.shortModel ? ` (${top.shortModel})` : ''} silent ${fmtDuration(top.silentSec)}${extra}.`;
      }

      if (copyEl.textContent !== msg) copyEl.textContent = msg;
      if (cancelBtn) {
        if (wd.canCancel && targetId) {
          cancelBtn.dataset.cancelId = targetId;
          cancelBtn.textContent = wd.stalled ? 'Cancel Run' : 'Cancel Worker';
          cancelBtn.classList.remove('hidden');
        } else {
          cancelBtn.classList.add('hidden');
        }
      }
      banner.classList.remove('hidden');
    }

    async function onWatchdogCancelClick(e) {
      const btn = toElement(e.target)?.closest?.('#watchdog-cancel-btn');
      const targetId = btn?.dataset?.cancelId || '';
      if (!btn || !targetId || btn.disabled) return;
      const f = win.sidecar?.fetch ? win.sidecar.fetch.bind(win.sidecar) : fetchFn;
      if (typeof f !== 'function') return;
      btn.disabled = true;
      btn.textContent = 'Canceling…';
      try {
        const res = await f('/api/watchdog/cancel', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ conversationId: targetId }),
        });
        const data = await res?.json?.();
        btn.textContent = data?.ok ? 'Canceled' : 'Retry Cancel';
        etag = '';
        if (!pollInFlight) void poll();
      } catch {
        btn.textContent = 'Retry Cancel';
      } finally {
        btn.disabled = false;
      }
    }

    async function onChangeNoteActionsClick(e) {
      const btn = toElement(e.target)?.closest?.('button[data-rescue-action]');
      if (!btn || btn.disabled) return;
      const action = btn.dataset.rescueAction === 'inject' ? 'inject' : 'copy';
      const convId = lastSnap?.conversationId || getConvId();
      const statusEl = $('rescue-status');
      const f = win.sidecar?.fetch ? win.sidecar.fetch.bind(win.sidecar) : fetchFn;
      if (!convId || typeof f !== 'function') return;
      btn.disabled = true;
      if (statusEl) statusEl.textContent = action === 'inject' ? 'Injecting…' : 'Copying…';
      try {
        const res = await f('/api/rescue/anchor', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ conversationId: convId, action }),
        });
        const data = await res?.json?.();
        if (data?.ok) {
          if (statusEl) {
            statusEl.textContent =
              action === 'inject'
                ? `Injected (~${data.estTokens || 0} tok)`
                : `Copied (~${data.estTokens || 0} tok)`;
          }
        } else if (action === 'copy' && data?.prompt && nav?.clipboard?.writeText) {
          await nav.clipboard.writeText(data.prompt);
          if (statusEl) statusEl.textContent = `Copied (~${data.estTokens || 0} tok)`;
        } else if (statusEl) {
          statusEl.textContent = data?.error || 'Failed';
        }
      } catch {
        if (statusEl) statusEl.textContent = 'Failed';
      } finally {
        btn.disabled = false;
      }
    }

    function renderActiveView() {
      const displaySnap = getDisplaySnap();
      if (!displaySnap?.hasData) return;
      const prevFocusDesc = captureFocusDesc();
      stepByTurn.clear();
      if (Array.isArray(displaySnap.steps)) {
        for (const s of displaySnap.steps) stepByTurn.set(s.turnNum, s);
      }
      if (activeCategoryFilter) {
        const stillExists = Boolean(
          displaySnap.contextBreakdown?.segments?.some((seg) => seg.key === activeCategoryFilter)
        );
        if (!stillExists) activeCategoryFilter = null;
      }

      $('model-badge').textContent = displaySnap.modelLabel || displaySnap.model || 'Model';

      const hasLearnedHeadsUp = Boolean(headsUp?.isLearnedHeadsUpActive?.(displaySnap));
      calmSummary?.renderSummaryCard?.(doc, displaySnap, hasLearnedHeadsUp, {
        rootSnap: lastSnap,
        activeAgentId: inspectedHelperId || 'main',
        activeCategoryFilter,
        hoveredSegKey,
        hoveredSwarmModel,
        workerPickerOpen,
      });
      headsUp?.renderHeadsUpBanner?.(doc, displaySnap);
      changeNote?.renderChangeNote?.(doc, displaySnap);
      renderWatchdogBanner(lastSnap);
      renderFreshness();

      reconcilingDom = true;
      try {
        renderChart(displaySnap.steps, displaySnap);
        renderSteps(displaySnap.steps);
      } finally {
        reconcilingDom = false;
      }

      restoreFocusIfNeeded(prevFocusDesc);
      syncActiveTooltip();
    }

    function applySnapshotRender(snap, nextConvId) {
      const prevFocusDesc = snap.hasData ? captureFocusDesc() : null;

      lastSnap = snap;
      stepByTurn.clear();
      if (Array.isArray(snap.steps)) {
        for (const s of snap.steps) stepByTurn.set(s.turnNum, s);
      }

      if (snap.pluginVersion) {
        $('plugin-version').textContent = `AgyToolkit v${snap.pluginVersion}`;
      }
      updaterUi?.sync?.(snap.update ?? null, snap.pluginVersion || '');
      budgetUi?.sync?.(snap.budget ?? null, snap.keepAlive ?? null);
      cockpitUi?.sync?.(snap);

      const convId = snap.conversationId || getConvId();
      $('conv-title').textContent = snap.title || 'Current Conversation';
      const convBtn = $('conv-id');
      if (convBtn && !convBtn.classList.contains('copied')) {
        convBtn.textContent = convId ? convId.slice(0, 8) : '';
      }

      const emptyCard = $('empty-state');
      const emptyIcon = emptyCard?.querySelector('.empty-icon');
      const emptyDetail = $('empty-error-detail');

      if (!snap.hasData) {
        $('dashboard').classList.add('hidden');
        emptyCard.classList.remove('hidden');
        hideTooltip();
        setLinkedBar(null);
        clearStepHighlights();
        blurDashboardFocus();
        headsUp?.clearHeadsUpBanner?.(doc);
        changeNote?.clearChangeNote?.(doc);
        $('watchdog-banner')?.classList.add('hidden');
        if (!nextConvId) {
          clearDynamicLists();
        }
        if (snap.reason === 'unreadable') {
          emptyCard.classList.add('is-error');
          $('model-badge').textContent = 'Read error';
          if (emptyIcon) emptyIcon.textContent = '⚠';
          $('empty-heading').textContent = 'Could not read conversation log';
          $('empty-sub').textContent =
            'The local transcript exists on disk, but AgyToolkit cannot read it cleanly. Check file permissions and readings will resume automatically once readable.';
          if (emptyDetail) {
            if (snap.errorCode) {
              emptyDetail.textContent = snap.errorCode;
              emptyDetail.classList.remove('hidden');
            } else {
              emptyDetail.textContent = '';
              emptyDetail.classList.add('hidden');
            }
          }
        } else if (snap.reason === 'no_conversation') {
          emptyCard.classList.remove('is-error');
          $('model-badge').textContent = 'Idle';
          if (emptyIcon) emptyIcon.textContent = '◎';
          $('empty-heading').textContent = 'No conversation selected';
          $('empty-sub').textContent =
            'Open any conversation and this panel will track its chat space and fast memory automatically.';
          if (emptyDetail) {
            emptyDetail.textContent = '';
            emptyDetail.classList.add('hidden');
          }
        } else {
          emptyCard.classList.remove('is-error');
          $('model-badge').textContent = 'Idle';
          if (emptyIcon) emptyIcon.textContent = '◎';
          $('empty-heading').textContent = 'Waiting for first reply';
          $('empty-sub').textContent =
            'Chat space and fast-memory status will appear automatically as soon as the model responds.';
          if (emptyDetail) {
            emptyDetail.textContent = '';
            emptyDetail.classList.add('hidden');
          }
        }
        renderedConvId = nextConvId || '';
        return;
      }

      if (inspectedHelperId) {
        const helperStillPresent = Boolean(
          snap.subagents?.items?.some((it) => it && it.id === inspectedHelperId)
        );
        if (!helperStillPresent) {
          inspectedHelperId = null;
          inspectedHelperSnap = null;
        } else {
          void loadInspectedHelper(inspectedHelperId);
        }
      }

      const displaySnap = getDisplaySnap();
      stepByTurn.clear();
      if (Array.isArray(displaySnap.steps)) {
        for (const s of displaySnap.steps) stepByTurn.set(s.turnNum, s);
      }
      if (activeCategoryFilter) {
        const stillExists = Boolean(
          displaySnap.contextBreakdown?.segments?.some((seg) => seg.key === activeCategoryFilter)
        );
        if (!stillExists) activeCategoryFilter = null;
      }

      $('model-badge').textContent = displaySnap.modelLabel || displaySnap.model || 'Model';

      const hasLearnedHeadsUp = Boolean(headsUp?.isLearnedHeadsUpActive?.(displaySnap));
      calmSummary?.renderSummaryCard?.(doc, displaySnap, hasLearnedHeadsUp, {
        rootSnap: snap,
        activeAgentId: inspectedHelperId || 'main',
        activeCategoryFilter,
        hoveredSegKey,
        hoveredSwarmModel,
        workerPickerOpen,
      });
      headsUp?.renderHeadsUpBanner?.(doc, displaySnap);
      changeNote?.renderChangeNote?.(doc, displaySnap);
      renderWatchdogBanner(snap);
      renderFreshness();

      reconcilingDom = true;
      try {
        renderChart(displaySnap.steps, displaySnap);
        renderSteps(displaySnap.steps);
      } finally {
        reconcilingDom = false;
      }

      emptyCard.classList.remove('is-error');
      emptyCard.classList.add('hidden');
      if (emptyDetail) {
        emptyDetail.textContent = '';
        emptyDetail.classList.add('hidden');
      }
      $('dashboard').classList.remove('hidden');

      restoreFocusIfNeeded(prevFocusDesc);
      syncActiveTooltip();
      renderedConvId = nextConvId;
    }

    function render(snap) {
      if (destroyed) return;
      const prevConvId = renderedConvId;
      const nextConvId = snap?.conversationId || getConvId() || '';
      const convSwitched = Boolean(prevConvId && nextConvId !== prevConvId);
      const prevLastSnap = lastSnap;

      if (convSwitched) {
        repliesOpen = false;
        spikesOnly = false;
        showAllSteps = false;
        resetConversationState();
      }

      try {
        applySnapshotRender(snap, nextConvId);
      } catch (err) {
        if (convSwitched || !prevLastSnap) {
          resetConversationState(true);
        } else {
          try {
            applySnapshotRender(prevLastSnap, prevConvId);
          } catch {
            resetConversationState(true);
          }
        }
        throw err;
      }
    }

    function setLive(ok, detail = '') {
      const pill = $('live-pill');
      const text = $('live-text');
      if (!pill || !text) return;
      pill.classList.toggle('stale', !ok);
      const label = ok ? 'Live' : 'Reconnecting';
      if (text.textContent !== label) text.textContent = label;
      pill.title = ok
        ? 'Updates automatically'
        : `Lost contact with AgyToolkit${detail ? ` (${detail})` : ''}; retrying`;
    }

    async function poll() {
      if (destroyed) return;
      clearT(pollTimer);
      pollTimer = 0;
      if (isHidden()) {
        wasHidden = true;
        return;
      }
      if (pollInFlight) return;
      pollInFlight = true;
      wasHidden = false;

      const convId = getConvId();
      if (convId !== activeConv) {
        const convChanged =
          Boolean(activeConv && convId !== activeConv) ||
          Boolean(renderedConvId && convId !== renderedConvId);
        activeConv = convId;
        etag = '';
        lastOk = 0;
        consecutiveErrors = 0;
        lastErr = '';
        repliesOpen = false;
        spikesOnly = false;
        showAllSteps = false;
        clearT(copyTimer);
        copyTimer = 0;
        if (convChanged) {
          resetConversationState(true);
        }
        restoreConvIdLabel();
      }

      let data = null;
      let fetchErr = null;
      try {
        const qs = new SearchParams();
        if (convId) qs.set('conversationId', convId);
        if (etag) qs.set('etag', etag);

        const f = win.sidecar?.fetch ? win.sidecar.fetch.bind(win.sidecar) : fetchFn;
        const res = await f(`/api/context?${qs.toString()}`, { method: 'GET' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        data = await res.json();
        if (!data || typeof data !== 'object') {
          throw new Error('Invalid response payload');
        }
      } catch (err) {
        fetchErr = err;
      }

      if (destroyed) {
        pollInFlight = false;
        return;
      }

      if (getConvId() !== convId) {
        pollInFlight = false;
        poll();
        return;
      }

      if (fetchErr) {
        consecutiveErrors += 1;
        lastErr = fetchErr?.message || String(fetchErr || 'network error');
        updaterUi?.notifyPollError?.();
        log.warn('[context-monitor] poll failed:', fetchErr);
      } else {
        try {
          if (!data.unchanged) {
            render(data);
            etag = data.etag || '';
          } else {
            renderFreshness();
          }
          lastOk = now();
          consecutiveErrors = 0;
          lastErr = '';
        } catch (err) {
          consecutiveErrors += 1;
          lastErr = `render: ${err?.message || String(err)}`;
          log.error('[context-monitor] render failed:', err);
        }
      }

      pollInFlight = false;
      if (destroyed) return;
      if (repollQueued) {
        repollQueued = false;
        poll();
        return;
      }
      if (isHidden()) {
        wasHidden = true;
        return;
      }

      const isStale =
        consecutiveErrors >= 2 && (lastOk === 0 || now() - lastOk > STALE_AFTER_MS);
      setLive(!isStale, lastErr);

      const delay =
        consecutiveErrors > 1
          ? Math.min(Math.round(POLL_MS * Math.pow(1.5, consecutiveErrors - 1)), MAX_BACKOFF_MS)
          : POLL_MS;
      clearT(pollTimer);
      pollTimer = setT(poll, delay);
    }

    function wakeIfVisible() {
      if (destroyed) return;
      if (isHidden()) {
        wasHidden = true;
        return;
      }
      if (!wasHidden) return;
      wasHidden = false;
      consecutiveErrors = 0;
      poll();
    }

    function onResizeFrame() {
      resizeRaf = 0;
      if (destroyed) return;
      wakeIfVisible();
      if (isHidden()) {
        hideTooltip();
        updaterUi?.close?.(false);
        budgetUi?.close?.(false);
        cockpitUi?.close?.(false);
        return;
      }
      updaterUi?.reposition?.();
      budgetUi?.reposition?.();
      cockpitUi?.reposition?.();
      const resolved = resolveVisibleTipTarget();
      if (resolved) {
        const pos = activeTip.trigger === 'pointer' ? activeTip.pos : null;
        positionTooltip(pos?.x, pos?.y, resolved);
      }
    }

    function onScroll() {
      hideTooltip();
      updaterUi?.reposition?.();
      budgetUi?.reposition?.();
      cockpitUi?.reposition?.();
    }

    function onResize() {
      caf(resizeRaf);
      resizeRaf = raf(onResizeFrame);
    }

    const convBtnEl = $('conv-id');
    const ctxBarEl = $('ctx-bar');
    const workerStripEl = $('worker-strip');
    const workerPickerEl = $('worker-picker');
    const inspectBackBtnEl = $('inspect-back-btn');
    const stepsFilterChipEl = $('steps-filter-chip');
    const stepsSpikesBtnEl = $('steps-spikes-btn');
    const watchdogCancelBtnEl = $('watchdog-cancel-btn');
    const changeNoteActionsEl = $('change-note-actions');
    const chartWrapEl = $('chart-wrap');
    const repliesToggleEl = $('replies-toggle');
    const stepsToggleEl = $('steps-toggle');
    const tabBtnContextEl = $('tab-btn-context');
    const tabBtnHandoffEl = $('tab-btn-handoff');
    const tabBtnUsageEl = $('tab-btn-usage');
    const tabBtnSettingsEl = $('tab-btn-settings');

    convBtnEl?.addEventListener('click', copyConvId);
    ctxBarEl?.addEventListener('click', onCtxBarClick);
    workerStripEl?.addEventListener('click', onWorkerStripClick);
    workerPickerEl?.addEventListener('click', onWorkerPickerClick);
    inspectBackBtnEl?.addEventListener('click', onInspectBackClick);
    stepsFilterChipEl?.addEventListener('click', onStepsFilterChipClick);
    stepsSpikesBtnEl?.addEventListener('click', onSpikesToggleClick);
    watchdogCancelBtnEl?.addEventListener('click', onWatchdogCancelClick);
    changeNoteActionsEl?.addEventListener('click', onChangeNoteActionsClick);
    tabBtnContextEl?.addEventListener('click', onTabBtnContextClick);
    tabBtnHandoffEl?.addEventListener('click', onTabBtnHandoffClick);
    tabBtnUsageEl?.addEventListener('click', onTabBtnUsageClick);
    tabBtnSettingsEl?.addEventListener('click', onTabBtnSettingsClick);
    doc.addEventListener('pointerover', onPointerOver);
    doc.addEventListener('pointermove', onPointerMove);
    doc.addEventListener('pointerout', onPointerOut);
    doc.addEventListener('focusin', onFocusIn);
    doc.addEventListener('focusout', onFocusOut);
    doc.addEventListener('keydown', onKeyDown);
    win.addEventListener('scroll', onScroll, true);
    chartWrapEl?.addEventListener('click', onChartClick);
    chartWrapEl?.addEventListener('keydown', onChartKeyDown);
    repliesToggleEl?.addEventListener('click', onRepliesToggleClick);
    stepsToggleEl?.addEventListener('click', onStepsToggleClick);
    doc.addEventListener('visibilitychange', wakeIfVisible);
    win.addEventListener('focus', wakeIfVisible);
    win.addEventListener('resize', onResize);

    if (env.autoStart !== false) {
      freshnessTimer = setInt(() => {
        if (!destroyed && !isHidden()) {
          renderFreshness();
          cockpitUi?.tickFreshness?.();
        }
      }, 1000);
      poll();
    }

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      clearT(pollTimer);
      clearT(copyTimer);
      clearT(highlightTimer);
      clearInt(freshnessTimer);
      caf(resizeRaf);
      pollTimer = 0;
      repollQueued = false;
      copyTimer = 0;
      highlightTimer = 0;
      freshnessTimer = 0;
      resizeRaf = 0;
      themeObserver?.disconnect();
      themeObserver = null;

      convBtnEl?.removeEventListener('click', copyConvId);
      ctxBarEl?.removeEventListener('click', onCtxBarClick);
      workerStripEl?.removeEventListener('click', onWorkerStripClick);
      workerPickerEl?.removeEventListener('click', onWorkerPickerClick);
      inspectBackBtnEl?.removeEventListener('click', onInspectBackClick);
      stepsFilterChipEl?.removeEventListener('click', onStepsFilterChipClick);
      stepsSpikesBtnEl?.removeEventListener('click', onSpikesToggleClick);
      watchdogCancelBtnEl?.removeEventListener('click', onWatchdogCancelClick);
      changeNoteActionsEl?.removeEventListener('click', onChangeNoteActionsClick);
      tabBtnContextEl?.removeEventListener('click', onTabBtnContextClick);
      tabBtnHandoffEl?.removeEventListener('click', onTabBtnHandoffClick);
      tabBtnUsageEl?.removeEventListener('click', onTabBtnUsageClick);
      tabBtnSettingsEl?.removeEventListener('click', onTabBtnSettingsClick);
      doc.removeEventListener('pointerover', onPointerOver);
      doc.removeEventListener('pointermove', onPointerMove);
      doc.removeEventListener('pointerout', onPointerOut);
      doc.removeEventListener('focusin', onFocusIn);
      doc.removeEventListener('focusout', onFocusOut);
      doc.removeEventListener('keydown', onKeyDown);
      win.removeEventListener('scroll', onScroll, true);
      chartWrapEl?.removeEventListener('click', onChartClick);
      chartWrapEl?.removeEventListener('keydown', onChartKeyDown);
      repliesToggleEl?.removeEventListener('click', onRepliesToggleClick);
      stepsToggleEl?.removeEventListener('click', onStepsToggleClick);
      doc.removeEventListener('visibilitychange', wakeIfVisible);
      win.removeEventListener('focus', wakeIfVisible);
      win.removeEventListener('resize', onResize);
      updaterUi?.destroy?.();
      budgetUi?.destroy?.();
      cockpitUi?.destroy?.();
      statsUi?.destroy?.();
      hideTooltip();
    }

    return {
      poll,
      render,
      renderFreshness,
      renderChart,
      renderSteps,
      hideTooltip,
      positionTooltip,
      setLive,
      jumpToStep,
      setLinkedBar,
      syncTheme,
      switchMainTab,
      destroy,
      helpers,
    };
  }

  globalThis.__ContextMonitorApp = { createMonitorApp, helpers };

  const gWin = typeof window !== 'undefined' ? window : undefined;
  const gDoc = typeof document !== 'undefined' ? document : undefined;
  if (gWin && gDoc && !gWin.__CM_DISABLE_AUTO_BOOT__) {
    createMonitorApp();
  }
})();
