/**
 * Dedicated Storage Health Scanner & Safe Temp/Orphan Cleaner for Context Monitor.
 *
 * Strictly zero-dependency (Node.js 18+ built-ins).
 * - Walks `brain/<uuid>` and `conversations/<uuid>.db*` completely (no silent truncation)
 *   with per-directory mtime caching so repeated refreshes are near-instant.
 * - Rolls child subagents / swarm workers up into parent session trees using
 *   `conversation_summaries.db` so orchestrator sessions show their real footprint.
 * - Provides confirm-gated, safety-bounded cleanup ONLY for disposable folders
 *   (`scratch/`, `browser_sandbox/`, `.tempmediaStorage/`), old background task logs
 *   (`.system_generated/tasks/*.log`), stale sidecar events, and verified orphans.
 *   Never touches active conversations, RUNNING agents, or valid `conversations/*.db`.
 */
import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { lstat, readdir, rm, stat, statfs, unlink } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { readSummariesDatabase } from './stats-sqlite.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DB_FILE_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.db(-wal|-shm)?$/i;

const SCRATCH_DIR_NAMES = Object.freeze(['scratch', 'browser_sandbox', '.tempmediaStorage']);
const MEDIA_DIR_NAMES = new Set(['.user_uploaded', 'browser_evidence']);
const DAY_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_SCRATCH_MIN_AGE_DAYS = 3;
export const DEFAULT_TASK_LOG_MIN_AGE_DAYS = 7;
export const DEFAULT_ORPHAN_MIN_AGE_HOURS = 24;

function isInsideRoot(rootDir, targetPath) {
  const r = resolve(rootDir);
  const t = resolve(targetPath);
  return t !== r && t.startsWith(r.endsWith(sep) ? r : `${r}${sep}`);
}

async function safeStatMtime(p) {
  try {
    const st = await stat(p);
    return { mtimeMs: Math.trunc(st.mtimeMs), isDir: st.isDirectory(), size: st.size };
  } catch {
    return null;
  }
}

async function walkBytes(dirPath) {
  let bytes = 0;
  let files = 0;
  let maxMtimeMs = 0;
  const stack = [dirPath];
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries;
    try {
      entries = await readdir(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const full = join(cur, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile()) {
        try {
          const st = await lstat(full);
          bytes += st.size;
          files += 1;
          if (st.mtimeMs > maxMtimeMs) maxMtimeMs = st.mtimeMs;
        } catch {
          // Ignore transient files.
        }
      }
    }
  }
  return { bytes, files, maxMtimeMs };
}

