/**
 * Dual-Mode Handoff Engine (zero dependencies).
 *
 * Provides two complementary ways to continue work cleanly in a fresh chat:
 *   1. Instant Local Handoff (0 LLM tokens): extracts recent user requests,
 *      edited/touched files, active workspace/git branch/dirty files, and the
 *      latest assistant reply directly from local `transcript.jsonl` on disk.
 *      Ideal when the prompt cache is already cold (25m+ idle) so you never pay
 *      a 300k–500k cold miss just to summarize an old chat.
 *   2. Smart Handoff (LLM): sends a strict no-tools `<HANDOFF_PROMPT>` request
 *      to the active conversation via `SendUserCascadeMessage`, then extracts
 *      the generated `<HANDOFF_PROMPT>...</HANDOFF_PROMPT>` block from the
 *      transcript for editing and one-click launch into a fresh chat.
 */
import { execFileSync } from 'node:child_process';
import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs';

export const SMART_HANDOFF_HEADER = '[Context Monitor Smart Handoff]';
const TAIL_BYTES = 512 * 1024;
const HANDOFF_TAG_RE = /<HANDOFF_PROMPT>\s*([\s\S]*?)\s*<\/HANDOFF_PROMPT>/i;
const USER_REQ_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i;

function cleanUserText(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const m = USER_REQ_RE.exec(s);
  return (m ? m[1] : s).trim();
}

function isHandoffRequestText(text) {
  const s = cleanUserText(text);
  return (
    s.startsWith(SMART_HANDOFF_HEADER) ||
    s.startsWith('[AGY Cockpit Smart Handoff]') ||
    s.includes(SMART_HANDOFF_HEADER) ||
    s.includes('[AGY Cockpit Smart Handoff]')
  );
}

function readTailRecords(transcriptPath, maxBytes = TAIL_BYTES) {
  if (!transcriptPath || typeof transcriptPath !== 'string') return [];
  const candidates = [];
  if (transcriptPath.endsWith('transcript.jsonl')) {
    // Prefer transcript_full.jsonl when present because it preserves full untruncated replies & tags.
    candidates.push(transcriptPath.replace(/transcript\.jsonl$/, 'transcript_full.jsonl'));
  }
  candidates.push(transcriptPath);

  for (const filePath of candidates) {
    try {
      const st = statSync(filePath);
      if (!st.isFile() || st.size === 0) continue;

      let chunk = '';
      if (st.size <= maxBytes) {
        chunk = readFileSync(filePath, 'utf-8');
      } else {
        const fd = openSync(filePath, 'r');
        try {
          const buf = Buffer.allocUnsafe(maxBytes);
          const n = readSync(fd, buf, 0, maxBytes, st.size - maxBytes);
          chunk = buf.subarray(0, n).toString('utf-8');
        } finally {
          closeSync(fd);
        }
      }

      const records = [];
      for (const line of chunk.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed[0] !== '{') continue;
        try {
          records.push(JSON.parse(trimmed));
        } catch {
          // Ignore partial first line from tail read.
        }
      }
      if (records.length > 0) return records;
    } catch {
      // Try next candidate.
    }
  }
  return [];
}

function extractPathFromToolCall(tc) {
  if (!tc || typeof tc !== 'object') return null;
  const name = String(tc.name || tc.tool_name || '');
  let args = tc.args ?? tc.arguments ?? {};
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args);
    } catch {
      args = {};
    }
  }
  if (!args || typeof args !== 'object') return null;
  const filePath =
    args.Path ||
    args.path ||
    args.file_path ||
    args.TargetFile ||
    args.AbsolutePath ||
    '';
  if (typeof filePath !== 'string' || !filePath.trim()) return null;
  const isWrite = /edit|write|replace|delete|move|create/i.test(name);
  return { path: filePath.trim(), isWrite };
}

