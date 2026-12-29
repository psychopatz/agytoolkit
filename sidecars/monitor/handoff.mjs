/**
 * Dual-Mode Handoff Engine (zero dependencies).
 *
 * Provides two complementary ways to continue work cleanly in a fresh chat:
 *   1. Instant Local Handoff (0 LLM tokens): scans the local transcript spine
 *      (opening goal, substantive user requests, latest compaction CHECKPOINT,
 *      prior turn milestones, ranked edited files, recent errors, and latest
 *      assistant reply) plus multi-repo Git state & session commits on disk.
 *      Ideal when the prompt cache is already cold so you never pay a 300k–500k
 *      cold miss just to summarize an old chat.
 *   2. Smart Handoff (LLM): sends a strict no-tools `<HANDOFF_PROMPT>` request
 *      to the active conversation via `SendUserCascadeMessage`, then extracts
 *      the generated `<HANDOFF_PROMPT>...</HANDOFF_PROMPT>` block from the
 *      transcript for editing and one-click launch into a fresh chat.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import https from 'node:https';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';

export const SMART_HANDOFF_HEADER = '[Context Monitor Smart Handoff]';
export const DEFAULT_GEMINI_API_MODEL = 'gemini-2.5-flash';
export const GEMINI_API_MODEL_OPTIONS = Object.freeze([
  'gemini-2.5-flash',
  'gemini-flash-latest',
  'gemini-3.5-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.8-flash',
  'gemini-flash-lite-latest',
]);
export const THINKING_LEVEL_BUDGETS = Object.freeze({
  off: 0,
  low: 1024,
  medium: 2048,
  high: 4096,
});
const GEMINI_FALLBACK_MODELS = Object.freeze([
  'gemini-2.5-flash',
  'gemini-flash-latest',
  'gemini-3.5-flash-lite',
]);
const MAX_SPINE_CHARS = 32_000;
const GEMINI_API_TIMEOUT_MS = 35_000;
const MODEL_NAME_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/i;

export function normalizeThinkingLevel(raw, fallback = 'off') {
  const s = String(raw || '').trim().toLowerCase();
  if (s in THINKING_LEVEL_BUDGETS) return s;
  return fallback in THINKING_LEVEL_BUDGETS ? fallback : 'off';
}

export function buildThinkingGenerationConfig(thinkingLevel = 'off') {
  const level = normalizeThinkingLevel(thinkingLevel, 'off');
  const budget = THINKING_LEVEL_BUDGETS[level];
  if (budget <= 0) {
    return {
      level: 'off',
      generationConfig: {
        temperature: 0.2,
        maxOutputTokens: 2048,
        thinkingConfig: { thinkingBudget: 0 },
      },
    };
  }
  return {
    level,
    generationConfig: {
      temperature: 0.2,
      maxOutputTokens: 2048 + budget,
      thinkingConfig: {
        includeThoughts: true,
        thinkingBudget: budget,
      },
    },
  };
}
const TAIL_BYTES = 512 * 1024;
const FULL_SCAN_MAX_BYTES = 24 * 1024 * 1024;
const LARGE_HEAD_BYTES = 128 * 1024;
const LARGE_TAIL_BYTES = 6 * 1024 * 1024;
const HANDOFF_TAG_RE = /<HANDOFF_PROMPT>\s*([\s\S]*?)\s*<\/HANDOFF_PROMPT>/i;
const USER_REQ_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i;
const MD_FILE_LINK_RE = /\[([^\]]+)\]\(file:\/\/[^)]+\)/g;
const FILLER_USER_RE =
  /^(?:ok(?:ay)?|yes|yep|yeah|yup|sure|go|go ahead|proceed|continue|do it|sounds good|looks good|lgtm|nice|great|thanks|thank you|got it|cool|alright|approved|confirm(?:ed)?|let'?s go|let'?s start|let'?s do it|okay\s+let'?s\s+(?:start|go|do\s+(?:it|that|this|those)|add\s+(?:that|this|those)(?:\s+indeed)?|proceed)|ok(?:ay)?\s+(?:proceed|continue|start|go|do\s+it|add\s+those(?:\s+indeed)?))[\s.!?,]*$/i;
const FAILURE_OUTPUT_RE =
  /(?:Command exited with code [1-9]\d*|AssertionError|Traceback \(most recent call last\)|\bFAIL\b|\bFAILED\b|SyntaxError:|TypeError:|ReferenceError:)/;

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

export function isFillerUserMessage(text) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return true;
  if (clean.length <= 48 && FILLER_USER_RE.test(clean)) return true;
  return false;
}

export function stripMarkdownFileUris(text) {
  return String(text || '').replace(MD_FILE_LINK_RE, '`$1`');
}

export function truncateCleanly(text, maxChars) {
  const clean = String(text || '').trim();
  if (!clean || clean.length <= maxChars) return clean;
  const slice = clean.slice(0, maxChars);
  const lastNewline = slice.lastIndexOf('\n');
  if (lastNewline >= Math.floor(maxChars * 0.65)) {
    return `${slice.slice(0, lastNewline).trimEnd()}\n…`;
  }
  const lastSpace = slice.lastIndexOf(' ');
  if (lastSpace >= Math.floor(maxChars * 0.75)) {
    return `${slice.slice(0, lastSpace).trimEnd()}…`;
  }
  return `${slice.trimEnd()}…`;
}

function resolveTranscriptCandidates(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string') return [];
  const candidates = [];
  if (transcriptPath.endsWith('transcript.jsonl')) {
    // Prefer transcript_full.jsonl when present because it preserves full untruncated replies & tags.
    candidates.push(transcriptPath.replace(/transcript\.jsonl$/, 'transcript_full.jsonl'));
  }
  candidates.push(transcriptPath);
  return candidates;
}

function parseJsonlChunk(chunk) {
  const records = [];
  for (const line of chunk.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] !== '{') continue;
    try {
      records.push(JSON.parse(trimmed));
    } catch {
      // Ignore partial boundary line from offset read.
    }
  }
  return records;
}

function readTailRecords(transcriptPath, maxBytes = TAIL_BYTES) {
  for (const filePath of resolveTranscriptCandidates(transcriptPath)) {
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

      const records = parseJsonlChunk(chunk);
      if (records.length > 0) return records;
    } catch {
      // Try next candidate.
    }
  }
  return [];
}

function readTranscriptSpineRecords(transcriptPath) {
  for (const filePath of resolveTranscriptCandidates(transcriptPath)) {
    try {
      const st = statSync(filePath);
      if (!st.isFile() || st.size === 0) continue;

      if (st.size <= FULL_SCAN_MAX_BYTES) {
        const records = parseJsonlChunk(readFileSync(filePath, 'utf-8'));
        if (records.length > 0) return records;
        continue;
      }

      const fd = openSync(filePath, 'r');
      try {
        const headBuf = Buffer.allocUnsafe(LARGE_HEAD_BYTES);
        const headN = readSync(fd, headBuf, 0, LARGE_HEAD_BYTES, 0);
        const tailBuf = Buffer.allocUnsafe(LARGE_TAIL_BYTES);
        const tailN = readSync(fd, tailBuf, 0, LARGE_TAIL_BYTES, Math.max(0, st.size - LARGE_TAIL_BYTES));
        const headRecs = parseJsonlChunk(headBuf.subarray(0, headN).toString('utf-8'));
        const tailRecs = parseJsonlChunk(tailBuf.subarray(0, tailN).toString('utf-8'));
        const combined = [...headRecs, ...tailRecs];
        if (combined.length > 0) return combined;
      } finally {
        closeSync(fd);
      }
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

function summarizeCheckpointContent(raw) {
  const text = stripMarkdownFileUris(String(raw || '')).trim();
  if (!text) return '';

  // Split markdown into heading sections so we skip repeated `# User Requests`
  // boilerplate and extract high-signal Progress / Findings / Constraints.
  const sections = [];
  let currentHeading = '';
  let currentLevel = 0;
  let buf = [];
  const flush = () => {
    const body = buf.join('\n').trim();
    if (currentHeading || body) {
      sections.push({ heading: currentHeading, level: currentLevel, body });
    }
    buf = [];
  };
  for (const line of text.split(/\r?\n/)) {
    const m = /^(#{1,3})\s+(.+?)\s*$/.exec(line);
    if (m) {
      flush();
      currentLevel = m[1].length;
      currentHeading = m[2].trim();
    } else {
      buf.push(line);
    }
  }
  flush();

  const SKIP_SECTION_RE =
    /^(?:resuming from a compaction|user requests|authoritative job docs|execution rules|conversation logs|skills\s*&\s*docs read)$/i;
  const PRIORITY_SECTION_RE =
    /(?:progress|completed|key findings|decisions|errors?\s*&\s*fixes|active context|next steps|commitments|constraints|invariants|task overview)/i;

  let skippingParent = false;
  const prioritized = [];
  const other = [];
  for (const sec of sections) {
    if (PRIORITY_SECTION_RE.test(sec.heading)) {
      skippingParent = false;
      if (sec.body) {
        prioritized.push(`### ${sec.heading}\n${sec.body}`);
      }
      continue;
    }
    if (sec.level === 1) {
      skippingParent = SKIP_SECTION_RE.test(sec.heading);
    }
    if (skippingParent || SKIP_SECTION_RE.test(sec.heading)) continue;
    if (!sec.body) continue;
    const block = sec.heading ? `### ${sec.heading}\n${sec.body}` : sec.body;
    other.push(block);
  }

  const chosen = prioritized.length > 0 ? prioritized : other;
  if (chosen.length === 0) {
    const fallback = text
      .replace(/^#\s*Resuming from a compaction[\s\S]*?(?=^#|\n#)/m, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    return truncateCleanly(fallback, 1100);
  }
  return truncateCleanly(chosen.join('\n\n').replace(/\n{3,}/g, '\n\n'), 1200);
}

function summarizeAssistantLead(raw) {
  const cleaned = stripMarkdownFileUris(String(raw || '')).trim();
  if (!cleaned) return '';
  for (const line of cleaned.split(/\r?\n/)) {
    const t = line.replace(/^#+\s*/, '').replace(/^[-*]\s+/, '').trim();
    if (t.length >= 20) {
      return truncateCleanly(t, 180);
    }
  }
  return truncateCleanly(cleaned.replace(/\s+/g, ' '), 180);
}

