(() => {
  const TARGET_PRESETS = [150_000, 200_000, 250_000, 300_000, 400_000];
  const WARN_PRESETS = [0.7, 0.8, 0.9];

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

  function createBudgetUi(env = {}) {
    const win = env.window ?? (typeof window !== 'undefined' ? window : undefined);
    const doc = env.document ?? win?.document ?? (typeof document !== 'undefined' ? document : undefined);
    if (!win || !doc) return null;

    const getFetch =
      typeof env.getFetch === 'function'
        ? env.getFetch
        : () => env.fetch ?? win.sidecar?.fetch?.bind(win.sidecar) ?? win.fetch?.bind(win);
    const onOpen = typeof env.onOpen === 'function' ? env.onOpen : null;
    const onTriggerPoll = typeof env.onTriggerPoll === 'function' ? env.onTriggerPoll : null;

    const pill = doc.getElementById('budget-pill');
    const pillText = doc.getElementById('budget-pill-text');
    const notifyBtn = doc.getElementById('notify-toggle-btn');
    const popover = doc.getElementById('budget-popover');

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
    let open = false;
    let currentBudget = null;
    let busy = false;
    let statusNote = '';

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

    function syncPill() {
      syncNotifyButton();
      if (!pill || !pillText) return;
      const cfg = currentBudget?.config;
      if (!cfg) {
        pill.classList.add('hidden');
        return;
      }
      pill.classList.remove('hidden');
      const level = currentBudget?.level || 'ok';
      const label = cfg.enabled ? `${fmtK(cfg.capTokens)} warn` : 'Alerts off';
      if (pillText.textContent !== label) pillText.textContent = label;
      pill.classList.toggle('is-warn', Boolean(cfg.enabled && level === 'warn'));
      pill.classList.toggle('is-cap', Boolean(cfg.enabled && level === 'cap'));
      pill.classList.toggle('is-off', !cfg.enabled);
      pill.setAttribute('aria-expanded', open ? 'true' : 'false');
      pill.title = cfg.enabled
        ? `Warning-only alert target: ${fmtK(cfg.capTokens)} (warn at ${fmtK(cfg.warnTokens)})`
        : 'Context budget alerts are turned off';
    }

    function positionPopover() {
      if (!open || !popover || !pill) return;
      const vw = win.innerWidth || 400;
      const vh = win.innerHeight || 600;
      const pad = 8;
      const anchor = pill.getBoundingClientRect();
      const pop = popover.getBoundingClientRect();
      const w = pop.width || 270;
      const h = pop.height || 220;

      let left = anchor.right - w;
      left = Math.max(pad, Math.min(left, vw - w - pad));
      let top = anchor.bottom + 6;
      if (top + h > vh - pad && anchor.top - h - 6 >= pad) {
        top = anchor.top - h - 6;
      }
      popover.style.left = `${Math.round(left)}px`;
      popover.style.top = `${Math.round(top)}px`;
    }

    function renderPopover() {
      if (!popover || !open) return;
      const cfg = currentBudget?.config;
      if (!cfg) return;

      const presetButtons = TARGET_PRESETS.map((val) => {
        const active = cfg.capTokens === val ? ' is-active' : '';
        return `<button type="button" class="budget-chip${active}" data-budget-cap="${val}"${busy ? ' disabled' : ''}>${esc(fmtK(val))}</button>`;
      }).join('');

      const warnButtons = WARN_PRESETS.map((ratio) => {
        const pct = Math.round(ratio * 100);
        const active = Math.round(cfg.warnRatio * 100) === pct ? ' is-active' : '';
        return `<button type="button" class="budget-chip${active}" data-budget-warn="${ratio}"${busy ? ' disabled' : ''}>${pct}%</button>`;
      }).join('');

      const noteHtml = statusNote
        ? `<div class="budget-pop-note">${esc(statusNote)}</div>`
        : '';

      popover.innerHTML = [
        '<div class="update-pop-head">',
        '<span id="budget-popover-title" class="update-pop-title">Context Warning Target</span>',
        '<button type="button" class="update-pop-close" data-budget-action="close" aria-label="Close">×</button>',
        '</div>',
        '<p class="update-pop-desc">Warning-only alerts (never blocks prompts). Fires native desktop toast &amp; sound even when this panel is closed.</p>',
        '<div class="budget-section">',
        `<div class="budget-row-label"><span>Target</span><span class="mono">${esc(fmtK(cfg.capTokens))} (warn at ${esc(fmtK(cfg.warnTokens))})</span></div>`,
        `<div class="budget-chip-row">${presetButtons}</div>`,
        '</div>',
        '<div class="budget-section">',
        '<div class="budget-row-label"><span>Early warning</span><span class="mono">' +
          `${Math.round(cfg.warnRatio * 100)}% of target</span></div>`,
        `<div class="budget-chip-row">${warnButtons}</div>`,
        '</div>',
        '<div class="budget-toggles">',
        `<label class="budget-toggle"><input type="checkbox" data-budget-toggle="enabled"${cfg.enabled ? ' checked' : ''}${busy ? ' disabled' : ''}><span>Enable budget warnings</span></label>`,
        `<label class="budget-toggle"><input type="checkbox" data-budget-toggle="desktopToast"${cfg.desktopToast ? ' checked' : ''}${busy ? ' disabled' : ''}><span>Native desktop toast</span></label>`,
        `<label class="budget-toggle"><input type="checkbox" data-budget-toggle="soundEffects"${cfg.soundEffects ? ' checked' : ''}${busy ? ' disabled' : ''}><span>Sound effects</span></label>`,
        `<label class="budget-toggle"><input type="checkbox" data-budget-toggle="quotaAlerts"${cfg.quotaAlerts ? ' checked' : ''}${busy ? ' disabled' : ''}><span>Low-quota alerts (${cfg.quotaWarnRemainingPct}% / ${cfg.quotaCriticalRemainingPct}%)</span></label>`,
        '</div>',
        noteHtml,
        '<div class="update-pop-actions">',
        `<button type="button" class="update-btn primary" data-budget-action="test-alert"${busy ? ' disabled' : ''}>Test toast &amp; sound</button>`,
        '</div>',
      ].join('');

      positionPopover();
    }

    function close(restoreFocus = false) {
      if (!open) return;
      open = false;
      statusNote = '';
      popover?.classList.add('hidden');
      syncPill();
      if (restoreFocus) pill?.focus?.();
    }

    function openPopover() {
      if (!currentBudget?.config || !popover) return;
      onOpen?.();
      open = true;
      popover.classList.remove('hidden');
      syncPill();
      renderPopover();
    }

    async function patchBudget(patch) {
      const f = getFetch();
      if (!f || busy) return;
      busy = true;
      statusNote = 'Saving…';
      renderPopover();
      try {
        const res = await f('/api/budget', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch),
        });
        const data = await res?.json?.();
        if (data?.config) {
          currentBudget = { ...(currentBudget || {}), config: data.config };
          statusNote = 'Saved';
        } else {
          statusNote = 'Save failed';
        }
        onTriggerPoll?.();
      } catch {
        statusNote = 'Save failed';
      } finally {
        busy = false;
        syncPill();
        renderPopover();
      }
    }

    async function sendTestAlert() {
      const f = getFetch();
      if (!f || busy) return;
      busy = true;
      statusNote = 'Sending test alert…';
      renderPopover();
      try {
        const res = await f('/api/budget/test-alert', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ level: 'warn' }),
        });
        const data = await res?.json?.();
        statusNote = data?.ok ? 'Sent desktop toast & sound' : 'Alert disabled or unavailable';
      } catch {
        statusNote = 'Could not send test alert';
      } finally {
        busy = false;
        renderPopover();
      }
    }

    function onPillClick(e) {
      e?.stopPropagation?.();
      if (open) close(false);
      else openPopover();
    }

    function onNotifyBtnClick(e) {
      e?.stopPropagation?.();
      const cfg = currentBudget?.config;
      if (!cfg || busy) return;
      const turningOn = !isNotifyActive(cfg);
      patchBudget(
        turningOn
          ? { enabled: true, desktopToast: true, soundEffects: true }
          : { desktopToast: false, soundEffects: false }
      );
    }

    function onPopoverClick(e) {
      const btn = e?.target?.closest?.('button');
      if (!btn) return;
      const action = btn.getAttribute('data-budget-action');
      if (action === 'close') {
        close(true);
        return;
      }
      if (action === 'test-alert') {
        sendTestAlert();
        return;
      }
      const cap = btn.getAttribute('data-budget-cap');
      if (cap) {
        patchBudget({ capTokens: Number(cap), enabled: true });
        return;
      }
      const warn = btn.getAttribute('data-budget-warn');
      if (warn) {
        patchBudget({ warnRatio: Number(warn) });
      }
    }

    function onPopoverChange(e) {
      const input = e?.target?.closest?.('input[data-budget-toggle]');
      if (!input) return;
      const key = input.getAttribute('data-budget-toggle');
      if (!key) return;
      patchBudget({ [key]: Boolean(input.checked) });
    }

    function onDocClick(e) {
      if (!open) return;
      if (popover?.contains?.(e?.target) || pill?.contains?.(e?.target)) return;
      close(false);
    }

    pill?.addEventListener('click', onPillClick);
    notifyBtn?.addEventListener('click', onNotifyBtnClick);
    popover?.addEventListener('click', onPopoverClick);
    popover?.addEventListener('change', onPopoverChange);
    doc.addEventListener('click', onDocClick);

    function sync(budget) {
      if (destroyed) return;
      currentBudget = budget && typeof budget === 'object' ? budget : null;
      syncPill();
      if (open) renderPopover();
    }

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      open = false;
      pill?.removeEventListener('click', onPillClick);
      notifyBtn?.removeEventListener('click', onNotifyBtnClick);
      popover?.removeEventListener('click', onPopoverClick);
      popover?.removeEventListener('change', onPopoverChange);
      doc.removeEventListener('click', onDocClick);
    }

    return {
      sync,
      open: openPopover,
      close,
      isOpen: () => open,
      reposition: positionPopover,
      destroy,
    };
  }

  globalThis.__ContextMonitorBudgetUi = { createBudgetUi };
})();