async function scanSingleBrainConv(convDir, dirCache) {
  const rootSt = await safeStatMtime(convDir);
  if (!rootSt || !rootSt.isDir) return null;

  const sgDir = join(convDir, '.system_generated');
  const tasksDir = join(sgDir, 'tasks');
  const scratchDir = join(convDir, 'scratch');
  const sandboxDir = join(convDir, 'browser_sandbox');
  const [sgSt, tasksSt, scrSt, sbSt] = await Promise.all([
    safeStatMtime(sgDir),
    safeStatMtime(tasksDir),
    safeStatMtime(scratchDir),
    safeStatMtime(sandboxDir),
  ]);

  const sig = [
    rootSt.mtimeMs,
    sgSt?.mtimeMs || 0,
    tasksSt?.mtimeMs || 0,
    scrSt?.mtimeMs || 0,
    sbSt?.mtimeMs || 0,
  ].join(':');

  const cached = dirCache?.get(convDir);
  if (cached && cached.sig === sig) {
    return cached.data;
  }

  let totalBytes = 0;
  let totalFiles = 0;
  let systemBytes = 0;
  let tasksBytes = 0;
  let tasksFiles = 0;
  let scratchBytes = 0;
  let scratchFiles = 0;
  let mediaBytes = 0;
  let maxMtimeMs = rootSt.mtimeMs;

  let topEntries;
  try {
    topEntries = await readdir(convDir, { withFileTypes: true });
  } catch {
    return null;
  }

  for (const ent of topEntries) {
    const full = join(convDir, ent.name);
    if (ent.isFile()) {
      try {
        const st = await lstat(full);
        totalBytes += st.size;
        totalFiles += 1;
        mediaBytes += st.size;
        if (st.mtimeMs > maxMtimeMs) maxMtimeMs = st.mtimeMs;
      } catch {
        // Ignore transient file.
      }
      continue;
    }
    if (!ent.isDirectory()) continue;

    if (ent.name === '.system_generated') {
      let sgEntries;
      try {
        sgEntries = await readdir(full, { withFileTypes: true });
      } catch {
        sgEntries = [];
      }
      for (const sEnt of sgEntries) {
        const sFull = join(full, sEnt.name);
        if (sEnt.isFile()) {
          try {
            const st = await lstat(sFull);
            totalBytes += st.size;
            totalFiles += 1;
            systemBytes += st.size;
            if (st.mtimeMs > maxMtimeMs) maxMtimeMs = st.mtimeMs;
          } catch {
            // Ignore.
          }
        } else if (sEnt.isDirectory()) {
          if (sEnt.name === 'tasks') {
            let tEntries;
            try {
              tEntries = await readdir(sFull, { withFileTypes: true });
            } catch {
              tEntries = [];
            }
            for (const tEnt of tEntries) {
              const tFull = join(sFull, tEnt.name);
              if (tEnt.isFile()) {
                try {
                  const st = await lstat(tFull);
                  totalBytes += st.size;
                  totalFiles += 1;
                  if (st.mtimeMs > maxMtimeMs) maxMtimeMs = st.mtimeMs;
                  if (tEnt.name.endsWith('.log')) {
                    tasksBytes += st.size;
                    tasksFiles += 1;
                  } else {
                    systemBytes += st.size;
                  }
                } catch {
                  // Ignore.
                }
              } else if (tEnt.isDirectory()) {
                const w = await walkBytes(tFull);
                totalBytes += w.bytes;
                totalFiles += w.files;
                systemBytes += w.bytes;
                if (w.maxMtimeMs > maxMtimeMs) maxMtimeMs = w.maxMtimeMs;
              }
            }
          } else {
            const w = await walkBytes(sFull);
            totalBytes += w.bytes;
            totalFiles += w.files;
            systemBytes += w.bytes;
            if (w.maxMtimeMs > maxMtimeMs) maxMtimeMs = w.maxMtimeMs;
          }
        }
      }
    } else if (SCRATCH_DIR_NAMES.includes(ent.name)) {
      const w = await walkBytes(full);
      totalBytes += w.bytes;
      totalFiles += w.files;
      scratchBytes += w.bytes;
      scratchFiles += w.files;
      if (w.maxMtimeMs > maxMtimeMs) maxMtimeMs = w.maxMtimeMs;
    } else if (MEDIA_DIR_NAMES.has(ent.name)) {
      const w = await walkBytes(full);
      totalBytes += w.bytes;
      totalFiles += w.files;
      mediaBytes += w.bytes;
      if (w.maxMtimeMs > maxMtimeMs) maxMtimeMs = w.maxMtimeMs;
    } else {
      const w = await walkBytes(full);
      totalBytes += w.bytes;
      totalFiles += w.files;
      mediaBytes += w.bytes;
      if (w.maxMtimeMs > maxMtimeMs) maxMtimeMs = w.maxMtimeMs;
    }
  }

  const data = {
    bytes: totalBytes,
    files: totalFiles,
    systemBytes,
    tasksBytes,
    tasksFiles,
    scratchBytes,
    scratchFiles,
    mediaBytes,
    maxMtimeMs,
  };
  if (dirCache) {
    dirCache.set(convDir, { sig, data });
    if (dirCache.size > 2048) {
      dirCache.delete(dirCache.keys().next().value);
    }
  }
  return data;
}