function extractFailureSnippet(raw) {
  const text = String(raw || '').trim();
  if (!text || !FAILURE_OUTPUT_RE.test(text)) return '';
  const cleaned = text
    .replace(/^Created At:.*\n?/gm, '')
    .replace(/^Completed At:.*\n?/gm, '')
    .trim();
  const lines = cleaned.split(/\r?\n/).filter((l) => l.trim());
  const tail = lines.slice(-10).join('\n');
  return truncateCleanly(tail, 420);
}

function resolveGitRoot(targetPath, rootCache) {
  if (!targetPath || typeof targetPath !== 'string') return '';
  const probeDir = targetPath.endsWith(sep) ? targetPath : dirname(targetPath);
  const key = existsSync(targetPath) ? (targetPath.includes('.') ? probeDir : targetPath) : probeDir;
  if (rootCache.has(key)) return rootCache.get(key);
  if (!existsSync(key)) {
    rootCache.set(key, '');
    return '';
  }
  const opts = { encoding: 'utf-8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] };
  try {
    const root = execFileSync('git', ['-C', key, 'rev-parse', '--show-toplevel'], opts).trim();
    rootCache.set(key, root);
    return root;
  } catch {
    rootCache.set(key, '');
    return '';
  }
}

function collectGitRepoSnapshot(repoRoot, startedAtMs = 0) {
  if (!repoRoot) return null;
  const opts = { encoding: 'utf-8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] };
  try {
    const branch = execFileSync('git', ['-C', repoRoot, 'rev-parse', '--abbrev-ref', 'HEAD'], opts).trim();
    const head = execFileSync('git', ['-C', repoRoot, 'rev-parse', '--short', 'HEAD'], opts).trim();
    const statusRaw = execFileSync('git', ['-C', repoRoot, 'status', '--short', '--branch'], opts)
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    const branchHeader = statusRaw[0]?.startsWith('##') ? statusRaw[0] : '';
    const dirtyLines = (branchHeader ? statusRaw.slice(1) : statusRaw).slice(0, 12);
    const aheadMatch = /ahead\s+(\d+)/.exec(branchHeader);
    const behindMatch = /behind\s+(\d+)/.exec(branchHeader);
    const ahead = aheadMatch ? Number(aheadMatch[1]) : 0;
    const behind = behindMatch ? Number(behindMatch[1]) : 0;

    let sessionCommits = [];
    if (startedAtMs > 0) {
      const sinceIso = new Date(Math.max(0, startedAtMs - 60_000)).toISOString();
      try {
        const logOut = execFileSync(
          'git',
          ['-C', repoRoot, 'log', '--oneline', '-n', '6', `--since=${sinceIso}`],
          opts
        ).trim();
        if (logOut) sessionCommits = logOut.split(/\r?\n/).filter(Boolean);
      } catch {
        // Ignore git log failure.
      }
    }
    if (sessionCommits.length === 0) {
      try {
        const logOut = execFileSync('git', ['-C', repoRoot, 'log', '--oneline', '-n', '3'], opts).trim();
        if (logOut) sessionCommits = logOut.split(/\r?\n/).filter(Boolean);
      } catch {
        // Ignore git log failure.
      }
    }

    return {
      root: repoRoot,
      name: basename(repoRoot) || repoRoot,
      branch,
      head,
      ahead,
      behind,
      dirtyLines,
      sessionCommits,
    };
  } catch {
    return null;
  }
}

function collectMultiRepoGitSnapshots(workspacePath, filePaths, startedAtMs = 0) {
  const rootCache = new Map();
  const seenRoots = new Set();
  const orderedRoots = [];

  const tryAdd = (p) => {
    if (!p || orderedRoots.length >= 5) return;
    const root = resolveGitRoot(p, rootCache);
    if (root && !seenRoots.has(root)) {
      seenRoots.add(root);
      orderedRoots.push(root);
    }
  };

  if (workspacePath) tryAdd(workspacePath);
  for (const fp of filePaths) {
    tryAdd(fp);
  }

  const repos = [];
  for (const root of orderedRoots) {
    const snap = collectGitRepoSnapshot(root, startedAtMs);
    if (snap) repos.push(snap);
  }
  return repos;
}

function formatRepoRelativePath(absPath, repos) {
  if (!absPath || !Array.isArray(repos) || repos.length === 0) return absPath;
  for (const repo of repos) {
    const rootWithSep = repo.root.endsWith(sep) ? repo.root : `${repo.root}${sep}`;
    if (absPath.startsWith(rootWithSep)) {
      const rel = relative(repo.root, absPath);
      return repos.length > 1 ? `${repo.name}/${rel}` : rel;
    }
  }
  return absPath;
}

/**
 * Copy text to the native OS clipboard without blocking (safe for X11 xclip).
 */
export function copyTextToClipboard(text, options = {}) {
  const payload = String(text || '');
  if (!payload) return { ok: false, method: '', error: 'Empty clipboard text' };

  const platform = options.platform || process.platform;
  const spawnSyncFn = typeof options.spawnSyncFn === 'function' ? options.spawnSyncFn : spawnSync;
  const existsFn = typeof options.existsFn === 'function' ? options.existsFn : existsSync;
  const env = options.env || process.env;

  const tryCmd = (cmd, args) => {
    try {
      const res = spawnSyncFn(cmd, args, {
        input: payload,
        stdio: ['pipe', 'ignore', 'ignore'],
        timeout: 2500,
        windowsHide: true,
        env,
      });
      if (!res?.error && res?.status === 0) {
        return { ok: true, method: cmd };
      }
      return null;
    } catch {
      return null;
    }
  };

  if (platform === 'linux') {
    const candidates = [];
    if (env?.WAYLAND_DISPLAY) {
      candidates.push(['wl-copy', []]);
    }
    if (env?.DISPLAY || !env?.WAYLAND_DISPLAY) {
      const xclipBin = existsFn('/usr/bin/xclip') ? '/usr/bin/xclip' : 'xclip';
      const xselBin = existsFn('/usr/bin/xsel') ? '/usr/bin/xsel' : 'xsel';
      candidates.push([xclipBin, ['-selection', 'clipboard', '-in']]);
      candidates.push([xselBin, ['--clipboard', '--input']]);
    }
    if (!env?.WAYLAND_DISPLAY && existsFn('/usr/bin/wl-copy')) {
      candidates.push(['/usr/bin/wl-copy', []]);
    }
    for (const [cmd, args] of candidates) {
      const hit = tryCmd(cmd, args);
      if (hit) return hit;
    }
    return { ok: false, method: '', error: 'No working Linux clipboard utility (xclip/xsel/wl-copy) found.' };
  }

  if (platform === 'darwin') {
    const hit = tryCmd('pbcopy', []);
    return hit || { ok: false, method: '', error: 'pbcopy failed.' };
  }

  if (platform === 'win32') {
    const hit = tryCmd('clip', []);
    return hit || { ok: false, method: '', error: 'clip failed.' };
  }

  return { ok: false, method: '', error: `Unsupported platform: ${platform}` };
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
 * Build a ultra-compact (< 300 tokens) post-compaction grounding anchor listing
 * current git branch, dirty/modified files, recent commits, and the latest active goal
 * so a freshly compacted agent stays grounded without re-reading the repo.
 */
export function buildCompactionAnchor({
  transcriptPath = '',
  workspacePath = '',
  gitDrift = null,
} = {}) {
  const lines = ['[Post-Compaction Grounding Anchor — Do NOT re-read unchanged files]'];

  const repos = collectMultiRepoGitSnapshots(workspacePath, [], 0);
  if (repos.length > 0) {
    for (const r of repos.slice(0, 3)) {
      const branch = r.branch || 'detached';
      const head = r.headShort ? ` @ ${r.headShort}` : '';
      lines.push(`Repo: ${r.name} (${branch}${head})`);
      if (Array.isArray(r.dirtyFiles) && r.dirtyFiles.length > 0) {
        lines.push(`Dirty/uncommitted (${r.dirtyFiles.length}): ${r.dirtyFiles.slice(0, 12).join(', ')}`);
      }
      if (Array.isArray(r.recentCommits) && r.recentCommits.length > 0) {
        lines.push(`Recent commits: ${r.recentCommits.slice(0, 3).join(' | ')}`);
      }
    }
  } else if (gitDrift?.hasGit) {
    lines.push(
      `Repo branch: ${gitDrift.branch || 'detached'}${gitDrift.headShort ? ` @ ${gitDrift.headShort}` : ''}${gitDrift.dirtyCount ? ` (${gitDrift.dirtyCount} dirty)` : ''}`
    );
    if (Array.isArray(gitDrift.recentSubjects) && gitDrift.recentSubjects.length > 0) {
      lines.push(`Recent commits: ${gitDrift.recentSubjects.slice(0, 3).join(' | ')}`);
    }
  }

  if (transcriptPath) {
    const tail = readTailRecords(transcriptPath, 192 * 1024);
    const edited = [];
    const seen = new Set();
    let lastUser = '';
    for (let i = tail.length - 1; i >= 0; i -= 1) {
      const rec = tail[i];
      if (!lastUser && rec?.type === 'USER_INPUT') {
        const cleaned = cleanUserText(rec.content);
        if (cleaned && !isHandoffRequestText(cleaned) && !isFillerUserMessage(cleaned)) {
          lastUser = truncateCleanly(cleaned.replace(/\s+/g, ' '), 220);
        }
      }
      const tcs = Array.isArray(rec?.tool_calls) ? rec.tool_calls : [];
      for (const tc of tcs) {
        const hit = extractPathFromToolCall(tc);
        if (hit?.isWrite && hit.path && !seen.has(hit.path) && edited.length < 8) {
          seen.add(hit.path);
          edited.push(formatRepoRelativePath(hit.path, repos));
        }
      }
    }
    if (edited.length > 0) {
      lines.push(`Recently edited files: ${edited.join(', ')}`);
    }
    if (lastUser) {
      lines.push(`Active user goal: ${lastUser}`);
    }
  }

  const prompt = lines.join('\n');
  return {
    prompt,
    estTokens: Math.max(1, Math.round(prompt.length / 4)),
  };
}

/**
 * Zero-Token Instant Local Handoff builder.
 * Builds a concise, editable handoff prompt directly from the full local
 * transcript spine + multi-repo git state & session commits.
 */
export function buildInstantLocalHandoff({
  transcriptPath = '',
  workspacePath = '',
  focusTopic = '',
  pendingPrompt = '',
  gitSnapshot = undefined,
} = {}) {
  const records = readTranscriptSpineRecords(transcriptPath);
  let startedAtMs = 0;
  let openingPrompt = '';
  const allSubstantivePrompts = [];
  const allRawPrompts = [];
  const editedStats = new Map(); // path -> { count, lastIdx }
  const readStats = new Map(); // path -> { count, lastIdx }
  const turnEndReplies = [];
  let latestCheckpointRaw = '';
  let lastUserIdx = -1;
  let lastFailureSnippet = '';

  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i];
    if (!rec || typeof rec !== 'object') continue;

    if (!startedAtMs && typeof rec.created_at === 'string') {
      const ts = Date.parse(rec.created_at);
      if (Number.isFinite(ts) && ts > 0) startedAtMs = ts;
    }

    if (rec.type === 'USER_INPUT') {
      const cleaned = cleanUserText(rec.content);
      if (cleaned && !isHandoffRequestText(cleaned)) {
        lastUserIdx = i;
        allRawPrompts.push(cleaned);
        if (!isFillerUserMessage(cleaned)) {
          if (!openingPrompt) openingPrompt = cleaned;
          allSubstantivePrompts.push(cleaned);
        }
      }
    } else if (rec.type === 'CHECKPOINT' && typeof rec.content === 'string' && rec.content.trim()) {
      latestCheckpointRaw = rec.content;
    } else if (
      rec.type === 'PLANNER_RESPONSE' &&
      typeof rec.content === 'string' &&
      rec.content.trim() &&
      !HANDOFF_TAG_RE.test(rec.content)
    ) {
      const hasTools = Array.isArray(rec.tool_calls) && rec.tool_calls.length > 0;
      if (!hasTools || rec.status === 'DONE') {
        turnEndReplies.push({ idx: i, content: rec.content.trim(), hasTools });
      }
    }

    const tcs = Array.isArray(rec.tool_calls) ? rec.tool_calls : [];
    for (const tc of tcs) {
      const hit = extractPathFromToolCall(tc);
      if (!hit) continue;
      const targetMap = hit.isWrite ? editedStats : readStats;
      const prev = targetMap.get(hit.path);
      if (prev) {
        prev.count += 1;
        prev.lastIdx = i;
      } else {
        targetMap.set(hit.path, { count: 1, lastIdx: i });
      }
    }
  }

  // Scan recent tool outputs after last USER_INPUT for unaddressed failure output.
  const scanStart = Math.max(0, lastUserIdx, records.length - 16);
  for (let i = records.length - 1; i >= scanStart; i -= 1) {
    const rec = records[i];
    if (rec?.type === 'GENERIC' && typeof rec.content === 'string') {
      const snippet = extractFailureSnippet(rec.content);
      if (snippet) {
        lastFailureSnippet = snippet;
        break;
      }
    }
  }

  const sortRanked = (map, maxItems, excludeMap = null) =>
    [...map.entries()]
      .filter(([p]) => !excludeMap || !excludeMap.has(p))
      .sort((a, b) => b[1].count - a[1].count || b[1].lastIdx - a[1].lastIdx)
      .slice(0, maxItems)
      .map(([p]) => p);

  const editedFiles = sortRanked(editedStats, 15);
  const readFiles = sortRanked(readStats, 10, editedStats);

  // Pick final assistant reply (prefer last non-tool final reply, else latest reply with content).
  const pureFinalReplies = turnEndReplies.filter((r) => !r.hasTools);
  const replyPool = pureFinalReplies.length > 0 ? pureFinalReplies : turnEndReplies;
  const latestReplyObj = replyPool.length > 0 ? replyPool[replyPool.length - 1] : null;
  const lastAssistantText = latestReplyObj
    ? truncateCleanly(stripMarkdownFileUris(latestReplyObj.content).replace(/\n{3,}/g, '\n\n'), 1800)
    : '';

  // Suppress failure snippet if final assistant reply clearly indicates issues are resolved/passing.
  if (
    lastFailureSnippet &&
    latestReplyObj &&
    /\b(?:all\s+\d+.*(?:pass|fixed)|working trees? (?:is|are) clean|committed locally|issues?.*(?:are|is)\s+fixed)\b/i.test(
      latestReplyObj.content
    )
  ) {
    lastFailureSnippet = '';
  }

  // Build milestone summaries from up to 4 earlier turn-ending replies before the latest one.
  const priorSummaries = [];
  if (replyPool.length > 1) {
    const earlier = replyPool.slice(Math.max(0, replyPool.length - 5), replyPool.length - 1);
    for (const item of earlier) {
      const line = summarizeAssistantLead(item.content);
      if (line) priorSummaries.push(line);
    }
  }

  const checkpointDigest = latestCheckpointRaw ? summarizeCheckpointContent(latestCheckpointRaw) : '';

  // Select opening goal + up to 3 recent unique substantive user requests
  // (deduped against openingPrompt, duplicates from cancelled turns, and pendingPrompt).
  const normPromptKey = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const nextTask = String(pendingPrompt || focusTopic || '').trim();
  const nextTaskKey = normPromptKey(nextTask);
  const openingKey = normPromptKey(openingPrompt);
  const sourcePrompts = allSubstantivePrompts.length > 0 ? allSubstantivePrompts : allRawPrompts;

  const seenPromptKeys = new Set();
  if (nextTaskKey) seenPromptKeys.add(nextTaskKey);

  const recentPrompts = [];
  for (let i = sourcePrompts.length - 1; i >= 0 && recentPrompts.length < 3; i -= 1) {
    const p = sourcePrompts[i];
    const key = normPromptKey(p);
    if (!key || seenPromptKeys.has(key)) continue;
    if (key === openingKey && sourcePrompts.length > 1) continue;
    seenPromptKeys.add(key);
    recentPrompts.unshift(truncateCleanly(p.replace(/\s+/g, ' '), 420));
  }
  const openingPromptClean =
    openingPrompt && openingKey !== nextTaskKey && (recentPrompts.length > 0 || sourcePrompts.length > 1)
      ? truncateCleanly(openingPrompt.replace(/\s+/g, ' '), 420)
      : '';
  // If everything was deduped (e.g., single-turn chat with different focusTopic), keep opening prompt.
  if (!openingPromptClean && recentPrompts.length === 0 && openingPrompt && openingKey !== nextTaskKey) {
    recentPrompts.push(truncateCleanly(openingPrompt.replace(/\s+/g, ' '), 420));
  }

  // Resolve multi-repo git snapshots unless caller explicitly supplied a mock gitSnapshot.
  // Prefer editedFiles only so read-only skill/doc lookups don't pull unrelated repos.
  const useExplicitGit = gitSnapshot !== undefined;
  const repoDiscoveryFiles = editedFiles.length > 0 ? editedFiles : readFiles;
  const discoveredRepos = useExplicitGit
    ? []
    : collectMultiRepoGitSnapshots(workspacePath, repoDiscoveryFiles, startedAtMs);

  const lines = [
    'All required context for continuing this task is provided below. Do NOT search or read transcript.jsonl files from previous conversations.',
    '',
  ];

  if (useExplicitGit) {
    if (workspacePath || gitSnapshot) {
      lines.push('## Workspace');
      if (workspacePath) lines.push(`- Path: \`${workspacePath}\``);
      if (gitSnapshot) {
        lines.push(
          `- Git: \`${gitSnapshot.branch}\` @ \`${gitSnapshot.head}\` (${gitSnapshot.dirtyLines?.length ? `${gitSnapshot.dirtyLines.length} dirty paths` : 'clean'})`
        );
      }
      lines.push('');
    }
  } else if (discoveredRepos.length > 0) {
    lines.push(discoveredRepos.length > 1 ? '## Workspaces & Git State' : '## Workspace & Git State');
    for (const repo of discoveredRepos) {
      const flags = [];
      if (repo.ahead > 0) flags.push(`ahead ${repo.ahead}`);
      if (repo.behind > 0) flags.push(`behind ${repo.behind}`);
      flags.push(repo.dirtyLines.length ? `${repo.dirtyLines.length} dirty` : 'clean');
      lines.push(`- \`${repo.name}\` (\`${repo.root}\`): \`${repo.branch}\` @ \`${repo.head}\` (${flags.join(', ')})`);
      if (repo.sessionCommits.length > 0) {
        lines.push('  - Recent commits:');
        for (const c of repo.sessionCommits) {
          lines.push(`    - \`${c}\``);
        }
      }
      if (repo.dirtyLines.length > 0) {
        lines.push('  - Uncommitted changes:');
        for (const d of repo.dirtyLines) {
          lines.push(`    - \`${d}\``);
        }
      }
    }
    lines.push('');
  } else if (workspacePath) {
    lines.push('## Workspace');
    lines.push(`- Path: \`${workspacePath}\``);
    lines.push('');
  }

  if (openingPromptClean) {
    lines.push('## Original Goal');
    lines.push(`- ${openingPromptClean}`);
    lines.push('');
  }

  if (recentPrompts.length > 0) {
    lines.push('## Recent User Requests');
    for (const p of recentPrompts) {
      lines.push(`- ${p}`);
    }
    lines.push('');
  }

  if (priorSummaries.length > 0) {
    lines.push('## Prior Milestones Completed');
    for (const s of priorSummaries) {
      lines.push(`- ${s}`);
    }
    lines.push('');
  }

  if (checkpointDigest) {
    lines.push('## Earlier Compacted Context');
    lines.push(checkpointDigest);
    lines.push('');
  }

  if (editedFiles.length > 0) {
    lines.push('## Recently Modified Files');
    for (const f of editedFiles) {
      lines.push(`- \`${formatRepoRelativePath(f, discoveredRepos)}\``);
    }
    lines.push('');
  } else if (readFiles.length > 0) {
    lines.push('## Recently Inspected Files');
    for (const f of readFiles) {
      lines.push(`- \`${formatRepoRelativePath(f, discoveredRepos)}\``);
    }
    lines.push('');
  }

  if (useExplicitGit && gitSnapshot && Array.isArray(gitSnapshot.dirtyLines) && gitSnapshot.dirtyLines.length > 0) {
    lines.push('## Current Uncommitted Worktree Changes');
    lines.push('```');
    for (const d of gitSnapshot.dirtyLines) lines.push(d);
    lines.push('```');
    lines.push('');
  }

  if (lastAssistantText) {
    lines.push('## Latest Completed State');
    lines.push(lastAssistantText);
    lines.push('');
  }

  if (lastFailureSnippet) {
    lines.push('## Latest Unresolved Error Output');
    lines.push('```');
    lines.push(lastFailureSnippet);
    lines.push('```');
    lines.push('');
  }

  if (nextTask) {
    lines.push('## Immediate Next Step / Focus');
    lines.push(nextTask);
    lines.push('');
    lines.push('Continue cleanly from this state.');
  } else {
    lines.push('## Immediate Next Step / Focus');
    lines.push('<!-- Review context above and add your next instruction here before sending -->');
  }

  return {
    mode: 'local',
    prompt: lines.join('\n').trim(),
    editedCount: editedFiles.length,
    repoCount: discoveredRepos.length,
    promptCount: recentPrompts.length + (openingPromptClean ? 1 : 0),
    hasCheckpoint: Boolean(checkpointDigest),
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

  let latestThinking = '';
  for (let i = records.length - 1; i > lastReqIdx; i -= 1) {
    const rec = records[i];
    if (rec?.type !== 'PLANNER_RESPONSE') continue;
    if (!latestThinking && typeof rec.thinking === 'string' && rec.thinking.trim()) {
      latestThinking = rec.thinking.trim();
    }
    const content = typeof rec.content === 'string' ? rec.content.trim() : '';
    if (!content) continue;
    const m = HANDOFF_TAG_RE.exec(content);
    if (m && m[1].trim()) {
      return {
        status: 'ready',
        prompt: m[1].trim(),
        thinkingText: latestThinking,
        requestStep: lastReqStep,
        responseStep: Number(rec.step_index ?? i),
      };
    }
    const hasTools = Array.isArray(rec.tool_calls) && rec.tool_calls.length > 0;
    if (!hasTools && rec.status === 'DONE') {
      return {
        status: 'ready',
        prompt: content,
        thinkingText: latestThinking,
        requestStep: lastReqStep,
        responseStep: Number(rec.step_index ?? i),
      };
    }
  }

  return { status: 'generating', prompt: '', thinkingText: latestThinking, requestStep: lastReqStep };
}

/**
 * Resolve local file path for the strictly optional Gemini API polisher config.
 * Stored separately from budget config so keys never enter ETag/snapshot state.
 */
export function resolveHandoffApiConfigPath(options = {}) {
  if (options.configPath) return String(options.configPath);
  if (process.env.CONTEXT_MONITOR_HANDOFF_API_PATH) {
    return String(process.env.CONTEXT_MONITOR_HANDOFF_API_PATH);
  }
  const home = options.homeDir || homedir();
  return join(home, '.gemini', 'config', 'context-monitor-handoff-api.json');
}

export function maskApiKey(key) {
  const s = String(key || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '••••••••';
  return `${s.slice(0, 4)}…${s.slice(-4)}`;
}

function sanitizeModelName(raw) {
  const s = String(raw || '').trim();
  return MODEL_NAME_RE.test(s) ? s : DEFAULT_GEMINI_API_MODEL;
}

export function loadHandoffApiConfig(options = {}) {
  const cfgPath = resolveHandoffApiConfigPath(options);
  const env = options.env || process.env;
  let savedKey = '';
  let savedModel = '';

  try {
    const raw = JSON.parse(readFileSync(cfgPath, 'utf-8'));
    if (raw && typeof raw === 'object') {
      if (typeof raw.apiKey === 'string') savedKey = raw.apiKey.trim();
      if (typeof raw.model === 'string') savedModel = raw.model.trim();
    }
  } catch {
    // Missing or unreadable config is normal when optional API polisher is unused.
  }

  const envKey = String(env?.GEMINI_API_KEY || env?.GOOGLE_API_KEY || '').trim();
  const apiKey = savedKey || envKey;
  const source = savedKey ? 'file' : envKey ? 'env' : 'none';
  const model = sanitizeModelName(savedModel || DEFAULT_GEMINI_API_MODEL);

  return {
    apiKey,
    model,
    source,
    configured: Boolean(apiKey),
    maskedKey: maskApiKey(apiKey),
  };
}

export function getPublicHandoffApiConfig(options = {}) {
  const cfg = loadHandoffApiConfig(options);
  return {
    configured: cfg.configured,
    source: cfg.source,
    maskedKey: cfg.maskedKey,
    model: cfg.model,
  };
}

export function saveHandoffApiConfig(patch = {}, options = {}) {
  const cfgPath = resolveHandoffApiConfigPath(options);
  let existing = { apiKey: '', model: DEFAULT_GEMINI_API_MODEL };
  try {
    const raw = JSON.parse(readFileSync(cfgPath, 'utf-8'));
    if (raw && typeof raw === 'object') {
      existing = {
        apiKey: typeof raw.apiKey === 'string' ? raw.apiKey.trim() : '',
        model: sanitizeModelName(raw.model),
      };
    }
  } catch {
    // Start fresh.
  }

  const next = { ...existing };
  if (patch && typeof patch === 'object') {
    if (patch.clearKey === true) {
      next.apiKey = '';
    } else if (typeof patch.apiKey === 'string') {
      next.apiKey = patch.apiKey.trim();
    }
    if (typeof patch.model === 'string' && patch.model.trim()) {
      next.model = sanitizeModelName(patch.model);
    }
  }

  mkdirSync(dirname(cfgPath), { recursive: true });
  const tmpPath = `${cfgPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf-8', mode: 0o600 });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    // Best-effort on non-POSIX filesystems.
  }
  renameSync(tmpPath, cfgPath);
  return getPublicHandoffApiConfig(options);
}

/**
 * Build a stripped, bounded conversation spine (~8k-32k chars max) for optional
 * external API polishing — never sends raw tool outputs or full 400k logs.
 */
export function buildPolishSpine({
  transcriptPath = '',
  workspacePath = '',
  focusTopic = '',
  pendingPrompt = '',
  gitSnapshot = undefined,
} = {}) {
  const mechanical = buildInstantLocalHandoff({
    transcriptPath,
    workspacePath,
    focusTopic,
    pendingPrompt,
    gitSnapshot,
  });

  const records = readTranscriptSpineRecords(transcriptPath);
  const timeline = [];
  let prevUserNorm = '';
  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i];
    if (!rec || typeof rec !== 'object') continue;
    if (rec.type === 'USER_INPUT') {
      const cleaned = cleanUserText(rec.content);
      const norm = cleaned.replace(/\s+/g, ' ').trim().toLowerCase();
      if (cleaned && norm !== prevUserNorm && !isHandoffRequestText(cleaned) && !isFillerUserMessage(cleaned)) {
        prevUserNorm = norm;
        timeline.push(`USER[#${rec.step_index ?? i}]: ${truncateCleanly(cleaned.replace(/\s+/g, ' '), 500)}`);
      }
    } else if (rec.type === 'CHECKPOINT' && typeof rec.content === 'string' && rec.content.trim()) {
      timeline.push(`CHECKPOINT[#${rec.step_index ?? i}]:\n${summarizeCheckpointContent(rec.content)}`);
    } else if (
      rec.type === 'PLANNER_RESPONSE' &&
      typeof rec.content === 'string' &&
      rec.content.trim() &&
      !(Array.isArray(rec.tool_calls) && rec.tool_calls.length > 0) &&
      !HANDOFF_TAG_RE.test(rec.content)
    ) {
      const cleaned = stripMarkdownFileUris(rec.content).replace(/\n{3,}/g, '\n\n').trim();
      timeline.push(`ASSISTANT[#${rec.step_index ?? i}]: ${truncateCleanly(cleaned, 700)}`);
    }
  }

  // Keep opening context + most recent timeline turns within strict size cap.
  let keptTimeline = timeline;
  if (timeline.length > 26) {
    keptTimeline = [...timeline.slice(0, 4), '... (middle turns omitted) ...', ...timeline.slice(-20)];
  }

  const combined = [
    '=== MECHANICAL SNAPSHOT (AUTHORITATIVE GIT & FILE STATE) ===',
    mechanical.prompt,
    '',
    '=== STRIPPED CONVERSATION SPINE ===',
    keptTimeline.join('\n\n'),
  ].join('\n');

  return {
    mechanical,
    spine: truncateCleanly(combined, MAX_SPINE_CHARS),
  };
}

function formatGeminiHttpError(statusCode, rawBody) {
  let parsed = null;
  try {
    parsed = rawBody ? JSON.parse(rawBody) : null;
  } catch {
    parsed = null;
  }
  const apiMsg = parsed?.error?.message || String(rawBody || '').slice(0, 220) || `HTTP ${statusCode}`;
  if (statusCode === 429) {
    return 'Gemini API rate-limited (429). Kept 0-token local handoff.';
  }
  if (statusCode === 401 || statusCode === 403) {
    return `Gemini API key rejected (HTTP ${statusCode}). Check your optional key.`;
  }
  return `Gemini API error (HTTP ${statusCode}): ${apiMsg}`;
}

function extractPartsFromCandidate(candidate) {
  const parts = candidate?.content?.parts;
  let thinking = '';
  let output = '';
  if (Array.isArray(parts)) {
    for (const p of parts) {
      if (typeof p?.text !== 'string' || !p.text) continue;
      if (p.thought === true) thinking += p.text;
      else output += p.text;
    }
  }
  return { thinking, output };
}

function postGeminiGenerateContent({
  apiKey,
  model,
  body,
  timeoutMs = GEMINI_API_TIMEOUT_MS,
  requestFn = null,
  signal = null,
}) {
  const payloadBuf = Buffer.from(JSON.stringify(body), 'utf-8');
  const reqFn = typeof requestFn === 'function' ? requestFn : https.request.bind(https);
  const path = `/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  return new Promise((resolve) => {
    let settled = false;
    let activeReq = null;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      if (signal && onAbort) {
        try {
          signal.removeEventListener('abort', onAbort);
        } catch {
          // Ignore.
        }
      }
      resolve(val);
    };
    const onAbort = () => {
      try {
        activeReq?.destroy?.();
      } catch {
        // Ignore.
      }
      finish({ ok: false, cancelled: true, error: 'Handoff polish cancelled.' });
    };
    if (signal?.aborted) {
      finish({ ok: false, cancelled: true, error: 'Handoff polish cancelled.' });
      return;
    }
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      const req = reqFn(
        {
          hostname: 'generativelanguage.googleapis.com',
          port: 443,
          path,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
            'Content-Length': payloadBuf.length,
          },
          timeout: timeoutMs,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf-8').trim();
            if (res.statusCode < 200 || res.statusCode >= 300) {
              finish({
                ok: false,
                statusCode: res.statusCode,
                error: formatGeminiHttpError(res.statusCode, raw),
              });
              return;
            }
            let parsed = {};
            try {
              parsed = raw ? JSON.parse(raw) : {};
            } catch {
              parsed = {};
            }
            const { thinking, output } = extractPartsFromCandidate(parsed?.candidates?.[0]);
            finish({
              ok: true,
              statusCode: res.statusCode,
              thinkingText: thinking,
              outputText: output,
              usageMetadata: parsed?.usageMetadata || {},
            });
          });
        }
      );
      activeReq = req;

      req.on('timeout', () => {
        req.destroy();
        finish({ ok: false, error: 'Gemini API request timed out. Kept 0-token local handoff.' });
      });
      req.on('error', (err) => {
        finish({ ok: false, error: `Gemini API request failed: ${err?.message || 'network error'}` });
      });
      req.write(payloadBuf);
      req.end();
    } catch (err) {
      finish({ ok: false, error: `Gemini API request error: ${err?.message || 'unknown error'}` });
    }
  });
}

function streamGeminiGenerateContent({
  apiKey,
  model,
  body,
  timeoutMs = GEMINI_API_TIMEOUT_MS,
  requestFn = null,
  signal = null,
  onProgress = null,
}) {
  const payloadBuf = Buffer.from(JSON.stringify(body), 'utf-8');
  const reqFn = typeof requestFn === 'function' ? requestFn : https.request.bind(https);
  const path = `/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;

  return new Promise((resolve) => {
    let settled = false;
    let activeReq = null;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      if (signal && onAbort) {
        try {
          signal.removeEventListener('abort', onAbort);
        } catch {
          // Ignore.
        }
      }
      resolve(val);
    };
    const onAbort = () => {
      try {
        activeReq?.destroy?.();
      } catch {
        // Ignore.
      }
      finish({ ok: false, cancelled: true, error: 'Handoff polish cancelled.' });
    };
    if (signal?.aborted) {
      finish({ ok: false, cancelled: true, error: 'Handoff polish cancelled.' });
      return;
    }
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      const req = reqFn(
        {
          hostname: 'generativelanguage.googleapis.com',
          port: 443,
          path,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
            'Content-Length': payloadBuf.length,
          },
          timeout: timeoutMs,
        },
        (res) => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            const errChunks = [];
            res.on('data', (c) => errChunks.push(c));
            res.on('end', () => {
              const rawErr = Buffer.concat(errChunks).toString('utf-8').trim();
              finish({
                ok: false,
                statusCode: res.statusCode,
                error: formatGeminiHttpError(res.statusCode, rawErr),
              });
            });
            return;
          }

          let sseBuf = '';
          let thinkingText = '';
          let outputText = '';
          let usageMetadata = {};

          const handleLine = (line) => {
            if (!line.startsWith('data:')) return;
            const raw = line.slice(5).trim();
            if (!raw || raw === '[DONE]') return;
            try {
              const obj = JSON.parse(raw);
              if (obj?.usageMetadata) usageMetadata = obj.usageMetadata;
              const delta = extractPartsFromCandidate(obj?.candidates?.[0]);
              if (delta.thinking) thinkingText += delta.thinking;
              if (delta.output) outputText += delta.output;
              if ((delta.thinking || delta.output) && typeof onProgress === 'function') {
                onProgress({
                  phase: outputText ? 'generating' : 'thinking',
                  model,
                  thinkingText,
                  outputText,
                  usage: {
                    inputTokens: Number(usageMetadata.promptTokenCount) || 0,
                    outputTokens: Number(usageMetadata.candidatesTokenCount) || 0,
                    thinkingTokens: Number(usageMetadata.thoughtsTokenCount) || 0,
                  },
                });
              }
            } catch {
              // Ignore malformed SSE event line.
            }
          };

          res.on('data', (chunk) => {
            sseBuf += chunk.toString('utf-8');
            const lines = sseBuf.split(/\r?\n/);
            sseBuf = lines.pop() || '';
            for (const line of lines) {
              handleLine(line);
            }
          });
          res.on('end', () => {
            if (sseBuf.trim()) handleLine(sseBuf.trim());
            finish({
              ok: true,
              statusCode: res.statusCode,
              thinkingText,
              outputText,
              usageMetadata,
            });
          });
        }
      );
      activeReq = req;

      req.on('timeout', () => {
        req.destroy();
        finish({ ok: false, error: 'Gemini API request timed out. Kept 0-token local handoff.' });
      });
      req.on('error', (err) => {
        finish({ ok: false, error: `Gemini API request failed: ${err?.message || 'network error'}` });
      });
      req.write(payloadBuf);
      req.end();
    } catch (err) {
      finish({ ok: false, error: `Gemini API request error: ${err?.message || 'unknown error'}` });
    }
  });
}

