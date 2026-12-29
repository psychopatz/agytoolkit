(() => {
  const COLD_CACHE_IDLE_MS = 25 * 60 * 1000;
  const COLD_CACHE_MIN_TOKENS = 120_000;
  const SMART_POLL_MS = 1500;
  const API_POLL_MS = 250;

  const API_MODELS = [
    'gemini-2.5-flash',
    'gemini-flash-latest',
    'gemini-3.5-flash',
    'gemini-3.5-flash-lite',
    'gemini-3.8-flash',
    'gemini-flash-lite-latest',
  ];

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
    if (hours < 24) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
    const days = Math.floor(hours / 24);
    const remH = hours % 24;
    return remH > 0 ? `${days}d ${remH}h` : `${days}d`;
  }

  function shortGroupTag(label) {
    const s = String(label || '').trim();
    if (!s) return 'Account';
    const low = s.toLowerCase();
    if (low.includes('claude') && (low.includes('gpt') || low.includes('openai'))) {
      return 'Claude & GPT';
    }
    if (low.includes('gemini')) return 'Gemini';
    if (low.includes('claude')) return 'Claude';
    if (low.includes('openai') || low.includes('gpt')) return 'OpenAI';
    return s;
  }

  function shortWindowLabel(bucket) {
    const kind = bucket?.windowKind || '';
    if (kind === '5h') return '5h limit';
    if (kind === 'weekly') return 'Weekly limit';
    if (kind === 'daily') return 'Daily limit';
    if (kind === 'monthly') return 'Monthly limit';
    return String(bucket?.windowLabel || 'Quota').trim();
  }

  function shortWindowTag(bucket) {
    const kind = bucket?.windowKind || '';
    if (kind === '5h') return '5-hour';
    if (kind === 'weekly') return 'Weekly';
    if (kind === 'daily') return 'Daily';
    if (kind === 'monthly') return 'Monthly';
    return String(bucket?.windowLabel || 'Quota').trim();
  }

  function quotaBarTier(remainingPct) {
    if (typeof remainingPct !== 'number' || !Number.isFinite(remainingPct)) return 'unknown';
    if (remainingPct <= 15) return 'error';
    if (remainingPct <= 30) return 'warn';
    if (remainingPct <= 60) return 'mid';
    return 'ok';
  }

  function formatInlineMarkdown(escapedLine) {
    return escapedLine
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*])\*([^*]+)\*(?!\*)/g, '$1<em>$2</em>');
  }

  function renderSafeMarkdown(rawText) {
    const src = String(rawText || '').trim();
    if (!src) {
      return '<p class="muted">Click <strong>Instant (0 tok)</strong> or <strong>Polish (API)</strong> above to generate a handoff.</p>';
    }
    const lines = src.split(/\r?\n/);
    const html = [];
    let inList = false;
    let inCode = false;
    let codeBuf = [];

    const closeList = () => {
      if (inList) {
        html.push('</ul>');
        inList = false;
      }
    };

    for (const rawLine of lines) {
      if (/^```/.test(rawLine.trim())) {
        closeList();
        if (!inCode) {
          inCode = true;
          codeBuf = [];
        } else {
          html.push(`<pre><code>${esc(codeBuf.join('\n'))}</code></pre>`);
          inCode = false;
          codeBuf = [];
        }
        continue;
      }
      if (inCode) {
        codeBuf.push(rawLine);
        continue;
      }

      const trimmed = rawLine.trim();
      if (!trimmed) {
        closeList();
        continue;
      }

      const h3 = /^###\s+(.+)$/.exec(trimmed);
      if (h3) {
        closeList();
        html.push(`<h3>${formatInlineMarkdown(esc(h3[1]))}</h3>`);
        continue;
      }
      const h2 = /^#{1,2}\s+(.+)$/.exec(trimmed);
      if (h2) {
        closeList();
        html.push(`<h2>${formatInlineMarkdown(esc(h2[1]))}</h2>`);
        continue;
      }
      const li = /^[-*]\s+(.+)$/.exec(trimmed);
      if (li) {
        if (!inList) {
          html.push('<ul>');
          inList = true;
        }
        html.push(`<li>${formatInlineMarkdown(esc(li[1]))}</li>`);
        continue;
      }

      closeList();
      html.push(`<p>${formatInlineMarkdown(esc(trimmed))}</p>`);
    }

    if (inCode) {
      html.push(`<pre><code>${esc(codeBuf.join('\n'))}</code></pre>`);
    }
    closeList();
    return html.join('');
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
    const onRequestHandoffTab =
      typeof env.onRequestHandoffTab === 'function' ? env.onRequestHandoffTab : null;
    const onRequestSettingsTab =
      typeof env.onRequestSettingsTab === 'function' ? env.onRequestSettingsTab : null;
    const onTriggerPoll = typeof env.onTriggerPoll === 'function' ? env.onTriggerPoll : null;

    const handoffPill = doc.getElementById('handoff-pill');
    const studioRoot = doc.getElementById('handoff-studio');
    const gitPill = doc.getElementById('git-drift-pill');
    const quotaCard = doc.getElementById('quota-card');
    const quotaBody = doc.getElementById('quota-body');
    const quotaRefreshBtn = doc.getElementById('quota-refresh-btn');
    const coldBanner = doc.getElementById('cold-cache-banner');
    const coldCopy = doc.getElementById('cold-cache-copy');
    const coldBtn = doc.getElementById('cold-cache-handoff-btn');
    const headsUpHandoffBtn = doc.getElementById('heads-up-handoff-btn');

    let destroyed = false;
    let tabActive = false;
    let lastSnap = null;
    let models = [];
    let defaultModelEnum = '';
    let selectedModelEnum = '';
    let modelsLoaded = false;

    let focusTopic = '';
    let promptText = '';
    let thinkingText = '';
    let thinkingExpanded = true;
    let thinkingLevel = 'medium'; // 'off' | 'low' | 'medium' | 'high'
    let outputView = 'preview'; // 'preview' | 'edit'
    let mode = 'local'; // 'local' | 'api' | 'smart'
    let busy = false;
    let smartGenerating = false;
    let smartPollTimer = 0;
    let apiStreaming = false;
    let apiJobId = '';
    let apiPollTimer = 0;
    let apiPhase = ''; // 'starting' | 'thinking' | 'generating' | 'done' | 'error'
    let apiUsage = null;
    let apiElapsedMs = 0;
    let statusText = '';
    let statusTone = ''; // '' | 'ok' | 'err'
    let quotaRefreshing = false;

    let apiCfg = { configured: false, source: 'none', maskedKey: '', model: 'gemini-2.5-flash' };
    let apiCfgLoaded = false;
    let apiSettingsOpen = false;
    let apiKeyDraft = '';
    let apiModelDraft = 'gemini-2.5-flash';

    function stopSmartPoll() {
      if (smartPollTimer) {
        clearT(smartPollTimer);
        smartPollTimer = 0;
      }
    }

    function stopApiPoll() {
      if (apiPollTimer) {
        clearT(apiPollTimer);
        apiPollTimer = 0;
      }
    }

    function syncHandoffPill() {
      if (!handoffPill) return;
      const hasConv = Boolean(lastSnap?.conversationId || getConvId());
      handoffPill.classList.toggle('hidden', !hasConv);
      handoffPill.classList.toggle('is-busy', smartGenerating || apiStreaming);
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
      if (drift.commitsBehind > 0) parts.push(`+${drift.commitsBehind} new`);
      if (drift.dirtyCount > 0) parts.push(`${drift.dirtyCount} dirty`);

      const label = parts.join(' · ');
      if (gitPill.textContent !== label) gitPill.textContent = label;
      gitPill.classList.remove('hidden');
      gitPill.classList.toggle('is-drifted', drift.commitsBehind > 0);
      const tipLines = [
        `Branch: ${drift.branch || 'detached'} @ ${drift.headShort || '?'}`,
        drift.commitsBehind > 0
          ? `${drift.commitsBehind} commit(s) landed after this chat's last reply`
          : 'Workspace HEAD matches this chat timeline',
      ];
      if (drift.recentSubjects?.length) {
        tipLines.push('', 'New commits:', ...drift.recentSubjects.map((s) => `  • ${s}`));
      }
      gitPill.title = tipLines.join('\n');
    }

    function fmtRunwayMinutes(mins) {
      const m = Math.max(1, Math.round(Number(mins) || 0));
      if (m < 60) return `${m}m`;
      const h = Math.floor(m / 60);
      const r = m % 60;
      return r > 0 ? `${h}h ${r}m` : `${h}h`;
    }

    function renderQuotaCard(quota, snap = lastSnap) {
      if (!quotaCard || !quotaBody) return;
      const groups = Array.isArray(quota?.groups) ? quota.groups : [];
      if (groups.length === 0) {
        quotaCard.classList.add('hidden');
        return;
      }
      quotaCard.classList.remove('hidden');
      const nowMs = nowFn();
      const htmlParts = [];

      for (const g of groups) {
        const tag = shortGroupTag(g.label);
        htmlParts.push('<div class="quota-row">');
        htmlParts.push(`<span class="quota-family" title="${esc(g.label || tag)}">${esc(tag)}</span>`);
        htmlParts.push('<div class="quota-buckets">');

        for (const b of Array.isArray(g.buckets) ? g.buckets : []) {
          const rem = typeof b.remainingPct === 'number' ? Math.round(b.remainingPct) : null;
          const tier = quotaBarTier(rem);
          const wLabel = shortWindowLabel(b);
          const wTag = shortWindowTag(b);
          const resetShort = fmtShortReset(b.resetMs, nowMs);
          const resetLong = fmtResetCountdown(b.resetMs, nowMs);
          const pctVal = rem === null ? 0 : Math.min(100, Math.max(0, rem));

          const tipParts = [
            `${g.label || tag} — ${wLabel}`,
            rem === null ? 'Remaining quota unknown' : `${rem}% remaining (${100 - rem}% used)`,
          ];
          if (resetLong) tipParts.push(resetLong);
          const titleAttr = tipParts.join(' · ');

          htmlParts.push(
            `<div class="quota-bar-item is-${tier}" title="${esc(titleAttr)}">`,
            '<div class="quota-bar-head">',
            '<div class="quota-bar-label-wrap">',
            `<span class="quota-win">${esc(wTag)}</span>`,
            resetShort
              ? ` <span class="quota-sep" aria-hidden="true">·</span> <span class="quota-reset mono">${esc(resetShort)}</span>`
              : '',
            '</div>',
            ` <span class="quota-pct ${tier}">${rem === null ? '—' : `${rem}%`}</span>`,
            '</div>',
            '<div class="quota-bar-track" aria-hidden="true">',
            `<div class="quota-bar-fill ${tier}${pctVal > 0 ? ' has-fill' : ''}" style="width: ${pctVal}%"></div>`,
            '</div>',
            '</div>'
          );
        }
        htmlParts.push('</div>');
        htmlParts.push('</div>');
      }

      const runwayEnabled = snap?.budget?.config?.quotaRunway !== false;
      const rw = runwayEnabled ? snap?.quotaRunway : null;
      if (rw && typeof rw.runwayMin === 'number' && Number.isFinite(rw.runwayMin)) {
        const cls = rw.willExhaustBeforeReset
          ? rw.runwayMin <= 30
            ? ' is-error'
            : ' is-warn'
          : '';
        const statusText = rw.willExhaustBeforeReset
          ? `~${fmtRunwayMinutes(rw.runwayMin)} left — hits 0% before ${fmtRunwayMinutes(rw.resetMin)} reset`
          : `~${fmtRunwayMinutes(rw.runwayMin)} runway · resets before empty`;
        htmlParts.push(
          `<div id="quota-runway-line" class="quota-runway-line${cls}">` +
            `<span>5h pace ~${Number(rw.pctPerHour || 0).toFixed(1)}%/hr</span>` +
            `<span class="mono">${esc(statusText)}</span>` +
            '</div>'
        );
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

    function resolveColdCachePolicy(snap) {
      const cfg = snap?.budget?.config || {};
      const minTokens = Number(cfg.staleMinTokens) || COLD_CACHE_MIN_TOKENS;
      const isHelium = /helium/i.test(String(snap?.model || ''));
      const idleSec = isHelium
        ? Number(cfg.staleHeliumIdleSec) || 180
        : Number(cfg.staleDefaultIdleSec) || Math.round(COLD_CACHE_IDLE_MS / 1000);
      return { minTokens, idleMs: idleSec * 1000, isHelium };
    }

    function fmtIdleShort(idleMs) {
      const sec = Math.max(0, Math.round(idleMs / 1000));
      if (sec < 60) return `${sec}s`;
      const mins = Math.floor(sec / 60);
      const rem = sec % 60;
      if (mins < 10 && rem > 0) return `${mins}m ${rem}s`;
      return `${mins}m`;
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
      const policy = resolveColdCachePolicy(snap);

      if (curTokens >= policy.minTokens && idleMs >= policy.idleMs) {
        const msg = `Idle ${fmtIdleShort(idleMs)} at ${fmtTokensShort(curTokens)} tokens — cache is likely cold. Open Handoff (0 tokens) instead of paying a cold refill.`;
        if (coldCopy.textContent !== msg) coldCopy.textContent = msg;
        coldBanner.classList.remove('hidden');
      } else {
        coldBanner.classList.add('hidden');
      }
    }

    function getPromptEstTokens() {
      const len = promptText.trim().length;
      return len ? Math.max(1, Math.round(len / 4)) : 0;
    }

    function updateStreamNodesInPlace() {
      if (!studioRoot || !tabActive) return false;
      const statusEl = doc.getElementById('handoff-status-text');
      const statusBar = doc.getElementById('handoff-status-bar');
      const thinkCard = doc.getElementById('handoff-thinking-card');
      const thinkBody = doc.getElementById('handoff-thinking-body');
      const thinkBadge = doc.getElementById('handoff-thinking-badge');
      const previewEl = doc.getElementById('handoff-preview-box');
      const textareaEl = doc.getElementById('handoff-prompt-box');
      const tokBadge = doc.getElementById('handoff-tok-badge');

      if (!statusBar || !thinkCard) return false;

      if (statusEl) statusEl.textContent = statusText;
      statusBar.className = `handoff-status-bar${statusTone ? ` is-${statusTone}` : ''}`;

      const hasThinking = Boolean(thinkingText.trim()) || apiPhase === 'thinking';
      thinkCard.classList.toggle('hidden', !hasThinking);
      if (thinkBody) {
        thinkBody.textContent = thinkingText || (apiPhase === 'thinking' ? 'Thinking…' : '');
        thinkBody.classList.toggle('hidden', !thinkingExpanded);
        if (apiStreaming && thinkingExpanded) {
          thinkBody.scrollTop = thinkBody.scrollHeight;
        }
      }
      if (thinkBadge) {
        const thinkTok = apiUsage?.thinkingTokens
          ? `${apiUsage.thinkingTokens} tok`
          : thinkingText
            ? `~${Math.max(1, Math.round(thinkingText.length / 4))} tok`
            : 'streaming…';
        thinkBadge.textContent = thinkTok;
      }

      if (tokBadge) {
        const est = getPromptEstTokens();
        tokBadge.textContent = est ? `~${est} tok` : 'empty';
      }
      if (outputView === 'preview' && previewEl) {
        previewEl.innerHTML = renderSafeMarkdown(promptText);
        if (apiStreaming) {
          previewEl.scrollTop = previewEl.scrollHeight;
        }
      } else if (outputView === 'edit' && textareaEl && textareaEl.value !== promptText) {
        textareaEl.value = promptText;
      }
      return true;
    }

    function renderStudio() {
      if (!studioRoot) return;

      const convId = lastSnap?.conversationId || getConvId();
      const curTokens = Number(lastSnap?.currentContext) || 0;
      const curModel = lastSnap?.model || '';
      const subMeta = convId
        ? `${curTokens > 0 ? `${fmtTokensShort(curTokens)} tokens` : 'active chat'}${curModel ? ` · ${curModel}` : ''} · ${convId.slice(0, 8)}`
        : 'Open any conversation to build a handoff';

      const modelOptions = [
        '<option value="">Default model</option>',
        ...models.map((m) => {
          const sel = m.modelEnum === selectedModelEnum ? ' selected' : '';
          return `<option value="${esc(m.modelEnum)}"${sel}>${esc(m.label)}</option>`;
        }),
      ].join('');

      const apiModels = [...API_MODELS];
      if (apiModelDraft && !apiModels.includes(apiModelDraft)) {
        apiModels.unshift(apiModelDraft);
      }
      const apiModelOptions = apiModels
        .map((m) => `<option value="${esc(m)}"${m === apiModelDraft ? ' selected' : ''}>${esc(m)}</option>`)
        .join('');

      const apiKeyBadge = apiCfg.configured
        ? `API: ${apiCfg.source === 'env' ? 'env' : apiCfg.maskedKey || 'saved'}`
        : 'API Key (Optional)';

      const isWorking = busy || apiStreaming || smartGenerating;
      const showCancel = apiStreaming || smartGenerating;

      const thinkingOpts = [
        ['off', 'Off'],
        ['low', 'Low'],
        ['medium', 'Medium'],
        ['high', 'High'],
      ]
        .map(([val, lbl]) => `<option value="${val}"${thinkingLevel === val ? ' selected' : ''}>${lbl}</option>`)
        .join('');

      const hasThinking = Boolean(thinkingText.trim()) || apiPhase === 'thinking';
      const thinkTokText = apiUsage?.thinkingTokens
        ? `${apiUsage.thinkingTokens} tok`
        : thinkingText
          ? `~${Math.max(1, Math.round(thinkingText.length / 4))} tok`
          : 'streaming…';

      const estTokens = getPromptEstTokens();
      const statusBarHtml = statusText
        ? `<div id="handoff-status-bar" class="handoff-status-bar${statusTone ? ` is-${statusTone}` : ''}">` +
          `${isWorking ? '<span class="handoff-pulse-dot" aria-hidden="true"></span>' : ''}` +
          `<span id="handoff-status-text">${esc(statusText)}</span>` +
          '</div>'
        : '<div id="handoff-status-bar" class="handoff-status-bar hidden"><span id="handoff-status-text"></span></div>';

      studioRoot.innerHTML = [
        '<header class="handoff-studio-header">',
        '<div class="handoff-studio-title-wrap">',
        '<h2 class="handoff-studio-title">Handoff Studio</h2>',
        `<span class="handoff-studio-sub">${esc(subMeta)}</span>`,
        '</div>',
        '<div class="handoff-output-meta">',
        `<button type="button" class="handoff-link-btn${apiCfg.configured ? ' is-active' : ''}" data-handoff-action="open-settings" title="Configure Gemini API key, Cache Wake-Up, and alerts in the unified Settings tab">${esc(apiKeyBadge)} · Settings ⚙</button>`,
        '</div>',
        '</header>',
        '<section class="card">',
        '<div class="handoff-field">',
        '<label class="budget-row-label" for="handoff-focus-input"><span>Optional focus / next step</span></label>',
        `<input id="handoff-focus-input" class="handoff-input" type="text" placeholder="e.g. Audit remaining split systems or fix UI bug" value="${esc(focusTopic)}"${isWorking ? ' disabled' : ''}>`,
        '</div>',
        '<div class="handoff-btn-row">',
        `<button type="button" class="update-btn${mode === 'local' ? ' primary' : ''}" data-handoff-action="gen-local"${isWorking || !convId ? ' disabled' : ''}>Instant (0 tok)</button>`,
        `<button type="button" class="update-btn${mode === 'api' ? ' primary' : ''}" data-handoff-action="gen-api"${isWorking || !convId ? ' disabled' : ''} title="Optional: stream polished handoff + thinking via your own Gemini API key (0 Antigravity quota)">${apiStreaming ? (apiPhase === 'thinking' ? 'Thinking…' : 'Polishing…') : 'Polish (API)'}</button>`,
        '<label class="handoff-thinking-picker" title="Gemini API thinking budget (optional)">',
        '<span>Thinking</span>',
        `<select id="handoff-thinking-select" class="handoff-select handoff-select-compact"${isWorking ? ' disabled' : ''}>${thinkingOpts}</select>`,
        '</label>',
        `<button type="button" class="update-btn${mode === 'smart' ? ' primary' : ''}" data-handoff-action="gen-smart"${isWorking || !convId ? ' disabled' : ''} title="Ask the active conversation model to summarize (uses Antigravity quota)">${smartGenerating ? 'Generating…' : 'Smart (LLM)'}</button>`,
        showCancel
          ? '<button type="button" class="update-btn" data-handoff-action="cancel">Cancel</button>'
          : '',
        '</div>',
        statusBarHtml,
        '</section>',
        `<section id="handoff-thinking-card" class="card handoff-thinking-card${hasThinking ? '' : ' hidden'}">`,
        '<div class="handoff-thinking-head" data-handoff-action="toggle-thinking">',
        `<span class="handoff-thinking-title">${apiPhase === 'thinking' ? '<span class="handoff-pulse-dot" aria-hidden="true"></span>' : ''}<span>LLM Thinking</span></span>`,
        '<div class="handoff-output-meta">',
        `<span id="handoff-thinking-badge" class="handoff-tok-badge">${esc(thinkTokText)}</span>`,
        `<button type="button" class="steps-toggle-btn" data-handoff-action="toggle-thinking">${thinkingExpanded ? 'Hide' : 'Show'}</button>`,
        '</div>',
        '</div>',
        `<div id="handoff-thinking-body" class="handoff-thinking-body${thinkingExpanded ? '' : ' hidden'}">${esc(thinkingText || (apiPhase === 'thinking' ? 'Thinking…' : ''))}</div>`,
        '</section>',
        '<section class="card">',
        '<div class="handoff-output-head">',
        '<div class="handoff-output-meta">',
        '<span class="plain-label">Generated handoff</span>',
        `<span id="handoff-tok-badge" class="handoff-tok-badge">${estTokens ? `~${estTokens} tok` : 'empty'}</span>`,
        '</div>',
        '<div class="segmented" role="group" aria-label="Handoff output view">',
        `<button type="button" class="seg-btn${outputView === 'preview' ? ' active' : ''}" data-handoff-action="view-preview">Preview</button>`,
        `<button type="button" class="seg-btn${outputView === 'edit' ? ' active' : ''}" data-handoff-action="view-edit">Edit</button>`,
        '</div>',
        '</div>',
        outputView === 'preview'
          ? `<div id="handoff-preview-box" class="handoff-preview">${renderSafeMarkdown(promptText)}</div>`
          : `<textarea id="handoff-prompt-box" class="handoff-textarea" rows="14" placeholder="Click Instant (0 tok) or Polish (API) to generate…">${esc(promptText)}</textarea>`,
        '<div class="handoff-footer-grid">',
        '<div class="handoff-btn-row" style="margin-top:0">',
        `<button type="button" class="update-btn primary" data-handoff-action="copy"${!promptText.trim() ? ' disabled' : ''}>Copy Handoff (Review First)</button>`,
        `<button type="button" class="update-btn" data-handoff-action="launch"${isWorking || !promptText.trim() ? ' disabled' : ''} title="Immediately creates and submits this prompt in a new chat">Auto-Send New Chat</button>`,
        '</div>',
        `<select id="handoff-model-select" class="handoff-select handoff-select-compact" aria-label="Model for new chat"${isWorking ? ' disabled' : ''}>${modelOptions}</select>`,
        '</div>',
        '</section>',
      ].join('');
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
          if (tabActive) renderStudio();
        }
      } catch {
        // Non-fatal: falls back to Default model option.
      }
    }

    async function ensureApiConfigLoaded() {
      if (apiCfgLoaded) return;
      const f = getFetch();
      if (!f) return;
      try {
        const res = await f('/api/handoff/api-config', { method: 'GET' });
        const data = await res?.json?.();
        if (data?.ok && data.config) {
          apiCfg = data.config;
          apiModelDraft = data.config.model || 'gemini-2.5-flash';
          apiCfgLoaded = true;
          if (tabActive) renderStudio();
        }
      } catch {
        // Optional feature; ignore errors.
      }
    }

    async function toggleStaleGuard() {
      const f = getFetch();
      if (!f || busy || apiStreaming) return;
      const curCfg = lastSnap?.budget?.config || {};
      const nextVal = !(curCfg.enabled !== false && curCfg.staleContextGuard);
      busy = true;
      statusText = nextVal ? 'Enabling stale cold-cache popup guard…' : 'Disabling stale cold-cache popup guard…';
      statusTone = '';
      renderStudio();
      try {
        const res = await f('/api/budget', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(
            nextVal ? { enabled: true, staleContextGuard: true } : { staleContextGuard: false }
          ),
        });
        const data = await res?.json?.();
        if (data?.config) {
          if (lastSnap) {
            lastSnap = { ...lastSnap, budget: { ...(lastSnap.budget || {}), config: data.config } };
          }
          statusText = data.config.staleContextGuard
            ? 'Stale cold-cache popup guard is ON (click again anytime to disable).'
            : 'Stale cold-cache popup guard is OFF — prompts will never be interrupted.';
          statusTone = 'ok';
          onTriggerPoll?.();
        } else {
          statusText = 'Could not update popup guard setting.';
          statusTone = 'err';
        }
      } catch {
        statusText = 'Could not update popup guard setting.';
        statusTone = 'err';
      } finally {
        busy = false;
        renderStudio();
      }
    }

    async function saveApiKeyConfig(clearKey = false) {
      const f = getFetch();
      if (!f || busy || apiStreaming) return;
      busy = true;
      statusText = clearKey ? 'Clearing optional Gemini API key…' : 'Saving optional Gemini API config…';
      statusTone = '';
      renderStudio();
      try {
        const body = clearKey
          ? { clearKey: true, model: apiModelDraft }
          : {
              ...(apiKeyDraft.trim() ? { apiKey: apiKeyDraft.trim() } : {}),
              model: apiModelDraft,
            };
        const res = await f('/api/handoff/api-config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        const data = await res?.json?.();
        if (data?.ok && data.config) {
          apiCfg = data.config;
          apiModelDraft = data.config.model || apiModelDraft;
          apiKeyDraft = '';
          apiCfgLoaded = true;
          statusText = clearKey
            ? 'Optional Gemini API key cleared (100% local mode).'
            : apiCfg.configured
              ? `Saved optional Gemini API config (${apiCfg.model}).`
              : 'Model saved (no API key set).';
          statusTone = 'ok';
          if (clearKey || apiCfg.configured) apiSettingsOpen = false;
        } else {
          statusText = data?.error || 'Could not save API config.';
          statusTone = 'err';
        }
      } catch {
        statusText = 'Failed to save API config.';
        statusTone = 'err';
      } finally {
        busy = false;
        renderStudio();
      }
    }

    async function generateLocal() {
      const f = getFetch();
      const convId = lastSnap?.conversationId || getConvId();
      if (!f || !convId) return;
      mode = 'local';
      busy = true;
      thinkingText = '';
      apiPhase = '';
      apiUsage = null;
      statusText = 'Building local handoff (0 tokens)…';
      statusTone = '';
      renderStudio();
      try {
        const res = await f('/api/handoff/local', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ conversationId: convId, focusTopic }),
        });
        const data = await res?.json?.();
        if (data?.ok && data.prompt) {
          promptText = data.prompt;
          statusText = `Built locally (0 tokens · ${data.editedCount || 0} modified files${data.repoCount > 1 ? ` · ${data.repoCount} repos` : ''}).`;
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
        renderStudio();
      }
    }

    function scheduleApiPoll() {
      stopApiPoll();
      if (destroyed || !apiStreaming || !apiJobId) return;
      apiPollTimer = setT(async () => {
        apiPollTimer = 0;
        if (destroyed || !apiStreaming || !apiJobId) return;
        const f = getFetch();
        if (!f) return;
        try {
          const qs = new URLSearchParams({ jobId: apiJobId });
          const res = await f(`/api/handoff/polish/status?${qs.toString()}`, { method: 'GET' });
          const data = await res?.json?.();
          if (data?.ok) {
            apiPhase = data.status || apiPhase;
            apiElapsedMs = Number(data.elapsedMs) || apiElapsedMs;
            if (data.usage) apiUsage = data.usage;
            if (typeof data.thinkingText === 'string') thinkingText = data.thinkingText;
            const liveOut = data.prompt || data.outputText || '';
            if (liveOut) promptText = liveOut;

            const sec = (apiElapsedMs / 1000).toFixed(1);
            if (data.status === 'starting' || data.status === 'thinking' || data.status === 'generating') {
              statusText =
                data.status === 'thinking'
                  ? `Thinking via ${data.model} (${sec}s · 0 Antigravity quota)…`
                  : data.status === 'generating'
                    ? `Generating handoff via ${data.model} (${sec}s · 0 Antigravity quota)…`
                    : `Connecting to ${data.model} (${sec}s)…`;
              statusTone = '';
              if (!updateStreamNodesInPlace() && tabActive) renderStudio();
              scheduleApiPoll();
              return;
            }

            apiStreaming = false;
            syncHandoffPill();
            if (data.status === 'done') {
              const inTok = data.usage?.inputTokens ? `${Math.round(data.usage.inputTokens / 100) / 10}k in` : '';
              const thinkTok = data.usage?.thinkingTokens ? `${data.usage.thinkingTokens} think` : '';
              const outTok = data.usage?.outputTokens ? `${data.usage.outputTokens} out` : '';
              const usageStr = [inTok, thinkTok, outTok].filter(Boolean).join(' / ');
              statusText = `Polished via ${data.model} in ${sec}s${usageStr ? ` (${usageStr})` : ''} · 0 Antigravity quota.`;
              statusTone = 'ok';
            } else if (data.status === 'cancelled') {
              statusText = 'API polish cancelled.';
              statusTone = '';
            } else {
              if (data.fallbackPrompt && !promptText.trim()) {
                promptText = data.fallbackPrompt;
              }
              statusText = data.error || 'API polish failed; kept 0-token local handoff.';
              statusTone = 'err';
            }
            if (tabActive) renderStudio();
            return;
          }
        } catch {
          // Retry on next tick.
        }
        if (apiStreaming) scheduleApiPoll();
      }, API_POLL_MS);
    }

    async function generateApiPolish() {
      const f = getFetch();
      const convId = lastSnap?.conversationId || getConvId();
      if (!f || !convId || busy || apiStreaming) return;
      await ensureApiConfigLoaded();
      if (!apiCfg.configured) {
        apiSettingsOpen = true;
        statusText = 'Optional feature: paste a Gemini API key above to use Polish (API), or stick with Instant (0 tok).';
        statusTone = '';
        renderStudio();
        return;
      }
      mode = 'api';
      apiStreaming = true;
      apiPhase = 'starting';
      apiUsage = null;
      apiElapsedMs = 0;
      thinkingText = '';
      thinkingExpanded = thinkingLevel !== 'off';
      statusText = `Starting ${apiModelDraft || apiCfg.model} (thinking: ${thinkingLevel} · 0 Antigravity quota)…`;
      statusTone = '';
      syncHandoffPill();
      renderStudio();

      try {
        const res = await f('/api/handoff/polish/start', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            conversationId: convId,
            focusTopic,
            model: apiModelDraft || apiCfg.model,
            thinkingLevel,
          }),
        });
        const data = await res?.json?.();
        if (data?.ok && data.jobId) {
          apiJobId = data.jobId;
          scheduleApiPoll();
        } else {
          apiStreaming = false;
          apiPhase = 'error';
          if (data?.fallbackPrompt && !promptText.trim()) {
            promptText = data.fallbackPrompt;
          }
          if (data?.configured === false) {
            apiSettingsOpen = true;
          }
          statusText = data?.error || 'Could not start API polish; kept 0-token local handoff.';
          statusTone = 'err';
          syncHandoffPill();
          renderStudio();
        }
      } catch {
        apiStreaming = false;
        apiPhase = 'error';
        statusText = 'API polish request failed; kept 0-token local handoff.';
        statusTone = 'err';
        syncHandoffPill();
        renderStudio();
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
          if (data?.thinkingText) thinkingText = data.thinkingText;
          if (data?.status === 'ready' && data.prompt) {
            smartGenerating = false;
            promptText = data.prompt;
            statusText = 'Smart Handoff ready. Review & copy into a fresh chat.';
            statusTone = 'ok';
            syncHandoffPill();
            if (tabActive) renderStudio();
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
      thinkingText = '';
      apiPhase = '';
      statusText = 'Sending Smart Handoff request to active chat…';
      statusTone = '';
      renderStudio();
      try {
        const res = await f('/api/handoff/smart', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ conversationId: convId, focusTopic }),
        });
        const data = await res?.json?.();
        if (data?.ok) {
          smartGenerating = true;
          statusText = 'Active model is generating <HANDOFF_PROMPT> (no tools)…';
          statusTone = '';
          syncHandoffPill();
          scheduleSmartPoll(convId);
        } else {
          statusText = data?.error || 'Could not start Smart Handoff.';
          statusTone = 'err';
        }
      } catch {
        statusText = 'Failed to request Smart Handoff.';
        statusTone = 'err';
      } finally {
        busy = false;
        renderStudio();
      }
    }

    async function cancelActiveGeneration() {
      const f = getFetch();
      const convId = lastSnap?.conversationId || getConvId();
      if (apiStreaming) {
        apiStreaming = false;
        stopApiPoll();
        syncHandoffPill();
        if (f && apiJobId) {
          try {
            await f('/api/handoff/polish/cancel', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ jobId: apiJobId, conversationId: convId }),
            });
          } catch {
            // Ignore.
          }
        }
        statusText = 'API polish cancelled.';
        statusTone = '';
        renderStudio();
        return;
      }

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
      renderStudio();
    }

    async function launchFreshChat() {
      const f = getFetch();
      const convId = lastSnap?.conversationId || getConvId();
      const cleanPrompt = promptText.trim();
      if (!f || !cleanPrompt || busy || apiStreaming) return;
      busy = true;
      statusText = 'Starting fresh conversation…';
      statusTone = '';
      renderStudio();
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
        renderStudio();
      }
    }

    async function copyPrompt() {
      if (!promptText.trim()) return;
      let copied = false;
      try {
        if (nav?.clipboard?.writeText) {
          await nav.clipboard.writeText(promptText);
          copied = true;
        }
      } catch {
        copied = false;
      }
      if (!copied) {
        const f = getFetch();
        if (f) {
          try {
            const res = await f('/api/handoff/copy', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ text: promptText }),
            });
            const data = await res?.json?.();
            copied = Boolean(data?.ok);
          } catch {
            copied = false;
          }
        }
      }
      if (copied) {
        statusText = 'Copied! Open a new chat, press Ctrl+V to review, then send.';
        statusTone = 'ok';
      } else {
        statusText = 'Copy failed; switch to Edit and copy manually.';
        statusTone = 'err';
      }
      renderStudio();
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

    function activateHandoffTab(autoLocal = false) {
      onOpen?.();
      tabActive = true;
      renderStudio();
      void ensureModelsLoaded();
      void ensureApiConfigLoaded();
      if ((autoLocal || !promptText) && !apiStreaming && !smartGenerating) {
        void generateLocal();
      }
    }

    function deactivateHandoffTab() {
      tabActive = false;
    }

    function onPillClick(e) {
      e?.stopPropagation?.();
      if (onRequestHandoffTab) onRequestHandoffTab();
      else activateHandoffTab(false);
    }

    function onColdBtnClick(e) {
      e?.stopPropagation?.();
      if (onRequestHandoffTab) {
        onRequestHandoffTab();
        if (!apiStreaming && !smartGenerating) void generateLocal();
      } else {
        activateHandoffTab(true);
      }
    }

    function onStudioClick(e) {
      const target = e?.target?.closest?.('[data-handoff-action]');
      if (!target) return;
      const action = target.getAttribute('data-handoff-action');
      if (action === 'gen-local') void generateLocal();
      else if (action === 'gen-api') void generateApiPolish();
      else if (action === 'gen-smart') void generateSmart();
      else if (action === 'open-settings') {
        onRequestSettingsTab?.();
      } else if (action === 'toggle-thinking') {
        thinkingExpanded = !thinkingExpanded;
        renderStudio();
      } else if (action === 'view-preview') {
        outputView = 'preview';
        renderStudio();
      } else if (action === 'view-edit') {
        outputView = 'edit';
        renderStudio();
      } else if (action === 'cancel') void cancelActiveGeneration();
      else if (action === 'launch') void launchFreshChat();
      else if (action === 'copy') void copyPrompt();
    }

    function onStudioInput(e) {
      const target = e?.target;
      if (!target) return;
      if (target.id === 'handoff-focus-input') {
        focusTopic = String(target.value || '');
      } else if (target.id === 'handoff-api-key-input') {
        apiKeyDraft = String(target.value || '');
      } else if (target.id === 'handoff-prompt-box') {
        promptText = String(target.value || '');
        const launchBtn = studioRoot?.querySelector?.('button[data-handoff-action="launch"]');
        const copyBtn = studioRoot?.querySelector?.('button[data-handoff-action="copy"]');
        const tokBadge = doc.getElementById('handoff-tok-badge');
        const empty = !promptText.trim();
        if (launchBtn) launchBtn.disabled = busy || apiStreaming || empty;
        if (copyBtn) copyBtn.disabled = empty;
        if (tokBadge) {
          const est = getPromptEstTokens();
          tokBadge.textContent = est ? `~${est} tok` : 'empty';
        }
      }
    }

    function onStudioChange(e) {
      const target = e?.target;
      if (target?.id === 'handoff-model-select') {
        selectedModelEnum = String(target.value || '');
      } else if (target?.id === 'handoff-api-model-select') {
        apiModelDraft = String(target.value || 'gemini-2.5-flash');
      } else if (target?.id === 'handoff-thinking-select') {
        thinkingLevel = String(target.value || 'medium');
      }
    }

    handoffPill?.addEventListener('click', onPillClick);
    studioRoot?.addEventListener('click', onStudioClick);
    studioRoot?.addEventListener('input', onStudioInput);
    studioRoot?.addEventListener('change', onStudioChange);
    quotaRefreshBtn?.addEventListener('click', refreshQuota);
    coldBtn?.addEventListener('click', onColdBtnClick);
    headsUpHandoffBtn?.addEventListener('click', onColdBtnClick);

    function sync(snap) {
      if (destroyed) return;
      const prevConv = lastSnap?.conversationId || '';
      lastSnap = snap && typeof snap === 'object' ? snap : null;
      const nextConv = lastSnap?.conversationId || '';
      if (prevConv && nextConv && prevConv !== nextConv) {
        promptText = '';
        thinkingText = '';
        focusTopic = '';
        statusText = '';
        statusTone = '';
        smartGenerating = false;
        apiStreaming = false;
        apiJobId = '';
        apiPhase = '';
        apiUsage = null;
        stopSmartPoll();
        stopApiPoll();
      }
      syncHandoffPill();
      renderGitDrift(lastSnap?.gitDrift ?? null);
      renderQuotaCard(lastSnap?.quota ?? null, lastSnap);
      renderColdCacheNudge(lastSnap);
      if (tabActive && !apiStreaming && !busy) {
        const subEl = studioRoot?.querySelector?.('.handoff-studio-sub');
        if (subEl && nextConv) {
          const curTokens = Number(lastSnap?.currentContext) || 0;
          const curModel = lastSnap?.model || '';
          const nextSub = `${curTokens > 0 ? `${fmtTokensShort(curTokens)} tokens` : 'active chat'}${curModel ? ` · ${curModel}` : ''} · ${nextConv.slice(0, 8)}`;
          if (subEl.textContent !== nextSub) subEl.textContent = nextSub;
        }
        const guardBtn = studioRoot?.querySelector?.('button[data-handoff-action="toggle-stale-guard"]');
        if (guardBtn) {
          const bCfg = lastSnap?.budget?.config || {};
          const on = Boolean(bCfg.enabled !== false && bCfg.staleContextGuard);
          guardBtn.textContent = `Popup Guard: ${on ? 'ON' : 'OFF'}`;
          guardBtn.classList.toggle('is-active', on);
          guardBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
        }
      }
    }

    function tickFreshness() {
      if (destroyed || !lastSnap) return;
      renderColdCacheNudge(lastSnap);
      if (lastSnap.quota) renderQuotaCard(lastSnap.quota);
    }

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      tabActive = false;
      stopSmartPoll();
      stopApiPoll();
      handoffPill?.removeEventListener('click', onPillClick);
      studioRoot?.removeEventListener('click', onStudioClick);
      studioRoot?.removeEventListener('input', onStudioInput);
      studioRoot?.removeEventListener('change', onStudioChange);
      quotaRefreshBtn?.removeEventListener('click', refreshQuota);
      coldBtn?.removeEventListener('click', onColdBtnClick);
      headsUpHandoffBtn?.removeEventListener('click', onColdBtnClick);
    }

    function syncApiConfig(nextCfg) {
      if (destroyed || !nextCfg || typeof nextCfg !== 'object') return;
      apiCfg = nextCfg;
      apiModelDraft = nextCfg.model || apiModelDraft;
      apiCfgLoaded = true;
      if (tabActive && !apiStreaming && !busy) renderStudio();
    }

    return {
      sync,
      syncApiConfig,
      tickFreshness,
      activateHandoffTab,
      deactivateHandoffTab,
      open: activateHandoffTab,
      close: deactivateHandoffTab,
      isOpen: () => tabActive,
      reposition: () => {},
      destroy,
    };
  }

  globalThis.__ContextMonitorCockpitUi = { createCockpitUi, renderSafeMarkdown };
})();
