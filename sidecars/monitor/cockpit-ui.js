(() => {
  const COLD_CACHE_IDLE_MS = 25 * 60 * 1000;
  const COLD_CACHE_MIN_TOKENS = 120_000;
  const SMART_POLL_MS = 1500;
  const COMPACT_RESET_MS = 2500;
  const RING_RADIUS = 11.5;
  const RING_CIRC = 2 * Math.PI * RING_RADIUS;

  const sharedUi = globalThis.__ContextMonitorUiUtils || {};
  const esc =
    sharedUi.esc ||
    ((s) =>
      String(s ?? '').replace(/[&<>"']/g, (c) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      }[c])));

  function fmtTokensShort(n) {
    const num = Number(n) || 0;
    if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
    if (num >= 1_000) return `${Math.round(num / 1_000)}k`;
    return String(Math.round(num));
  }

  function fmtResetCountdown(resetMs, nowMs) {
    const ms = Number(resetMs) || 0;
    if (!ms || ms <= nowMs) return '';
    const diffMin = Math.max(1, Math.round((ms - nowMs) / 60_000));
    if (diffMin < 60) return `resets in ${diffMin}m`;
    const hours = Math.floor(diffMin / 60);
    const mins = diffMin % 60;
    if (hours < 24) return mins > 0 ? `resets in ${hours}h ${mins}m` : `resets in ${hours}h`;
    const days = Math.floor(hours / 24);
    const remH = hours % 24;
    return remH > 0 ? `resets in ${days}d ${remH}h` : `resets in ${days}d`;
  }

  function fmtShortReset(resetMs, nowMs) {
    const ms = Number(resetMs) || 0;
    if (!ms || ms <= nowMs) return '';
    const diffMin = Math.max(1, Math.round((ms - nowMs) / 60_000));
    if (diffMin < 60) return `${diffMin}m`;
    const hours = Math.floor(diffMin / 60);
    const mins = diffMin % 60;
    if (hours < 24) return mins > 0 ? `${hours}h${mins}m` : `${hours}h`;
    const days = Math.floor(hours / 24);
    const remH = hours % 24;
    return remH > 0 ? `${days}d${remH}h` : `${days}d`;
  }

  function shortGroupTag(label) {
    const s = String(label || '').trim();
    if (!s) return '';
    const low = s.toLowerCase();
    if (low.includes('claude') && (low.includes('gpt') || low.includes('openai'))) return 'Claude/GPT';
    if (low.includes('gemini')) return 'Gemini';
    if (low.includes('claude')) return 'Claude';
    if (low.includes('openai') || low.includes('gpt')) return 'OpenAI';
    return s.length > 12 ? `${s.slice(0, 11)}…` : s;
  }

  function shortWindowLabel(bucket) {
    const kind = bucket?.windowKind || '';
    if (kind === '5h') return '5h';
    if (kind === 'weekly') return 'Wk';
    if (kind === 'daily') return '24h';
    if (kind === 'monthly') return 'Mo';
    const lbl = String(bucket?.windowLabel || 'Quota').trim();
    return lbl.length > 8 ? `${lbl.slice(0, 7)}…` : lbl;
  }

  function quotaBarTier(remainingPct) {
    if (typeof remainingPct !== 'number') return 'ok';
    if (remainingPct <= 10) return 'error';
    if (remainingPct <= 25) return 'warn';
    return 'ok';
  }

  function createCockpitUi(env = {}) {
    const win = env.window ?? (typeof window !== 'undefined' ? window : undefined);
    const doc = env.document ?? win?.document ?? (typeof document !== 'undefined' ? document : undefined);
    if (!win || !doc) return null;

    const nav = env.navigator ?? win.navigator ?? (typeof navigator !== 'undefined' ? navigator : undefined);
    const getFetch =
      typeof env.getFetch === 'function'
        ? env.getFetch
        : () => env.fetch ?? win.sidecar?.fetch?.bind(win.sidecar) ?? win.fetch?.bind(win);
    const getConvId =
      typeof env.getConvId === 'function' ? env.getConvId : () => win.sidecar?.conversationId || '';
    const nowFn = typeof env.now === 'function' ? env.now : () => Date.now();
    const setT = env.setTimeout ?? win.setTimeout?.bind(win) ?? setTimeout;
    const clearT = env.clearTimeout ?? win.clearTimeout?.bind(win) ?? clearTimeout;
    const onOpen = typeof env.onOpen === 'function' ? env.onOpen : null;
    const onTriggerPoll = typeof env.onTriggerPoll === 'function' ? env.onTriggerPoll : null;

    const handoffPill = doc.getElementById('handoff-pill');
    const handoffPopover = doc.getElementById('handoff-popover');
    const gitPill = doc.getElementById('git-drift-pill');
    const quotaCard = doc.getElementById('quota-card');
    const quotaBody = doc.getElementById('quota-body');
    const quotaRefreshBtn = doc.getElementById('quota-refresh-btn');
    const coldBanner = doc.getElementById('cold-cache-banner');
    const coldCopy = doc.getElementById('cold-cache-copy');
    const coldBtn = doc.getElementById('cold-cache-handoff-btn');
    const compactBannerBtn = doc.getElementById('heads-up-compact-btn');

    let destroyed = false;
    let open = false;
    let lastSnap = null;
    let models = [];
    let defaultModelEnum = '';
    let selectedModelEnum = '';
    let modelsLoaded = false;
    let focusTopic = '';
    let promptText = '';
    let mode = 'local'; // 'local' | 'smart'
    let busy = false;
    let smartGenerating = false;
    let smartPollTimer = 0;
    let compactBusy = false;
    let compactResetTimer = 0;
    let statusText = '';
    let statusTone = ''; // '' | 'ok' | 'err'
    let quotaRefreshing = false;

    function stopSmartPoll() {
      if (smartPollTimer) {
        clearT(smartPollTimer);
        smartPollTimer = 0;
      }
    }

    function syncHandoffPill() {
      if (!handoffPill) return;
      const hasConv = Boolean(lastSnap?.conversationId || getConvId());
      handoffPill.classList.toggle('hidden', !hasConv);
      handoffPill.classList.toggle('is-busy', smartGenerating);
      handoffPill.setAttribute('aria-expanded', open ? 'true' : 'false');
    }

    function renderGitDrift(drift) {
      if (!gitPill) return;
      if (!drift || !drift.hasGit || (!drift.branch && !drift.headShort && !drift.commitsBehind)) {
        gitPill.classList.add('hidden');
        gitPill.textContent = '';
        return;
      }
      const parts = [];
      if (drift.branch) parts.push(drift.branch);
      else if (drift.headShort) parts.push(drift.headShort);
      if (drift.commitsBehind > 0) {
        parts.push(`${drift.commitsBehind} behind`);
      } else if (drift.dirtyCount > 0) {
        parts.push(`${drift.dirtyCount} dirty`);
      } else {
        parts.push('synced');
      }
      const label = parts.join(' · ');
      if (gitPill.textContent !== label) gitPill.textContent = label;
      gitPill.classList.remove('hidden');
      gitPill.classList.toggle('is-drift', drift.commitsBehind > 0);
      gitPill.classList.toggle('is-dirty', drift.commitsBehind === 0 && drift.dirtyCount > 0);

      const tipLines = [
        `${drift.repoName || 'Repo'} (${drift.branch || 'HEAD'} @ ${drift.headShort || '?'})`,
      ];
      if (drift.dirtyCount > 0) tipLines.push(`Uncommitted changes: ${drift.dirtyCount}`);
      if (drift.commitsBehind > 0) {
        tipLines.push(`External commits since last reply: ${drift.commitsBehind}`);
        for (const s of Array.isArray(drift.recentSubjects) ? drift.recentSubjects : []) {
          tipLines.push(`  • ${s}`);
        }
      }
      gitPill.title = tipLines.join('\n');
    }

    function renderQuotaCard(quota) {
      if (!quotaCard || !quotaBody) return;
      const groups = Array.isArray(quota?.groups) ? quota.groups : [];
      if (groups.length === 0) {
        quotaCard.classList.add('hidden');
        return;
      }
      quotaCard.classList.remove('hidden');
      const nowMs = nowFn();
      const circStr = RING_CIRC.toFixed(2);
      const htmlParts = [];

      for (const g of groups) {
        const buckets = Array.isArray(g.buckets) ? g.buckets : [];
        if (buckets.length === 0) continue;
        htmlParts.push('<div class="quota-ring-group">');
        if (groups.length > 1) {
          const tag = shortGroupTag(g.label);
          if (tag) {
            htmlParts.push(`<span class="quota-ring-group-tag">${esc(tag)}</span>`);
          }
        }
        for (const b of buckets) {
          const rem = typeof b.remainingPct === 'number' ? b.remainingPct : null;
          const used = typeof b.usedPct === 'number' ? b.usedPct : null;
          const pctNum =
            rem !== null
              ? Math.min(100, Math.max(0, rem))
              : used !== null
                ? Math.min(100, Math.max(0, 100 - used))
                : 0;
          const tier = quotaBarTier(rem !== null ? rem : used !== null ? 100 - used : null);
          const dashOffset = (RING_CIRC * (1 - pctNum / 100)).toFixed(2);
          const valLabel = rem !== null || used !== null ? `${Math.round(pctNum)}%` : '—';
          const shortWin = shortWindowLabel(b);
          const shortReset = fmtShortReset(b.resetMs, nowMs);
          const fullReset = fmtResetCountdown(b.resetMs, nowMs);
          const tooltip = [
            `${g.label || 'Account'} · ${b.windowLabel || 'Window'}`,
            rem !== null ? `${Math.round(rem)}% left` : used !== null ? `${Math.round(used)}% used` : 'Status unavailable',
            fullReset || null,
          ]
            .filter(Boolean)
            .join(' · ');

          htmlParts.push(
            `<div class="quota-ring-item" title="${esc(tooltip)}">`,
            '<div class="quota-ring-wrap">',
            '<svg class="quota-ring-svg" viewBox="0 0 30 30" aria-hidden="true">',
            `<circle class="quota-ring-track" cx="15" cy="15" r="${RING_RADIUS}"/>`,
            `<circle class="quota-ring-arc ${tier}" cx="15" cy="15" r="${RING_RADIUS}" stroke-dasharray="${circStr}" stroke-dashoffset="${dashOffset}"/>`,
            '</svg>',
            `<span class="quota-ring-val">${esc(valLabel)}</span>`,
            '</div>',
            '<div class="quota-ring-meta">',
            `<span class="quota-ring-label">${esc(shortWin)}</span>`,
            shortReset ? `<span class="quota-ring-reset mono">${esc(shortReset)}</span>` : '',
            '</div>',
            '</div>'
          );
        }
        htmlParts.push('</div>');
      }

      const nextHtml = htmlParts.join('');
      if (quotaBody.innerHTML !== nextHtml) {
        quotaBody.innerHTML = nextHtml;
      }
      if (quotaRefreshBtn) {
        quotaRefreshBtn.disabled = quotaRefreshing;
        quotaRefreshBtn.textContent = quotaRefreshing ? '…' : '↻';
      }
    }

    function renderColdCacheNudge(snap) {
      if (!coldBanner || !coldCopy) return;
      if (!snap?.hasData) {
        coldBanner.classList.add('hidden');
        return;
      }
      const curTokens = Number(snap.currentContext) || 0;
      const lastReplyIso = snap.latest?.createdAt || '';
      const lastReplyMs = lastReplyIso ? Date.parse(lastReplyIso) || 0 : 0;
      const idleMs = lastReplyMs > 0 ? Math.max(0, nowFn() - lastReplyMs) : 0;

      if (curTokens >= COLD_CACHE_MIN_TOKENS && idleMs >= COLD_CACHE_IDLE_MS) {
        const idleMin = Math.floor(idleMs / 60_000);
        const msg = `Idle ${idleMin}m at ${fmtTokensShort(curTokens)} tokens — cache is likely cold. Use Instant Handoff (0 tokens) instead of paying a cold refill.`;
        if (coldCopy.textContent !== msg) coldCopy.textContent = msg;
        coldBanner.classList.remove('hidden');
      } else {
        coldBanner.classList.add('hidden');
      }
    }

    function positionPopover() {
      if (!open || !handoffPopover || !handoffPill) return;
      const vw = win.innerWidth || 400;
      const vh = win.innerHeight || 600;
      const pad = 8;
      const anchor = handoffPill.getBoundingClientRect();
      const pop = handoffPopover.getBoundingClientRect();
      const w = pop.width || 310;
      const h = pop.height || 340;

      let left = anchor.right - w;
      left = Math.max(pad, Math.min(left, vw - w - pad));
      let top = anchor.bottom + 6;
      if (top + h > vh - pad && anchor.top - h - 6 >= pad) {
        top = anchor.top - h - 6;
      }
      handoffPopover.style.left = `${Math.round(left)}px`;
      handoffPopover.style.top = `${Math.round(top)}px`;
    }

    function renderPopover() {
      if (!handoffPopover || !open) return;

      const modelOptions = [
        '<option value="">Default model</option>',
        ...models.map((m) => {
          const sel = m.modelEnum === selectedModelEnum ? ' selected' : '';
          return `<option value="${esc(m.modelEnum)}"${sel}>${esc(m.label)}</option>`;
        }),
      ].join('');

      const noteHtml = statusText
        ? `<div class="handoff-note${statusTone ? ` is-${statusTone}` : ''}">${esc(statusText)}</div>`
        : '';

      const cancelBtn = smartGenerating
        ? '<button type="button" class="update-btn" data-handoff-action="cancel">Cancel</button>'
        : '';

      handoffPopover.innerHTML = [
        '<div class="update-pop-head">',
        '<span id="handoff-popover-title" class="update-pop-title">Handoff to Fresh Chat</span>',
        '<button type="button" class="update-pop-close" data-handoff-action="close" aria-label="Close">×</button>',
        '</div>',
        '<p class="update-pop-desc"><strong>Instant (0 tok)</strong> extracts context locally (best when idle/cold). <strong>Smart (LLM)</strong> synthesizes via the active model (no tools).</p>',
        '<div class="handoff-field">',
        '<label class="budget-row-label" for="handoff-focus-input"><span>Optional focus / next step</span></label>',
        `<input id="handoff-focus-input" class="handoff-input" type="text" placeholder="e.g. Fix remaining UI layout bug" value="${esc(focusTopic)}"${busy ? ' disabled' : ''}>`,
        '</div>',
        '<div class="handoff-btn-row">',
        `<button type="button" class="update-btn${mode === 'local' ? ' primary' : ''}" data-handoff-action="gen-local"${busy ? ' disabled' : ''}>Instant (0 tok)</button>`,
        `<button type="button" class="update-btn${mode === 'smart' ? ' primary' : ''}" data-handoff-action="gen-smart"${busy || smartGenerating ? ' disabled' : ''}>${smartGenerating ? 'Generating…' : 'Smart (LLM)'}</button>`,
        `<button type="button" class="update-btn" data-handoff-action="compact"${busy || compactBusy ? ' disabled' : ''} title="Send /compact to shorten this conversation in place">Compact</button>`,
        cancelBtn,
        '</div>',
        '<div class="handoff-field">',
        '<label class="budget-row-label" for="handoff-prompt-box"><span>Editable handoff prompt</span></label>',
        `<textarea id="handoff-prompt-box" class="handoff-textarea" rows="7" placeholder="Click Instant (0 tok) or Smart (LLM) to generate…">${esc(promptText)}</textarea>`,
        '</div>',
        '<div class="handoff-field">',
        '<label class="budget-row-label" for="handoff-model-select"><span>Model for new chat</span></label>',
        `<select id="handoff-model-select" class="handoff-select"${busy ? ' disabled' : ''}>${modelOptions}</select>`,
        '</div>',
        noteHtml,
        '<div class="update-pop-actions">',
        `<button type="button" class="update-btn primary" data-handoff-action="launch"${busy || !promptText.trim() ? ' disabled' : ''}>Start Fresh Chat</button>`,
        `<button type="button" class="update-btn" data-handoff-action="copy"${!promptText.trim() ? ' disabled' : ''}>Copy</button>`,
        '</div>',
      ].join('');

      positionPopover();
    }

    async function ensureModelsLoaded() {
      if (modelsLoaded) return;
      const f = getFetch();
      if (!f) return;
      try {
        const res = await f('/api/models', { method: 'GET' });
        const data = await res?.json?.();
        if (Array.isArray(data?.models)) {
          models = data.models;
          defaultModelEnum = data.defaultModelEnum || '';
          if (!selectedModelEnum && defaultModelEnum) {
            selectedModelEnum = defaultModelEnum;
          }
          modelsLoaded = true;
          if (open) renderPopover();
        }
      } catch {
        // Non-fatal: falls back to Default model option.
      }
    }

    async function generateLocal() {
      const f = getFetch();
      const convId = lastSnap?.conversationId || getConvId();
      if (!f || !convId) return;
      mode = 'local';
      busy = true;
      statusText = 'Building local handoff (0 tokens)…';
      statusTone = '';
      renderPopover();
      try {
        const res = await f('/api/handoff/local', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ conversationId: convId, focusTopic }),
        });
        const data = await res?.json?.();
        if (data?.ok && data.prompt) {
          promptText = data.prompt;
          statusText = `Built locally (0 tokens · ${data.editedCount || 0} modified files).`;
          statusTone = 'ok';
        } else {
          statusText = data?.error || 'Could not build local handoff.';
          statusTone = 'err';
        }
      } catch {
        statusText = 'Failed to build local handoff.';
        statusTone = 'err';
      } finally {
        busy = false;
        renderPopover();
      }
    }

    function scheduleSmartPoll(convId) {
      stopSmartPoll();
      if (destroyed || !smartGenerating) return;
      smartPollTimer = setT(async () => {
        smartPollTimer = 0;
        if (destroyed || !smartGenerating) return;
        const f = getFetch();
        if (!f) return;
        try {
          const qs = new URLSearchParams({ conversationId: convId });
          const res = await f(`/api/handoff/status?${qs.toString()}`, { method: 'GET' });
          const data = await res?.json?.();
          if (data?.status === 'ready' && data.prompt) {
            smartGenerating = false;
            promptText = data.prompt;
            statusText = 'Smart Handoff ready. Review & click Start Fresh Chat.';
            statusTone = 'ok';
            syncHandoffPill();
            if (open) renderPopover();
            return;
          }
        } catch {
          // Retry on next tick.
        }
        if (smartGenerating) scheduleSmartPoll(convId);
      }, SMART_POLL_MS);
    }

    async function generateSmart() {
      const f = getFetch();
      const convId = lastSnap?.conversationId || getConvId();
      if (!f || !convId) return;
      mode = 'smart';
      busy = true;
      statusText = 'Sending Smart Handoff request to active chat…';
      statusTone = '';
      renderPopover();
      try {
        const res = await f('/api/handoff/smart', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ conversationId: convId, focusTopic }),
        });
        const data = await res?.json?.();
        if (data?.ok) {
          smartGenerating = true;
          statusText = 'Waiting for model to finish <HANDOFF_PROMPT>…';
          statusTone = '';
          syncHandoffPill();
          scheduleSmartPoll(convId);
        } else {
          statusText = data?.error || 'Smart Handoff request failed.';
          statusTone = 'err';
        }
      } catch {
        statusText = 'Could not send Smart Handoff request.';
        statusTone = 'err';
      } finally {
        busy = false;
        renderPopover();
      }
    }

    async function cancelSmart() {
      const f = getFetch();
      const convId = lastSnap?.conversationId || getConvId();
      smartGenerating = false;
      stopSmartPoll();
      syncHandoffPill();
      if (f && convId) {
        try {
          await f('/api/handoff/cancel', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ conversationId: convId }),
          });
        } catch {
          // Ignore cancel errors.
        }
      }
      statusText = 'Smart Handoff cancelled.';
      statusTone = '';
      renderPopover();
    }

    async function launchFreshChat() {
      const f = getFetch();
      const convId = lastSnap?.conversationId || getConvId();
      const cleanPrompt = promptText.trim();
      if (!f || !cleanPrompt || busy) return;
      busy = true;
      statusText = 'Starting fresh conversation…';
      statusTone = '';
      renderPopover();
      try {
        const selectedObj = models.find((m) => m.modelEnum === selectedModelEnum);
        const res = await f('/api/handoff/launch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            conversationId: convId,
            message: cleanPrompt,
            modelEnum: selectedModelEnum || '',
            isAlias: Boolean(selectedObj?.isAlias),
          }),
        });
        const data = await res?.json?.();
        if (data?.ok && data.conversationId) {
          statusText = `Fresh chat started (${data.conversationId.slice(0, 8)}). Open it in the sidebar!`;
          statusTone = 'ok';
        } else {
          statusText = data?.error || 'Could not launch fresh chat.';
          statusTone = 'err';
        }
      } catch {
        statusText = 'Failed to launch fresh chat.';
        statusTone = 'err';
      } finally {
        busy = false;
        renderPopover();
      }
    }

    async function copyPrompt() {
      if (!promptText.trim()) return;
      try {
        if (nav?.clipboard?.writeText) {
          await nav.clipboard.writeText(promptText);
          statusText = 'Copied handoff prompt to clipboard.';
          statusTone = 'ok';
        } else {
          statusText = 'Clipboard API unavailable; select & copy from box.';
          statusTone = '';
        }
      } catch {
        statusText = 'Copy failed; select & copy from box.';
        statusTone = 'err';
      }
      renderPopover();
    }

    async function refreshQuota() {
      const f = getFetch();
      if (!f || quotaRefreshing) return;
      quotaRefreshing = true;
      if (quotaRefreshBtn) {
        quotaRefreshBtn.disabled = true;
        quotaRefreshBtn.textContent = '…';
      }
      try {
        const res = await f('/api/quota/refresh', { method: 'POST' });
        const data = await res?.json?.();
        if (data?.quota) {
          renderQuotaCard(data.quota);
        }
        onTriggerPoll?.();
      } catch {
        // Non-fatal.
      } finally {
        quotaRefreshing = false;
        if (quotaRefreshBtn) {
          quotaRefreshBtn.disabled = false;
          quotaRefreshBtn.textContent = '↻';
        }
      }
    }

    async function triggerCompact(fromBanner = false) {
      const f = getFetch();
      const convId = lastSnap?.conversationId || getConvId();
      if (!f || !convId || compactBusy) return;
      compactBusy = true;
      if (compactResetTimer) {
        clearT(compactResetTimer);
        compactResetTimer = 0;
      }
      if (compactBannerBtn) {
        compactBannerBtn.disabled = true;
        compactBannerBtn.textContent = 'Compacting…';
      }
      if (!fromBanner && open) {
        statusText = 'Sending /compact to active conversation…';
        statusTone = '';
        renderPopover();
      }
      let ok = false;
      let errMsg = '';
      try {
        const res = await f('/api/compact', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            conversationId: convId,
            focusTopic: fromBanner ? '' : focusTopic,
          }),
        });
        const data = await res?.json?.();
        ok = Boolean(data?.ok);
        errMsg = data?.error || '';
        if (ok) onTriggerPoll?.();
      } catch {
        errMsg = 'Could not trigger /compact.';
      } finally {
        compactBusy = false;
        if (compactBannerBtn) {
          compactBannerBtn.textContent = ok ? 'Sent /compact' : 'Compact failed';
          compactBannerBtn.disabled = false;
          compactResetTimer = setT(() => {
            compactResetTimer = 0;
            if (!destroyed && compactBannerBtn) {
              compactBannerBtn.textContent = 'Run /compact';
            }
          }, COMPACT_RESET_MS);
        }
        if (!fromBanner && open) {
          statusText = ok
            ? 'Sent /compact to active chat.'
            : errMsg || 'Could not trigger /compact.';
          statusTone = ok ? 'ok' : 'err';
          renderPopover();
        }
      }
    }

    function close(restoreFocus = false) {
      if (!open) return;
      open = false;
      handoffPopover?.classList.add('hidden');
      syncHandoffPill();
      if (restoreFocus) handoffPill?.focus?.();
    }

    function openPopover(autoLocal = false) {
      if (!handoffPopover) return;
      onOpen?.();
      open = true;
      handoffPopover.classList.remove('hidden');
      syncHandoffPill();
      renderPopover();
      void ensureModelsLoaded();
      if (autoLocal || !promptText) {
        void generateLocal();
      }
    }

    function onPillClick(e) {
      e?.stopPropagation?.();
      if (open) close(false);
      else openPopover(false);
    }

    function onColdBtnClick(e) {
      e?.stopPropagation?.();
      openPopover(true);
    }

    function onPopoverClick(e) {
      const btn = e?.target?.closest?.('button[data-handoff-action]');
      if (!btn) return;
      const action = btn.getAttribute('data-handoff-action');
      if (action === 'close') close(true);
      else if (action === 'gen-local') void generateLocal();
      else if (action === 'gen-smart') void generateSmart();
      else if (action === 'compact') void triggerCompact(false);
      else if (action === 'cancel') void cancelSmart();
      else if (action === 'launch') void launchFreshChat();
      else if (action === 'copy') void copyPrompt();
    }

    function onCompactBannerClick(e) {
      e?.stopPropagation?.();
      void triggerCompact(true);
    }

    function onPopoverInput(e) {
      const target = e?.target;
      if (!target) return;
      if (target.id === 'handoff-focus-input') {
        focusTopic = String(target.value || '');
      } else if (target.id === 'handoff-prompt-box') {
        promptText = String(target.value || '');
        const launchBtn = handoffPopover?.querySelector?.('button[data-handoff-action="launch"]');
        const copyBtn = handoffPopover?.querySelector?.('button[data-handoff-action="copy"]');
        const empty = !promptText.trim();
        if (launchBtn) launchBtn.disabled = busy || empty;
        if (copyBtn) copyBtn.disabled = empty;
      }
    }

    function onPopoverChange(e) {
      const target = e?.target;
      if (target?.id === 'handoff-model-select') {
        selectedModelEnum = String(target.value || '');
      }
    }

    function onDocClick(e) {
      if (!open) return;
      if (
        handoffPopover?.contains?.(e?.target) ||
        handoffPill?.contains?.(e?.target) ||
        coldBtn?.contains?.(e?.target)
      ) {
        return;
      }
      close(false);
    }

    handoffPill?.addEventListener('click', onPillClick);
    handoffPopover?.addEventListener('click', onPopoverClick);
    handoffPopover?.addEventListener('input', onPopoverInput);
    handoffPopover?.addEventListener('change', onPopoverChange);
    quotaRefreshBtn?.addEventListener('click', refreshQuota);
    coldBtn?.addEventListener('click', onColdBtnClick);
    compactBannerBtn?.addEventListener('click', onCompactBannerClick);
    doc.addEventListener('click', onDocClick);

    function sync(snap) {
      if (destroyed) return;
      const prevConv = lastSnap?.conversationId || '';
      lastSnap = snap && typeof snap === 'object' ? snap : null;
      const nextConv = lastSnap?.conversationId || '';
      if (prevConv && nextConv && prevConv !== nextConv) {
        promptText = '';
        focusTopic = '';
        statusText = '';
        statusTone = '';
        smartGenerating = false;
        stopSmartPoll();
      }
      syncHandoffPill();
      renderGitDrift(lastSnap?.gitDrift ?? null);
      renderQuotaCard(lastSnap?.quota ?? null);
      renderColdCacheNudge(lastSnap);
    }

    function tickFreshness() {
      if (destroyed || !lastSnap) return;
      renderColdCacheNudge(lastSnap);
    }

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      open = false;
      smartGenerating = false;
      stopSmartPoll();
      if (compactResetTimer) {
        clearT(compactResetTimer);
        compactResetTimer = 0;
      }
      handoffPill?.removeEventListener('click', onPillClick);
      handoffPopover?.removeEventListener('click', onPopoverClick);
      handoffPopover?.removeEventListener('input', onPopoverInput);
      handoffPopover?.removeEventListener('change', onPopoverChange);
      quotaRefreshBtn?.removeEventListener('click', refreshQuota);
      coldBtn?.removeEventListener('click', onColdBtnClick);
      compactBannerBtn?.removeEventListener('click', onCompactBannerClick);
      doc.removeEventListener('click', onDocClick);
    }

    return {
      sync,
      tickFreshness,
      open: openPopover,
      close,
      isOpen: () => open,
      reposition: positionPopover,
      destroy,
    };
  }

  globalThis.__ContextMonitorCockpitUi = {
    createCockpitUi,
    fmtResetCountdown,
    COLD_CACHE_IDLE_MS,
    COLD_CACHE_MIN_TOKENS,
  };
})();