/**
 * Strictly optional external Gemini API polisher.
 * Uses the user's own free/personal Gemini API key on the stripped conversation
 * spine (zero Antigravity quota used). Always returns `fallbackPrompt` on error.
 */
export async function polishHandoffWithGeminiApi({
  transcriptPath = '',
  workspacePath = '',
  focusTopic = '',
  pendingPrompt = '',
  gitSnapshot = undefined,
  apiKey = '',
  model = '',
  thinkingLevel = 'off',
  stream = false,
  onProgress = null,
  signal = null,
  configPath = '',
  homeDir = '',
  env = process.env,
  requestFn = null,
  timeoutMs = GEMINI_API_TIMEOUT_MS,
} = {}) {
  const { mechanical, spine } = buildPolishSpine({
    transcriptPath,
    workspacePath,
    focusTopic,
    pendingPrompt,
    gitSnapshot,
  });

  const cfg = loadHandoffApiConfig({ configPath, homeDir, env });
  const effectiveKey = String(apiKey || cfg.apiKey || '').trim();
  const effectiveModel = sanitizeModelName(model || cfg.model || DEFAULT_GEMINI_API_MODEL);
  const { level: effectiveThinking, generationConfig } = buildThinkingGenerationConfig(thinkingLevel);

  if (!effectiveKey) {
    return {
      ok: false,
      configured: false,
      model: effectiveModel,
      thinkingLevel: effectiveThinking,
      error: 'Optional Gemini API key is not configured.',
      fallbackPrompt: mechanical.prompt,
    };
  }

  const instruction = [
    'You are distilling a coding session spine into a crisp, self-contained handoff prompt for a fresh AI coding chat.',
    'Rules:',
    '1. First line MUST be exactly: All required context for continuing this task is provided below. Do NOT search or read transcript.jsonl files from previous conversations.',
    '2. Preserve exact workspace paths, repo names, git branches/commit hashes, and key file paths from the mechanical snapshot verbatim.',
    '3. Keep it compact (~350-650 words): sections for Workspaces & Git State, Completed Work & Decisions, Key Constraints / Rejected Paths (if any), Relevant Files, and Immediate Next Step.',
    '4. Drop chatter, redundant status updates, and superseded attempts unless knowing why something was rejected prevents repeating a bug.',
    '5. Output ONLY the ready-to-paste markdown handoff prompt (no preamble, no outer code fences).',
  ].join('\n');

  const candidateModels = [effectiveModel];
  for (const fb of GEMINI_FALLBACK_MODELS) {
    if (!candidateModels.includes(fb)) candidateModels.push(fb);
  }

  let res = null;
  let usedModel = effectiveModel;
  const maxAttempts = typeof requestFn === 'function' ? candidateModels.length : Math.min(3, candidateModels.length);
  for (let i = 0; i < maxAttempts; i += 1) {
    if (signal?.aborted) {
      res = { ok: false, cancelled: true, error: 'Handoff polish cancelled.' };
      break;
    }
    usedModel = candidateModels[i];
    const reqBody = {
      systemInstruction: { parts: [{ text: instruction }] },
      contents: [{ role: 'user', parts: [{ text: spine }] }],
      generationConfig,
    };
    const transportFn = stream ? streamGeminiGenerateContent : postGeminiGenerateContent;
    res = await transportFn({
      apiKey: effectiveKey,
      model: usedModel,
      timeoutMs,
      requestFn,
      signal,
      onProgress,
      body: reqBody,
    });
    if (res.ok || res.cancelled) break;
    // Retry on transient overload (503), retired/missing model (404), or timeout;
    // stop immediately on auth errors (401/403) or rate limit (429).
    const retryable =
      res.statusCode === 503 ||
      res.statusCode === 404 ||
      (!res.statusCode && /timed out/i.test(String(res.error || '')));
    if (!retryable) break;
  }

  if (!res?.ok) {
    return {
      ok: false,
      configured: true,
      cancelled: Boolean(res?.cancelled),
      model: usedModel,
      thinkingLevel: effectiveThinking,
      error: res?.error || 'Gemini API request failed. Kept 0-token local handoff.',
      fallbackPrompt: mechanical.prompt,
    };
  }

  let polished = String(res.outputText || '')
    .trim()
    .replace(/^```(?:markdown|md)?\s*\n/i, '')
    .replace(/\n```\s*$/i, '')
    .trim();
  const thinkingText = String(res.thinkingText || '').trim();

  if (!polished) {
    return {
      ok: false,
      configured: true,
      model: usedModel,
      thinkingLevel: effectiveThinking,
      thinkingText,
      error: 'Gemini API returned an empty response. Kept 0-token local handoff.',
      fallbackPrompt: mechanical.prompt,
    };
  }

  if (!/Do NOT search or read transcript\.jsonl/i.test(polished)) {
    polished =
      'All required context for continuing this task is provided below. Do NOT search or read transcript.jsonl files from previous conversations.\n\n' +
      polished;
  }

  const um = res.usageMetadata || {};
  return {
    ok: true,
    configured: true,
    mode: 'api',
    model: usedModel,
    thinkingLevel: effectiveThinking,
    fallbackUsed: usedModel !== effectiveModel,
    prompt: polished,
    thinkingText,
    spineChars: spine.length,
    usage: {
      inputTokens: Number(um.promptTokenCount) || 0,
      outputTokens: Number(um.candidatesTokenCount) || 0,
      thinkingTokens: Number(um.thoughtsTokenCount) || 0,
    },
  };
}
