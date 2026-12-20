#!/usr/bin/env node
/**
 * Antigravity Plugin Lifecycle Hook for Context Monitor Budget Alerts.
 *
 * Warning-only: fires non-blocking native desktop toasts + sound effects when
 * approaching or crossing your configured token target, even when the Context
 * Monitor side pane is hidden or closed. Always returns `{}` so prompts are
 * never blocked and conversation cache prefixes are never altered.
 */
import { readFileSync } from 'node:fs';
import { evaluateHookEvent } from '../sidecars/monitor/budget-guard.mjs';

function main() {
  let raw = '';
  try {
    raw = readFileSync(0, 'utf-8');
  } catch {
    process.stdout.write('{}\n');
    return;
  }

  let payload = {};
  if (raw && raw.trim()) {
    try {
      payload = JSON.parse(raw);
    } catch {
      process.stdout.write('{}\n');
      return;
    }
  }

  try {
    evaluateHookEvent(payload);
  } catch {
    // Always fail open so a hook issue never interferes with Antigravity.
  }
  process.stdout.write('{}\n');
}

main();
