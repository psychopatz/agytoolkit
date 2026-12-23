#!/usr/bin/env node
/**
 * Antigravity Plugin Lifecycle Hook for Context Monitor Budget Alerts &
 * Long-Command Prompt-Cache Heartbeats.
 *
 * - PreInvocation / PostInvocation: warning-only native toasts + SFX (plus
 *   optional stale cold-cache confirmation popup).
 * - PreToolUse (run_command): optional cache-heartbeat cap on
 *   NotificationTimeoutSeconds for large contexts (skips daemons & subagents).
 * - Stop: optional schedule() heartbeat chaining while a non-daemon background
 *   command is still running, capped per turn; otherwise turn-complete alert.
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

  const isPreToolUse =
    payload?.hookEventName === 'PreToolUse' ||
    Boolean(payload?.toolCall && typeof payload.toolCall === 'object');
  let result = isPreToolUse ? { decision: 'allow' } : {};
  try {
    const outcome = evaluateHookEvent(payload);
    if (outcome?.result && typeof outcome.result === 'object') {
      result = outcome.result;
    }
  } catch {
    // Always fail open so a hook issue never interferes with Antigravity.
    result = isPreToolUse ? { decision: 'allow' } : {};
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

main();
