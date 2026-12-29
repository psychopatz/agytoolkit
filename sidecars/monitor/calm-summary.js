(() => {
  const ui = globalThis.__ContextMonitorUiUtils || {};
  const {
    fmtGuideTokens,
    fmtExact,
    esc,
    fmtDuration,
    fmtClock,
    fmtBytes,
    fmtSignedExact,
  } = ui;

  const SEGMENT_META = Object.freeze({
    tool_results: {
      label: 'Tool Results',
      countLabel: 'Tool returns',
      desc: 'File reads, command output, search results, and other tool returns since last compaction.',
    },
    assistant: {
      label: 'Assistant',
      countLabel: 'Model replies',
      desc: 'Assistant responses, tool call arguments, and retained reasoning since last compaction.',
    },
    system_tools: {
      label: 'System & Tools',
      countLabel: 'System notices',
      desc: 'System prompt, built-in & MCP tool schemas, skills, and workspace rules.',
    },
    subagent: {
      label: 'Subagent',
      countLabel: 'Subagent events',
      desc: 'Subagent spawn returns, status checks, and swarm worker handbacks.',
    },
    user_input: {
      label: 'User Input',
      countLabel: 'User turns',
      desc: 'Your prompts and attached media since last compaction.',
    },
    checkpoint: {
      label: 'Checkpoint',
      countLabel: 'Compactions',
      desc: 'Compaction summary carrying earlier conversation history forward.',
    },
  });

  function setTextIfChanged(el, text) {
    if (el && el.textContent !== text) el.textContent = text;
  }

  function setClassIfChanged(el, cls) {
    if (el && el.className !== cls) el.className = cls;
  }

  function setStyleIfChanged(el, prop, value) {
    if (el && el.style[prop] !== value) el.style[prop] = value;
  }

  function setHtmlIfChanged(el, html) {
    if (el && el.innerHTML !== html) el.innerHTML = html;
  }

  function setAttrIfChanged(el, name, value) {
    if (!el) return;
    if (value == null || value === '') {
      if (el.hasAttribute(name)) el.removeAttribute(name);
    } else if (el.getAttribute(name) !== String(value)) {
      el.setAttribute(name, String(value));
    }
  }

  function reconcileByAttr(parent, items, attrName, getKey, createFn, updateFn) {
    if (!parent) return;
    const existing = new Map();
    const desired = new Set(items.map((it, idx) => String(getKey(it, idx))));
    for (const child of Array.from(parent.children)) {
      const key = child.getAttribute(attrName);
      if (!key || !desired.has(key) || existing.has(key)) {
        child.remove();
      } else {
        existing.set(key, child);
      }
    }
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      const key = String(getKey(item, i));
      let node = existing.get(key);
      if (!node) {
        node = createFn(item, i);
        node.setAttribute(attrName, key);
      }
      updateFn(node, item, i);
      const current = parent.children[i] || null;
      if (current !== node) {
        parent.insertBefore(node, current);
      }
    }
  }

  function resolveSpaceDelta(latest) {
    if (!latest) return 'No change';
    const d = Number(latest.delta) || 0;
    if (latest.compacted) return d < 0 ? `Shrank by ${fmtGuideTokens(Math.abs(d))}` : 'Compacted';
    if (d > 0) return `+${fmtGuideTokens(d)} added`;
    if (d < 0) return `-${fmtGuideTokens(Math.abs(d))}`;
    return 'No change';
  }

  function resolveCtxStatus(fillPct, hasLearnedHeadsUp = false) {
    const safeFill = Number.isFinite(Number(fillPct)) ? Number(fillPct) : 0;
    if (safeFill > 100) return { label: 'Over window', cls: 'error' };
    if (safeFill >= 80) return { label: 'Nearly full', cls: 'error' };
    if (hasLearnedHeadsUp) return { label: 'Getting close to compact', cls: 'warn' };
    if (safeFill >= 70) return { label: 'Getting full', cls: 'warn' };
    if (safeFill >= 45) return { label: 'Past halfway', cls: 'ok' };
    return { label: 'Plenty of room', cls: 'ok' };
  }

  function renderSegmentedBar(doc, barEl, trackEl, snap, opts = {}) {
    if (!barEl) return;
    const rawSegs = Array.isArray(snap?.contextBreakdown?.segments)
      ? snap.contextBreakdown.segments.filter((s) => s && s.key && Number(s.tokens) > 0)
      : [];

    if (rawSegs.length === 0) {
      setAttrIfChanged(barEl, 'data-segmented', '');
      setAttrIfChanged(barEl, 'data-has-filter', '');
      setAttrIfChanged(barEl, 'data-has-hover', '');
      setAttrIfChanged(trackEl, 'data-pressure', '');
      reconcileByAttr(barEl, [], 'data-seg-key', (s) => s.key, () => doc.createElement('button'), () => {});
      return;
    }

    const activeFilter = opts.activeCategoryFilter || null;
    const hoveredKey = opts.hoveredSegKey || null;
    setAttrIfChanged(barEl, 'data-segmented', 'true');
    setAttrIfChanged(barEl, 'data-has-filter', activeFilter ? 'true' : '');
    setAttrIfChanged(barEl, 'data-has-hover', hoveredKey ? 'true' : '');
    setAttrIfChanged(trackEl, 'data-pressure', '');

    reconcileByAttr(
      barEl,
      rawSegs,
      'data-seg-key',
      (seg) => seg.key,
      () => {
        const btn = doc.createElement('button');
        btn.setAttribute('type', 'button');
        btn.dataset.tt = 'ctx-segment';
        return btn;
      },
      (btn, seg) => {
        const isSelected = Boolean(activeFilter && activeFilter === seg.key);
        const isHovered = Boolean(hoveredKey && hoveredKey === seg.key);
        const cls = `ctx-seg seg-${seg.key}${isSelected ? ' is-selected' : ''}${isHovered ? ' is-hovered' : ''}`;
        setClassIfChanged(btn, cls);
        setStyleIfChanged(btn, 'flexGrow', String(Math.max(1, Math.round(Number(seg.tokens) || 1))));
        const label = seg.label || SEGMENT_META[seg.key]?.label || seg.key;
        const pctChat = Number.isFinite(Number(seg.pctOfContext)) ? Number(seg.pctOfContext).toFixed(1) : '0.0';
        const aria = `${label}: ${fmtGuideTokens(seg.tokens)} (${pctChat}% of chat)`;
        setAttrIfChanged(btn, 'aria-label', aria);
        setAttrIfChanged(btn, 'aria-pressed', isSelected ? 'true' : 'false');
      }
    );
  }

  function renderInspectBanner(doc, rootSnap, activeAgentId = 'main') {
    const banner = doc?.getElementById('inspect-banner');
    const textEl = doc?.getElementById('inspect-banner-text');
    if (!banner || !textEl) return;
    if (!activeAgentId || activeAgentId === 'main') {
      banner.classList.add('hidden');
      setTextIfChanged(textEl, '');
      return;
    }
    const items = Array.isArray(rootSnap?.subagents?.items) ? rootSnap.subagents.items : [];
    const idx = items.findIndex((it) => it && it.id === activeAgentId);
    const it = idx >= 0 ? items[idx] : null;
    const roleLabel = it?.role ? `${it.role} (W${idx + 1})` : `Worker W${idx >= 0 ? idx + 1 : '?'}`;
    const modelPart = it?.modelLabel && it.modelLabel !== 'Pending' ? ` · ${it.modelLabel}` : '';
    const statusPart = it?.isRunning ? ' · running' : '';
    setTextIfChanged(textEl, `Inspecting ${roleLabel}${modelPart}${statusPart}`);
    banner.classList.remove('hidden');
  }

  function renderWorkerStrip(doc, rootSnap, activeAgentId = 'main', workerPickerOpen = false) {
    const strip = doc?.getElementById('worker-strip');
    const picker = doc?.getElementById('worker-picker');
    if (!strip) return;
    const sub = rootSnap?.subagents;
    const items = Array.isArray(sub?.items) ? sub.items : [];
    const subCount = Math.floor(Number(sub?.count));
    if (!Number.isFinite(subCount) || subCount <= 0 || items.length === 0) {
      strip.classList.add('hidden');
      reconcileByAttr(strip, [], 'data-agent-id', (x) => x.key, () => doc.createElement('button'), () => {});
      if (picker) {
        picker.classList.add('hidden');
        reconcileByAttr(picker, [], 'data-agent-id', (x) => x.id, () => doc.createElement('button'), () => {});
      }
      renderInspectBanner(doc, rootSnap, 'main');
      return;
    }

    strip.classList.remove('hidden');
    const mainFill = Number.isFinite(Number(rootSnap.fillPct)) ? Number(rootSnap.fillPct) : 0;
    const pills = [
      {
        key: 'main',
        html: `Main ${mainFill.toFixed(1)}%`,
        active: !activeAgentId || activeAgentId === 'main',
        error: false,
        tt: '',
        workerId: '',
      },
    ];

    const shown = items.slice(0, 4);
    for (let i = 0; i < shown.length; i += 1) {
      const it = shown[i];
      if (!it || typeof it !== 'object' || !it.id) continue;
      const pctNum = Number(it.fillPct);
      const hasFill = Number.isFinite(pctNum) && pctNum > 0;
      const pctStr = it.unreadable
        ? '!'
        : hasFill
          ? `${pctNum >= 10 ? pctNum.toFixed(0) : pctNum.toFixed(1)}%`
          : (Number(it.steps) || 0) > 0
            ? fmtGuideTokens(it.currentContext || it.totalInput)
            : '…';
      const dot = it.isRunning ? '<span class="worker-dot" aria-hidden="true"></span>' : '';
      pills.push({
        key: it.id,
        html: `${dot}W${i + 1} ${esc(pctStr)}`,
        active: activeAgentId === it.id,
        error: Boolean(it.unreadable),
        tt: 'worker-pill',
        workerId: it.id,
      });
    }

    const overflow = Math.max(0, subCount - shown.length);
    if (overflow > 0 || sub.truncated) {
      pills.push({
        key: '__more__',
        html: `${workerPickerOpen ? 'Hide' : `+${overflow > 0 ? overflow : ''}${sub.truncated ? '+' : ''} more ▾`}`,
        active: Boolean(workerPickerOpen),
        error: false,
        tt: 'helpers',
        workerId: '',
      });
    }

    reconcileByAttr(
      strip,
      pills,
      'data-agent-id',
      (p) => p.key,
      () => {
        const btn = doc.createElement('button');
        btn.setAttribute('type', 'button');
        btn.setAttribute('role', 'tab');
        return btn;
      },
      (btn, p) => {
        const cls = `worker-pill${p.active ? ' is-active' : ''}${p.error ? ' is-error' : ''}`;
        setClassIfChanged(btn, cls);
        setHtmlIfChanged(btn, p.html);
        setAttrIfChanged(btn, 'aria-selected', p.active ? 'true' : 'false');
        setAttrIfChanged(btn, 'data-tt', p.tt);
        setAttrIfChanged(btn, 'data-worker-id', p.workerId);
      }
    );

    if (picker) {
      if (workerPickerOpen && items.length > 0) {
        picker.classList.remove('hidden');
        reconcileByAttr(
          picker,
          items,
          'data-agent-id',
          (it) => it.id,
          () => {
            const btn = doc.createElement('button');
            btn.setAttribute('type', 'button');
            btn.setAttribute('role', 'option');
            return btn;
          },
          (btn, it, idx) => {
            const isAct = activeAgentId === it.id;
            setClassIfChanged(btn, `worker-picker-item${isAct ? ' is-active' : ''}`);
            setAttrIfChanged(btn, 'aria-selected', isAct ? 'true' : 'false');
            setAttrIfChanged(btn, 'data-tt', 'worker-pill');
            setAttrIfChanged(btn, 'data-worker-id', it.id);
            const dot = it.isRunning ? '<span class="worker-dot" aria-hidden="true"></span>' : '';
            const roleText = it.role ? `${it.role} (W${idx + 1})` : `Worker W${idx + 1}`;
            const modelTag = it.shortModel || it.modelLabel || 'Pending';
            const fillNum = Number(it.fillPct);
            const ctxPart =
              Number(it.currentContext) > 0 && Number.isFinite(fillNum) && fillNum > 0
                ? `${fmtGuideTokens(it.currentContext)} (${fillNum.toFixed(0)}%)`
                : fmtGuideTokens(it.totalInput || 0);
            const html =
              `<span class="worker-picker-left">${dot}<span class="worker-picker-role">${esc(roleText)}</span>` +
              `<span class="worker-picker-model">${esc(modelTag)}</span></span>` +
              `<span class="worker-picker-right">${esc(ctxPart)}</span>`;
            setHtmlIfChanged(btn, html);
          }
        );
      } else {
        picker.classList.add('hidden');
      }
    }

    renderInspectBanner(doc, rootSnap, activeAgentId);
  }

  function renderSpeedStrip(doc, snap) {
    const el = doc?.getElementById('speed-strip');
    if (!el) return;
    const sp = snap?.speed;
    const hasTps = sp && typeof sp.latestTps === 'number' && Number.isFinite(sp.latestTps) && sp.latestTps > 0;
    const hasTtft = sp && typeof sp.latestTtftSec === 'number' && Number.isFinite(sp.latestTtftSec);
    if (!hasTps && !hasTtft) {
      el.classList.add('hidden');
      setHtmlIfChanged(el, '');
      return;
    }

    const leftParts = [];
    if (hasTps) {
      const tpsCls = sp.latestTps < 12 ? 'error' : sp.latestTps < 25 ? 'warn' : 'ok';
      const avgPart =
        typeof sp.avgTps === 'number' && Number.isFinite(sp.avgTps) && sp.validSpeedSteps > 1
          ? ` <span class="muted">(avg ${sp.avgTps.toFixed(0)})</span>`
          : '';
      leftParts.push(`<span class="speed-val ${tpsCls}">${sp.latestTps.toFixed(1)} tok/s</span>${avgPart}`);
    }
    if (hasTtft) {
      const ttftCls = sp.latestTtftSec >= 15 ? 'error' : sp.latestTtftSec >= 8 ? 'warn' : '';
      leftParts.push(`<span class="speed-val${ttftCls ? ` ${ttftCls}` : ''}">${sp.latestTtftSec.toFixed(1)}s first</span>`);
    }

    const rightParts = [];
    const stepCost = fmtBurnCurrency(snap?.latest?.costUsd, snap?.burnCurrency);
    const totalCost = fmtBurnCurrency(snap?.totals?.costUsd, snap?.burnCurrency);
    if (stepCost) rightParts.push(`<span>${esc(stepCost)}/step</span>`);
    if (totalCost) rightParts.push(`<span class="speed-val">${esc(totalCost)}</span>`);

    const html =
      `<span class="speed-left">${leftParts.join('<span class="muted">·</span>')}</span>` +
      (rightParts.length ? `<span class="speed-right">${rightParts.join('<span class="muted">·</span>')}</span>` : '');
    setHtmlIfChanged(el, html);
    el.classList.remove('hidden');
  }

  function renderSwarmSection(doc, rootSnap, opts = {}) {
    const section = doc?.getElementById('swarm-section');
    const barEl = doc?.getElementById('swarm-model-bar');
    const activePill = doc?.getElementById('swarm-active-pill');
    const guardPill = doc?.getElementById('swarm-guard-pill');
    const metaEl = doc?.getElementById('swarm-meta');
    if (!section || !barEl) return;

    const sub = rootSnap?.subagents;
    const subCount = Math.floor(Number(sub?.count));
    const models = Array.isArray(sub?.models) ? sub.models.filter((m) => m && (m.totalInput > 0 || m.count > 0)) : [];
    if (!sub || !Number.isFinite(subCount) || subCount <= 0 || models.length === 0) {
      section.classList.add('hidden');
      if (guardPill) {
        setTextIfChanged(guardPill, '');
        guardPill.classList.add('hidden');
      }
      setAttrIfChanged(barEl, 'data-has-hover', '');
      reconcileByAttr(barEl, [], 'data-model-key', (m) => m.model, () => doc.createElement('button'), () => {});
      return;
    }

    section.classList.remove('hidden');
    const activeCount = Math.floor(Number(sub.activeCount)) || 0;
    if (activePill) {
      if (activeCount > 0) {
        setTextIfChanged(activePill, `${activeCount} active`);
        activePill.classList.remove('hidden');
      } else {
        setTextIfChanged(activePill, '');
        activePill.classList.add('hidden');
      }
    }

    const sg = rootSnap?.swarmGuard;
    if (guardPill) {
      if (sg?.enabled && sg.overBudget) {
        setTextIfChanged(guardPill, `Over $${sg.budgetUsd}`);
        setClassIfChanged(guardPill, 'status-pill error');
      } else if (sg?.enabled && sg.flagshipAlert && sg.flagshipCount > 0) {
        setTextIfChanged(guardPill, `${sg.flagshipCount} flagship`);
        setClassIfChanged(guardPill, 'status-pill warn');
      } else {
        setTextIfChanged(guardPill, '');
        setClassIfChanged(guardPill, 'status-pill warn hidden');
      }
    }

    if (metaEl) {
      const parts = [
        `${subCount}${sub.truncated ? '+' : ''} ${subCount === 1 && !sub.truncated ? 'worker' : 'workers'}`,
        `${fmtGuideTokens(sub.totalInput)} in`,
      ];
      const swarmCost = fmtBurnCurrency(sub.costUsd, rootSnap?.burnCurrency);
      if (swarmCost) parts.push(swarmCost);
      setTextIfChanged(metaEl, parts.join(' · '));
    }

    const hoveredModel = opts.hoveredSwarmModel || null;
    setAttrIfChanged(barEl, 'data-has-hover', hoveredModel ? 'true' : '');
    const useCostWeight = models.every((m) => typeof m.costUsd === 'number' && m.costUsd > 0);

    reconcileByAttr(
      barEl,
      models,
      'data-model-key',
      (m) => m.model,
      () => {
        const btn = doc.createElement('button');
        btn.setAttribute('type', 'button');
        btn.dataset.tt = 'swarm-model';
        return btn;
      },
      (btn, m, idx) => {
        const colorIdx = idx % 5;
        const isHovered = Boolean(hoveredModel && hoveredModel === m.model);
        setClassIfChanged(btn, `swarm-seg m-${colorIdx}${isHovered ? ' is-hovered' : ''}`);
        const weight = useCostWeight
          ? Math.max(1, Math.round(m.costUsd * 1000))
          : Math.max(1, Math.round(m.totalInput || m.count));
        setStyleIfChanged(btn, 'flexGrow', String(weight));
        setAttrIfChanged(btn, 'data-color-idx', String(colorIdx));
        setAttrIfChanged(
          btn,
          'aria-label',
          `${m.modelLabel}: ${m.count} ${m.count === 1 ? 'worker' : 'workers'}, ${fmtGuideTokens(m.totalInput)} in`
        );
      }
    );
  }

  function renderSummaryCard(doc, snap, hasLearnedHeadsUpArg, opts = {}) {
    if (!doc || !snap) return;
    const latest = snap.latest;
    if (!latest || typeof latest !== 'object') {
      throw new TypeError('Cannot render summary card without latest step');
    }
    const $ = (id) => doc.getElementById(id);
    const parsedFill = Number(snap.fillPct);
    const rawFill = Number.isFinite(parsedFill) ? Math.max(0, parsedFill) : 0;
    const fill = Math.min(100, rawFill);
    const curNum = Number(snap.currentContext);
    const winNum = Number(snap.contextWindow);
    const overWindow =
      Number.isFinite(curNum) && Number.isFinite(winNum) && winNum > 0 && curNum > winNum;
    const hasPendingCompaction = Boolean(
      snap.pendingCompaction &&
        typeof snap.pendingCompaction === 'object' &&
        !Array.isArray(snap.pendingCompaction)
    );
    const hasLearnedHeadsUp =
      typeof hasLearnedHeadsUpArg === 'boolean'
        ? hasLearnedHeadsUpArg
        : Boolean(globalThis.__ContextMonitorHeadsUp?.isLearnedHeadsUpActive?.(snap));

    setTextIfChanged($('ctx-current'), fmtGuideTokens(snap.currentContext));
    setTextIfChanged($('ctx-limit'), `/ ${fmtGuideTokens(snap.contextWindow)} full window`);
    setTextIfChanged($('space-delta'), resolveSpaceDelta(latest));

    const status = resolveCtxStatus(rawFill, hasLearnedHeadsUp);
    const pillEl = $('ctx-status-pill');
    setTextIfChanged(pillEl, status.label);
    setClassIfChanged(pillEl, `status-pill ${status.cls}`);

    const pressure = rawFill >= 80 ? 'error' : rawFill >= 60 || hasLearnedHeadsUp ? 'warn' : '';
    const barEl = $('ctx-bar');
    setStyleIfChanged(barEl, 'width', `${Math.min(100, Math.max(fill, 1))}%`);
    setClassIfChanged(barEl, `bar-fill${pressure ? ` ${pressure}` : ''}`);
    renderSegmentedBar(doc, barEl, $('ctx-bar-track'), snap, opts);
    renderWorkerStrip(doc, opts.rootSnap || snap, opts.activeAgentId || 'main', Boolean(opts.workerPickerOpen));
    renderSpeedStrip(doc, snap);
    renderSwarmSection(doc, opts.rootSnap || snap, opts);

    const headroomEl = $('ctx-headroom');
    if (headroomEl) {
      let headroomHtml = '';
      if (overWindow) {
        const overBy = curNum - winNum;
        const overTail = hasPendingCompaction
          ? 'compacted · updates next reply'
          : 'auto-compact likely next';
        headroomHtml = `<strong>Over by ${esc(fmtGuideTokens(overBy))}</strong> · ${overTail}`;
        const compCount = Number(snap.compactions);
        if (Number.isFinite(compCount) && compCount > 0) {
          const c = Math.round(compCount);
          headroomHtml += ` · ${c} ${c === 1 ? 'compact' : 'compacts'}`;
        }
      } else if (typeof snap.remainingTokens === 'number' && Number.isFinite(snap.remainingTokens)) {
        headroomHtml = `<strong>${esc(fmtGuideTokens(snap.remainingTokens))}</strong> left before full window`;
        const rawEst = snap.estStepsLeft != null ? Number(snap.estStepsLeft) : NaN;
        if (Number.isFinite(rawEst)) {
          const est = Math.round(rawEst);
          if (est >= 1 && est <= 500) {
            headroomHtml += ` · ~${est} ${est === 1 ? 'reply' : 'replies'}`;
          }
        }
        const compCount = Number(snap.compactions);
        if (Number.isFinite(compCount) && compCount > 0) {
          const c = Math.round(compCount);
          headroomHtml += ` · ${c} ${c === 1 ? 'compact' : 'compacts'}`;
        }
      }
      setHtmlIfChanged(headroomEl, headroomHtml);
    }
    setTextIfChanged($('ctx-window-pct'), `${rawFill.toFixed(1)}% of window`);

    const userTurns = Number(snap.userTurns) || 0;
    const modelSteps = Number(snap.modelSteps) || 0;
    setTextIfChanged(
      $('stat-turns'),
      `${userTurns} ${userTurns === 1 ? 'turn' : 'turns'} · ${modelSteps} ${modelSteps === 1 ? 'reply' : 'replies'}`
    );
    setTextIfChanged($('stat-output'), `${fmtGuideTokens(snap.totals?.output || 0)} output`);

    const mediaWrap = $('stat-media-wrap');
    if (mediaWrap) {
      const mediaItems = Number(snap.totals?.mediaItems) || 0;
      if (mediaItems > 0) {
        setTextIfChanged(mediaWrap, `${mediaItems} media`);
        mediaWrap.classList.remove('hidden');
      } else {
        setTextIfChanged(mediaWrap, '');
        mediaWrap.classList.add('hidden');
      }
    }

    const helpersWrap = $('stat-helpers-wrap');
    if (helpersWrap) {
      const sub = snap.subagents;
      const subCount = Math.floor(Number(sub?.count));
      if (Number.isFinite(subCount) && subCount > 0) {
        const suffix = sub.truncated ? '+' : '';
        const noun = subCount === 1 && !sub.truncated ? 'helper' : 'helpers';
        setTextIfChanged(
          helpersWrap,
          `${subCount}${suffix} ${noun} · ${fmtGuideTokens(sub.totalInput)}`
        );
        helpersWrap.classList.remove('hidden');
      } else {
        setTextIfChanged(helpersWrap, '');
        helpersWrap.classList.add('hidden');
      }
    }
  }

  function renderFreshness(doc, snap, nowMs = Date.now()) {
    if (!doc) return;
    const $ = (id) => doc.getElementById(id);
    const pillEl = $('memory-status-pill');
    const clockEl = $('memory-clock');
    const barEl = $('memory-bar');
    const reuseEl = $('memory-reuse-line');
    if (!pillEl || !clockEl || !barEl || !reuseEl) return;

    const createdMs = snap?.latest?.createdAt ? new Date(snap.latest.createdAt).getTime() : NaN;
    if (!Number.isFinite(createdMs)) {
      setTextIfChanged(pillEl, '—');
      setClassIfChanged(pillEl, 'status-pill');
      setTextIfChanged(clockEl, '—');
      setStyleIfChanged(barEl, 'width', '0%');
      setClassIfChanged(barEl, 'memory-fill cold');
      setTextIfChanged(reuseEl, '—');
      return;
    }

    const elapsedSec = Math.max(0, (nowMs - createdMs) / 1000);
    setTextIfChanged(clockEl, `${fmtDuration(elapsedSec)} ago`);

    const cacheRead = Number(snap.latest.cacheReadTokens) || 0;
    if (snap.modelSteps === 1 && cacheRead === 0) {
      setTextIfChanged(pillEl, 'First reply');
      setClassIfChanged(pillEl, 'status-pill cold');
      setStyleIfChanged(barEl, 'width', '0%');
      setClassIfChanged(barEl, 'memory-fill cold');
      setTextIfChanged(reuseEl, 'Starting fresh · memory warms up on reply 2');
      return;
    }

    const modelStr = String(snap.model || '').toLowerCase();
    const family =
      snap.modelFamily ||
      (modelStr.includes('claude') ? 'claude' : modelStr.includes('gemini') ? 'gemini' : 'unknown');

    if (family === 'claude') {
      const ttl = 300;
      const left = Math.max(0, ttl - elapsedSec);
      if (left > 60) {
        setTextIfChanged(pillEl, `Warm · ${fmtDuration(left)} left`);
        setClassIfChanged(pillEl, 'status-pill ok');
        setStyleIfChanged(barEl, 'width', `${((left / ttl) * 100).toFixed(1)}%`);
        setClassIfChanged(barEl, 'memory-fill');
      } else if (left > 0) {
        setTextIfChanged(pillEl, `Cooling down · ${fmtDuration(left)} left`);
        setClassIfChanged(pillEl, 'status-pill warn');
        setStyleIfChanged(barEl, 'width', `${((left / ttl) * 100).toFixed(1)}%`);
        setClassIfChanged(barEl, 'memory-fill warn');
      } else {
        setTextIfChanged(pillEl, 'Cooled off');
        setClassIfChanged(pillEl, 'status-pill cold');
        setStyleIfChanged(barEl, 'width', '0%');
        setClassIfChanged(barEl, 'memory-fill cold');
      }
    } else if (family === 'openai') {
      if (elapsedSec < 300) {
        const pct = 100 - (elapsedSec / 300) * 30;
        setTextIfChanged(pillEl, 'Warm');
        setClassIfChanged(pillEl, 'status-pill ok');
        setStyleIfChanged(barEl, 'width', `${pct.toFixed(1)}%`);
        setClassIfChanged(barEl, 'memory-fill');
      } else if (elapsedSec < 600) {
        const pct = Math.max(8, 70 - ((elapsedSec - 300) / 300) * 62);
        setTextIfChanged(pillEl, 'Cooling down');
        setClassIfChanged(pillEl, 'status-pill warn');
        setStyleIfChanged(barEl, 'width', `${pct.toFixed(1)}%`);
        setClassIfChanged(barEl, 'memory-fill warn');
      } else {
        setTextIfChanged(pillEl, 'Cooled off');
        setClassIfChanged(pillEl, 'status-pill cold');
        setStyleIfChanged(barEl, 'width', '0%');
        setClassIfChanged(barEl, 'memory-fill cold');
      }
    } else if (family === 'gemini') {
      if (elapsedSec < 300) {
        const pct = 100 - (elapsedSec / 300) * 20;
        setTextIfChanged(pillEl, 'Warm');
        setClassIfChanged(pillEl, 'status-pill ok');
        setStyleIfChanged(barEl, 'width', `${pct.toFixed(1)}%`);
        setClassIfChanged(barEl, 'memory-fill');
      } else if (elapsedSec < 1800) {
        const pct = Math.max(6, 80 - ((elapsedSec - 300) / 1500) * 74);
        setTextIfChanged(pillEl, 'Cooling down');
        setClassIfChanged(pillEl, 'status-pill warn');
        setStyleIfChanged(barEl, 'width', `${pct.toFixed(1)}%`);
        setClassIfChanged(barEl, 'memory-fill warn');
      } else {
        setTextIfChanged(pillEl, 'Cooled off');
        setClassIfChanged(pillEl, 'status-pill cold');
        setStyleIfChanged(barEl, 'width', '0%');
        setClassIfChanged(barEl, 'memory-fill cold');
      }
    } else {
      if (elapsedSec < 300) {
        setTextIfChanged(pillEl, 'Warm');
        setClassIfChanged(pillEl, 'status-pill ok');
        setStyleIfChanged(barEl, 'width', '75%');
        setClassIfChanged(barEl, 'memory-fill');
      } else {
        setTextIfChanged(pillEl, 'Cooled off');
        setClassIfChanged(pillEl, 'status-pill cold');
        setStyleIfChanged(barEl, 'width', '0%');
        setClassIfChanged(barEl, 'memory-fill cold');
      }
    }

    const hit = Number(snap.latest.cacheHitPct) || 0;
    const rPct = Math.round(hit);
    if (hit >= 70) {
      setTextIfChanged(reuseEl, `Reusing ${rPct}% of memory`);
    } else if (hit >= 20) {
      setTextIfChanged(reuseEl, `Reusing ${rPct}% · partially fresh`);
    } else {
      setTextIfChanged(reuseEl, `Reused ${rPct}% · rebuilding fresh`);
    }
  }

  function formatStepDelta(s) {
    if (!s || (s.turnNum <= 1 && !s.compacted)) {
      return { text: '', cls: 'step-delta' };
    }
    const d = Number(s.delta) || 0;
    if (s.compacted) {
      return { text: d < 0 ? 'Shrank after compact' : 'Compacted', cls: 'step-delta compact' };
    }
    if (d > 0) {
      return {
        text: `+${fmtGuideTokens(d)} added`,
        cls: d >= 20_000 ? 'step-delta warn' : 'step-delta',
      };
    }
    if (d < 0) {
      return { text: `-${fmtGuideTokens(Math.abs(d))}`, cls: 'step-delta' };
    }
    return { text: 'No change', cls: 'step-delta' };
  }

  function fmtBurnCurrency(costUsd, burnCurrency) {
    if (typeof costUsd !== 'number' || !Number.isFinite(costUsd) || costUsd < 0) return '';
    const code = String(burnCurrency?.code || 'USD').toUpperCase();
    const rate = Number(burnCurrency?.rate) > 0 ? Number(burnCurrency.rate) : 1;
    const sym = code === 'PHP' ? '₱' : code === 'EUR' ? '€' : '$';
    const val = costUsd * rate;
    if (val >= 100) return `${sym}${Math.round(val).toLocaleString('en-US')}`;
    if (val >= 1) return `${sym}${val.toFixed(2)}`;
    if (val >= 0.01) return `${sym}${val.toFixed(2)}`;
    if (val > 0) return `${sym}${val.toFixed(3)}`;
    return `${sym}0.00`;
  }

  function resolveStepBurn(s) {
    const fresh = Math.max(0, Number(s?.freshTokens) || 0);
    const cached = Math.max(0, Number(s?.cacheReadTokens) || 0);
    const output = Math.max(0, Number(s?.outputTokens) || 0);
    const hasExplicit = typeof s?.billedEqTokens === 'number' && Number.isFinite(s.billedEqTokens);
    const cacheWeight =
      typeof s?.cacheWeight === 'number' && Number.isFinite(s.cacheWeight) ? s.cacheWeight : 0.05;
    const outputWeight =
      typeof s?.outputWeight === 'number' && Number.isFinite(s.outputWeight) ? s.outputWeight : 5;
    const billedEq = hasExplicit
      ? Math.max(0, Math.round(s.billedEqTokens))
      : Math.round(fresh + cached * cacheWeight + output * outputWeight);
    const uncachedEq =
      typeof s?.uncachedEqTokens === 'number' && Number.isFinite(s.uncachedEqTokens)
        ? Math.max(0, Math.round(s.uncachedEqTokens))
        : Math.round(fresh + cached + output * outputWeight);
    const savedEq = Math.max(0, uncachedEq - billedEq);
    const effectiveSavePct =
      typeof s?.effectiveSavePct === 'number' && Number.isFinite(s.effectiveSavePct)
        ? s.effectiveSavePct
        : uncachedEq > 0
          ? Math.round((savedEq / uncachedEq) * 1000) / 10
          : 0;
    return { billedEq, uncachedEq, savedEq, effectiveSavePct, cacheWeight, outputWeight };
  }

  function fmtQuotaPct(val, { decimals = 1, allowSubPercent = true } = {}) {
    const n = Number(val);
    if (!Number.isFinite(n) || n <= 0) return '0%';
    if (n >= 100) return '100%';
    const minStep = decimals >= 2 ? 0.01 : 0.1;
    if (n >= minStep) return `${n.toFixed(decimals)}%`;
    if (!allowSubPercent) return `<${minStep}%`;
    if (n >= 0.01) return `${n.toFixed(2)}%`;
    return '<0.01%';
  }

  function resolveStepQuotaTrace(s) {
    const qt = s?.quotaTrace;
    if (qt && typeof qt === 'object') {
      return {
        step5hPct: Number(qt.step5hPct) || 0,
        stepWeeklyPct: Number(qt.stepWeeklyPct) || 0,
        cum5hPct: Number(qt.cum5hPct) || 0,
        cumWeeklyPct: Number(qt.cumWeeklyPct) || 0,
        rem5hPct: typeof qt.rem5hPct === 'number' && Number.isFinite(qt.rem5hPct) ? qt.rem5hPct : null,
        remWeeklyPct:
          typeof qt.remWeeklyPct === 'number' && Number.isFinite(qt.remWeeklyPct)
            ? qt.remWeeklyPct
            : null,
        stamped: Boolean(qt.stamped),
        in5hWindow: Boolean(qt.in5hWindow),
        inWeeklyWindow: Boolean(qt.inWeeklyWindow),
        fiveHCalibrated: Boolean(qt.fiveHCalibrated),
        weeklyCalibrated: Boolean(qt.weeklyCalibrated),
      };
    }
    const { billedEq } = resolveStepBurn(s);
    const stepUsd =
      typeof s?.costUsd === 'number' && Number.isFinite(s.costUsd)
        ? s.costUsd
        : (billedEq * 2) / 1_000_000;
    const cumUsd =
      typeof s?.cumulativeCostUsd === 'number' && Number.isFinite(s.cumulativeCostUsd)
        ? s.cumulativeCostUsd
        : stepUsd;
    return {
      step5hPct: Math.round((stepUsd / 40) * 10000) / 100,
      stepWeeklyPct: Math.round((stepUsd / 240) * 10000) / 100,
      cum5hPct: Math.round((cumUsd / 40) * 10000) / 100,
      cumWeeklyPct: Math.round((cumUsd / 240) * 10000) / 100,
      rem5hPct: null,
      remWeeklyPct: null,
      stamped: false,
      in5hWindow: false,
      inWeeklyWindow: false,
      fiveHCalibrated: false,
      weeklyCalibrated: false,
    };
  }

  function quotaThemeTier(remainingPct) {
    const rem = Number(remainingPct);
    if (!Number.isFinite(rem)) return 'ok';
    if (rem <= 15) return 'error';
    if (rem <= 30) return 'warn';
    if (rem <= 60) return 'mid';
    return 'ok';
  }

  const TIER_SEVERITY = Object.freeze({ ok: 0, mid: 1, warn: 2, error: 3 });

  function worstQuotaTier(...tiers) {
    let best = 'ok';
    let bestRank = 0;
    for (const t of tiers) {
      const rank = TIER_SEVERITY[t] ?? 0;
      if (rank > bestRank) {
        best = t;
        bestRank = rank;
      }
    }
    return best;
  }

  function formatHitBadge(s) {
    const hit = Number(s?.cacheHitPct) || 0;
    const totalCtx = Number(s?.totalContext) || 0;
    const qt = resolveStepQuotaTrace(s);
    const isCold = hit < 30 && totalCtx >= 20_000;

    // Color-code each segment with the exact same 4-tier Account Quota ramp:
    // >60% left (ok green), 31-60% (mid yellow), 16-30% (warn orange), <=15% (error red).
    const fiveHRemEq = qt.rem5hPct !== null ? qt.rem5hPct : Math.max(0, 100 - qt.cum5hPct);
    const weeklyRemEq =
      qt.remWeeklyPct !== null ? qt.remWeeklyPct : Math.max(0, 100 - qt.cumWeeklyPct);
    const fiveHTier = quotaThemeTier(fiveHRemEq);
    const weeklyTier = quotaThemeTier(weeklyRemEq);
    const worstTier = worstQuotaTier(fiveHTier, weeklyTier, isCold ? 'error' : 'ok');
    const isMixed = fiveHTier !== weeklyTier || (isCold && (fiveHTier !== 'error' || weeklyTier !== 'error'));

    const fiveHPart =
      qt.rem5hPct !== null
        ? `5h ${fmtQuotaPct(qt.rem5hPct, { decimals: 1, allowSubPercent: false })}${
            qt.step5hPct >= 0.5 ? ` (-${fmtQuotaPct(qt.step5hPct, { decimals: 1 })})` : ''
          }`
        : `5h -${fmtQuotaPct(qt.cum5hPct, { decimals: 1 })}`;
    const wkPart =
      qt.remWeeklyPct !== null
        ? `Weekly ${fmtQuotaPct(qt.remWeeklyPct, { decimals: 2 })}`
        : `Weekly -${fmtQuotaPct(qt.cumWeeklyPct, { decimals: 2 })}`;

    const text = `${fiveHPart} · ${wkPart}${isCold ? ' · cold' : ''}`;
    const html =
      `<span class="hit-seg is-${fiveHTier}">${esc(fiveHPart)}</span>` +
      '<span class="hit-sep"> · </span>' +
      `<span class="hit-seg is-${weeklyTier}">${esc(wkPart)}</span>` +
      (isCold ? '<span class="hit-sep"> · </span><span class="hit-seg is-error">cold</span>' : '');

    return {
      text,
      html,
      cls: `hit-badge ${worstTier}${isMixed ? ' is-mixed' : ''}`,
      fiveHTier,
      weeklyTier,
    };
  }

  function formatStepMetrics(s) {
    const hit = Number(s?.cacheHitPct) || 0;
    const qt = resolveStepQuotaTrace(s);
    const impact = ` · -${fmtQuotaPct(qt.step5hPct, { decimals: 2 })} 5h · -${fmtQuotaPct(qt.stepWeeklyPct, { decimals: 2 })} weekly`;
    return {
      reused: `${fmtGuideTokens(s?.cacheReadTokens)} reused (${hit.toFixed(0)}%)`,
      fresh: ` · ${fmtGuideTokens(s?.freshTokens)} new`,
      out: ` · ${fmtGuideTokens(s?.outputTokens)} reply${impact}`,
    };
  }

  function formatRepliesMeta(snap) {
    const totalCount = snap?.modelSteps || (Array.isArray(snap?.steps) ? snap.steps.length : 0);
    const qb = snap?.quotaBurn;
    if (qb && typeof qb.session5hPct === 'number' && typeof qb.sessionWeeklyPct === 'number') {
      const p5 = `${qb.fiveHCalibrated ? '' : '~'}${fmtQuotaPct(qb.session5hPct, { decimals: 1 })}`;
      const pw = `${qb.weeklyCalibrated ? '' : '~'}${fmtQuotaPct(qb.sessionWeeklyPct, { decimals: 2 })}`;
      const t5 = quotaThemeTier(Math.max(0, 100 - qb.session5hPct));
      const tw = quotaThemeTier(Math.max(0, 100 - qb.sessionWeeklyPct));
      const text = `(${totalCount} · 5h ${p5} · Weekly ${pw})`;
      const html =
        `(${esc(totalCount)} · ` +
        `<span class="hit-seg is-${t5}">5h ${esc(p5)}</span> · ` +
        `<span class="hit-seg is-${tw}">Weekly ${esc(pw)}</span>)`;
      return { text, html };
    }
    const text = `(${totalCount})`;
    return { text, html: esc(text) };
  }

  function buildStepChips(s) {
    const chips = [];
    if (s.compacted) {
      chips.push({
        key: 'compacted',
        cls: 'sig-chip compacted',
        text: s.manualCompact ? 'Manual /compact' : 'Compacted',
      });
    }
    if (s.keepAlive) {
      chips.push({
        key: 'keepalive',
        cls: 'sig-chip',
        text: 'Keep-Alive',
      });
    }
    if (s.modelSwitched) {
      chips.push({
        key: 'switch',
        cls: 'sig-chip switch',
        text: `⇄ ${s.modelLabel}`,
        ...(s.prevModelLabel ? { title: `Switched from ${s.prevModelLabel}` } : {}),
      });
    }
    if (s.mediaCount > 0) {
      const allImages =
        Array.isArray(s.mediaTypes) &&
        s.mediaTypes.length > 0 &&
        s.mediaTypes.every((t) => String(t).startsWith('image/'));
      const noun = allImages
        ? (s.mediaCount === 1 ? 'image' : 'images')
        : 'media';
      chips.push({
        key: 'media',
        cls: 'sig-chip interactive media',
        text: `🖼 ${s.mediaCount} ${noun}`,
        tt: 'media',
        turn: String(s.turnNum),
      });
    }
    if (s.heavyReturns?.length > 0 && s.delta >= 5_000) {
      const top = s.heavyReturns.slice(0, 2);
      for (let idx = 0; idx < top.length; idx++) {
        const p = top[idx];
        chips.push({
          key: `payload-${idx}`,
          cls: 'sig-chip interactive payload',
          text: `📦 ${p.tool} ${fmtBytes(p.bytes)}`,
          tt: 'payload',
          turn: String(s.turnNum),
          ttIdx: String(idx),
        });
      }
    }
    if (s.toolReturnsCount > 0) {
      const label = s.toolReturnsCount === 1 ? '1 result' : `${s.toolReturnsCount} results`;
      chips.push({ key: 'returns', cls: 'sig-chip returns', text: `↳ ${label}` });
    }
    if (s.toolsCount > 0) {
      const shown = s.tools.slice(0, 3);
      for (let idx = 0; idx < shown.length; idx++) {
        chips.push({
          key: `tool-${idx}`,
          cls: 'sig-chip',
          text: shown[idx],
          title: shown[idx],
        });
      }
      const extra = s.toolsCount - shown.length;
      if (extra > 0) {
        chips.push({
          key: 'tools-more',
          cls: 'sig-chip interactive',
          text: `+${extra} more`,
          tt: 'tools-more',
          turn: String(s.turnNum),
        });
      }
    }
    return chips;
  }

  function buildCtxLimitTooltip(snap) {
    if (!snap?.hasData) return '';
    const winNum = Number(snap.contextWindow);
    const curNum = Number(snap.currentContext);
    const overWindow =
      Number.isFinite(winNum) && Number.isFinite(curNum) && winNum > 0 && curNum > winNum;
    const rows = [
      `<div class="tt-head"><span>Full model window</span><span>${fmtExact(snap.contextWindow)}</span></div>`,
      `<div class="tt-row"><span class="tt-k">Currently used</span><span class="tt-v">${fmtExact(snap.currentContext)}</span></div>`,
      overWindow
        ? `<div class="tt-row"><span class="tt-k">Over window by</span><span class="tt-v">+${fmtExact(curNum - winNum)}</span></div>`
        : `<div class="tt-row"><span class="tt-k">Space remaining</span><span class="tt-v">${fmtExact(snap.remainingTokens)}</span></div>`,
    ];
    const pace = Number(snap.avgStepDelta);
    if (Number.isFinite(pace) && pace > 0) {
      rows.push(`<div class="tt-row"><span class="tt-k">Recent pace</span><span class="tt-v">+${fmtExact(pace)}/reply</span></div>`);
    }
    rows.push(
      '<div class="tt-note">The top progress bar always stays anchored to the model\'s effective Antigravity window (512k for Gemini models unless 1M is specified).</div>'
    );
    return rows.join('');
  }

  function buildFastMemoryTooltip(snap, doc) {
    if (!snap?.hasData || !snap.latest || !snap.totals) return '';
    const pill = doc?.getElementById('memory-status-pill')?.textContent || '—';
    const clock = doc?.getElementById('memory-clock')?.textContent || '—';
    const l = snap.latest;
    const t = snap.totals;
    const lHit = Number(l.cacheHitPct) || 0;
    const sHit = Number(t.sessionCacheHitPct) || 0;
    const warmRow =
      t.warmCacheHitPct != null
        ? `<div class="tt-row"><span class="tt-k">Since reply 2</span><span class="tt-v">${Number(t.warmCacheHitPct).toFixed(1)}% reused</span></div>`
        : '';
    const bustRow =
      (Number(t.phantomCacheBusts) || 0) > 0
        ? `<div class="tt-row"><span class="tt-k">Mid-warm phantom busts</span><span class="tt-v">${t.phantomCacheBusts}</span></div>`
        : '';

    return `<div class="tt-head"><span>Fast memory</span><span>${esc(pill)}</span></div>` +
      `<div class="tt-row"><span class="tt-k">Last reply</span><span class="tt-v">${esc(clock)}</span></div>` +
      `<div class="tt-row"><span class="tt-k">This reply reused</span><span class="tt-v">${fmtExact(l.cacheReadTokens)} (${lHit.toFixed(1)}%)</span></div>` +
      `<div class="tt-row"><span class="tt-k">New this reply</span><span class="tt-v">${fmtExact(l.freshTokens)}</span></div>` +
      `<div class="tt-row"><span class="tt-k">Whole chat reused</span><span class="tt-v">${fmtExact(t.cacheRead)} (${sHit.toFixed(1)}%)</span></div>` +
      `<div class="tt-row"><span class="tt-k">Whole chat new</span><span class="tt-v">${fmtExact(t.freshInput)}</span></div>` +
      warmRow +
      bustRow +
      '<div class="tt-note">Fast memory stays warm when replies arrive within this model\'s cache window, reducing repeated work.</div>';
  }

  function buildMediaSummaryTooltip(snap) {
    if (!snap?.totals) return '';
    const t = snap.totals;
    return `<div class="tt-head"><span>Images &amp; tool signals</span><span>${t.mediaItems || 0} media</span></div>` +
      `<div class="tt-row"><span class="tt-k">Replies with media</span><span class="tt-v">${t.mediaSteps || 0}</span></div>` +
      `<div class="tt-row"><span class="tt-k">Actions / results</span><span class="tt-v">${t.toolCalls || 0} / ${t.toolReturns || 0}</span></div>` +
      '<div class="tt-note">Local logs do not report separate token counts per image or file—compare reply "+added" sizes to see visual impact.</div>';
  }

  function buildHelpersTooltip(snap) {
    const sub = snap?.subagents;
    const subCount = Math.floor(Number(sub?.count));
    if (!sub || !Number.isFinite(subCount) || subCount <= 0) return '';
    const allItems = Array.isArray(sub.items) ? sub.items : [];
    const items = allItems.slice(0, 6);
    const totalInput = Number(sub.totalInput) || 0;
    const cacheHitPct = Number(sub.cacheHitPct) || 0;
    const steps = Number(sub.steps) || 0;
    const output = Number(sub.output) || 0;
    const hasUnreadable = allItems.some((it) => Boolean(it?.unreadable));

    const listHtml = items
      .map((it) => {
        if (!it || typeof it !== 'object') return '';
        const label = it.role ? String(it.role) : it.id ? String(it.id).slice(0, 8) : 'Helper';
        const itSteps = Number(it.steps) || 0;
        const itInput = Number(it.totalInput) || 0;
        const itHit = Number(it.cacheHitPct) || 0;
        let right;
        if (it.unreadable) {
          right = it.errorCode ? `Unreadable (${it.errorCode})` : 'Unreadable';
        } else if (itSteps > 0) {
          right = `${fmtGuideTokens(itInput)} · ${itHit.toFixed(0)}% reused`;
        } else {
          right = it.modelLabel || 'Pending';
        }
        return `<div class="tt-row"><span class="tt-k">${esc(label)}</span><span class="tt-v">${esc(right)}</span></div>`;
      })
      .join('');
    const listHeader = listHtml
      ? '<div class="tt-note" style="margin-bottom:3px">Child transcripts in this session:</div>'
      : '';
    const more = allItems.length > items.length
      ? `<div class="tt-note">+${allItems.length - items.length} more helper${allItems.length - items.length === 1 ? '' : 's'}</div>`
      : '';
    const unreadableNote = hasUnreadable
      ? '<div class="tt-note">Unreadable helper transcripts are excluded from helper totals.</div>'
      : '';
    const truncNote = sub.truncated
      ? `<div class="tt-note">Stopped at ${subCount} helper cap to keep polling fast.</div>`
      : '';

    return `<div class="tt-head"><span>Helpers (${subCount}${sub.truncated ? '+' : ''})</span><span>${fmtGuideTokens(totalInput)} in</span></div>` +
      `<div class="tt-row"><span class="tt-k">Combined reuse / replies</span><span class="tt-v">${cacheHitPct.toFixed(1)}% · ${steps} ${steps === 1 ? 'reply' : 'replies'} · ${fmtGuideTokens(output)} output</span></div>` +
      listHeader + listHtml + more + unreadableNote + truncNote +
      '<div class="tt-note">Includes nested subagents and swarm workers aggregated once without double-counting.</div>';
  }

  function buildStepChartTooltip(s) {
    if (!s) return '';
    const hit = Number(s.cacheHitPct) || 0;
    const clock = fmtClock(s.createdAt);
    const compactNote = s.compacted ? ' · Compacted' : '';
    let extra = '';
    if (s.modelLabel) {
      const sw = s.modelSwitched && s.prevModelLabel ? ` (from ${s.prevModelLabel})` : '';
      extra += `<div class="tt-note">Model: ${esc(s.modelLabel)}${esc(sw)}</div>`;
    }
    if (s.toolsCount > 0) {
      const more = s.toolsCount > s.tools.length ? ` (+${s.toolsCount - s.tools.length})` : '';
      extra += `<div class="tt-note">Actions (${s.toolsCount}): ${esc(s.tools.join(', '))}${more}</div>`;
    }
    if (s.toolReturnsCount > 0 || s.mediaCount > 0) {
      const parts = [];
      if (s.toolReturnsCount > 0) parts.push(`${s.toolReturnsCount} ${s.toolReturnsCount === 1 ? 'result' : 'results'}`);
      if (s.mediaCount > 0) {
        const types = s.mediaTypes?.length ? ` (${s.mediaTypes.join(', ')})` : '';
        parts.push(`${s.mediaCount} media${types}`);
      }
      extra += `<div class="tt-note">Incoming before reply: ${esc(parts.join(' · '))}</div>`;
    }
    if (s.heavyReturns?.length > 0) {
      const sep = s.heavyReturns.some((p) => p.ambiguous) ? '; ' : ', ';
      const list = s.heavyReturns
        .map((p) => {
          const base = `${p.tool} (${fmtBytes(p.bytes)})`;
          if (p.ambiguous && Array.isArray(p.candidates) && p.candidates.length > 0) {
            return `${base}: ${p.candidates.join(', ')}`;
          }
          return base;
        })
        .join(sep);
      extra += `<div class="tt-note">Large results: ${esc(list)}</div>`;
    }
    let breakdownRows = '';
    if (s.categoryBreakdown && typeof s.categoryBreakdown === 'object') {
      const entries = Object.entries(s.categoryBreakdown)
        .filter(([, v]) => Number(v) > 0)
        .sort((a, b) => Number(b[1]) - Number(a[1]));
      const bdTotal = entries.reduce((acc, [, v]) => acc + Number(v), 0);
      if (entries.length > 0 && bdTotal > 0) {
        breakdownRows = entries
          .map(([k, v]) => {
            const label = SEGMENT_META[k]?.label || k;
            const pct = ((Number(v) / bdTotal) * 100).toFixed(1);
            return `<div class="tt-row"><span class="tt-k"><span class="seg-dot seg-${esc(k)}"></span>${esc(label)}</span><span class="tt-v">${esc(fmtGuideTokens(v))} (${pct}%)</span></div>`;
          })
          .join('');
      }
    }
    const speedRow =
      typeof s.tps === 'number' || typeof s.ttftSec === 'number'
        ? `<div class="tt-row"><span class="tt-k">Speed / first token</span><span class="tt-v">${typeof s.tps === 'number' ? `${s.tps.toFixed(1)} tok/s` : '—'}${typeof s.ttftSec === 'number' ? ` · ${s.ttftSec.toFixed(1)}s` : ''}</span></div>`
        : '';
    return `<div class="tt-head"><span>Reply #${s.turnNum}${compactNote}</span><span class="muted">${esc(clock)}</span></div>` +
      `<div class="tt-row"><span class="tt-k">Total chat size</span><span class="tt-v">${fmtExact(s.totalContext)}</span></div>` +
      breakdownRows +
      `<div class="tt-row"><span class="tt-k"><span class="sub-dot reused"></span>Reused</span><span class="tt-v">${fmtExact(s.cacheReadTokens)} (${hit.toFixed(1)}%)</span></div>` +
      `<div class="tt-row"><span class="tt-k"><span class="sub-dot fresh"></span>New</span><span class="tt-v">${fmtExact(s.freshTokens)}</span></div>` +
      `<div class="tt-row"><span class="tt-k">Change</span><span class="tt-v">${fmtSignedExact(s.delta)}</span></div>` +
      `<div class="tt-row"><span class="tt-k">Reply output</span><span class="tt-v">${fmtExact(s.outputTokens)}</span></div>` +
      speedRow +
      extra;
  }

  function buildHitBadgeTooltip(s, snap = null) {
    if (!s) return '';
    const hit = Number(s.cacheHitPct) || 0;
    const burnCurrency = snap?.burnCurrency || null;
    const qt = resolveStepQuotaTrace(s);
    const stepCost = fmtBurnCurrency(s.costUsd, burnCurrency);
    const cumCost = fmtBurnCurrency(s.cumulativeCostUsd, burnCurrency);
    const rem5hRow =
      qt.rem5hPct !== null
        ? `<div class="tt-row"><span class="tt-k">5-hour left at #${s.turnNum}</span><span class="tt-v">${fmtQuotaPct(qt.rem5hPct, { decimals: 1, allowSubPercent: false })}${qt.stamped ? ' (live)' : ' (projected)'}</span></div>`
        : '';
    const remWkRow =
      qt.remWeeklyPct !== null
        ? `<div class="tt-row"><span class="tt-k">Weekly left at #${s.turnNum}</span><span class="tt-v">${fmtQuotaPct(qt.remWeeklyPct, { decimals: 2 })}${qt.stamped ? ' (live)' : ' (projected)'}</span></div>`
        : '';
    const calNote =
      qt.fiveHCalibrated || qt.weeklyCalibrated
        ? 'Calibrated against your live Antigravity 5-hour / Weekly quota.'
        : 'Estimated from model weights — auto-calibrates once your live quota moves.';
    return `<div class="tt-head"><span>Reply #${s.turnNum} Quota Impact</span><span>-${fmtQuotaPct(qt.step5hPct, { decimals: 2 })} 5h · -${fmtQuotaPct(qt.stepWeeklyPct, { decimals: 2 })} weekly</span></div>` +
      rem5hRow +
      remWkRow +
      `<div class="tt-row"><span class="tt-k">Chat total through #${s.turnNum}</span><span class="tt-v">5h ${fmtQuotaPct(qt.cum5hPct, { decimals: 1 })} · Weekly ${fmtQuotaPct(qt.cumWeeklyPct, { decimals: 2 })}${cumCost ? ` (${esc(cumCost)})` : ''}</span></div>` +
      `<div class="tt-row"><span class="tt-k"><span class="sub-dot reused"></span>Cached (${hit.toFixed(1)}%)</span><span class="tt-v">${fmtExact(s.cacheReadTokens)}</span></div>` +
      `<div class="tt-row"><span class="tt-k"><span class="sub-dot fresh"></span>New + reply</span><span class="tt-v">${fmtExact(s.freshTokens)} new · ${fmtExact(s.outputTokens)} out${stepCost ? ` · ${esc(stepCost)}` : ''}</span></div>` +
      `<div class="tt-note">${esc(calNote)}</div>`;
  }

  function buildMediaTooltip(s) {
    if (!s) return '';
    const types = s.mediaTypes?.length ? s.mediaTypes.join(', ') : 'multimodal attachment';
    return `<div class="tt-head"><span>Reply #${s.turnNum} Media</span><span>${s.mediaCount} item${s.mediaCount === 1 ? '' : 's'}</span></div>` +
      `<div class="tt-row"><span class="tt-k">Types</span><span class="tt-v">${esc(types)}</span></div>` +
      `<div class="tt-row"><span class="tt-k">Change (all inputs)</span><span class="tt-v">${fmtSignedExact(s.delta)}</span></div>` +
      '<div class="tt-note">Local logs do not report separate token counts per image or file—compare reply "+added" sizes to see visual impact.</div>';
  }

  function buildPayloadTooltip(s) {
    if (!s?.heavyReturns?.length) return '';
    const rows = s.heavyReturns
      .map((p) => {
        let html = `<div class="tt-row"><span class="tt-k">${esc(p.tool)}</span><span class="tt-v">${fmtBytes(p.bytes)}</span></div>`;
        if (p.ambiguous && Array.isArray(p.candidates) && p.candidates.length > 0) {
          html += `<div class="tt-note" style="border:0;margin-top:1px;padding-top:0">Candidate actions: ${esc(p.candidates.join(', '))}</div>`;
        }
        return html;
      })
      .join('');
    return `<div class="tt-head"><span>Reply #${s.turnNum} Large Results</span><span>${fmtBytes(s.incomingBytes)}</span></div>` +
      rows +
      '<div class="tt-note">Raw size of results received right before this reply (4 KB text ≈ 1k tokens).</div>';
  }

  function buildToolsMoreTooltip(s) {
    if (!s) return '';
    return `<div class="tt-head"><span>Reply #${s.turnNum} Actions</span><span>${s.toolsCount}</span></div>` +
      `<div class="tt-note" style="border:0;margin:0;padding:0">${esc((s.tools || []).join(', '))}${s.toolsCount > (s.tools?.length || 0) ? ` (+${s.toolsCount - s.tools.length} more)` : ''}</div>`;
  }

  function buildCtxSegmentTooltip(snap, segKey, activeCategoryFilter = null) {
    const segs = snap?.contextBreakdown?.segments;
    if (!Array.isArray(segs) || !segKey) return '';
    const seg = segs.find((s) => s.key === segKey);
    if (!seg) return '';
    const meta = SEGMENT_META[seg.key] || { label: seg.label || seg.key, countLabel: '', desc: '' };
    const label = seg.label || meta.label;
    const pctChat = Number.isFinite(Number(seg.pctOfContext)) ? Number(seg.pctOfContext).toFixed(1) : '0.0';
    const pctWin = Number.isFinite(Number(seg.pctOfWindow)) ? Number(seg.pctOfWindow).toFixed(1) : '0.0';
    const rows = [
      `<div class="tt-head"><span class="tt-seg-title"><span class="seg-dot seg-${esc(seg.key)}"></span>${esc(label)}</span><span>${esc(fmtGuideTokens(seg.tokens))}</span></div>`,
      `<div class="tt-row"><span class="tt-k">Share of chat</span><span class="tt-v">${pctChat}% (${fmtExact(seg.tokens)})</span></div>`,
      `<div class="tt-row"><span class="tt-k">Share of window</span><span class="tt-v">${pctWin}%</span></div>`,
    ];
    if (meta.countLabel && Number(seg.count) > 0) {
      rows.push(`<div class="tt-row"><span class="tt-k">${esc(meta.countLabel)}</span><span class="tt-v">${fmtExact(seg.count)}</span></div>`);
    }
    if (Array.isArray(seg.topContributors) && seg.topContributors.length > 0) {
      const topHtml = seg.topContributors
        .slice(0, 3)
        .map((c) => {
          const val = c.tokens != null ? fmtGuideTokens(c.tokens) : `${c.count}`;
          return `<div class="tt-row"><span class="tt-k">${esc(c.label)}</span><span class="tt-v">${esc(val)}</span></div>`;
        })
        .join('');
      rows.push(`<div class="tt-note" style="margin-bottom:3px">Top contributors:</div>${topHtml}`);
    }
    const filterHint =
      activeCategoryFilter === seg.key
        ? 'Filtered in Recent replies &amp; chart · click segment again to clear.'
        : 'Click segment to filter Recent replies &amp; highlight chart spikes.';
    rows.push(`<div class="tt-note">${esc(meta.desc)} ${filterHint}</div>`);
    return rows.join('');
  }

  function buildWorkerPillTooltip(rootSnap, workerId, activeAgentId = 'main') {
    const items = rootSnap?.subagents?.items;
    if (!Array.isArray(items) || !workerId) return '';
    const idx = items.findIndex((it) => it && it.id === workerId);
    if (idx === -1) return '';
    const it = items[idx];
    const title = it.role ? `${it.role} (W${idx + 1})` : `Worker W${idx + 1} (${String(it.id).slice(0, 8)})`;
    const rows = [
      `<div class="tt-head"><span>${esc(title)}</span><span>${esc(it.modelLabel || 'Pending')}</span></div>`,
    ];
    if (it.unreadable) {
      rows.push(`<div class="tt-row"><span class="tt-k">Status</span><span class="tt-v">Unreadable${it.errorCode ? ` (${esc(it.errorCode)})` : ''}</span></div>`);
    } else if ((Number(it.steps) || 0) > 0) {
      if (Number(it.currentContext) > 0 && Number(it.contextWindow) > 0) {
        const fill = Number.isFinite(Number(it.fillPct)) ? Number(it.fillPct).toFixed(1) : '0.0';
        rows.push(`<div class="tt-row"><span class="tt-k">Chat space</span><span class="tt-v">${esc(fmtGuideTokens(it.currentContext))} / ${esc(fmtGuideTokens(it.contextWindow))} (${fill}%)</span></div>`);
      }
      rows.push(`<div class="tt-row"><span class="tt-k">Total input</span><span class="tt-v">${esc(fmtGuideTokens(it.totalInput))} · ${(Number(it.cacheHitPct) || 0).toFixed(0)}% reused</span></div>`);
      rows.push(`<div class="tt-row"><span class="tt-k">Replies / output</span><span class="tt-v">${it.steps} · ${esc(fmtGuideTokens(it.output))}</span></div>`);
    } else {
      rows.push('<div class="tt-row"><span class="tt-k">Status</span><span class="tt-v">Waiting for first reply</span></div>');
    }
    const hint =
      activeAgentId === workerId
        ? 'Currently inspecting this worker · click Main to return.'
        : 'Click to inspect this worker\'s Chat space breakdown.';
    rows.push(`<div class="tt-note">${hint}</div>`);
    return rows.join('');
  }

  function buildSpeedSummaryTooltip(snap) {
    const sp = snap?.speed;
    if (!sp) return '';
    const rows = [
      `<div class="tt-head"><span>Model speed</span><span>${esc(snap.modelLabel || snap.model || 'Model')}</span></div>`,
    ];
    if (typeof sp.latestTps === 'number') {
      rows.push(`<div class="tt-row"><span class="tt-k">Latest output speed</span><span class="tt-v">${sp.latestTps.toFixed(1)} tok/s</span></div>`);
    }
    if (typeof sp.avgTps === 'number') {
      rows.push(`<div class="tt-row"><span class="tt-k">Average speed</span><span class="tt-v">${sp.avgTps.toFixed(1)} tok/s (${sp.validSpeedSteps}/${sp.totalCalls} steps)</span></div>`);
    }
    if (typeof sp.latestTtftSec === 'number') {
      const avgTtft = typeof sp.avgTtftSec === 'number' ? ` (avg ${sp.avgTtftSec.toFixed(1)}s)` : '';
      rows.push(`<div class="tt-row"><span class="tt-k">First token (TTFT)</span><span class="tt-v">${sp.latestTtftSec.toFixed(2)}s${avgTtft}</span></div>`);
    }
    if (sp.latestThinkingTokens > 0 || sp.latestResponseOutputTokens > 0) {
      rows.push(
        `<div class="tt-row"><span class="tt-k">Latest thinking / text</span><span class="tt-v">${fmtExact(sp.latestThinkingTokens)} / ${fmtExact(sp.latestResponseOutputTokens)}</span></div>`
      );
    }
    const stepCost = fmtBurnCurrency(snap?.latest?.costUsd, snap?.burnCurrency);
    const totalCost = fmtBurnCurrency(snap?.totals?.costUsd, snap?.burnCurrency);
    if (stepCost || totalCost) {
      rows.push(
        `<div class="tt-row"><span class="tt-k">API est. (step / total)</span><span class="tt-v">${esc(stepCost || '—')} / ${esc(totalCost || '—')}</span></div>`
      );
    }
    rows.push('<div class="tt-note">Read directly from Antigravity\'s local generation timing metadata (cached per WAL update).</div>');
    return rows.join('');
  }

  function buildSwarmOverviewTooltip(rootSnap) {
    const sub = rootSnap?.subagents;
    if (!sub || !(sub.count > 0)) return '';
    const rows = [
      `<div class="tt-head"><span>Swarm &amp; Subagents (${sub.count}${sub.truncated ? '+' : ''})</span><span>${fmtGuideTokens(sub.totalInput)} in</span></div>`,
      `<div class="tt-row"><span class="tt-k">Active / total replies</span><span class="tt-v">${sub.activeCount || 0} active · ${fmtExact(sub.steps)} replies</span></div>`,
      `<div class="tt-row"><span class="tt-k">Cache reuse / output</span><span class="tt-v">${(Number(sub.cacheHitPct) || 0).toFixed(1)}% · ${fmtGuideTokens(sub.output)} out</span></div>`,
    ];
    const swarmCost = fmtBurnCurrency(sub.costUsd, rootSnap?.burnCurrency);
    const mainCost = fmtBurnCurrency(rootSnap?.totals?.costUsd, rootSnap?.burnCurrency);
    const sg = rootSnap?.swarmGuard;
    if (swarmCost || mainCost) {
      const shareStr =
        sg && typeof sg.swarmSharePct === 'number' ? ` (${sg.swarmSharePct.toFixed(0)}% swarm)` : '';
      rows.push(`<div class="tt-row"><span class="tt-k">Est. cost (Swarm vs Main)</span><span class="tt-v">${esc(swarmCost || '—')} vs ${esc(mainCost || '—')}${esc(shareStr)}</span></div>`);
    }
    if (sg?.enabled && sg.flagshipCount > 0 && Array.isArray(sg.flagshipModels) && sg.flagshipModels.length > 0) {
      rows.push(`<div class="tt-row"><span class="tt-k">Flagship workers (${sg.flagshipCount})</span><span class="tt-v">${esc(sg.flagshipModels.join(', '))}</span></div>`);
    }
    if (Array.isArray(sub.roles) && sub.roles.length > 0) {
      const roleHtml = sub.roles
        .slice(0, 5)
        .map((r) => {
          const rCost = fmtBurnCurrency(r.costUsd, rootSnap?.burnCurrency);
          const right = `${r.count}× · ${fmtGuideTokens(r.totalInput)}${rCost ? ` · ${rCost}` : ''}`;
          return `<div class="tt-row"><span class="tt-k">${esc(r.role)}</span><span class="tt-v">${esc(right)}</span></div>`;
        })
        .join('');
      rows.push(`<div class="tt-note" style="margin-bottom:3px">By role:</div>${roleHtml}`);
    }
    rows.push('<div class="tt-note">Hover any segment of the Swarm bar to see per-model consumption, or click a worker pill above to inspect it.</div>');
    return rows.join('');
  }

  function buildSwarmModelTooltip(rootSnap, modelKey, colorIdx = 0) {
    const models = rootSnap?.subagents?.models;
    if (!Array.isArray(models) || !modelKey) return '';
    const m = models.find((x) => x && x.model === modelKey);
    if (!m) return '';
    const costStr = fmtBurnCurrency(m.costUsd, rootSnap?.burnCurrency);
    const sharePart =
      m.pctOfCost != null ? `${m.pctOfCost.toFixed(1)}% of swarm cost` : `${(m.pctOfInput || 0).toFixed(1)}% of swarm input`;
    const rows = [
      `<div class="tt-head"><span class="tt-seg-title"><span class="seg-dot m-${Number(colorIdx) % 5}"></span>${esc(m.modelLabel)}</span><span>${m.count}×</span></div>`,
      `<div class="tt-row"><span class="tt-k">Swarm share</span><span class="tt-v">${esc(sharePart)}</span></div>`,
      `<div class="tt-row"><span class="tt-k">Input / output</span><span class="tt-v">${esc(fmtGuideTokens(m.totalInput))} / ${esc(fmtGuideTokens(m.output))}</span></div>`,
      `<div class="tt-row"><span class="tt-k">Cache reuse / peak ctx</span><span class="tt-v">${(Number(m.cacheHitPct) || 0).toFixed(1)}% · ${esc(fmtGuideTokens(m.maxContext))}</span></div>`,
      `<div class="tt-row"><span class="tt-k">Replies${m.activeCount > 0 ? ' (active)' : ''}</span><span class="tt-v">${fmtExact(m.steps)}${m.activeCount > 0 ? ` (${m.activeCount} running)` : ''}</span></div>`,
    ];
    if (costStr) {
      rows.push(`<div class="tt-row"><span class="tt-k">Est. API cost</span><span class="tt-v">${esc(costStr)}</span></div>`);
    }
    return rows.join('');
  }

  function buildTooltipHtml(ttKey, { snap, rootSnap, step, doc, segKey, workerId, modelKey, colorIdx, activeCategoryFilter, activeAgentId } = {}) {
    if (!ttKey) return '';
    if (ttKey === 'ctx-limit') return buildCtxLimitTooltip(snap);
    if (ttKey === 'ctx-segment') return buildCtxSegmentTooltip(snap, segKey, activeCategoryFilter);
    if (ttKey === 'speed-summary') return buildSpeedSummaryTooltip(snap);
    if (ttKey === 'swarm-overview') return buildSwarmOverviewTooltip(rootSnap || snap);
    if (ttKey === 'swarm-model') return buildSwarmModelTooltip(rootSnap || snap, modelKey, colorIdx);
    if (ttKey === 'worker-pill') return buildWorkerPillTooltip(rootSnap || snap, workerId, activeAgentId);
    if (ttKey === 'fast-memory') return buildFastMemoryTooltip(snap, doc);
    if (ttKey === 'media-summary') return buildMediaSummaryTooltip(snap);
    if (ttKey === 'helpers') return buildHelpersTooltip(rootSnap || snap);
    if (ttKey === 'bar') return buildStepChartTooltip(step);
    if (ttKey === 'hit') return buildHitBadgeTooltip(step, snap);
    if (ttKey === 'media') return buildMediaTooltip(step);
    if (ttKey === 'payload') return buildPayloadTooltip(step);
    if (ttKey === 'tools-more') return buildToolsMoreTooltip(step);
    return '';
  }

  globalThis.__ContextMonitorCalmSummary = {
    SEGMENT_META,
    resolveCtxStatus,
    renderSummaryCard,
    renderWorkerStrip,
    renderSpeedStrip,
    renderSwarmSection,
    renderFreshness,
    formatStepDelta,
    formatHitBadge,
    formatStepMetrics,
    formatRepliesMeta,
    buildStepChips,
    buildTooltipHtml,
    buildCtxLimitTooltip,
    buildCtxSegmentTooltip,
    buildSpeedSummaryTooltip,
    buildSwarmOverviewTooltip,
    buildSwarmModelTooltip,
    buildWorkerPillTooltip,
    buildFastMemoryTooltip,
    buildMediaSummaryTooltip,
    buildHelpersTooltip,
    buildStepChartTooltip,
    buildHitBadgeTooltip,
    buildMediaTooltip,
    buildPayloadTooltip,
    buildToolsMoreTooltip,
  };
})();
