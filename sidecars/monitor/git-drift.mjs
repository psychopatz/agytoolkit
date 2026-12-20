/**
 * Lightweight, mtime-cached Git Repository Drift Tracker (zero dependencies).
 *
 * Detects when commits were created outside the active conversation (commits
 * newer than the conversation's last active timestamp) and tracks branch/dirty
 * state while keeping steady-state 1.2s polling O(1) via `.git/HEAD`,
 * `.git/logs/HEAD`, and `.git/index` mtime checks.
 */
import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const MIN_RECHECK_MS = 2000;
const DIRTY_RECHECK_MS = 10_000;

export function findGitRoot(startPath, existsFn = existsSync) {
  if (!startPath || typeof startPath !== 'string') return '';
  let curr = startPath.trim();
  if (!curr) return '';
  try {
    const st = statSync(curr);
    if (!st.isDirectory()) curr = dirname(curr);
  } catch {
    curr = dirname(curr);
  }

  for (let i = 0; i < 16; i += 1) {
    if (existsFn(join(curr, '.git'))) return curr;
    const parent = dirname(curr);
    if (!parent || parent === curr) break;
    curr = parent;
  }
  return '';
}

function getGitSignature(repoRoot) {
  const mtimeOf = (rel) => {
    try {
      return Math.floor(statSync(join(repoRoot, rel)).mtimeMs || 0);
    } catch {
      return 0;
    }
  };
  return `${mtimeOf('.git/HEAD')}:${mtimeOf('.git/logs/HEAD')}:${mtimeOf('.git/index')}`;
}

export function computeDriftFromCommits(commits, lastActiveMs) {
  if (!Array.isArray(commits) || commits.length === 0 || !Number.isFinite(lastActiveMs) || lastActiveMs <= 0) {
    return { commitsBehind: 0, recentSubjects: [] };
  }
  const newer = [];
  // Grace window of 10s so a commit made by the agent on its very last step doesn't count as drift.
  const cutoff = lastActiveMs + 10_000;
  for (const c of commits) {
    if (c.tsMs > cutoff) {
      newer.push(c);
    } else {
      break;
    }
  }
  return {
    commitsBehind: newer.length,
    recentSubjects: newer.slice(0, 3).map((c) => `${c.short} ${c.subject}`),
  };
}

export function createGitDriftTracker(options = {}) {
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const execFileFn = options.execFileFn || execFile;
  const rootCache = new Map();
  const repoCache = new Map();

  function resolveRoot(pathHint) {
    if (!pathHint) return '';
    if (rootCache.has(pathHint)) return rootCache.get(pathHint);
    const root = findGitRoot(pathHint, options.existsFn || existsSync);
    rootCache.set(pathHint, root);
    if (rootCache.size > 256) {
      rootCache.delete(rootCache.keys().next().value);
    }
    return root;
  }

  function refreshRepoAsync(repoRoot, sig) {
    const rec = repoCache.get(repoRoot);
    if (!rec || rec.refreshing) return;
    rec.refreshing = true;

    execFileFn(
      'git',
      ['-C', repoRoot, '--no-pager', 'log', '-n', '40', '--format=%H%x1f%h%x1f%ct%x1f%s', 'HEAD'],
      { encoding: 'utf-8', timeout: 3000, maxBuffer: 512 * 1024 },
      (logErr, logOut) => {
        const commits = [];
        if (!logErr && logOut) {
          for (const line of String(logOut).trim().split(/\r?\n/)) {
            if (!line) continue;
            const parts = line.split('\x1f');
            if (parts.length < 4) continue;
            const tsMs = Number.parseInt(parts[2], 10) * 1000;
            if (!Number.isFinite(tsMs)) continue;
            commits.push({
              hash: parts[0].trim(),
              short: parts[1].trim(),
              tsMs,
              subject: parts[3].trim(),
            });
          }
        }

        execFileFn(
          'git',
          ['-C', repoRoot, 'status', '--porcelain=v1', '-b'],
          { encoding: 'utf-8', timeout: 3000, maxBuffer: 512 * 1024 },
          (stErr, stOut) => {
            let branch = rec.branch || '';
            let dirtyCount = rec.dirtyCount || 0;
            if (!stErr && typeof stOut === 'string') {
              const lines = stOut.split(/\r?\n/).filter(Boolean);
              if (lines[0] && lines[0].startsWith('## ')) {
                const headSpec = lines[0].slice(3).trim();
                branch = headSpec.split('...')[0].replace(/^HEAD \(no branch\)$/, 'detached').trim();
                dirtyCount = Math.max(0, lines.length - 1);
              } else {
                dirtyCount = lines.length;
              }
            }

            const now = nowFn();
            repoCache.set(repoRoot, {
              signature: sig,
              branch,
              headShort: commits[0]?.short || rec.headShort || '',
              commits: commits.length > 0 ? commits : rec.commits,
              dirtyCount,
              refreshing: false,
              checkedAtMs: now,
              statusCheckedAtMs: now,
            });
          }
        );
      }
    );
  }

  function getDrift(pathHint, lastActiveMs = 0) {
    const repoRoot = resolveRoot(pathHint);
    if (!repoRoot) return null;

    const now = nowFn();
    const existing = repoCache.get(repoRoot);
    if (!existing) {
      const sig = getGitSignature(repoRoot);
      const seed = {
        signature: sig,
        branch: '',
        headShort: '',
        commits: [],
        dirtyCount: 0,
        refreshing: false,
        checkedAtMs: now,
        statusCheckedAtMs: 0,
      };
      repoCache.set(repoRoot, seed);
      refreshRepoAsync(repoRoot, sig);
      return {
        hasGit: true,
        repoName: basename(repoRoot),
        repoRoot,
        branch: '',
        headShort: '',
        dirtyCount: 0,
        commitsBehind: 0,
        recentSubjects: [],
        loading: true,
      };
    }

    if (now - existing.checkedAtMs >= MIN_RECHECK_MS) {
      const sig = getGitSignature(repoRoot);
      existing.checkedAtMs = now;
      if (sig !== existing.signature || now - existing.statusCheckedAtMs >= DIRTY_RECHECK_MS) {
        refreshRepoAsync(repoRoot, sig);
      }
    }

    const drift = computeDriftFromCommits(existing.commits, lastActiveMs);
    return {
      hasGit: true,
      repoName: basename(repoRoot),
      repoRoot,
      branch: existing.branch,
      headShort: existing.headShort,
      dirtyCount: existing.dirtyCount,
      commitsBehind: drift.commitsBehind,
      recentSubjects: drift.recentSubjects,
      loading: false,
    };
  }

  return { getDrift, resolveRoot };
}

export function getGitDriftSignature(drift) {
  if (!drift || !drift.hasGit) return 'none';
  return `${drift.repoName}:${drift.branch}:${drift.headShort}:${drift.dirtyCount}:${drift.commitsBehind}`;
}