async function readDiskSpace(targetDir) {
  if (typeof statfs !== 'function' || !targetDir) return null;
  try {
    const info = await statfs(targetDir);
    const bsize = Number(info.bsize) || 4096;
    const totalBytes = Math.max(0, Number(info.blocks) * bsize);
    const availBytes = Math.max(0, Number(info.bavail) * bsize);
    const freeBytes = Math.max(0, Number(info.bfree) * bsize);
    if (!(totalBytes > 0)) return null;
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    const usedPct = Math.round((usedBytes / totalBytes) * 1000) / 10;
    return { totalBytes, freeBytes, availBytes, usedBytes, usedPct };
  } catch {
    return null;
  }
}

/**
 * Perform a complete, accurate storage health scan across `brain/`, `conversations/`,
 * `events/`, and `sidecar_data`, returning category breakdown, grouped session trees,
 * flat per-conversation rankings, orphan counts, and reclaimable temp totals.
 */
export async function scanStorageHealth(options = {}) {
  const nowMs = typeof options.now === 'function' ? options.now() : Date.now();
  const antigravityDir = String(options.antigravityDir || '').trim();
  const brainDir = options.brainDir || join(antigravityDir, 'brain');
  const conversationsDir = options.conversationsDir || join(antigravityDir, 'conversations');
  const summariesDbPath = options.summariesDbPath || join(antigravityDir, 'conversation_summaries.db');
  const dataDir = options.dataDir || join(antigravityDir, 'sidecar_data', 'context-monitor', 'monitor', 'data');
  const eventsDir = options.eventsDir || join(antigravityDir, 'sidecar_data', 'context-monitor', 'monitor', 'events');
  const activeConvId = String(options.activeConvId || '').trim().toLowerCase();
  const scratchMinAgeDays = Math.max(0, Number(options.scratchMinAgeDays ?? DEFAULT_SCRATCH_MIN_AGE_DAYS));
  const taskMinAgeDays = Math.max(0, Number(options.taskMinAgeDays ?? DEFAULT_TASK_LOG_MIN_AGE_DAYS));
  const orphanMinAgeHours = Math.max(1, Number(options.orphanMinAgeHours ?? DEFAULT_ORPHAN_MIN_AGE_HOURS));
  const dirCache = options.dirCache instanceof Map ? options.dirCache : null;

  const summaries = readSummariesDatabase(summariesDbPath);
  const hasSummariesDb = summaries.size > 0;

  // 1. Scan conversations/*.db (+ -wal/-shm)
  const dbByConv = new Map();
  let convTotalBytes = 0;
  let convTotalFiles = 0;
  try {
    const entries = await readdir(conversationsDir, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      const m = DB_FILE_RE.exec(ent.name);
      if (!m) continue;
      try {
        const st = await lstat(join(conversationsDir, ent.name));
        const id = m[1].toLowerCase();
        convTotalBytes += st.size;
        convTotalFiles += 1;
        const prev = dbByConv.get(id) || { bytes: 0, files: 0, maxMtimeMs: 0 };
        prev.bytes += st.size;
        prev.files += 1;
        if (st.mtimeMs > prev.maxMtimeMs) prev.maxMtimeMs = st.mtimeMs;
        dbByConv.set(id, prev);
      } catch {
        // Skip transient file.
      }
    }
  } catch {
    // Missing or unreadable conversationsDir.
  }

  // 2. Scan brain/<uuid> completely (cached per folder mtime)
  const brainByConv = new Map();
  let brainTotalBytes = 0;
  let brainTotalFiles = 0;
  let totalSystemBytes = 0;
  let totalTasksBytes = 0;
  let totalTasksFiles = 0;
  let totalScratchBytes = 0;
  let totalMediaBytes = 0;
  try {
    const entries = await readdir(brainDir, { withFileTypes: true });
    const convIds = entries
      .filter((e) => e.isDirectory() && UUID_RE.test(e.name))
      .map((e) => e.name);
    const BATCH = 16;
    for (let i = 0; i < convIds.length; i += BATCH) {
      const slice = convIds.slice(i, i + BATCH);
      const results = await Promise.all(
        slice.map(async (name) => ({
          id: name.toLowerCase(),
          stats: await scanSingleBrainConv(join(brainDir, name), dirCache),
        }))
      );
      for (const { id, stats } of results) {
        if (!stats) continue;
        brainByConv.set(id, stats);
        brainTotalBytes += stats.bytes;
        brainTotalFiles += stats.files;
        totalSystemBytes += stats.systemBytes;
        totalTasksBytes += stats.tasksBytes;
        totalTasksFiles += stats.tasksFiles;
        totalScratchBytes += stats.scratchBytes;
        totalMediaBytes += stats.mediaBytes;
      }
    }
  } catch {
    // Missing or unreadable brainDir.
  }

  // 3. Scan events/, sidecar_data, and SSD free space in parallel
  const [eventsStats, sidecarStats, disk] = await Promise.all([
    walkBytes(eventsDir),
    walkBytes(dataDir),
    readDiskSpace(antigravityDir || brainDir),
  ]);

  const gzActive = (() => {
    try {
      return Boolean(
        existsSync(join(dataDir, 'stats-scan-cache.json.gz')) ||
          existsSync(join(dataDir, 'stats-history-archive.json.gz'))
      );
    } catch {
      return false;
    }
  })();

  // 4. Build per-conversation records & reclaimable estimates
  const scratchCutoffMs = nowMs - scratchMinAgeDays * DAY_MS;
  const taskCutoffMs = nowMs - taskMinAgeDays * DAY_MS;
  const orphanCutoffMs = nowMs - orphanMinAgeHours * 3600 * 1000;

  const allIds = new Set([...dbByConv.keys(), ...brainByConv.keys()]);
  const flatItems = [];
  const itemById = new Map();

  let reclaimableScratchBytes = 0;
  let reclaimableScratchConvs = 0;
  let reclaimableTasksBytes = 0;
  let reclaimableTasksFiles = 0;
  let reclaimableTasksConvs = 0;
  let orphanBytes = 0;
  let orphanCount = 0;
  let subagentBytes = 0;
  let subagentCount = 0;

  for (const id of allIds) {
    const dbInfo = dbByConv.get(id) || { bytes: 0, files: 0, maxMtimeMs: 0 };
    const brInfo = brainByConv.get(id) || {
      bytes: 0,
      files: 0,
      systemBytes: 0,
      tasksBytes: 0,
      tasksFiles: 0,
      scratchBytes: 0,
      scratchFiles: 0,
      mediaBytes: 0,
      maxMtimeMs: 0,
    };
    const meta = summaries.get(id) || null;
    const totalBytes = dbInfo.bytes + brInfo.bytes;
    const lastModifiedMs = Math.max(
      meta?.lastModifiedMs || 0,
      dbInfo.maxMtimeMs || 0,
      brInfo.maxMtimeMs || 0
    );
    const isRunning = Boolean(meta && /RUNNING|GENERATING|PENDING|QUEUED/i.test(meta.status || ''));
    const isActive = Boolean(activeConvId && id === activeConvId);
    const isChild = Boolean(meta?.parentConversationId);
    const isOrphan = Boolean(hasSummariesDb && !meta && !isActive && lastModifiedMs > 0 && lastModifiedMs < orphanCutoffMs);

    const canCleanScratch = Boolean(
      !isActive && !isRunning && brInfo.scratchBytes > 0 && lastModifiedMs > 0 && lastModifiedMs < scratchCutoffMs
    );
    const canCleanTasks = Boolean(
      !isActive && !isRunning && brInfo.tasksBytes > 0 && lastModifiedMs > 0 && lastModifiedMs < taskCutoffMs
    );

    if (canCleanScratch) {
      reclaimableScratchBytes += brInfo.scratchBytes;
      reclaimableScratchConvs += 1;
    }
    if (canCleanTasks) {
      reclaimableTasksBytes += brInfo.tasksBytes;
      reclaimableTasksFiles += brInfo.tasksFiles;
      reclaimableTasksConvs += 1;
    }
    if (isOrphan) {
      orphanBytes += totalBytes;
      orphanCount += 1;
    }
    if (isChild) {
      subagentBytes += totalBytes;
      subagentCount += 1;
    }

    const title =
      meta?.title ||
      (meta?.agentName ? `[${meta.agentName}]` : isOrphan ? `Orphan ${id.slice(0, 8)}` : `Untitled ${id.slice(0, 8)}`);

    const rec = {
      id,
      title,
      role: meta?.agentName || '',
      parentId: meta?.parentConversationId || '',
      isChild,
      isRunning,
      isActive,
      isOrphan,
      stepCount: meta?.stepCount || 0,
      lastModifiedMs,
      totalBytes,
      dbBytes: dbInfo.bytes,
      brainBytes: brInfo.bytes,
      systemBytes: brInfo.systemBytes,
      tasksBytes: brInfo.tasksBytes,
      tasksFiles: brInfo.tasksFiles,
      scratchBytes: brInfo.scratchBytes,
      mediaBytes: brInfo.mediaBytes,
      reclaimableBytes:
        (canCleanScratch ? brInfo.scratchBytes : 0) +
        (canCleanTasks ? brInfo.tasksBytes : 0) +
        (isOrphan ? totalBytes : 0),
    };
    flatItems.push(rec);
    itemById.set(id, rec);
  }

  // 5. Roll children up into root session trees
  const treeMap = new Map();
  const resolveRootId = (id) => {
    let cur = id;
    const seen = new Set([cur]);
    for (let hop = 0; hop < 6; hop += 1) {
      const parent = itemById.get(cur)?.parentId || summaries.get(cur)?.parentConversationId || '';
      if (!parent || seen.has(parent)) break;
      seen.add(parent);
      cur = parent;
    }
    return cur;
  };

  for (const item of flatItems) {
    const rootId = resolveRootId(item.id);
    let tree = treeMap.get(rootId);
    if (!tree) {
      const rootMeta = summaries.get(rootId);
      const rootItem = itemById.get(rootId);
      tree = {
        id: rootId,
        title: rootMeta?.title || rootItem?.title || item.title,
        isRunning: Boolean(rootItem?.isRunning),
        isActive: Boolean(rootItem?.isActive),
        isOrphan: Boolean(rootItem?.isOrphan && !rootMeta),
        lastModifiedMs: rootItem?.lastModifiedMs || rootMeta?.lastModifiedMs || 0,
        ownBytes: 0,
        childBytes: 0,
        totalBytes: 0,
        dbBytes: 0,
        brainBytes: 0,
        systemBytes: 0,
        tasksBytes: 0,
        scratchBytes: 0,
        mediaBytes: 0,
        reclaimableBytes: 0,
        childCount: 0,
        children: [],
      };
      treeMap.set(rootId, tree);
    }

    if (item.id === rootId) {
      tree.ownBytes += item.totalBytes;
    } else {
      tree.childBytes += item.totalBytes;
      tree.childCount += 1;
      tree.children.push({
        id: item.id,
        title: item.title,
        role: item.role,
        isRunning: item.isRunning,
        totalBytes: item.totalBytes,
        dbBytes: item.dbBytes,
        brainBytes: item.brainBytes,
        scratchBytes: item.scratchBytes,
        tasksBytes: item.tasksBytes,
      });
    }
    tree.totalBytes += item.totalBytes;
    tree.dbBytes += item.dbBytes;
    tree.brainBytes += item.brainBytes;
    tree.systemBytes += item.systemBytes;
    tree.tasksBytes += item.tasksBytes;
    tree.scratchBytes += item.scratchBytes;
    tree.mediaBytes += item.mediaBytes;
    tree.reclaimableBytes += item.reclaimableBytes;
    if (item.isRunning) tree.isRunning = true;
    if (item.isActive) tree.isActive = true;
    if (item.lastModifiedMs > tree.lastModifiedMs) tree.lastModifiedMs = item.lastModifiedMs;
  }

  const trees = [...treeMap.values()]
    .map((t) => ({
      ...t,
      topChildren: t.children
        .sort((a, b) => b.totalBytes - a.totalBytes)
        .slice(0, 6),
      children: undefined,
    }))
    .sort((a, b) => b.totalBytes - a.totalBytes);

  flatItems.sort((a, b) => b.totalBytes - a.totalBytes);

  // 6. Category breakdown for the flush segmented Storage bar
  const sidecarCombinedBytes = eventsStats.bytes + sidecarStats.bytes;
  const totalBytes = convTotalBytes + brainTotalBytes + sidecarCombinedBytes;
  const rawCats = [
    {
      key: 'conversations_db',
      label: 'Conversations DB',
      bytes: convTotalBytes,
      files: convTotalFiles,
      desc: 'SQLite conversation history databases (conversations/*.db).',
    },
    {
      key: 'system_logs',
      label: 'Logs & Steps',
      bytes: totalSystemBytes,
      files: Math.max(0, brainTotalFiles - totalTasksFiles),
      desc: 'Transcript JSONLs, step snapshots, and system messages inside brain/.system_generated/.',
    },
    {
      key: 'scratch_sandbox',
      label: 'Scratch & Sandbox',
      bytes: totalScratchBytes,
      files: 0,
      reclaimableBytes: reclaimableScratchBytes,
      desc: 'Disposable agent scratch pads, browser_sandbox/, and temp media.',
    },
    {
      key: 'task_logs',
      label: 'Task Logs',
      bytes: totalTasksBytes,
      files: totalTasksFiles,
      reclaimableBytes: reclaimableTasksBytes,
      desc: 'Background shell command output logs inside .system_generated/tasks/.',
    },
    {
      key: 'media_sidecar',
      label: 'Uploads & Sidecar',
      bytes: totalMediaBytes + sidecarCombinedBytes,
      files: eventsStats.files + sidecarStats.files,
      desc: 'User uploads, browser screenshots, gzip usage cache, and sidecar event logs.',
    },
  ].filter((c) => c.bytes > 0);

  const categories = rawCats
    .sort((a, b) => b.bytes - a.bytes)
    .map((c) => ({
      ...c,
      pct: totalBytes > 0 ? Math.round((c.bytes / totalBytes) * 1000) / 10 : 0,
    }));

  return {
    ok: true,
    antigravityDir,
    gzipActive: gzActive,
    totalBytes,
    disk,
    buckets: {
      brain: { bytes: brainTotalBytes, files: brainTotalFiles, truncated: false },
      conversations: { bytes: convTotalBytes, files: convTotalFiles, truncated: false },
      events: { bytes: eventsStats.bytes, files: eventsStats.files, truncated: false },
      sidecarData: { bytes: sidecarStats.bytes, files: sidecarStats.files, truncated: false },
    },
    categories,
    reclaimable: {
      scratchBytes: reclaimableScratchBytes,
      scratchConvs: reclaimableScratchConvs,
      scratchMinAgeDays,
      tasksBytes: reclaimableTasksBytes,
      tasksFiles: reclaimableTasksFiles,
      tasksConvs: reclaimableTasksConvs,
      taskMinAgeDays,
      orphanBytes,
      orphanCount,
      orphanMinAgeHours,
      totalBytes: reclaimableScratchBytes + reclaimableTasksBytes + orphanBytes,
    },
    summary: {
      conversationCount: flatItems.length,
      treeCount: trees.length,
      subagentCount,
      subagentBytes,
      orphanCount,
      orphanBytes,
    },
    trees: trees.slice(0, 120),
    flat: flatItems.slice(0, 120),
    measuredAtMs: nowMs,
  };
}