function collectGitSnapshot(workspacePath) {
  if (!workspacePath) return null;
  const opts = { encoding: 'utf-8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] };
  try {
    const branch = execFileSync('git', ['-C', workspacePath, 'rev-parse', '--abbrev-ref', 'HEAD'], opts).trim();
    const head = execFileSync('git', ['-C', workspacePath, 'rev-parse', '--short', 'HEAD'], opts).trim();
    const status = execFileSync('git', ['-C', workspacePath, 'status', '--short'], opts)
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(0, 15);
    return { branch, head, dirtyLines: status };
  } catch {
    return null;
  }
}

/**
 * Infer a likely workspace root from recently touched file paths when
 * Language Server trajectory metadata is not yet cached.
 */
export function inferWorkspacePathFromTranscript(transcriptPath) {
  const records = readTailRecords(transcriptPath, 256 * 1024);
  const paths = [];
  for (let i = records.length - 1; i >= 0 && paths.length < 20; i -= 1) {
    const tcs = Array.isArray(records[i]?.tool_calls) ? records[i].tool_calls : [];
    for (const tc of tcs) {
      const hit = extractPathFromToolCall(tc);
      if (hit?.path && hit.path.startsWith('/')) {
        paths.push(hit.path);
      }
    }
  }
  return paths[0] || '';
}

/**
 * Zero-Token Instant Local Handoff builder.
 * Builds a concise, editable handoff prompt directly from local transcript + git state.
 */
export function buildInstantLocalHandoff({
  transcriptPath = '',
  workspacePath = '',
  focusTopic = '',
  gitSnapshot = undefined,
} = {}) {
  const records = readTailRecords(transcriptPath);
  const recentPrompts = [];
  const editedFiles = [];
  const readFiles = [];
  const seenEdited = new Set();
  const seenRead = new Set();
  let lastAssistantText = '';

  for (let i = records.length - 1; i >= 0; i -= 1) {
    const rec = records[i];
    if (!rec || typeof rec !== 'object') continue;

    if (rec.type === 'USER_INPUT' && recentPrompts.length < 3) {
      const cleaned = cleanUserText(rec.content);
      if (cleaned && !isHandoffRequestText(cleaned)) {
        recentPrompts.unshift(cleaned.length > 420 ? `${cleaned.slice(0, 420)}…` : cleaned);
      }
    }

    if (
      !lastAssistantText &&
      rec.type === 'PLANNER_RESPONSE' &&
      typeof rec.content === 'string' &&
      rec.content.trim() &&
      !HANDOFF_TAG_RE.test(rec.content)
    ) {
      const txt = rec.content.trim();
      lastAssistantText = txt.length > 900 ? `${txt.slice(0, 900)}…` : txt;
    }

    const tcs = Array.isArray(rec.tool_calls) ? rec.tool_calls : [];
    for (const tc of tcs) {
      const hit = extractPathFromToolCall(tc);
      if (!hit) continue;
      if (hit.isWrite) {
        if (!seenEdited.has(hit.path) && editedFiles.length < 12) {
          seenEdited.add(hit.path);
          editedFiles.push(hit.path);
        }
      } else if (!seenRead.has(hit.path) && !seenEdited.has(hit.path) && readFiles.length < 8) {
        seenRead.add(hit.path);
        readFiles.push(hit.path);
      }
    }
  }

  const git = gitSnapshot !== undefined ? gitSnapshot : collectGitSnapshot(workspacePath);
  const lines = [
    'All required context for continuing this task is provided below. Do NOT search or read transcript.jsonl files from previous conversations.',
    '',
  ];

  if (workspacePath) {
    lines.push(`## Workspace`);
    lines.push(`- Path: \`${workspacePath}\``);
    if (git) {
      lines.push(`- Git: \`${git.branch}\` @ \`${git.head}\` (${git.dirtyLines.length ? `${git.dirtyLines.length} dirty paths` : 'clean'})`);
    }
    lines.push('');
  }

  if (focusTopic && String(focusTopic).trim()) {
    lines.push('## Immediate Next Step / Focus');
    lines.push(String(focusTopic).trim());
    lines.push('');
  }

  if (recentPrompts.length > 0) {
    lines.push('## Recent User Requests');
    for (const p of recentPrompts) {
      lines.push(`- ${p.replace(/\s+/g, ' ')}`);
    }
    lines.push('');
  }

  if (editedFiles.length > 0) {
    lines.push('## Recently Modified Files');
    for (const f of editedFiles) lines.push(`- \`${f}\``);
    lines.push('');
  } else if (readFiles.length > 0) {
    lines.push('## Recently Inspected Files');
    for (const f of readFiles) lines.push(`- \`${f}\``);
    lines.push('');
  }

  if (git && git.dirtyLines.length > 0) {
    lines.push('## Current Uncommitted Worktree Changes');
    lines.push('```');
    for (const d of git.dirtyLines) lines.push(d);
    lines.push('```');
    lines.push('');
  }

  if (lastAssistantText) {
    lines.push('## Latest Completed State');
    lines.push(lastAssistantText);
    lines.push('');
  }

  lines.push('Continue cleanly from this state.');
  return {
    mode: 'local',
    prompt: lines.join('\n').trim(),
    editedCount: editedFiles.length,
    promptCount: recentPrompts.length,
  };
}

/**
 * Build the strict no-tools prompt asking the active chat to synthesize a compact `<HANDOFF_PROMPT>`.
 */
export function buildSmartHandoffRequest({ workspacePath = '', focusTopic = '' } = {}) {
  const cleanFocus = String(focusTopic || '').trim();
  const focusDirective = cleanFocus
    ? `User focus / instructions for the new conversation:\n"${cleanFocus}"\nScope the handoff prompt STRICTLY to continuing or executing what the user requested above, combined with directly relevant technical context from our latest turns.`
    : 'Scope the handoff prompt strictly to the active unfinished task or immediate next step from the latest turns of this conversation.';

  return [
    SMART_HANDOFF_HEADER,
    'Create a self-contained, high-signal handoff prompt so we can continue seamlessly in a fresh conversation.',
    '',
    focusDirective,
    '',
    'STRICT RULES:',
    '1. Do NOT call any tools (no read_file, no run_command, no search). You already have all required context in memory. Respond immediately.',
    '2. Write in the same language the user has been using in this conversation.',
    '3. Wrap the final handoff prompt strictly inside <HANDOFF_PROMPT> and </HANDOFF_PROMPT> tags.',
    '4. Ignore any earlier <HANDOFF_PROMPT> blocks higher in the chat; write a fresh, tightly scoped prompt for the current target task.',
    '5. Maximize signal-to-noise ratio. Do NOT write a historical changelog of already-finished unrelated tasks.',
    '6. Inside <HANDOFF_PROMPT>...</HANDOFF_PROMPT> include ONLY:',
    '   - First line: state that all necessary context is provided below and the new agent must NOT search or read transcript.jsonl files from previous conversations.',
    `   - Workspace (${workspacePath || 'current workspace'}) and ONLY the exact files/symbols needed for the immediate next step.`,
    '   - Concrete technical context, agreed design decisions, constraints, edge cases, and exact action items.',
    '   - Do NOT include the old conversation UUID.',
  ].join('\n');
}

/**
 * Scan the tail of a conversation transcript to extract the latest LLM-generated
 * `<HANDOFF_PROMPT>...</HANDOFF_PROMPT>` after the most recent handoff request.
 */
export function extractLatestSmartHandoff(transcriptPath) {
  const records = readTailRecords(transcriptPath);
  let lastReqIdx = -1;
  let lastReqStep = -1;

  for (let i = records.length - 1; i >= 0; i -= 1) {
    const rec = records[i];
    if (rec?.type === 'USER_INPUT' && isHandoffRequestText(rec.content)) {
      lastReqIdx = i;
      lastReqStep = Number(rec.step_index ?? i);
      break;
    }
  }

  if (lastReqIdx === -1) {
    return { status: 'idle', prompt: '', requestStep: -1 };
  }

  for (let i = records.length - 1; i > lastReqIdx; i -= 1) {
    const rec = records[i];
    if (rec?.type !== 'PLANNER_RESPONSE') continue;
    const content = typeof rec.content === 'string' ? rec.content.trim() : '';
    if (!content) continue;
    const m = HANDOFF_TAG_RE.exec(content);
    if (m && m[1].trim()) {
      return {
        status: 'ready',
        prompt: m[1].trim(),
        requestStep: lastReqStep,
        responseStep: Number(rec.step_index ?? i),
      };
    }
    const hasTools = Array.isArray(rec.tool_calls) && rec.tool_calls.length > 0;
    if (!hasTools && rec.status === 'DONE') {
      return {
        status: 'ready',
        prompt: content,
        requestStep: lastReqStep,
        responseStep: Number(rec.step_index ?? i),
      };
    }
  }

  return { status: 'generating', prompt: '', requestStep: lastReqStep };
}
