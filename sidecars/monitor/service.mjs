/**
 * Zero-dependency backend service layer for Context Monitor.
 *
 * Extracted from main.mjs so route handlers, path discovery, ETag caching,
 * unreadable-log handling, and helper aggregation can be tested directly with
 * `node --test` without `sidecar_sdk`.
 */
import { execFile } from 'node:child_process';
import { accessSync, constants, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ID_RE,
  aggregateSubagents,
  discoverDiskHelpers,
  isMissingFsError,
  parseTranscriptIncremental,
} from './parser.mjs';
import { createCompactionLearner } from './compaction-learner.mjs';
import { createDisabledUpdateSnapshot, createUpdater } from './updater.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
export { ID_RE };
export const NO_CACHE = { 'Cache-Control': 'no-store' };

const TITLE_RETRY_MS = 15_000;
const MAX_TITLE_CACHE = 128;
const HELPER_TRUNCATED_SYM = Symbol.for('contextMonitor.helperTruncated');

export const STATIC_ROUTES = {
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/ui-utils.js': ['ui-utils.js', 'application/javascript; charset=utf-8'],
  '/updater-ui.js': ['updater-ui.js', 'application/javascript; charset=utf-8'],
  '/heads-up.js': ['heads-up.js', 'application/javascript; charset=utf-8'],
  '/change-note.js': ['change-note.js', 'application/javascript; charset=utf-8'],
  '/chart-guides.js': ['chart-guides.js', 'application/javascript; charset=utf-8'],
  '/calm-summary.js': ['calm-summary.js', 'application/javascript; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
};

/**
 * Read the plugin version from plugin.json or package.json.
 * @param {string} [baseDir]
 * @returns {string}
 */
export function readPluginVersion(baseDir = __dirname) {
  for (const rel of ['../../plugin.json', './package.json']) {
    try {
      const parsed = JSON.parse(readFileSync(join(baseDir, rel), 'utf-8'));
      if (parsed?.version) return String(parsed.version).trim();
    } catch {
      // Try next fallback.
    }
  }
  return '1.3.0';
}

function safeReaddir(p) {
  try {
    return readdirSync(p);
  } catch {
    return [];
  }
}

function hasBrainDir(dir) {
  try {
    return statSync(join(dir, 'brain')).isDirectory();
  } catch (err) {
    // Keep directories whose brain/ cannot be statted (e.g. EACCES) so locateTranscript surfaces unreadable.
    return Boolean(err && !isMissingFsError(err));
  }
}

/**
 * Discover Antigravity appData directories containing a `brain/` folder.
 * Uses statSync instead of existsSync so permission errors are not masked.
 *
 * @param {{ executableDataDir?: string, geminiRoot?: string }} [options]
 * @returns {string[]}
 */
export function findAppDataDirs(options = {}) {
  const dataDir =
    options.executableDataDir !== undefined
      ? options.executableDataDir
      : process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;

  if (dataDir) {
    for (let d = dataDir; d !== dirname(d); d = dirname(d)) {
      if (basename(d) !== 'sidecar_data') continue;
      const appData = dirname(d);
      if (hasBrainDir(appData)) return [appData];
    }
  }

  const root = options.geminiRoot || join(homedir(), '.gemini');
  return safeReaddir(root)
    .sort()
    .map((name) => join(root, name))
    .filter((dir) => hasBrainDir(dir));
}

/**
 * Locate a conversation's transcript.jsonl across appData directories.
 * Distinguishes missing files/dirs ('missing') from permission/IO errors ('unreadable').
 *
 * @param {string} convId
 * @param {string[]} [appDataDirs]
 * @returns {{ status: 'found'|'missing'|'unreadable', path: string|null, convDir: string|null, appData: string|null, errorCode?: string, errorMessage?: string }}
 */
export function locateTranscript(convId, appDataDirs = findAppDataDirs()) {
  const cleanId = String(convId || '').trim();
  if (!cleanId || !ID_RE.test(cleanId)) {
    return { status: 'missing', path: null, convDir: null, appData: null };
  }

  let firstUnreadable = null;

  for (const appData of appDataDirs || []) {
    const convDir = join(appData, 'brain', cleanId);
    const logsDir = join(convDir, '.system_generated', 'logs');
    const transcriptPath = join(logsDir, 'transcript.jsonl');

    try {
      statSync(transcriptPath);
      return { status: 'found', path: transcriptPath, convDir, appData };
    } catch (err) {
      if (isMissingFsError(err)) {
        try {
          const logsSt = statSync(logsDir);
          if (logsSt.isDirectory()) {
            accessSync(logsDir, constants.R_OK | constants.X_OK);
          }
        } catch (dirErr) {
          if (dirErr?.code && !isMissingFsError(dirErr) && !firstUnreadable) {
            firstUnreadable = {
              status: 'unreadable',
              path: transcriptPath,
              convDir,
              appData,
              errorCode: dirErr.code,
              errorMessage: dirErr.message || 'Logs directory is not readable',
            };
          }
        }
        continue;
      }

      if (!firstUnreadable) {
        firstUnreadable = {
          status: 'unreadable',
          path: transcriptPath,
          convDir,
          appData,
          errorCode: err?.code || 'EIO',
          errorMessage: err?.message || 'Unable to inspect transcript path',
        };
      }
    }
  }

  return firstUnreadable || { status: 'missing', path: null, convDir: null, appData: null };
}

function createTitleFetcher() {
  const titleCache = new Map();

  function setTitleEntry(convId, entry) {
    titleCache.delete(convId);
    titleCache.set(convId, entry);
    if (titleCache.size > MAX_TITLE_CACHE) {
      titleCache.delete(titleCache.keys().next().value);
    }
  }

  return function getTitleAsync(convId) {
    const existing = titleCache.get(convId);
    if (existing?.value) {
      setTitleEntry(convId, existing);
      return existing.value;
    }

    const now = Date.now();
    const shouldFetch =
      !existing || (!existing.inFlight && now - existing.fetchedAt >= TITLE_RETRY_MS);

    if (shouldFetch) {
      setTitleEntry(convId, { value: '', fetchedAt: existing?.fetchedAt || 0, inFlight: true });
      const exe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
      const file = exe || 'agentapi';
      const args = [...(exe ? ['agentapi'] : []), 'get-conversation-metadata', convId];
      execFile(file, args, { encoding: 'utf-8', timeout: 4000 }, (err, stdout) => {
        let title = '';
        if (!err) {
          try {
            const md = JSON.parse(stdout || '{}');
            const convMeta =
              md?.response?.conversationMetadata || md?.response?.conversation_metadata || md;
            title = String(
              convMeta?.annotations?.title ||
                convMeta?.state?.summary ||
                convMeta?.title ||
                convMeta?.summary ||
                convMeta?.metadata?.title ||
                ''
            ).trim();
          } catch {
            title = '';
          }
        }
        setTitleEntry(convId, { value: title, fetchedAt: Date.now(), inFlight: false });
      });
    }

    return existing?.value || '';
  };
}

/**
 * Create pure handler functions for the Context Monitor HTTP/sidecar API.
 *
 * @param {object} [options]
 * @returns {{ pluginVersion: string, handlePage: () => object, handleStatic: (route: string) => object|null, handleContext: (data?: object) => object, whenScanReady: () => Promise<void> }}
 */
export function createMonitorService(options = {}) {
  const baseDir = options.baseDir || __dirname;
  const pluginVersion = options.pluginVersion || readPluginVersion(baseDir);
  const parseCache = options.parseCache || new Map();
  const diskHelperCache = options.diskHelperCache || new Map();
  const maxHelpers = options.maxHelpers;
  const getTitle =
    typeof options.getTitle === 'function' ? options.getTitle : createTitleFetcher();
  const getDefaultConversationId =
    typeof options.getDefaultConversationId === 'function'
      ? options.getDefaultConversationId
      : () => options.defaultConversationId || '';

  const resolveAppDataDirs = () => {
    if (typeof options.appDataDirs === 'function') return options.appDataDirs();
    if (Array.isArray(options.appDataDirs)) return options.appDataDirs;
    return findAppDataDirs({
      executableDataDir: options.executableDataDir,
      geminiRoot: options.geminiRoot,
    });
  };

  const compactionLearner =
    options.compactionLearner ||
    createCompactionLearner({
      appDataDirs: resolveAppDataDirs,
      maxFiles: options.scanMaxFiles,
      maxFileBytes: options.scanMaxFileBytes,
      maxTotalBytes: options.scanMaxTotalBytes,
      maxBrainDirs: options.scanMaxBrainDirs,
      fsPromises: options.scanFsPromises,
      fsOps: options.helperFsOps,
    });

  let updater = options.updater || null;
  let ownsUpdater = false;
  if (!updater && (options.enableUpdateCheck === true || typeof options.updateFetch === 'function')) {
    const pluginRoot = options.pluginRoot || resolve(baseDir, '..', '..');
    updater = createUpdater({
      currentVersion: pluginVersion,
      pluginRoot,
      stateDir: options.updaterStateDir ?? options.executableDataDir,
      fetch: options.updateFetch,
      execGit: options.updateExecGit,
      fsOps: options.updateFsOps,
      isWritable: options.updateIsWritable,
      platform: options.platform,
      homeDir: options.homeDir,
      exitFn: options.updateExitFn,
      setTimeout: options.setTimeout,
      clearTimeout: options.clearTimeout,
      setInterval: options.setInterval,
      clearInterval: options.clearInterval,
      now: options.now,
      checkIntervalMs: options.updateCheckIntervalMs,
      initialDelayMs: options.updateInitialDelayMs,
      exitDelayMs: options.updateExitDelayMs,
      zipLimits: options.updateZipLimits,
    });
    ownsUpdater = true;
    if (options.autoStartUpdater !== false) {
      updater.start();
    }
  }

  const getUpdateSnapshot = () => (updater ? updater.getSnapshot() : null);
  const getUpdateSig = () => (updater ? updater.getSignature() : 'none');

  function handlePage() {
    const html = readFileSync(join(baseDir, 'index.html'), 'utf-8').replaceAll(
      '{{VERSION}}',
      encodeURIComponent(pluginVersion)
    );
    return {
      body: html,
      contentType: 'text/html; charset=utf-8',
      headers: NO_CACHE,
    };
  }

  function handleStatic(route) {
    if (!route || !Object.hasOwn(STATIC_ROUTES, route)) return null;
    const [file, contentType] = STATIC_ROUTES[route];
    return {
      body: readFileSync(join(baseDir, file), 'utf-8'),
      contentType,
      headers: NO_CACHE,
    };
  }

  function handleContext(data = {}) {
    const update = getUpdateSnapshot();
    const updateSig = getUpdateSig();
    const convId = String(data?.conversationId || getDefaultConversationId() || '').trim();
    if (!convId || !ID_RE.test(convId)) {
      return {
        conversationId: null,
        pluginVersion,
        hasData: false,
        reason: 'no_conversation',
        compactionGuide: null,
        update,
      };
    }

    const title = String(getTitle(convId) || '');
    const dirs = resolveAppDataDirs();
    const located = locateTranscript(convId, dirs);

    if (located.status === 'unreadable') {
      return {
        conversationId: convId,
        pluginVersion,
        title,
        hasData: false,
        reason: 'unreadable',
        errorCode: located.errorCode || 'EIO',
        errorMessage: located.errorMessage || 'Unable to read conversation log',
        compactionGuide: null,
        update,
      };
    }

    if (located.status === 'missing' || !located.path) {
      const etag = `${pluginVersion}|${convId}|empty|${title}|${updateSig}`;
      if (data?.etag && data.etag === etag) return { unchanged: true, etag };
      return {
        conversationId: convId,
        pluginVersion,
        title,
        hasData: false,
        reason: 'waiting_for_transcript',
        compactionGuide: null,
        update,
        etag,
      };
    }

    const snap = parseTranscriptIncremental(located.path, parseCache);
    if (snap === null) {
      const etag = `${pluginVersion}|${convId}|empty|${title}|${updateSig}`;
      if (data?.etag && data.etag === etag) return { unchanged: true, etag };
      return {
        conversationId: convId,
        pluginVersion,
        title,
        hasData: false,
        reason: 'waiting_for_transcript',
        compactionGuide: null,
        update,
        etag,
      };
    }

    if (snap.unreadable) {
      return {
        conversationId: convId,
        pluginVersion,
        title,
        hasData: false,
        reason: 'unreadable',
        errorCode: snap.errorCode || 'EIO',
        errorMessage: snap.errorMessage || 'Unable to read conversation log',
        compactionGuide: null,
        update,
      };
    }

    const findHelperTranscript = (helperId) => locateTranscript(helperId, dirs);

    const discoverHelpers = (helperId, transcriptPath) => {
      const convDirs = [];
      if (transcriptPath) {
        convDirs.push(dirname(dirname(dirname(transcriptPath))));
      }
      for (const appData of dirs) {
        const candidate = join(appData, 'brain', helperId);
        if (!convDirs.includes(candidate)) convDirs.push(candidate);
      }
      const found = [];
      let truncated = false;
      for (const convDir of convDirs) {
        const helperItems = discoverDiskHelpers(convDir, {
          cache: diskHelperCache,
          ...(maxHelpers !== undefined ? { maxHelpers } : {}),
          ...(options.helperFsOps ? { fsOps: options.helperFsOps } : {}),
        });
        if (helperItems?.[HELPER_TRUNCATED_SYM]) truncated = true;
        for (const item of helperItems) found.push(item);
      }
      if (truncated) {
        Object.defineProperty(found, HELPER_TRUNCATED_SYM, { value: true });
      }
      return found;
    };

    const { subagentEntries, compactionEvents, isBrowserHelper, ...publicSnap } = snap;
    const sub = aggregateSubagents(
      subagentEntries,
      convId,
      findHelperTranscript,
      parseCache,
      {
        maxHelpers,
        discoverHelpers,
        parentTranscriptPath: located.path,
      }
    );

    if (sub.summary?.items?.length) {
      compactionLearner.markHelpers(sub.summary.items.map((item) => item.id));
    }
    compactionLearner.recordLiveTranscript(convId, compactionEvents, {
      isBrowserHelper: Boolean(isBrowserHelper),
    });

    const compactionGuide = publicSnap.hasData
      ? compactionLearner.getGuide(publicSnap.model, publicSnap.contextWindow)
      : null;
    const guideSig = compactionGuide
      ? `${compactionGuide.scanState}:${compactionGuide.observedCompactTokens ?? 'none'}:${compactionGuide.sampleCount}:${compactionGuide.heavyAt}:${compactionGuide.heavyBasis}`
      : 'none';

    const etag = `${pluginVersion}|${convId}|${snap.sig}|${title}|${sub.sigPart}|${guideSig}|${updateSig}`;
    if (data?.etag && data.etag === etag) {
      return { unchanged: true, etag };
    }

    return {
      conversationId: convId,
      pluginVersion,
      title,
      etag,
      subagents: sub.summary,
      compactionGuide,
      update,
      ...publicSnap,
      ...(publicSnap.hasData ? {} : { reason: 'waiting_for_first_turn' }),
    };
  }

  function handleUpdateStatus() {
    return updater ? updater.getSnapshot() : createDisabledUpdateSnapshot(pluginVersion);
  }

  function handleUpdateApply() {
    if (!updater) {
      return {
        ok: false,
        error: 'Update checks are disabled.',
        update: createDisabledUpdateSnapshot(pluginVersion),
      };
    }
    return updater.applyUpdate();
  }

  function handleUpdateDismiss(data = {}) {
    if (!updater) {
      return {
        ok: false,
        update: createDisabledUpdateSnapshot(pluginVersion),
      };
    }
    return updater.dismiss(data?.version);
  }

  function destroy() {
    if (ownsUpdater) {
      updater?.stop?.();
    }
  }

  return {
    pluginVersion,
    handlePage,
    handleStatic,
    handleContext,
    handleUpdateStatus,
    handleUpdateApply,
    handleUpdateDismiss,
    destroy,
    updater,
    whenScanReady: () => compactionLearner.whenReady(),
  };
}