/**
 * Safely delete disposable scratch / browser_sandbox / .tempmediaStorage folders
 * from idle conversations older than `minAgeDays`. Never touches active chats,
 * running agents, transcripts, or SQLite DBs.
 */
export async function cleanOldScratchDirs(options = {}) {
  const nowMs = typeof options.now === 'function' ? options.now() : Date.now();
  const antigravityDir = String(options.antigravityDir || '').trim();
  const brainDir = options.brainDir || join(antigravityDir, 'brain');
  const summariesDbPath = options.summariesDbPath || join(antigravityDir, 'conversation_summaries.db');
  const activeConvId = String(options.activeConvId || '').trim().toLowerCase();
  const minAgeDays = Math.max(0, Number(options.minAgeDays ?? DEFAULT_SCRATCH_MIN_AGE_DAYS));
  const cutoffMs = nowMs - minAgeDays * DAY_MS;

  const summaries = readSummariesDatabase(summariesDbPath);
  let removedBytes = 0;
  let removedDirs = 0;
  let cleanedConvs = 0;

  let entries;
  try {
    entries = await readdir(brainDir, { withFileTypes: true });
  } catch {
    return { ok: true, removedBytes: 0, removedDirs: 0, cleanedConvs: 0 };
  }

  for (const ent of entries) {
    if (!ent.isDirectory() || !UUID_RE.test(ent.name)) continue;
    const id = ent.name.toLowerCase();
    if (activeConvId && id === activeConvId) continue;
    const meta = summaries.get(id);
    if (meta && /RUNNING|GENERATING|PENDING|QUEUED/i.test(meta.status || '')) continue;

    const convDir = join(brainDir, ent.name);
    const convSt = await safeStatMtime(convDir);
    const lastMod = Math.max(meta?.lastModifiedMs || 0, convSt?.mtimeMs || 0);
    if (!lastMod || lastMod >= cutoffMs) continue;

    let convRemoved = false;
    for (const sub of SCRATCH_DIR_NAMES) {
      const target = join(convDir, sub);
      if (!isInsideRoot(brainDir, target) || !existsSync(target)) continue;
      const w = await walkBytes(target);
      if (w.maxMtimeMs >= cutoffMs) continue;
      try {
        await rm(target, { recursive: true, force: true });
        removedBytes += w.bytes;
        removedDirs += 1;
        convRemoved = true;
      } catch {
        // Skip locked directory.
      }
    }
    if (convRemoved) cleanedConvs += 1;
  }

  return { ok: true, removedBytes, removedDirs, cleanedConvs };
}

