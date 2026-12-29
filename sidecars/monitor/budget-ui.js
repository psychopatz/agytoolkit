(() => {
  const TARGET_PRESETS = [150_000, 200_000, 250_000, 300_000, 400_000];
  const WARN_PRESETS = [0.7, 0.8, 0.9];
  const KEEP_ALIVE_MIN_PRESETS = [80_000, 120_000, 150_000, 200_000];
  const KEEP_ALIVE_INTERVAL_PRESETS = [
    { sec: 95, label: '95s' },
    { sec: 120, label: '2m' },
    { sec: 150, label: '2.5m' },
    { sec: 180, label: '3m' },
  ];
  const KEEP_ALIVE_MAX_PINGS_PRESETS = [1, 2, 3, 4, 5];
  const STALL_THRESHOLD_PRESETS = [
    { sec: 90, label: '90s' },
    { sec: 180, label: '3m' },
    { sec: 300, label: '5m' },
    { sec: 600, label: '10m' },
  ];
  const SWARM_BUDGET_PRESETS = [5, 15, 30, 50];
  const CHART_STYLE_PRESETS = [
    {
      key: 'frost_rail',
      label: 'Frost + Rail',
      desc: 'Category stack + translucent diagonal hatch over fresh tokens + 3px cache-health rail.',
    },
    {
      key: 'minimal_rail',
      label: 'Minimal Rail',
      desc: 'Solid category bars with zero hatch texture + 3px green/amber/coral baseline rail.',
    },
    {
      key: 'prefix_cut',
      label: 'Prefix Cut-Line',
      desc: 'Calmer cached prefix below a crisp horizon line, full-brightness fresh tokens above.',
    },
  ];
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

  function fmtK(tokens) {
    const n = Number(tokens) || 0;
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
    if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
    return String(Math.round(n));
  }

  function fmtSecShort(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    const r = s % 60;
    return r > 0 ? `${m}m ${r}s` : `${m}m`;
  }

  function createBudgetUi(env = {}) {
    const win = env.window ?? (typeof window !== 'undefined' ? window : undefined);
    const doc = env.document ?? win?.document ?? (typeof document !== 'undefined' ? document : undefined);
    if (!win || !doc) return null;

    const getFetch =
      typeof env.getFetch === 'function'
        ? env.getFetch
        : () => env.fetch ?? win.sidecar?.fetch?.bind(win.sidecar) ?? win.fetch?.bind(win);
    const getConvId =
      typeof env.getConvId === 'function' ? env.getConvId : () => win.sidecar?.conversationId || '';
    const onRequestSettingsTab =
      typeof env.onRequestSettingsTab === 'function' ? env.onRequestSettingsTab : null;
    const onTriggerPoll = typeof env.onTriggerPoll === 'function' ? env.onTriggerPoll : null;
    const onApiConfigChanged =
      typeof env.onApiConfigChanged === 'function' ? env.onApiConfigChanged : null;

    const pill = doc.getElementById('budget-pill');
    const pillText = doc.getElementById('budget-pill-text');
    const notifyBtn = doc.getElementById('notify-toggle-btn');
    const holdBtn = doc.getElementById('keepalive-hold-btn');
    const holdText = doc.getElementById('keepalive-hold-text');
    const studioRoot = doc.getElementById('settings-studio');

    const BELL_ON_SVG =
      '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
      '<path d="M8 2a4 4 0 0 0-4 4v2.6L2.7 10.6a.6.6 0 0 0 .5.9h9.6a.6.6 0 0 0 .5-.9L12 8.6V6a4 4 0 0 0-4-4Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/>' +
      '<path d="M6.4 12.8a1.7 1.7 0 0 0 3.2 0" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>' +
      '</svg>';
    const BELL_OFF_SVG =
      '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
      '<path d="M5.2 4.1A4 4 0 0 1 12 6v2.6l.6.9M4 6.7v1.9l-1.3 2a.6.6 0 0 0 .5.9h7.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>' +
      '<path d="M6.4 12.8a1.7 1.7 0 0 0 3.2 0" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>' +
      '<path d="M2.2 2.2 13.8 13.8" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>' +
      '</svg>';

    let destroyed = false;
    let tabActive = false;
    let settingsSection = 'context'; // 'context' | 'alerts' | 'api'
    let currentBudget = null;
    let currentKeepAlive = null;
    let busy = false;
    let statusNote = '';
    let statusTone = ''; // '' | 'ok' | 'err'

    let keepAlivePromptDraft = '';
    let keepAlivePromptDirty = false;

    let apiCfg = { configured: false, source: 'none', maskedKey: '', model: 'gemini-2.5-flash' };
    let apiCfgLoaded = false;
    let apiKeyDraft = '';
    let apiModelDraft = 'gemini-2.5-flash';
    let storageHealth = null;
    let storageLoading = false;
    let storageViewMode = 'trees'; // 'trees' | 'flat'
    let storageSort = 'largest'; // 'largest' | 'reclaimable' | 'oldest' | 'swarms'
    let storageSearch = '';
    let storageShowAll = false;
    let storageExpandedId = '';
    let storageConfirmAction = ''; // '' | 'clean-scratch' | 'clean-tasks' | 'clean-orphans'
    let storageHoveredCat = '';

    function fmtStorageBytes(bytes) {
      const n = Number(bytes) || 0;
      if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
      if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
      if (n >= 1024) return `${Math.round(n / 1024)} KB`;
      return `${Math.round(n)} B`;
    }

    function fmtShortDate(ms) {
      const n = Number(ms);
      if (!Number.isFinite(n) || n <= 0) return '—';
      try {
        const d = new Date(n);
        const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
        return `${months[d.getMonth()]} ${d.getDate()}`;
      } catch {
        return '—';
      }
    }

    function buildStorageCaptionHtml(health, hoveredKey = '') {
      const cats = Array.isArray(health?.categories) ? health.categories : [];
      if (hoveredKey) {
        const cat = cats.find((c) => c.key === hoveredKey);
        if (cat) {
          const recPart =
            cat.reclaimableBytes > 0
              ? ` · <span class="storage-cap-reclaim">${esc(fmtStorageBytes(cat.reclaimableBytes))} reclaimable</span>`
              : '';
          const filesPart = cat.files > 0 ? ` · ${cat.files.toLocaleString()} files` : '';
          return (
            `<span class="seg-dot storage-dot-${esc(cat.key)}"></span>` +
            `<strong>${esc(cat.label)}</strong> · ${esc(fmtStorageBytes(cat.bytes))} (${Number(cat.pct || 0).toFixed(1)}%)${filesPart}${recPart}`
          );
        }
      }
      return 'Hover any bar slice for category details · Usage stats stay permanently archived on chat delete.';
    }

    function buildStorageSectionHtml() {
      const h = storageHealth;
      const diskBadge =
        h?.disk && h.disk.availBytes > 0
          ? `<span class="settings-badge-pill mono">${esc(fmtStorageBytes(h.disk.availBytes))} SSD free (${Number(h.disk.usedPct || 0).toFixed(0)}%)</span>`
          : '';
      const totalBadge = h
        ? `<span class="settings-badge-pill${h.gzipActive ? ' is-ok' : ''} mono">${esc(fmtStorageBytes(h.totalBytes))}${h.gzipActive ? ' · gzip' : ''}</span>`
        : `<span class="settings-badge-pill">${storageLoading ? 'Scanning…' : 'Idle'}</span>`;

      if (!h) {
        return [
          '<section class="card settings-card">',
          '<div class="card-head settings-card-head">',
          '<span class="plain-label">Antigravity storage</span>',
          totalBadge,
          '</div>',
          `<div class="settings-row-desc">${storageLoading ? 'Scanning brain/, conversations/, events/, and sidecar_data…' : 'Click Refresh Scan to inspect per-conversation disk usage.'}</div>`,
          '<div class="settings-actions-row">',
          `<button type="button" class="update-btn update-btn-ghost" data-settings-action="storage-refresh"${busy || storageLoading ? ' disabled' : ''}>${storageLoading ? 'Scanning…' : 'Refresh Scan'}</button>`,
          '</div>',
          '</section>',
        ].join('');
      }

      const cats = Array.isArray(h.categories) ? h.categories : [];
      const barSegsHtml = cats
        .map((c) => {
          const isHov = storageHoveredCat && storageHoveredCat === c.key;
          const title = `${c.label}: ${fmtStorageBytes(c.bytes)} (${Number(c.pct || 0).toFixed(1)}%) — ${c.desc || ''}`;
          return `<button type="button" class="storage-seg storage-seg-${esc(c.key)}${isHov ? ' is-hovered' : ''}" data-storage-cat="${esc(c.key)}" style="flex-grow:${Math.max(1, Math.round(c.bytes / 1024))}" title="${esc(title)}" aria-label="${esc(title)}"></button>`;
        })
        .join('');

      const rec = h.reclaimable || {};
      const sum = h.summary || {};

      const renderConfirmBtn = ({ action, label, preview, disabled, tone = 'ghost' }) => {
        if (storageConfirmAction === action) {
          return (
            `<button type="button" class="update-btn update-btn-danger" data-settings-action="storage-confirm-${esc(action)}"${busy ? ' disabled' : ''}>Confirm ${esc(preview)}</button>` +
            `<button type="button" class="update-btn update-btn-ghost" data-settings-action="storage-cancel-confirm"${busy ? ' disabled' : ''}>Cancel</button>`
          );
        }
        return `<button type="button" class="update-btn update-btn-${tone}" data-settings-action="storage-arm-${esc(action)}"${busy || storageLoading || disabled ? ' disabled' : ''}>${esc(label)}${preview ? ` (${esc(preview)})` : ''}</button>`;
      };

      const overviewCard = [
        '<section class="card settings-card">',
        '<div class="card-head settings-card-head">',
        '<span class="plain-label">Antigravity storage</span>',
        `<div class="storage-head-pills">${diskBadge}${totalBadge}</div>`,
        '</div>',
        '<div class="storage-bar-track" aria-label="Storage breakdown by category">',
        `<div id="storage-bar-fill" class="storage-bar-fill"${storageHoveredCat ? ' data-has-hover="true"' : ''}>${barSegsHtml}</div>`,
        '</div>',
        `<div id="storage-seg-caption" class="storage-seg-caption">${buildStorageCaptionHtml(h, storageHoveredCat)}</div>`,
        '<div class="storage-grid">',
        `<div class="storage-row"><span class="storage-k">Conversations (${h.buckets?.conversations?.files ?? 0} DBs)</span><span class="storage-v">${esc(fmtStorageBytes(h.buckets?.conversations?.bytes))}</span></div>`,
        `<div class="storage-row"><span class="storage-k">Brain (${(h.buckets?.brain?.files ?? 0).toLocaleString()} files)</span><span class="storage-v">${esc(fmtStorageBytes(h.buckets?.brain?.bytes))}</span></div>`,
        `<div class="storage-row"><span class="storage-k">Swarm workers (${sum.subagentCount ?? 0})</span><span class="storage-v">${esc(fmtStorageBytes(sum.subagentBytes))}</span></div>`,
        `<div class="storage-row"><span class="storage-k">Events (${h.buckets?.events?.files ?? 0}) · Sidecar</span><span class="storage-v">${esc(fmtStorageBytes((h.buckets?.events?.bytes || 0) + (h.buckets?.sidecarData?.bytes || 0)))}</span></div>`,
        '</div>',
        '<div class="settings-actions-row">',
        renderConfirmBtn({
          action: 'clean-scratch',
          label: `Clear Scratch (${rec.scratchMinAgeDays ?? 3}d+)`,
          preview: rec.scratchBytes > 0 ? fmtStorageBytes(rec.scratchBytes) : '0 B',
          disabled: !(rec.scratchBytes > 0),
        }),
        renderConfirmBtn({
          action: 'clean-tasks',
          label: `Clear Task Logs (${rec.taskMinAgeDays ?? 7}d+)`,
          preview: rec.tasksBytes > 0 ? fmtStorageBytes(rec.tasksBytes) : '0 B',
          disabled: !(rec.tasksBytes > 0),
        }),
        `<button type="button" class="update-btn update-btn-ghost" data-settings-action="storage-prune-events"${busy || storageLoading ? ' disabled' : ''}>Prune Events (500)</button>`,
        rec.orphanCount > 0
          ? renderConfirmBtn({
              action: 'clean-orphans',
              label: `Clean Orphans (${rec.orphanCount})`,
              preview: fmtStorageBytes(rec.orphanBytes),
              disabled: false,
            })
          : '',
        `<button type="button" class="update-btn update-btn-ghost" data-settings-action="storage-refresh"${busy || storageLoading ? ' disabled' : ''}>${storageLoading ? 'Scanning…' : '↻ Refresh'}</button>`,
        '</div>',
        '<div class="storage-safety-note">Cleanups skip active &amp; running chats and never delete transcripts or SQLite conversation DBs.</div>',
        '</section>',
      ].join('');

      // Leaderboard filtering & sorting
      const sourceList = storageViewMode === 'flat' ? (Array.isArray(h.flat) ? h.flat : []) : (Array.isArray(h.trees) ? h.trees : []);
      const q = storageSearch.trim().toLowerCase();
      let filtered = sourceList.filter((item) => {
        if (storageSort === 'swarms') {
          if (storageViewMode === 'flat' ? !item.isChild : !(item.childCount > 0)) return false;
        } else if (storageSort === 'reclaimable') {
          if (!(item.reclaimableBytes > 0)) return false;
        }
        if (!q) return true;
        return (
          String(item.title || '').toLowerCase().includes(q) ||
          String(item.id || '').toLowerCase().includes(q) ||
          String(item.role || '').toLowerCase().includes(q)
        );
      });

      filtered = [...filtered].sort((a, b) => {
        if (storageSort === 'reclaimable') {
          return (b.reclaimableBytes || 0) - (a.reclaimableBytes || 0) || b.totalBytes - a.totalBytes;
        }
        if (storageSort === 'oldest') {
          return (a.lastModifiedMs || Infinity) - (b.lastModifiedMs || Infinity) || b.totalBytes - a.totalBytes;
        }
        if (storageSort === 'swarms') {
          return (b.childBytes || b.totalBytes) - (a.childBytes || a.totalBytes);
        }
        return b.totalBytes - a.totalBytes;
      });

      const maxBytes = filtered.length > 0 ? Math.max(...filtered.map((x) => x.totalBytes || 0), 1) : 1;
      const shown = storageShowAll ? filtered : filtered.slice(0, 20);

      const rowsHtml = shown.length === 0
        ? '<div class="storage-empty muted small">No conversations match this filter.</div>'
        : shown
            .map((it) => {
              const expanded = storageExpandedId === it.id;
              const pctW = Math.max(2, Math.min(100, (it.totalBytes / maxBytes) * 100));
              const tags = [];
              if (it.isActive) tags.push('<span class="storage-tag is-active">Active</span>');
              if (it.isRunning) tags.push('<span class="storage-tag is-ok">Running</span>');
              if (it.isOrphan) tags.push('<span class="storage-tag is-warn">Orphan</span>');
              if (storageViewMode === 'trees' && it.childCount > 0) {
                tags.push(`<span class="storage-tag">${it.childCount} worker${it.childCount === 1 ? '' : 's'}</span>`);
              } else if (storageViewMode === 'flat' && it.isChild) {
                tags.push('<span class="storage-tag">Worker</span>');
              }

              const subLine =
                storageViewMode === 'trees' && it.childCount > 0
                  ? `${fmtStorageBytes(it.ownBytes)} main + ${fmtStorageBytes(it.childBytes)} workers · ${fmtShortDate(it.lastModifiedMs)}`
                  : `DB ${fmtStorageBytes(it.dbBytes)} · Brain ${fmtStorageBytes(it.brainBytes)} · ${fmtShortDate(it.lastModifiedMs)}`;

              let detailHtml = '';
              if (expanded) {
                const detailChips = [
                  `DB ${fmtStorageBytes(it.dbBytes)}`,
                  `Logs/Steps ${fmtStorageBytes(it.systemBytes)}`,
                  it.scratchBytes > 0 ? `Scratch ${fmtStorageBytes(it.scratchBytes)}` : '',
                  it.tasksBytes > 0 ? `Tasks ${fmtStorageBytes(it.tasksBytes)}` : '',
                  it.mediaBytes > 0 ? `Media ${fmtStorageBytes(it.mediaBytes)}` : '',
                  it.reclaimableBytes > 0 ? `Reclaimable ${fmtStorageBytes(it.reclaimableBytes)}` : '',
                ]
                  .filter(Boolean)
                  .map((txt) => `<span class="storage-detail-chip">${esc(txt)}</span>`)
                  .join('');

                const kidsHtml =
                  Array.isArray(it.topChildren) && it.topChildren.length > 0
                    ? [
                        '<div class="storage-children-list">',
                        '<div class="storage-children-head">Heaviest workers in this session:</div>',
                        ...it.topChildren.map(
                          (ch) =>
                            `<div class="storage-child-row"><span class="storage-child-name">${esc(ch.role ? `[${ch.role}]` : ch.title)} <span class="muted mono">${esc(ch.id.slice(0, 8))}</span></span><span class="mono">${esc(fmtStorageBytes(ch.totalBytes))}</span></div>`
                        ),
                        '</div>',
                      ].join('')
                    : '';

                detailHtml = [
                  '<div class="storage-item-detail">',
                  `<div class="storage-detail-chips">${detailChips}</div>`,
                  kidsHtml,
                  '<div class="storage-item-actions">',
                  `<button type="button" class="update-btn update-btn-ghost" data-storage-copy-id="${esc(it.id)}">Copy ID (${esc(it.id.slice(0, 8))})</button>`,
                  `<button type="button" class="update-btn update-btn-ghost" data-storage-open-id="${esc(it.id)}">Open Folder</button>`,
                  '</div>',
                  '</div>',
                ].join('');
              }

              return [
                `<div class="storage-item${expanded ? ' is-expanded' : ''}">`,
                `<button type="button" class="storage-item-head" data-storage-expand="${esc(it.id)}" aria-expanded="${expanded ? 'true' : 'false'}">`,
                '<div class="storage-item-top">',
                `<span class="storage-item-title-wrap"><span class="storage-item-caret" aria-hidden="true">${expanded ? '▾' : '▸'}</span><span class="storage-item-title">${esc(it.title)}</span></span>`,
                `<span class="storage-item-size mono">${esc(fmtStorageBytes(it.totalBytes))}</span>`,
                '</div>',
                `<div class="storage-item-sub"><span>${esc(subLine)}</span><span class="storage-item-tags">${tags.join('')}</span></div>`,
                `<div class="storage-item-bar" aria-hidden="true"><div class="storage-item-bar-fill" style="width:${pctW.toFixed(1)}%"></div></div>`,
                '</button>',
                detailHtml,
                '</div>',
              ].join('');
            })
            .join('');

      const sortChips = [
        ['largest', 'Largest'],
        ['reclaimable', 'Reclaimable'],
        ['oldest', 'Oldest'],
        ['swarms', 'Swarms'],
      ]
        .map(
          ([k, lbl]) =>
            `<button type="button" class="budget-chip${storageSort === k ? ' is-active' : ''}" data-storage-sort="${k}">${lbl}</button>`
        )
        .join('');

      const leaderboardCard = [
        '<section class="card settings-card">',
        '<div class="card-head settings-card-head">',
        `<span class="plain-label">By conversation (${filtered.length})</span>`,
        '<div class="segmented" role="group" aria-label="Storage grouping">',
        `<button type="button" class="seg-btn${storageViewMode === 'trees' ? ' active' : ''}" data-storage-mode="trees">Trees</button>`,
        `<button type="button" class="seg-btn${storageViewMode === 'flat' ? ' active' : ''}" data-storage-mode="flat">Flat</button>`,
        '</div>',
        '</div>',
        '<div class="storage-controls">',
        `<div class="budget-chip-row">${sortChips}</div>`,
        `<input id="storage-search-input" class="handoff-input storage-search" type="search" placeholder="Filter by title, role, or ID…" value="${esc(storageSearch)}">`,
        '</div>',
        `<div class="storage-list">${rowsHtml}</div>`,
        filtered.length > 20
          ? `<button type="button" class="steps-toggle-btn steps-more-btn" data-settings-action="storage-toggle-all">${storageShowAll ? 'Show top 20' : `Show all (${filtered.length})`}</button>`
          : '',
        '</section>',
      ].join('');

      return `${overviewCard}${leaderboardCard}`;
    }

    function isNotifyActive(cfg) {
      return Boolean(cfg && cfg.enabled && (cfg.desktopToast || cfg.soundEffects));
    }

    function syncNotifyButton() {
      if (!notifyBtn) return;
      const cfg = currentBudget?.config;
      if (!cfg) {
        notifyBtn.classList.add('hidden');
        return;
      }
      const on = isNotifyActive(cfg);
      notifyBtn.classList.remove('hidden');
      notifyBtn.classList.toggle('is-muted', !on);
      notifyBtn.disabled = busy;
      notifyBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
      notifyBtn.setAttribute(
        'aria-label',
        on ? 'Mute desktop notifications' : 'Enable desktop notifications'
      );
      notifyBtn.title = on
        ? 'Desktop notifications & sound: ON (click to mute)'
        : 'Desktop notifications & sound: MUTED (click to enable)';
      const icon = on ? BELL_ON_SVG : BELL_OFF_SVG;
      if (notifyBtn.innerHTML !== icon) notifyBtn.innerHTML = icon;
    }

    function syncHoldButton() {
      if (!holdBtn || !holdText) return;
      const cfg = currentBudget?.config;
      const hasConv = Boolean(currentKeepAlive?.conversationId || getConvId());
      if (!cfg || !cfg.enabled || !hasConv) {
        holdBtn.classList.add('hidden');
        return;
      }
      holdBtn.classList.remove('hidden');
      const holding = Boolean(currentKeepAlive?.holdActive);
      const sent = Number(currentKeepAlive?.pingsSent) || 0;
      const max = Number(currentKeepAlive?.maxPings) || cfg.cacheKeepAliveMaxPings || 4;
      const label = holding
        ? typeof currentKeepAlive?.nextPingInSec === 'number' && currentKeepAlive.state === 'armed'
          ? `Hold ${sent}/${max} · ${fmtSecShort(currentKeepAlive.nextPingInSec)}`
          : `Hold ${sent}/${max}`
        : 'Hold';
      if (holdText.textContent !== label) holdText.textContent = label;
      holdBtn.classList.toggle('is-holding', holding);
      holdBtn.disabled = busy;
      holdBtn.setAttribute('aria-pressed', holding ? 'true' : 'false');
      holdBtn.title = holding
        ? `Holding prompt cache warm (${sent}/${max} pings, every ${fmtSecShort(cfg.cacheKeepAliveIntervalSec)}). Auto-stops on your next reply — click to stop now.`
        : `Click before a test run to keep cache warm with minimal "${cfg.cacheKeepAlivePrompt || '[ka] .'}" pings every ${fmtSecShort(cfg.cacheKeepAliveIntervalSec)} (max ${max}, auto-stops when you reply).`;
    }

    function syncPill() {
      syncNotifyButton();
      syncHoldButton();
      if (!pill || !pillText) return;
      const cfg = currentBudget?.config;
      if (!cfg) {
        pill.classList.add('hidden');
        return;
      }
      pill.classList.remove('hidden');
      const level = currentBudget?.level || 'ok';
      const tags = [];
      if (cfg.enabled) {
        tags.push(`${fmtK(cfg.capTokens)} warn`);
        if (cfg.cacheKeepAlive) tags.push('Wake-Up');
        else if (cfg.staleContextGuard) tags.push('Guard');
      } else {
        tags.push('Alerts off');
      }
      const label = tags.join(' · ');
      if (pillText.textContent !== label) pillText.textContent = label;
      pill.classList.toggle('is-warn', Boolean(cfg.enabled && level === 'warn'));
      pill.classList.toggle('is-cap', Boolean(cfg.enabled && level === 'cap'));
      pill.classList.toggle('is-off', !cfg.enabled);
      pill.title = cfg.enabled
        ? `Open Settings · Target: ${fmtK(cfg.capTokens)} · Wake-Up: ${cfg.cacheKeepAlive ? 'ON' : 'OFF'} · Popup Guard: ${cfg.staleContextGuard ? 'ON' : 'OFF'}`
        : 'Open Settings (alerts & guards are currently off)';
    }

    function resolveKeepAlivePill(cfg, ka) {
      const holding = Boolean(ka?.holdActive);
      if (!cfg.enabled || (!cfg.cacheKeepAlive && !holding)) {
        return { text: 'Off', cls: 'is-off', detail: 'Leave off for normal work and use the header Hold button before test runs, or enable passive auto wake-up.' };
      }
      const st = ka?.state || 'waiting_threshold';
      const sent = Number(ka?.pingsSent) || 0;
      const max = Number(ka?.maxPings) || cfg.cacheKeepAliveMaxPings || 4;
      if (st === 'armed') {
        const nextTxt =
          typeof ka?.nextPingInSec === 'number'
            ? ka.nextPingInSec === 0
              ? 'ping due'
              : `next in ${fmtSecShort(ka.nextPingInSec)}`
            : 'watching';
        return {
          text: `${holding ? 'Holding' : 'Armed'} · ${sent}/${max}`,
          cls: 'is-armed',
          detail: `${holding ? 'Test-run Hold active' : 'Active chat is warm'} (${nextTxt}). Auto-stops on your next reply or at ${max} pings.`,
        };
      }
      if (st === 'pinging') {
        return { text: `Pinging · ${sent}/${max}`, cls: 'is-armed', detail: 'Sending minimal cache wake-up ping…' };
      }
      if (st === 'model_skipped') {
        return { text: 'Skipped (long TTL)', cls: 'is-off', detail: ka?.reason || 'Helium-only enabled; Neon stays warm 10m+ on its own.' };
      }
      if (st === 'busy') {
        return { text: `Paused · ${sent}/${max}`, cls: 'is-off', detail: ka?.reason || 'Paused while chat is generating.' };
      }
      if (st === 'cap_reached') {
        return { text: `Cap ${sent}/${max}`, cls: 'is-warn', detail: ka?.reason || 'Ping cap reached — resets automatically on your next prompt.' };
      }
      if (st === 'cache_missed') {
        return { text: 'Disarmed', cls: 'is-warn', detail: ka?.reason || 'Auto-disarmed after cache miss — resets on your next prompt.' };
      }
      if (st === 'error_disarmed') {
        return { text: 'Paused (error)', cls: 'is-warn', detail: ka?.reason || 'Auto-disarmed after a ping error — resets on your next prompt.' };
      }
      if (st === 'already_cold') {
        return { text: 'Skipped (cold)', cls: 'is-off', detail: ka?.reason || 'Already idle past warm window.' };
      }
      if (st === 'unavailable') {
        return { text: 'Unavailable', cls: 'is-warn', detail: ka?.reason || 'Antigravity Language Server RPC unavailable.' };
      }
      return {
        text: `Waiting ≥${fmtK(cfg.cacheKeepAliveMinTokens)}`,
        cls: 'is-off',
        detail: ka?.reason || `Arms automatically once chat reaches ${fmtK(cfg.cacheKeepAliveMinTokens)} tokens.`,
      };
    }

    function renderSwitchRow({ key, title, tag = '', desc = '', checked = false }) {
      const tagHtml = tag ? `<span class="settings-row-tag">${esc(tag)}</span>` : '';
      return [
        '<label class="settings-row is-toggle">',
        '<div class="settings-row-copy">',
        `<span class="settings-row-title">${esc(title)}${tagHtml}</span>`,
        desc ? `<span class="settings-row-desc">${esc(desc)}</span>` : '',
        '</div>',
        '<span class="cm-switch">',
        `<input type="checkbox" role="switch" data-budget-toggle="${esc(key)}"${checked ? ' checked' : ''}${busy ? ' disabled' : ''}>`,
        '<span class="cm-switch-track" aria-hidden="true"></span>',
        '</span>',
        '</label>',
      ].join('');
    }

    function renderSettings() {
      if (!studioRoot || !tabActive) return;
      const cfg = currentBudget?.config;
      if (!cfg) {
        studioRoot.innerHTML =
          '<section class="empty-card"><div class="empty-icon">⚙</div><h2>Loading settings…</h2><p>Connecting to AgyToolkit sidecar.</p></section>';
        return;
      }

      if (!keepAlivePromptDirty) {
        keepAlivePromptDraft = cfg.cacheKeepAlivePrompt || '';
      }

      const targetButtons = TARGET_PRESETS.map((val) => {
        const active = cfg.capTokens === val ? ' is-active' : '';
        return `<button type="button" class="budget-chip${active}" data-budget-cap="${val}"${busy ? ' disabled' : ''}>${esc(fmtK(val))}</button>`;
      }).join('');

      const warnButtons = WARN_PRESETS.map((ratio) => {
        const pct = Math.round(ratio * 100);
        const active = Math.round(cfg.warnRatio * 100) === pct ? ' is-active' : '';
        return `<button type="button" class="budget-chip${active}" data-budget-warn="${ratio}"${busy ? ' disabled' : ''}>${pct}%</button>`;
      }).join('');

      const kaMinButtons = KEEP_ALIVE_MIN_PRESETS.map((val) => {
        const active = cfg.cacheKeepAliveMinTokens === val ? ' is-active' : '';
        return `<button type="button" class="budget-chip${active}" data-ka-min="${val}"${busy ? ' disabled' : ''}>${esc(fmtK(val))}</button>`;
      }).join('');

      const kaIntButtons = KEEP_ALIVE_INTERVAL_PRESETS.map(({ sec, label }) => {
        const active = cfg.cacheKeepAliveIntervalSec === sec ? ' is-active' : '';
        return `<button type="button" class="budget-chip${active}" data-ka-interval="${sec}"${busy ? ' disabled' : ''}>${esc(label)}</button>`;
      }).join('');

      const kaMaxButtons = KEEP_ALIVE_MAX_PINGS_PRESETS.map((val) => {
        const active = cfg.cacheKeepAliveMaxPings === val ? ' is-active' : '';
        return `<button type="button" class="budget-chip${active}" data-ka-max="${val}"${busy ? ' disabled' : ''}>${val}×</button>`;
      }).join('');

      const stallButtons = STALL_THRESHOLD_PRESETS.map(({ sec, label }) => {
        const active = (cfg.stallThresholdSec ?? 180) === sec ? ' is-active' : '';
        return `<button type="button" class="budget-chip${active}" data-stall-sec="${sec}"${busy ? ' disabled' : ''}>${esc(label)}</button>`;
      }).join('');

      const swarmBudgetButtons = SWARM_BUDGET_PRESETS.map((usd) => {
        const active = (cfg.swarmBudgetUsd ?? 15) === usd ? ' is-active' : '';
        return `<button type="button" class="budget-chip${active}" data-swarm-budget="${usd}"${busy ? ' disabled' : ''}>\$${usd}</button>`;
      }).join('');

      const activeChartStyle = CHART_STYLE_PRESETS.some((p) => p.key === cfg.chartCacheStyle)
        ? cfg.chartCacheStyle
        : 'frost_rail';
      const activeChartStyleMeta =
        CHART_STYLE_PRESETS.find((p) => p.key === activeChartStyle) || CHART_STYLE_PRESETS[0];
      const chartStyleButtons = CHART_STYLE_PRESETS.map(({ key, label }) => {
        const active = activeChartStyle === key ? ' is-active' : '';
        return `<button type="button" class="budget-chip${active}" data-chart-style="${esc(key)}"${busy ? ' disabled' : ''}>${esc(label)}</button>`;
      }).join('');

      const kaBadge = resolveKeepAlivePill(cfg, currentKeepAlive);
      const kaCanReset = Boolean(
        currentKeepAlive &&
          ((currentKeepAlive.pingsSent || 0) > 0 ||
            currentKeepAlive.state === 'cap_reached' ||
            currentKeepAlive.state === 'cache_missed' ||
            currentKeepAlive.state === 'error_disarmed')
      );
      const hasConv = Boolean(currentKeepAlive?.conversationId || getConvId());
      const alertsMuted = !cfg.desktopToast && !cfg.soundEffects;

      const apiModels = [...API_MODELS];
      if (apiModelDraft && !apiModels.includes(apiModelDraft)) {
        apiModels.unshift(apiModelDraft);
      }
      const apiModelOptions = apiModels
        .map((m) => `<option value="${esc(m)}"${m === apiModelDraft ? ' selected' : ''}>${esc(m)}</option>`)
        .join('');

      const statusHtml = statusNote
        ? `<span class="settings-status-pill${statusTone ? ` is-${statusTone}` : ''}">${esc(statusNote)}</span>`
        : '';

      const subtabBar = [
        '<div class="settings-subtabs" role="tablist" aria-label="Settings sections">',
        `<button type="button" class="settings-subtab-btn${settingsSection === 'context' ? ' is-active' : ''}" role="tab" aria-selected="${settingsSection === 'context' ? 'true' : 'false'}" data-settings-tab="context">Context &amp; Cache</button>`,
        `<button type="button" class="settings-subtab-btn${settingsSection === 'alerts' ? ' is-active' : ''}" role="tab" aria-selected="${settingsSection === 'alerts' ? 'true' : 'false'}" data-settings-tab="alerts">Alerts</button>`,
        `<button type="button" class="settings-subtab-btn${settingsSection === 'api' ? ' is-active' : ''}" role="tab" aria-selected="${settingsSection === 'api' ? 'true' : 'false'}" data-settings-tab="api">Handoff API</button>`,
        `<button type="button" class="settings-subtab-btn${settingsSection === 'storage' ? ' is-active' : ''}" role="tab" aria-selected="${settingsSection === 'storage' ? 'true' : 'false'}" data-settings-tab="storage">Storage</button>`,
        '</div>',
      ].join('');

      const contextSectionHtml = [
        // Card 1: Context Target & Warning Thresholds
        '<section class="card settings-card">',
        '<div class="card-head settings-card-head">',
        '<span class="plain-label">Context target</span>',
        `<span class="settings-badge-pill mono">${esc(fmtK(cfg.capTokens))} · warn ${esc(fmtK(cfg.warnTokens))}</span>`,
        '</div>',
        '<div class="settings-group">',
        renderSwitchRow({
          key: 'enabled',
          title: 'Context warnings & hooks',
          desc: 'Master toggle for context warnings, heartbeat hooks, and optional stale popup guard.',
          checked: Boolean(cfg.enabled),
        }),
        '<div class="settings-control-row">',
        '<div class="settings-row-copy">',
        '<span class="settings-row-title">Target cap</span>',
        '<span class="settings-row-desc">Notify when chat approaches or passes this size</span>',
        '</div>',
        `<div class="budget-chip-row">${targetButtons}</div>`,
        '</div>',
        '<div class="settings-control-row">',
        '<div class="settings-row-copy">',
        '<span class="settings-row-title">Early warning</span>',
        `<span class="settings-row-desc">Fires at ${esc(fmtK(cfg.warnTokens))} (${Math.round(cfg.warnRatio * 100)}% of target)</span>`,
        '</div>',
        `<div class="budget-chip-row">${warnButtons}</div>`,
        '</div>',
        '<div class="settings-control-row">',
        '<div class="settings-row-copy">',
        '<span class="settings-row-title">Growth chart cache style</span>',
        `<span class="settings-row-desc">${esc(activeChartStyleMeta.desc)}</span>`,
        '</div>',
        `<div class="budget-chip-row">${chartStyleButtons}</div>`,
        '</div>',
        '</div>',
        '</section>',

        // Card 2: Cache Protection (Keep-Alive, Test-Run Hold, Command Heartbeat & Stale Guard)
        '<section class="card settings-card">',
        '<div class="card-head settings-card-head">',
        '<span class="plain-label">Cache protection</span>',
        `<span class="keepalive-pill ${kaBadge.cls}">${esc(kaBadge.text)}</span>`,
        '</div>',
        '<div class="settings-group">',
        renderSwitchRow({
          key: 'cacheKeepAlive',
          title: 'Auto cache wake-up ping',
          tag: 'Experimental',
          desc: kaBadge.detail,
          checked: Boolean(cfg.cacheKeepAlive),
        }),
        '<div class="settings-subpanel">',
        renderSwitchRow({
          key: 'cacheKeepAliveHeliumOnly',
          title: 'Helium-only auto wake-up',
          tag: 'Recommended',
          desc: 'Skip Neon & long-TTL models during passive auto wake-up (header Hold still works on any model).',
          checked: cfg.cacheKeepAliveHeliumOnly !== false,
        }),
        '<div class="settings-preset-grid">',
        '<div class="budget-section">',
        `<div class="budget-row-label"><span>Arm at context</span><span class="mono">&ge; ${esc(fmtK(cfg.cacheKeepAliveMinTokens))}</span></div>`,
        `<div class="budget-chip-row">${kaMinButtons}</div>`,
        '</div>',
        '<div class="budget-section">',
        `<div class="budget-row-label"><span>Idle interval</span><span class="mono">${esc(fmtSecShort(cfg.cacheKeepAliveIntervalSec))}</span></div>`,
        `<div class="budget-chip-row">${kaIntButtons}</div>`,
        '</div>',
        '<div class="budget-section">',
        `<div class="budget-row-label"><span>Max pings</span><span class="mono">${cfg.cacheKeepAliveMaxPings} max</span></div>`,
        `<div class="budget-chip-row">${kaMaxButtons}</div>`,
        '</div>',
        '</div>',
        '<div class="budget-section">',
        '<label class="budget-row-label" for="settings-ka-prompt"><span>Wake-up prompt</span><span class="muted">Zero-tool 1-char reply</span></label>',
        '<div class="settings-inline-row">',
        `<input id="settings-ka-prompt" class="handoff-input" type="text" value="${esc(keepAlivePromptDraft)}"${busy ? ' disabled' : ''}>`,
        `<button type="button" class="update-btn update-btn-ghost" data-settings-action="save-ka-prompt"${busy ? ' disabled' : ''}>Save</button>`,
        '</div>',
        '</div>',
        '<div class="handoff-btn-row" style="margin-top:0">',
        `<button type="button" class="update-btn update-btn-ghost" data-settings-action="ka-toggle-hold"${busy || !hasConv ? ' disabled' : ''}>${currentKeepAlive?.holdActive ? 'Stop Hold' : 'Start Test-Run Hold'}</button>`,
        `<button type="button" class="update-btn update-btn-ghost" data-settings-action="ka-ping-now"${busy || !hasConv ? ' disabled' : ''}>Ping Now</button>`,
        kaCanReset
          ? `<button type="button" class="update-btn update-btn-ghost" data-settings-action="ka-reset"${busy ? ' disabled' : ''}>Reset Cap</button>`
          : '',
        '</div>',
        '</div>',
        renderSwitchRow({
          key: 'commandHeartbeat',
          title: 'Long-command heartbeat hook',
          tag:
            cfg.commandHeartbeatHeliumOnly !== false
              ? `${cfg.commandHeartbeatHeliumSec ?? 100}s · Helium only`
              : `${cfg.commandHeartbeatHeliumSec ?? 100}s Helium · ${cfg.commandHeartbeatDefaultSec ?? 180}s other`,
          desc: `Caps NotificationTimeoutSeconds on run_command and chains up to ${cfg.commandHeartbeatMaxChains ?? 4} schedule() wake-ups when context ≥${fmtK(cfg.commandHeartbeatMinTokens ?? 80_000)} (skips daemons).`,
          checked: cfg.commandHeartbeat !== false,
        }),
        cfg.commandHeartbeat !== false
          ? [
              '<div class="settings-subpanel">',
              renderSwitchRow({
                key: 'commandHeartbeatHeliumOnly',
                title: 'Helium-only command heartbeat',
                tag: 'Recommended',
                desc: 'Avoids hook argument notices on Neon (which stays warm 10m+ on its own).',
                checked: cfg.commandHeartbeatHeliumOnly !== false,
              }),
              '</div>',
            ].join('')
          : '',
        renderSwitchRow({
          key: 'staleContextGuard',
          title: 'Stale cold-cache confirmation popup',
          tag: `≥${fmtK(cfg.staleMinTokens)}`,
          desc: 'Ask before sending to an already-idle chat so you can copy a 0-token handoff instead.',
          checked: Boolean(cfg.staleContextGuard),
        }),
        '</div>',
        '</section>',

        // Card 3: Runtime Guards (Toggleable: Stall Watchdog, Loop Detector, Swarm Guard, Quota Runway, Compaction Rescue)
        '<section class="card settings-card">',
        '<div class="card-head settings-card-head">',
        '<span class="plain-label">Runtime guards</span>',
        '<span class="settings-badge-pill">Toggleable</span>',
        '</div>',
        '<div class="settings-group">',
        renderSwitchRow({
          key: 'stallWatchdog',
          title: 'Stall & zombie-worker watchdog',
          tag: fmtSecShort(cfg.stallThresholdSec ?? 180),
          desc: 'Alerts when a running chat or worker goes silent past the threshold and offers 1-click Cancel.',
          checked: cfg.stallWatchdog !== false,
        }),
        cfg.stallWatchdog !== false
          ? [
              '<div class="settings-subpanel">',
              '<div class="budget-section">',
              `<div class="budget-row-label"><span>Silent timeout</span><span class="mono">${esc(fmtSecShort(cfg.stallThresholdSec ?? 180))}</span></div>`,
              `<div class="budget-chip-row">${stallButtons}</div>`,
              '</div>',
              '</div>',
            ].join('')
          : '',
        renderSwitchRow({
          key: 'loopDetector',
          title: 'Agent loop & thrash detector',
          desc: 'Flags consecutive tool errors (3×), repeated non-edit tool loops (4×), or rapid 3-turn bloat (+50k).',
          checked: cfg.loopDetector !== false,
        }),
        renderSwitchRow({
          key: 'swarmGuard',
          title: 'Swarm spend & flagship guard',
          tag: `$${cfg.swarmBudgetUsd ?? 15}`,
          desc: 'Warns when swarm workers exceed your budget cap or launch expensive flagship models.',
          checked: cfg.swarmGuard !== false,
        }),
        cfg.swarmGuard !== false
          ? [
              '<div class="settings-subpanel">',
              renderSwitchRow({
                key: 'swarmFlagshipAlert',
                title: 'Flagship worker spawn warning',
                desc: 'Alert when a child worker uses Neon High/X-High, Opus, Pro, or GPT-5 instead of Helium/Flash.',
                checked: cfg.swarmFlagshipAlert !== false,
              }),
              '<div class="budget-section">',
              `<div class="budget-row-label"><span>Swarm spend cap</span><span class="mono">$${cfg.swarmBudgetUsd ?? 15}</span></div>`,
              `<div class="budget-chip-row">${swarmBudgetButtons}</div>`,
              '</div>',
              '</div>',
            ].join('')
          : '',
        renderSwitchRow({
          key: 'quotaRunway',
          title: '5-hour quota runway estimate',
          desc: 'Shows rolling burn velocity and whether your pace will hit 0% before the 5h window resets.',
          checked: cfg.quotaRunway !== false,
        }),
        renderSwitchRow({
          key: 'compactionRescue',
          title: 'Post-compaction Git anchor rescue',
          desc: 'Shows Copy / Inject Git Anchor buttons right after compaction so the agent avoids re-reading unchanged files.',
          checked: cfg.compactionRescue !== false,
        }),
        '</div>',
        '</section>',

        // Card 4: Version & Manual Update Check
        '<section class="card settings-card">',
        '<div class="card-head settings-card-head">',
        '<span class="plain-label">Updates</span>',
        '<span class="settings-badge-pill mono">psychopatz/agytoolkit</span>',
        '</div>',
        '<div class="settings-row-desc">Checks GitHub Releases automatically every 12h (git pull on clean clones, SHA-256 verified ZIP otherwise).</div>',
        '<div class="settings-actions-row">',
        `<button type="button" class="update-btn update-btn-ghost" data-settings-action="check-updates"${busy ? ' disabled' : ''}>Check for Updates</button>`,
        '</div>',
        '</section>',
      ].join('');

      const alertsSectionHtml = [
        '<section class="card settings-card">',
        '<div class="card-head settings-card-head">',
        '<span class="plain-label">Notifications &amp; SFX</span>',
        `<span class="settings-badge-pill${alertsMuted ? ' is-warn' : ' is-ok'}">${
          alertsMuted
            ? 'All muted'
            : cfg.desktopToast && cfg.soundEffects
              ? 'Toasts & audio ON'
              : cfg.soundEffects
                ? 'Audio only'
                : 'Toasts only'
        }</span>`,
        '</div>',
        '<div class="settings-group">',
        renderSwitchRow({
          key: 'desktopToast',
          title: 'Native desktop toasts',
          desc: 'Show OS notifications even when the AgyToolkit side pane is hidden.',
          checked: Boolean(cfg.desktopToast),
        }),
        renderSwitchRow({
          key: 'soundEffects',
          title: 'Sound effects',
          desc: 'Master switch for alert chimes and cache-miss SFX.',
          checked: Boolean(cfg.soundEffects),
        }),
        '</div>',
        alertsMuted
          ? '<div class="settings-muted-banner">Both toasts and sound are muted — enable either switch above to receive the triggers below.</div>'
          : '',
        `<div class="settings-group${alertsMuted ? ' is-dimmed' : ''}">`,
        renderSwitchRow({
          key: 'cacheMissAlerts',
          title: 'Cache-miss SFX & alert',
          tag: `<${cfg.cacheMissMaxHitPct ?? 30}% · ≥${fmtK(cfg.cacheMissMinTokens ?? 20_000)}`,
          desc: 'Play descending chime whenever a reply misses cache and reruns cold.',
          checked: cfg.cacheMissAlerts !== false,
        }),
        renderSwitchRow({
          key: 'quotaAlerts',
          title: 'Low-quota alerts',
          tag: `${cfg.quotaWarnRemainingPct}% / ${cfg.quotaCriticalRemainingPct}%`,
          desc: 'Warn once per reset window when 5-hour or weekly quota runs low.',
          checked: Boolean(cfg.quotaAlerts),
        }),
        renderSwitchRow({
          key: 'turnStatusAlerts',
          title: 'Chat generating & complete toasts',
          desc: 'Silent toast on turn start and chime when the model finishes.',
          checked: cfg.turnStatusAlerts !== false,
        }),
        '</div>',
        '<div class="settings-actions-row">',
        `<button type="button" class="update-btn update-btn-ghost" data-settings-action="test-alert"${busy ? ' disabled' : ''}>Test toast &amp; sound</button>`,
        `<button type="button" class="update-btn update-btn-ghost" data-settings-action="test-cache-miss"${busy ? ' disabled' : ''}>Preview cache-miss SFX</button>`,
        '</div>',
        '</section>',
      ].join('');

      const apiSectionHtml = [
        '<section class="card settings-card">',
        '<div class="card-head settings-card-head">',
        '<span class="plain-label">Handoff Gemini API</span>',
        `<span class="settings-badge-pill${apiCfg.configured ? ' is-ok' : ''}">${
          apiCfg.configured
            ? esc(apiCfg.source === 'env' ? 'Env key active' : `Saved · ${apiCfg.maskedKey}`)
            : 'Local only (0 tok)'
        }</span>`,
        '</div>',
        '<div class="settings-row-desc">Optional BYOK polish for Handoff Studio (0 Antigravity quota). Sends only a stripped summary spine, never full logs.</div>',
        '<div class="settings-api-grid">',
        `<input id="settings-api-key-input" class="handoff-input" type="password" autocomplete="off" placeholder="AIza… (stored locally, chmod 600)" value="${esc(apiKeyDraft)}"${busy ? ' disabled' : ''}>`,
        `<select id="settings-api-model-select" class="handoff-select"${busy ? ' disabled' : ''}>${apiModelOptions}</select>`,
        '</div>',
        '<div class="settings-actions-row">',
        `<button type="button" class="update-btn update-btn-primary" data-settings-action="api-save"${busy ? ' disabled' : ''}>Save API Config</button>`,
        apiCfg.source === 'file'
          ? `<button type="button" class="update-btn update-btn-ghost" data-settings-action="api-clear"${busy ? ' disabled' : ''}>Clear Key</button>`
          : '',
        '</div>',
        '</section>',
      ].join('');

      const activeSectionHtml =
        settingsSection === 'alerts'
          ? alertsSectionHtml
          : settingsSection === 'api'
            ? apiSectionHtml
            : settingsSection === 'storage'
              ? buildStorageSectionHtml()
              : contextSectionHtml;

      studioRoot.innerHTML = [
        '<header class="settings-header">',
        '<div class="handoff-studio-title-wrap">',
        '<h2 class="handoff-studio-title">Settings</h2>',
        '<span class="handoff-studio-sub">Context, cache protection, alerts, Handoff API &amp; storage</span>',
        '</div>',
        statusHtml,
        '</header>',
        subtabBar,
        activeSectionHtml,
      ].join('');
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
          onApiConfigChanged?.(apiCfg);
          if (tabActive) renderSettings();
        }
      } catch {
        // Optional feature.
      }
    }

    async function ensureBudgetLoaded() {
      if (currentBudget?.config) return;
      const f = getFetch();
      if (!f) return;
      try {
        const res = await f('/api/budget', { method: 'GET' });
        const data = await res?.json?.();
        if (data?.config) {
          currentBudget = { ...(currentBudget || {}), config: data.config };
          syncPill();
          if (tabActive) renderSettings();
        }
      } catch {
        // Ignore.
      }
    }

    async function ensureStorageHealthLoaded(force = false) {
      if (storageLoading || (!force && storageHealth)) return;
      const f = getFetch();
      if (!f) return;
      storageLoading = true;
      if (tabActive && settingsSection === 'storage') renderSettings();
      try {
        const convId = getConvId();
        const qs = [];
        if (force) qs.push('force=1');
        if (convId) qs.push(`conversationId=${encodeURIComponent(convId)}`);
        const url = `/api/storage-health${qs.length ? `?${qs.join('&')}` : ''}`;
        const res = await f(url, { method: 'GET' });
        const data = await res?.json?.();
        if (data?.ok) {
          storageHealth = data;
        }
      } catch {
        // Optional feature.
      } finally {
        storageLoading = false;
        if (tabActive && settingsSection === 'storage') renderSettings();
      }
    }

    async function runStorageCleanup(kind) {
      const f = getFetch();
      if (!f || busy || storageLoading) return;
      const routeMap = {
        'clean-scratch': ['/api/storage-health/clean-scratch', 'Clearing old scratch & sandbox…'],
        'clean-tasks': ['/api/storage-health/clean-tasks', 'Clearing old task logs…'],
        'clean-orphans': ['/api/storage-health/clean-orphans', 'Cleaning verified orphans…'],
      };
      const spec = routeMap[kind];
      if (!spec) return;
      storageConfirmAction = '';
      busy = true;
      statusNote = spec[1];
      statusTone = '';
      renderSettings();
      try {
        const res = await f(spec[0], {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ conversationId: getConvId() }),
        });
        const data = await res?.json?.();
        if (data?.health) storageHealth = data.health;
        if (data?.ok) {
          const freed = Number(data?.cleaned?.removedBytes) || 0;
          statusNote = freed > 0 ? `Freed ${fmtStorageBytes(freed)}` : 'Nothing eligible to remove';
          statusTone = 'ok';
        } else {
          statusNote = data?.error || 'Cleanup failed';
          statusTone = 'err';
        }
      } catch {
        statusNote = 'Cleanup failed';
        statusTone = 'err';
      } finally {
        busy = false;
        renderSettings();
      }
    }

    async function copyConversationId(id) {
      if (!id) return;
      let ok = false;
      try {
        if (win.navigator?.clipboard?.writeText) {
          await win.navigator.clipboard.writeText(id);
          ok = true;
        }
      } catch {
        ok = false;
      }
      if (!ok) {
        const f = getFetch();
        if (f) {
          try {
            const res = await f('/api/handoff/copy', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ text: id }),
            });
            const data = await res?.json?.();
            ok = Boolean(data?.ok);
          } catch {
            ok = false;
          }
        }
      }
      statusNote = ok ? `Copied ${id.slice(0, 8)}` : 'Copy failed';
      statusTone = ok ? 'ok' : 'err';
      renderSettings();
    }

    async function openStorageFolder(id) {
      const f = getFetch();
      if (!f || !id) return;
      try {
        const res = await f('/api/storage-health/open-folder', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ conversationId: id }),
        });
        const data = await res?.json?.();
        statusNote = data?.ok ? `Opened ${id.slice(0, 8)}` : data?.error || 'Could not open folder';
        statusTone = data?.ok ? 'ok' : 'err';
      } catch {
        statusNote = 'Could not open folder';
        statusTone = 'err';
      }
      renderSettings();
    }

    async function pruneStorageEvents() {
      const f = getFetch();
      if (!f || busy || storageLoading) return;
      busy = true;
      statusNote = 'Pruning event logs…';
      statusTone = '';
      renderSettings();
      try {
        const res = await f('/api/storage-health/prune-events', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ conversationId: getConvId() }),
        });
        const data = await res?.json?.();
        if (data?.health) storageHealth = data.health;
        if (data?.ok) {
          const removed = Number(data?.pruned?.removed) || 0;
          statusNote = removed > 0 ? `Pruned ${removed} old events` : 'Events already within 500 cap';
          statusTone = 'ok';
        } else {
          statusNote = 'Event prune failed';
          statusTone = 'err';
        }
      } catch {
        statusNote = 'Event prune failed';
        statusTone = 'err';
      } finally {
        busy = false;
        renderSettings();
      }
    }

    function activateSettingsTab() {
      tabActive = true;
      statusNote = '';
      statusTone = '';
      storageConfirmAction = '';
      void ensureBudgetLoaded();
      void ensureApiConfigLoaded();
      if (settingsSection === 'storage') {
        void ensureStorageHealthLoaded(false);
      }
      renderSettings();
    }

    function deactivateSettingsTab() {
      tabActive = false;
    }

    async function patchBudget(patch, customOkNote = 'Saved') {
      const f = getFetch();
      if (!f || busy) return;
      busy = true;
      statusNote = 'Saving…';
      statusTone = '';
      renderSettings();
      try {
        const res = await f('/api/budget', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch),
        });
        const data = await res?.json?.();
        if (data?.config) {
          currentBudget = { ...(currentBudget || {}), config: data.config };
          if ('cacheKeepAlivePrompt' in patch) {
            keepAlivePromptDraft = data.config.cacheKeepAlivePrompt || '';
            keepAlivePromptDirty = false;
          }
          statusNote = customOkNote;
          statusTone = 'ok';
        } else {
          statusNote = 'Save failed';
          statusTone = 'err';
        }
        onTriggerPoll?.();
      } catch {
        statusNote = 'Save failed';
        statusTone = 'err';
      } finally {
        busy = false;
        syncPill();
        renderSettings();
      }
    }

    async function checkUpdatesNow() {
      const f = getFetch();
      if (!f || busy) return;
      busy = true;
      statusNote = 'Checking GitHub releases…';
      statusTone = '';
      renderSettings();
      try {
        const res = await f('/api/update/check', { method: 'POST' });
        const data = await res?.json?.();
        const upd = data?.update;
        if (data?.ok && upd?.state === 'available' && upd.latestVersion) {
          statusNote = `Update available: v${upd.latestVersion}`;
          statusTone = 'ok';
          onTriggerPoll?.();
        } else if (data?.ok) {
          statusNote = `Up to date (v${upd?.currentVersion || '2.0.0'})`;
          statusTone = 'ok';
        } else {
          statusNote = data?.error || 'Update check unavailable';
          statusTone = 'err';
        }
      } catch {
        statusNote = 'Update check failed';
        statusTone = 'err';
      } finally {
        busy = false;
        renderSettings();
      }
    }

    async function sendTestAlert(level = 'warn') {
      const f = getFetch();
      if (!f || busy) return;
      busy = true;
      statusNote = level === 'cache_miss' ? 'Playing cache-miss SFX…' : 'Sending test alert…';
      statusTone = '';
      renderSettings();
      try {
        const res = await f('/api/budget/test-alert', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ level }),
        });
        const data = await res?.json?.();
        statusNote = data?.ok
          ? level === 'cache_miss'
            ? 'Played cache-miss SFX'
            : 'Sent desktop toast & sound'
          : 'Alert disabled or unavailable';
        statusTone = data?.ok ? 'ok' : 'err';
      } catch {
        statusNote = 'Could not send test alert';
        statusTone = 'err';
      } finally {
        busy = false;
        renderSettings();
      }
    }

    async function toggleKeepAliveHold() {
      const f = getFetch();
      const convId = currentKeepAlive?.conversationId || getConvId();
      if (!f || busy || !convId) return;
      const nextActive = !Boolean(currentKeepAlive?.holdActive);
      busy = true;
      statusNote = nextActive ? 'Arming test-run Hold…' : 'Stopping Hold…';
      statusTone = '';
      syncHoldButton();
      renderSettings();
      try {
        const res = await f('/api/keep-alive/hold', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ conversationId: convId, active: nextActive }),
        });
        const data = await res?.json?.();
        if (data?.ok) {
          if (data.status) currentKeepAlive = data.status;
          statusNote = nextActive ? 'Cache Hold armed for test run' : 'Cache Hold stopped';
          statusTone = 'ok';
          onTriggerPoll?.();
        } else {
          statusNote = data?.error || 'Could not toggle Hold';
          statusTone = 'err';
        }
      } catch {
        statusNote = 'Could not toggle Hold';
        statusTone = 'err';
      } finally {
        busy = false;
        syncPill();
        renderSettings();
      }
    }

    async function triggerKeepAlivePingNow() {
      const f = getFetch();
      if (!f || busy) return;
      busy = true;
      statusNote = 'Sending wake-up ping…';
      statusTone = '';
      renderSettings();
      try {
        const res = await f('/api/keep-alive/ping', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ conversationId: currentKeepAlive?.conversationId || getConvId() }),
        });
        const data = await res?.json?.();
        if (data?.ok) {
          if (data.status) currentKeepAlive = data.status;
          statusNote = 'Wake-up ping sent';
          statusTone = 'ok';
          onTriggerPoll?.();
        } else {
          statusNote = data?.error || 'Wake-up ping failed';
          statusTone = 'err';
        }
      } catch {
        statusNote = 'Wake-up ping failed';
        statusTone = 'err';
      } finally {
        busy = false;
        renderSettings();
      }
    }

    async function resetKeepAliveCap() {
      const f = getFetch();
      if (!f || busy) return;
      busy = true;
      statusNote = 'Resetting cap…';
      statusTone = '';
      renderSettings();
      try {
        const res = await f('/api/keep-alive/reset', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ conversationId: currentKeepAlive?.conversationId || getConvId() }),
        });
        const data = await res?.json?.();
        if (data?.ok) {
          if (data.status) currentKeepAlive = data.status;
          statusNote = 'Ping cap reset';
          statusTone = 'ok';
          onTriggerPoll?.();
        } else {
          statusNote = 'Reset failed';
          statusTone = 'err';
        }
      } catch {
        statusNote = 'Reset failed';
        statusTone = 'err';
      } finally {
        busy = false;
        renderSettings();
      }
    }

    async function saveApiKeyConfig(clearKey = false) {
      const f = getFetch();
      if (!f || busy) return;
      busy = true;
      statusNote = clearKey ? 'Clearing API key…' : 'Saving API config…';
      statusTone = '';
      renderSettings();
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
          onApiConfigChanged?.(apiCfg);
          statusNote = clearKey
            ? 'API key cleared'
            : apiCfg.configured
              ? `Saved (${apiCfg.model})`
              : 'Model saved';
          statusTone = 'ok';
        } else {
          statusNote = data?.error || 'Could not save API config';
          statusTone = 'err';
        }
      } catch {
        statusNote = 'Could not save API config';
        statusTone = 'err';
      } finally {
        busy = false;
        renderSettings();
      }
    }

    function onPillClick(e) {
      e?.stopPropagation?.();
      onRequestSettingsTab?.();
    }

    function onNotifyBtnClick(e) {
      e?.stopPropagation?.();
      const cfg = currentBudget?.config;
      if (!cfg || busy) return;
      const turningOn = !isNotifyActive(cfg);
      void patchBudget(
        turningOn
          ? { enabled: true, desktopToast: true, soundEffects: true }
          : { desktopToast: false, soundEffects: false },
        turningOn ? 'Notifications ON' : 'Notifications muted'
      );
    }

    function onHoldBtnClick(e) {
      e?.stopPropagation?.();
      void toggleKeepAliveHold();
    }

    function onStudioClick(e) {
      const btn = e?.target?.closest?.('button');
      if (!btn) return;
      const subtab = btn.getAttribute('data-settings-tab');
      if (subtab && (subtab === 'context' || subtab === 'alerts' || subtab === 'api' || subtab === 'storage')) {
        if (settingsSection !== subtab) {
          settingsSection = subtab;
          storageConfirmAction = '';
          if (subtab === 'storage') {
            void ensureStorageHealthLoaded(false);
          }
          renderSettings();
        }
        return;
      }

      const storageMode = btn.getAttribute('data-storage-mode');
      if (storageMode && (storageMode === 'trees' || storageMode === 'flat')) {
        if (storageViewMode !== storageMode) {
          storageViewMode = storageMode;
          storageExpandedId = '';
          renderSettings();
        }
        return;
      }

      const storageSortNext = btn.getAttribute('data-storage-sort');
      if (storageSortNext) {
        if (storageSort !== storageSortNext) {
          storageSort = storageSortNext;
          storageShowAll = false;
          renderSettings();
        }
        return;
      }

      const expandId = btn.getAttribute('data-storage-expand');
      if (expandId) {
        storageExpandedId = storageExpandedId === expandId ? '' : expandId;
        renderSettings();
        return;
      }

      const copyId = btn.getAttribute('data-storage-copy-id');
      if (copyId) {
        void copyConversationId(copyId);
        return;
      }

      const openId = btn.getAttribute('data-storage-open-id');
      if (openId) {
        void openStorageFolder(openId);
        return;
      }

      const action = btn.getAttribute('data-settings-action');
      if (action === 'storage-toggle-all') {
        storageShowAll = !storageShowAll;
        renderSettings();
        return;
      }
      if (action === 'storage-arm-clean-scratch') {
        storageConfirmAction = 'clean-scratch';
        renderSettings();
        return;
      }
      if (action === 'storage-arm-clean-tasks') {
        storageConfirmAction = 'clean-tasks';
        renderSettings();
        return;
      }
      if (action === 'storage-arm-clean-orphans') {
        storageConfirmAction = 'clean-orphans';
        renderSettings();
        return;
      }
      if (action === 'storage-cancel-confirm') {
        storageConfirmAction = '';
        renderSettings();
        return;
      }
      if (action === 'storage-confirm-clean-scratch') {
        void runStorageCleanup('clean-scratch');
        return;
      }
      if (action === 'storage-confirm-clean-tasks') {
        void runStorageCleanup('clean-tasks');
        return;
      }
      if (action === 'storage-confirm-clean-orphans') {
        void runStorageCleanup('clean-orphans');
        return;
      }
      if (action === 'check-updates') {
        void checkUpdatesNow();
        return;
      }
      if (action === 'test-alert') {
        void sendTestAlert('warn');
        return;
      }
      if (action === 'test-cache-miss') {
        void sendTestAlert('cache_miss');
        return;
      }
      if (action === 'save-ka-prompt') {
        void patchBudget({ cacheKeepAlivePrompt: keepAlivePromptDraft }, 'Wake-up prompt saved');
        return;
      }
      if (action === 'ka-toggle-hold') {
        void toggleKeepAliveHold();
        return;
      }
      if (action === 'ka-ping-now') {
        void triggerKeepAlivePingNow();
        return;
      }
      if (action === 'ka-reset') {
        void resetKeepAliveCap();
        return;
      }
      if (action === 'api-save') {
        void saveApiKeyConfig(false);
        return;
      }
      if (action === 'api-clear') {
        void saveApiKeyConfig(true);
        return;
      }
      if (action === 'storage-prune-events') {
        void pruneStorageEvents();
        return;
      }
      if (action === 'storage-refresh') {
        void ensureStorageHealthLoaded(true);
        return;
      }

      const cap = btn.getAttribute('data-budget-cap');
      if (cap) {
        void patchBudget({ capTokens: Number(cap), enabled: true });
        return;
      }
      const warn = btn.getAttribute('data-budget-warn');
      if (warn) {
        void patchBudget({ warnRatio: Number(warn) });
        return;
      }
      const kaMin = btn.getAttribute('data-ka-min');
      if (kaMin) {
        void patchBudget({ cacheKeepAliveMinTokens: Number(kaMin) });
        return;
      }
      const kaInt = btn.getAttribute('data-ka-interval');
      if (kaInt) {
        void patchBudget({ cacheKeepAliveIntervalSec: Number(kaInt) });
        return;
      }
      const kaMax = btn.getAttribute('data-ka-max');
      if (kaMax) {
        void patchBudget({ cacheKeepAliveMaxPings: Number(kaMax) });
        return;
      }
      const stallSec = btn.getAttribute('data-stall-sec');
      if (stallSec) {
        void patchBudget({ stallThresholdSec: Number(stallSec) });
        return;
      }
      const swarmBudget = btn.getAttribute('data-swarm-budget');
      if (swarmBudget) {
        void patchBudget({ swarmBudgetUsd: Number(swarmBudget) });
        return;
      }
      const chartStyle = btn.getAttribute('data-chart-style');
      if (chartStyle) {
        void patchBudget({ chartCacheStyle: chartStyle }, 'Chart style saved');
      }
    }

    function onStudioChange(e) {
      const target = e?.target;
      if (!target) return;
      if (target.id === 'settings-api-model-select') {
        apiModelDraft = String(target.value || 'gemini-2.5-flash');
        return;
      }
      const input = target.closest?.('input[data-budget-toggle]');
      if (!input) return;
      const key = input.getAttribute('data-budget-toggle');
      if (!key) return;
      const val = Boolean(input.checked);
      const patch =
        val &&
        (key === 'cacheKeepAlive' ||
          key === 'commandHeartbeat' ||
          key === 'staleContextGuard' ||
          key === 'cacheMissAlerts')
          ? { enabled: true, [key]: true }
          : { [key]: val };
      void patchBudget(patch);
    }

    function updateStorageHover(catKey) {
      const next = catKey || '';
      if (next === storageHoveredCat) return;
      storageHoveredCat = next;
      const fillEl = doc.getElementById('storage-bar-fill');
      const capEl = doc.getElementById('storage-seg-caption');
      if (fillEl) {
        if (next) fillEl.setAttribute('data-has-hover', 'true');
        else fillEl.removeAttribute('data-has-hover');
        for (const child of Array.from(fillEl.children)) {
          child.classList.toggle('is-hovered', Boolean(next && child.getAttribute('data-storage-cat') === next));
        }
      }
      if (capEl && storageHealth) {
        capEl.innerHTML = buildStorageCaptionHtml(storageHealth, next);
      }
    }

    function onStudioPointerOver(e) {
      const seg = e?.target?.closest?.('.storage-seg[data-storage-cat]');
      if (seg) updateStorageHover(seg.getAttribute('data-storage-cat'));
    }

    function onStudioPointerOut(e) {
      const outSeg = e?.target?.closest?.('.storage-seg[data-storage-cat]');
      if (!outSeg) return;
      const nextSeg = e?.relatedTarget?.closest?.('.storage-seg[data-storage-cat]');
      updateStorageHover(nextSeg ? nextSeg.getAttribute('data-storage-cat') : '');
    }

    function onStudioInput(e) {
      const target = e?.target;
      if (!target) return;
      if (target.id === 'settings-ka-prompt') {
        keepAlivePromptDraft = String(target.value || '');
        keepAlivePromptDirty = true;
      } else if (target.id === 'settings-api-key-input') {
        apiKeyDraft = String(target.value || '');
      } else if (target.id === 'storage-search-input') {
        storageSearch = String(target.value || '');
        storageShowAll = false;
        const pos = target.selectionStart;
        renderSettings();
        const nextInput = doc.getElementById('storage-search-input');
        if (nextInput) {
          nextInput.focus?.();
          if (typeof pos === 'number' && typeof nextInput.setSelectionRange === 'function') {
            nextInput.setSelectionRange(pos, pos);
          }
        }
      }
    }

    pill?.addEventListener('click', onPillClick);
    notifyBtn?.addEventListener('click', onNotifyBtnClick);
    holdBtn?.addEventListener('click', onHoldBtnClick);
    studioRoot?.addEventListener('click', onStudioClick);
    studioRoot?.addEventListener('change', onStudioChange);
    studioRoot?.addEventListener('input', onStudioInput);
    studioRoot?.addEventListener('pointerover', onStudioPointerOver);
    studioRoot?.addEventListener('pointerout', onStudioPointerOut);

    function sync(budget, keepAlive = null) {
      if (destroyed) return;
      currentBudget = budget && typeof budget === 'object' ? budget : null;
      if (keepAlive !== undefined) {
        currentKeepAlive = keepAlive && typeof keepAlive === 'object' ? keepAlive : null;
      }
      syncPill();
      if (tabActive && !busy) {
        const activeId = doc.activeElement?.id || '';
        const editingInput =
          activeId === 'settings-ka-prompt' ||
          activeId === 'settings-api-key-input' ||
          activeId === 'settings-api-model-select' ||
          activeId === 'storage-search-input';
        if (!editingInput && settingsSection !== 'storage') {
          renderSettings();
        }
      }
    }

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      tabActive = false;
      pill?.removeEventListener('click', onPillClick);
      notifyBtn?.removeEventListener('click', onNotifyBtnClick);
      holdBtn?.removeEventListener('click', onHoldBtnClick);
      studioRoot?.removeEventListener('click', onStudioClick);
      studioRoot?.removeEventListener('change', onStudioChange);
      studioRoot?.removeEventListener('input', onStudioInput);
      studioRoot?.removeEventListener('pointerover', onStudioPointerOver);
      studioRoot?.removeEventListener('pointerout', onStudioPointerOut);
    }

    return {
      sync,
      activateSettingsTab,
      deactivateSettingsTab,
      open: activateSettingsTab,
      close: deactivateSettingsTab,
      isOpen: () => false,
      reposition: () => {},
      destroy,
    };
  }

  globalThis.__ContextMonitorBudgetUi = { createBudgetUi };
})();