/**
 * Safely delete `.log` files inside `.system_generated/tasks/` from idle conversations
 * older than `minAgeDays`. Never touches transcripts, steps, or DBs.
 */
export async function cleanOldTaskLogs(options = {}) {
  const nowMs = typeof options.now === 'function' ? options.now() : Date.now();
  const antigravityDir = String(options.antigravityDir || '').trim();
  const brainDir = options.brainDir || join(antigravityDir, 'brain');
  const summariesDbPath = options.summariesDbPath || join(antigravityDir, 'conversation_summaries.db');
  const activeConvId = String(options.activeConvId || '').trim().toLowerCase();
  const minAgeDays = Math.max(0, Number(options.minAgeDays ?? DEFAULT_TASK_LOG_MIN_AGE_DAYS));
  const cutoffMs = nowMs - minAgeDays * DAY_MS;

  const summaries = readSummariesDatabase(summariesDbPath);
  let removedBytes = 0;
  let removedFiles = 0;
  let cleanedConvs = 0;

  let entries;
  try {
    entries = await readdir(brainDir, { withFileTypes: true });
  } catch {
    return { ok: true, removedBytes: 0, removedFiles: 0, cleanedConvs: 0 };
  }

  for (const ent of entries) {
    if (!ent.isDirectory() || !UUID_RE.test(ent.name)) continue;
    const id = ent.name.toLowerCase();
    if (activeConvId && id === activeConvId) continue;
    const meta = summaries.get(id);
    if (meta && /RUNNING|GENERATING|PENDING|QUEUED/i.test(meta.status || '')) continue;

    const tasksDir = join(brainDir, ent.name, '.system_generated', 'tasks');
    if (!isInsideRoot(brainDir, tasksDir)) continue;
    let taskEntries;
    try {
      taskEntries = await readdir(tasksDir, { withFileTypes: true });
    } catch {
      continue;
    }

    let convRemoved = false;
    for (const fEnt of taskEntries) {
      if (!fEnt.isFile() || !fEnt.name.endsWith('.log')) continue;
      const full = join(tasksDir, fEnt.name);
      try {
        const st = await lstat(full);
        const effMod = Math.max(meta?.lastModifiedMs || 0, st.mtimeMs);
        if (effMod >= cutoffMs) continue;
        await unlink(full);
        removedBytes += st.size;
        removedFiles += 1;
        convRemoved = true;
      } catch {
        // Ignore locked file.
      }
    }
    if (convRemoved) cleanedConvs += 1;
  }

  return { ok: true, removedBytes, removedFiles, cleanedConvs };
}

/**
 * Safely delete verified orphan `brain/<uuid>` folders and `conversations/<uuid>.db*`
 * that do not exist in a non-empty `conversation_summaries.db` and are older than `minAgeHours`.
 */
export async function cleanOrphanStorage(options = {}) {
  const nowMs = typeof options.now === 'function' ? options.now() : Date.now();
  const antigravityDir = String(options.antigravityDir || '').trim();
  const brainDir = options.brainDir || join(antigravityDir, 'brain');
  const conversationsDir = options.conversationsDir || join(antigravityDir, 'conversations');
  const summariesDbPath = options.summariesDbPath || join(antigravityDir, 'conversation_summaries.db');
  const activeConvId = String(options.activeConvId || '').trim().toLowerCase();
  const minAgeHours = Math.max(1, Number(options.minAgeHours ?? DEFAULT_ORPHAN_MIN_AGE_HOURS));
  const cutoffMs = nowMs - minAgeHours * 3600 * 1000;

  const summaries = readSummariesDatabase(summariesDbPath);
  if (summaries.size === 0) {
    return {
      ok: false,
      error: 'conversation_summaries.db unavailable or empty — orphan cleanup aborted for safety.',
      removedBytes: 0,
      removedOrphans: 0,
    };
  }

  const removedIds = new Set();
  let removedBytes = 0;

  try {
    const entries = await readdir(brainDir, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isDirectory() || !UUID_RE.test(ent.name)) continue;
      const id = ent.name.toLowerCase();
      if (summaries.has(id) || (activeConvId && id === activeConvId)) continue;
      const full = join(brainDir, ent.name);
      if (!isInsideRoot(brainDir, full)) continue;
      const w = await walkBytes(full);
      const rootSt = await safeStatMtime(full);
      const lastMod = Math.max(w.maxMtimeMs || 0, rootSt?.mtimeMs || 0);
      if (!lastMod || lastMod >= cutoffMs) continue;
      try {
        await rm(full, { recursive: true, force: true });
        removedBytes += w.bytes;
        removedIds.add(id);
      } catch {
        // Ignore.
      }
    }
  } catch {
    // Ignore missing brainDir.
  }

  try {
    const entries = await readdir(conversationsDir, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      const m = DB_FILE_RE.exec(ent.name);
      if (!m) continue;
      const id = m[1].toLowerCase();
      if (summaries.has(id) || (activeConvId && id === activeConvId)) continue;
      const full = join(conversationsDir, ent.name);
      if (!isInsideRoot(conversationsDir, full)) continue;
      try {
        const st = await lstat(full);
        if (st.mtimeMs >= cutoffMs) continue;
        await unlink(full);
        removedBytes += st.size;
        removedIds.add(id);
      } catch {
        // Ignore.
      }
    }
  } catch {
    // Ignore missing conversationsDir.
  }

  return { ok: true, removedBytes, removedOrphans: removedIds.size };
}

/**
 * Open a conversation's `brain/<uuid>` folder in the OS file manager (read-only helper).
 */
export function openConversationFolder({
  antigravityDir = '',
  brainDir = '',
  conversationId = '',
  platform = process.platform,
  spawnFn = spawn,
} = {}) {
  const cleanId = String(conversationId || '').trim();
  if (!UUID_RE.test(cleanId)) {
    return { ok: false, error: 'Invalid conversation ID.' };
  }
  const root = brainDir || join(antigravityDir, 'brain');
  const target = join(root, cleanId);
  if (!isInsideRoot(root, target) || !existsSync(target)) {
    return { ok: false, error: 'Brain folder does not exist on disk.' };
  }

  const cmd = platform === 'darwin' ? 'open' : platform === 'win32' ? 'explorer' : 'xdg-open';
  try {
    const child = spawnFn(cmd, [target], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child?.unref?.();
    return { ok: true, path: target };
  } catch (err) {
    return { ok: false, error: err?.message || `Failed to launch ${cmd}` };
  }
}
