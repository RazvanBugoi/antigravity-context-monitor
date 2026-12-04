/**
 * Zero-dependency release checker and verified one-click updater for Context Monitor.
 *
 * Uses Node.js 18+ built-ins only (`fetch`, `node:crypto`, `node:zlib`, `node:fs`,
 * `node:os`, `node:path`, `node:child_process`). Never spawns a shell interpreter,
 * never modifies files outside `pluginRoot` (or `stateDir` for dismissed version),
 * and verifies SHA-256 + ZIP safety + plugin.json before touching any file.
 */
import { execFile } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  accessSync,
  constants as fsConstants,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, posix as posixPath, resolve, sep, win32 as win32Path } from 'node:path';
import { inflateRawSync } from 'node:zlib';

export const REPO_OWNER = 'RazvanBugoi';
export const REPO_NAME = 'antigravity-context-monitor';
export const RELEASES_API_URL = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases/latest`;
export const RELEASES_PAGE_URL = `https://github.com/${REPO_OWNER}/${REPO_NAME}/releases/latest`;
export const RELEASE_DOWNLOAD_PREFIX = `https://github.com/${REPO_OWNER}/${REPO_NAME}/releases/download/`;
export const ZIP_ASSET_NAME = 'context-monitor.zip';
export const SHA256_ASSET_NAME = 'context-monitor.zip.sha256';

export const DEFAULT_CHECK_INTERVAL_MS = 12 * 60 * 60 * 1000;
export const DEFAULT_INITIAL_DELAY_MS = 2_000;
export const DEFAULT_EXIT_DELAY_MS = 1_500;
export const DEFAULT_FETCH_TIMEOUT_MS = 15_000;
export const DEFAULT_DOWNLOAD_TIMEOUT_MS = 60_000;

export const MAX_ZIP_BYTES = 10 * 1024 * 1024;
export const MAX_EXTRACTED_BYTES = 25 * 1024 * 1024;
export const MAX_ENTRY_BYTES = 5 * 1024 * 1024;
export const MAX_ZIP_ENTRIES = 128;

const ALLOWED_ROOT_FILES = new Set(['plugin.json', 'README.md', 'LICENSE']);
const ALLOWED_DIR_PREFIXES = ['assets/', 'sidecars/monitor/'];
const REQUIRED_RELEASE_FILES = [
  'plugin.json',
  'sidecars/monitor/main.mjs',
  'sidecars/monitor/service.mjs',
  'sidecars/monitor/index.html',
];
const STATE_FILENAME = 'context-monitor-updater.json';
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;

// Precomputed IEEE 802.3 CRC-32 lookup table.
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/**
 * Compute unsigned IEEE CRC-32 for a Buffer/Uint8Array.
 * @param {Uint8Array} buf
 * @returns {number}
 */
export function computeCrc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Strictly parse a semantic version string (optional leading `v`).
 * @param {string} raw
 * @returns {{ major: number, minor: number, patch: number, prerelease: string|null, normalized: string } | null}
 */
export function parseSemver(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = SEMVER_RE.exec(trimmed);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  const prerelease = match[4] || null;
  return {
    major,
    minor,
    patch,
    prerelease,
    normalized: `${major}.${minor}.${patch}${prerelease ? `-${prerelease}` : ''}`,
  };
}

/**
 * Compare two semantic version strings. Returns -1, 0, 1, or null if either is invalid.
 * @param {string} aRaw
 * @param {string} bRaw
 * @returns {-1 | 0 | 1 | null}
 */
export function compareSemver(aRaw, bRaw) {
  const a = parseSemver(aRaw);
  const b = parseSemver(bRaw);
  if (!a || !b) return null;
  if (a.major !== b.major) return a.major > b.major ? 1 : -1;
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1;
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1;
  if (a.prerelease === b.prerelease) return 0;
  if (a.prerelease === null) return 1;
  if (b.prerelease === null) return -1;
  return a.prerelease > b.prerelease ? 1 : -1;
}

/**
 * Return true iff `candidate` is a valid stable release strictly newer than `current`.
 * @param {string} candidate
 * @param {string} current
 * @returns {boolean}
 */
export function isNewerStableVersion(candidate, current) {
  const cand = parseSemver(candidate);
  const curr = parseSemver(current);
  if (!cand || !curr) return false;
  if (cand.prerelease !== null) return false;
  return compareSemver(cand.normalized, curr.normalized) === 1;
}

/**
 * Validate that a download URL belongs strictly to this repo's GitHub Releases downloads.
 * @param {string} urlStr
 * @returns {boolean}
 */
export function isAllowedReleaseAssetUrl(urlStr) {
  if (typeof urlStr !== 'string' || !urlStr) return false;
  try {
    const parsed = new URL(urlStr);
    return (
      parsed.protocol === 'https:' &&
      parsed.hostname === 'github.com' &&
      parsed.pathname.startsWith(`/${REPO_OWNER}/${REPO_NAME}/releases/download/`)
    );
  } catch {
    return false;
  }
}

/**
 * Sanitize a release page URL to this repository's GitHub Releases namespace.
 * @param {string} urlStr
 * @returns {string}
 */
export function sanitizeReleaseUrl(urlStr) {
  if (typeof urlStr !== 'string' || !urlStr) return RELEASES_PAGE_URL;
  try {
    const parsed = new URL(urlStr);
    if (
      parsed.protocol === 'https:' &&
      parsed.hostname === 'github.com' &&
      parsed.pathname.startsWith(`/${REPO_OWNER}/${REPO_NAME}/releases`)
    ) {
      return parsed.toString();
    }
  } catch {
    // Fall back to canonical latest releases page.
  }
  return RELEASES_PAGE_URL;
}

/**
 * Check whether an extracted relative path (after stripping `context-monitor/`) is allowlisted.
 * Rejects path traversal, absolute paths, backslashes, NUL bytes, and non-plugin files.
 * @param {string} relPath
 * @returns {boolean}
 */
export function isAllowlistedRelPath(relPath) {
  if (typeof relPath !== 'string' || !relPath) return false;
  if (relPath.includes('\0') || relPath.includes('\\')) return false;
  if (relPath.startsWith('/') || /^[A-Za-z]:/.test(relPath)) return false;

  const segments = relPath.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return false;
  }

  if (ALLOWED_ROOT_FILES.has(relPath)) return true;
  for (const prefix of ALLOWED_DIR_PREFIXES) {
    if (relPath.startsWith(prefix) && relPath.length > prefix.length) {
      return true;
    }
  }
  return false;
}

/**
 * Parse a `sha256sum`-format file and return the lowercase 64-hex digest for `expectedFilename`.
 * @param {string} text
 * @param {string} [expectedFilename]
 * @returns {string | null}
 */
export function parseSha256Sum(text, expectedFilename = ZIP_ASSET_NAME) {
  if (typeof text !== 'string') return null;
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return null;

  let bareHash = null;
  for (const line of lines) {
    const match = /^([0-9a-fA-F]{64})(?:\s+\*?(.+))?$/.exec(line);
    if (!match) continue;
    const digest = match[1].toLowerCase();
    const rawName = match[2] ? match[2].trim() : '';
    if (rawName) {
      const base = basename(rawName.replace(/\\/g, '/'));
      if (base === expectedFilename) return digest;
    } else if (lines.length === 1) {
      bareHash = digest;
    }
  }
  return bareHash;
}

/**
 * Verify a buffer's SHA-256 digest against an expected 64-hex string using `timingSafeEqual`.
 * @param {Uint8Array} buffer
 * @param {string} expectedHex
 * @returns {boolean}
 */
export function verifySha256(buffer, expectedHex) {
  if (!buffer || typeof expectedHex !== 'string') return false;
  const normalized = expectedHex.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalized)) return false;
  const expectedBuf = Buffer.from(normalized, 'hex');
  const actualBuf = createHash('sha256').update(buffer).digest();
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}

/**
 * Pure-Node ZIP extractor supporting STORE (0) and DEFLATE (8) entries under `context-monitor/`.
 * Enforces entry-count, compressed/uncompressed size, CRC-32, symlink, zip-slip, and allowlist rules.
 *
 * @param {Uint8Array} rawZip
 * @param {{ maxZipBytes?: number, maxExtractedBytes?: number, maxEntryBytes?: number, maxEntries?: number }} [limits]
 * @returns {Array<{ relPath: string, data: Buffer }>}
 */
export function extractZipEntries(rawZip, limits = {}) {
  const maxZipBytes = limits.maxZipBytes ?? MAX_ZIP_BYTES;
  const maxExtractedBytes = limits.maxExtractedBytes ?? MAX_EXTRACTED_BYTES;
  const maxEntryBytes = limits.maxEntryBytes ?? MAX_ENTRY_BYTES;
  const maxEntries = limits.maxEntries ?? MAX_ZIP_ENTRIES;

  const buf = Buffer.isBuffer(rawZip) ? rawZip : Buffer.from(rawZip || []);
  if (buf.length < 22) {
    throw new Error('Release archive is truncated or not a valid ZIP file.');
  }
  if (buf.length > maxZipBytes) {
    throw new Error('Release archive exceeds the maximum allowed size.');
  }

  // Locate End of Central Directory (EOCD) record (signature 0x06054b50).
  const minEocd = Math.max(0, buf.length - 22 - 65535);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minEocd; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Release archive is missing a valid ZIP directory.');
  }

  const diskNum = buf.readUInt16LE(eocdOffset + 4);
  const cdDisk = buf.readUInt16LE(eocdOffset + 6);
  const diskEntries = buf.readUInt16LE(eocdOffset + 8);
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (
    diskNum === 0xffff ||
    cdDisk === 0xffff ||
    diskEntries === 0xffff ||
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    throw new Error('Zip64 release archives are not supported.');
  }
  if (diskNum !== 0 || cdDisk !== 0 || diskEntries !== totalEntries) {
    throw new Error('Multi-disk ZIP archives are not supported.');
  }
  if (totalEntries === 0) {
    throw new Error('Release archive is empty.');
  }
  if (totalEntries > maxEntries) {
    throw new Error(`Release archive exceeds maximum entry limit (${maxEntries}).`);
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error('Release archive central directory is out of bounds.');
  }

  const entries = [];
  const seenPaths = new Set();
  let totalExtracted = 0;
  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;

  for (let idx = 0; idx < totalEntries; idx++) {
    if (pos + 46 > cdEnd || buf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error('Release archive contains a corrupt directory header.');
    }

    const flags = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const expectedCrc = buf.readUInt32LE(pos + 16);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const uncompressedSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const externalAttrs = buf.readUInt32LE(pos + 38);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);

    const nextPos = pos + 46 + nameLen + extraLen + commentLen;
    if (nextPos > cdEnd) {
      throw new Error('Release archive directory entry extends past central directory.');
    }

    if ((flags & 1) !== 0) {
      throw new Error('Encrypted ZIP entries are not supported.');
    }
    if (method !== 0 && method !== 8) {
      throw new Error(`Unsupported ZIP compression method (${method}).`);
    }
    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      throw new Error('Zip64 entry metadata is not supported.');
    }

    const unixMode = (externalAttrs >>> 16) & 0xffff;
    const fileType = unixMode & 0o170000;
    if (fileType === 0o120000) {
      throw new Error('Release archive contains a disallowed symbolic link.');
    }
    if (fileType !== 0 && fileType !== 0o100000 && fileType !== 0o040000) {
      throw new Error('Release archive contains an unsupported special file type.');
    }

    const rawName = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos = nextPos;

    if (!rawName || rawName.includes('\0') || rawName.includes('\\')) {
      throw new Error(`Release archive contains an unsafe entry path: ${rawName}`);
    }
    if (rawName.startsWith('/') || /^[A-Za-z]:/.test(rawName)) {
      throw new Error(`Release archive contains an absolute path: ${rawName}`);
    }

    const isDir = rawName.endsWith('/') || fileType === 0o040000;
    const strippedRaw = isDir ? rawName.replace(/\/+$/, '') : rawName;
    const rawSegments = strippedRaw.split('/');
    for (const seg of rawSegments) {
      if (!seg || seg === '.' || seg === '..') {
        throw new Error(`Release archive contains a path traversal entry: ${rawName}`);
      }
    }

    if (rawSegments[0] !== 'context-monitor') {
      throw new Error(`Release archive entry is outside context-monitor/: ${rawName}`);
    }

    if (isDir) {
      if (uncompressedSize !== 0) {
        throw new Error(`Directory entry has non-zero payload: ${rawName}`);
      }
      continue;
    }

    const relPath = rawSegments.slice(1).join('/');
    if (!isAllowlistedRelPath(relPath)) {
      throw new Error(`Release archive contains disallowed plugin path: ${relPath}`);
    }
    if (seenPaths.has(relPath)) {
      throw new Error(`Release archive contains duplicate path: ${relPath}`);
    }
    seenPaths.add(relPath);

    if (uncompressedSize > maxEntryBytes) {
      throw new Error(`Release file exceeds maximum size limit: ${relPath}`);
    }
    if (totalExtracted + uncompressedSize > maxExtractedBytes) {
      throw new Error('Release archive exceeds total extracted size limit.');
    }

    if (localHeaderOffset + 30 > cdOffset || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Release archive has an invalid local header for ${relPath}`);
    }
    const lhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataStart > dataEnd || dataEnd > cdOffset) {
      throw new Error(`Release archive payload out of bounds for ${relPath}`);
    }

    const compressedSlice = buf.subarray(dataStart, dataEnd);
    let data;
    if (method === 0) {
      data = Buffer.from(compressedSlice);
    } else {
      try {
        data = inflateRawSync(compressedSlice, { maxOutputLength: maxEntryBytes + 1 });
      } catch {
        throw new Error(`Failed to decompress ${relPath} from release archive.`);
      }
    }

    if (data.length > maxEntryBytes) {
      throw new Error(`Decompressed file exceeds maximum size limit: ${relPath}`);
    }
    if (data.length !== uncompressedSize) {
      throw new Error(`Decompressed size mismatch for ${relPath}.`);
    }
    totalExtracted += data.length;
    if (totalExtracted > maxExtractedBytes) {
      throw new Error('Release archive exceeds total extracted size limit.');
    }

    const actualCrc = computeCrc32(data);
    if (actualCrc !== expectedCrc) {
      throw new Error(`CRC-32 checksum mismatch for ${relPath}.`);
    }

    entries.push({ relPath, data });
  }

  if (!entries.length) {
    throw new Error('Release archive contains no plugin files.');
  }

  return entries;
}

/**
 * Validate extracted release entries before any file is written to disk.
 * @param {Array<{ relPath: string, data: Buffer }>} entries
 * @param {string} expectedVersion
 */
export function validateExtractedRelease(entries, expectedVersion) {
  const byPath = new Map(entries.map((entry) => [entry.relPath, entry.data]));
  for (const required of REQUIRED_RELEASE_FILES) {
    if (!byPath.has(required)) {
      throw new Error(`Release archive is missing required file: ${required}`);
    }
  }

  let manifest;
  try {
    manifest = JSON.parse(byPath.get('plugin.json').toString('utf8'));
  } catch {
    throw new Error('Release archive plugin.json is not valid JSON.');
  }

  if (manifest?.name !== 'context-monitor') {
    throw new Error('Release archive plugin.json does not belong to context-monitor.');
  }
  const manifestVer = parseSemver(String(manifest?.version || ''));
  const targetVer = parseSemver(String(expectedVersion || ''));
  if (!manifestVer || !targetVer || manifestVer.normalized !== targetVer.normalized) {
    throw new Error(
      `Release archive version (${manifest?.version || 'unknown'}) does not match expected v${expectedVersion}.`
    );
  }

  if (byPath.has('sidecars/monitor/package.json')) {
    let pkg;
    try {
      pkg = JSON.parse(byPath.get('sidecars/monitor/package.json').toString('utf8'));
    } catch {
      throw new Error('Release archive sidecars/monitor/package.json is not valid JSON.');
    }
    const pkgVer = parseSemver(String(pkg?.version || ''));
    if (!pkgVer || pkgVer.normalized !== targetVer.normalized) {
      throw new Error('Release archive package.json version does not match plugin.json.');
    }
  }
}

/**
 * Atomically apply validated release entries into `pluginRoot` with full backup rollback on failure.
 * @param {string} pluginRoot
 * @param {Array<{ relPath: string, data: Buffer }>} entries
 * @param {object} [fsOps]
 */
export function applyEntriesWithRollback(pluginRoot, entries, fsOps = {}) {
  const rootAbs = resolve(pluginRoot);
  const rootPrefix = rootAbs.endsWith(sep) ? rootAbs : rootAbs + sep;
  const mkdir = fsOps.mkdirSync || mkdirSync;
  const write = fsOps.writeFileSync || writeFileSync;
  const rename = fsOps.renameSync || renameSync;
  const rm = fsOps.rmSync || rmSync;
  const stat = fsOps.statSync || statSync;

  const nonce = `${process.pid}-${randomBytes(4).toString('hex')}`;
  const staged = [];
  const backups = [];

  try {
    // Phase 1: Stage every file into sibling temp files first so disk/permission errors fail early.
    for (let i = 0; i < entries.length; i++) {
      const { relPath, data } = entries[i];
      if (!isAllowlistedRelPath(relPath)) {
        throw new Error(`Refusing to write non-allowlisted path: ${relPath}`);
      }
      const destPath = resolve(rootAbs, relPath);
      if (!destPath.startsWith(rootPrefix)) {
        throw new Error(`Refusing to write outside plugin directory: ${relPath}`);
      }
      mkdir(dirname(destPath), { recursive: true });
      const tmpPath = `${destPath}.cm-upd-tmp-${nonce}-${i}`;
      write(tmpPath, data);
      staged.push({ destPath, tmpPath, bakPath: `${destPath}.cm-upd-bak-${nonce}-${i}` });
    }

    // Phase 2: Swap staged files into place, backing up every overwritten file for rollback.
    for (const item of staged) {
      let existed = false;
      try {
        stat(item.destPath);
        existed = true;
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }

      if (existed) {
        rename(item.destPath, item.bakPath);
        backups.push({ destPath: item.destPath, bakPath: item.bakPath, existed: true });
      } else {
        backups.push({ destPath: item.destPath, bakPath: null, existed: false });
      }
      rename(item.tmpPath, item.destPath);
    }

    // Phase 3: Remove backups after full commit.
    for (const b of backups) {
      if (b.existed && b.bakPath) {
        try {
          rm(b.bakPath, { force: true });
        } catch {
          // Non-fatal cleanup error after successful swap.
        }
      }
    }
  } catch (err) {
    // Roll back every swapped entry in reverse order.
    for (let i = backups.length - 1; i >= 0; i--) {
      const b = backups[i];
      try {
        if (b.existed && b.bakPath) {
          rename(b.bakPath, b.destPath);
        } else {
          rm(b.destPath, { force: true });
        }
      } catch {
        // Best-effort rollback for remaining entries.
      }
    }
    // Remove any remaining temp/backup files.
    for (const item of staged) {
      try {
        rm(item.tmpPath, { force: true });
      } catch {
        // Ignore cleanup failure.
      }
      try {
        rm(item.bakPath, { force: true });
      } catch {
        // Ignore cleanup failure.
      }
    }
    throw err;
  }
}

function defaultExecGit(args, cwd) {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile('git', args, { cwd, encoding: 'utf8', timeout: 15_000 }, (err, stdout, stderr) => {
      if (err) {
        const message = String(stderr || err.message || 'git command failed').trim();
        const wrapped = new Error(message);
        wrapped.code = err.code;
        rejectPromise(wrapped);
        return;
      }
      resolvePromise({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

function checkDirectoryWritable(pluginRoot, fsOps = {}) {
  const access = fsOps.accessSync || accessSync;
  const stat = fsOps.statSync || statSync;
  try {
    access(pluginRoot, fsConstants.W_OK);
    const monitorDir = join(pluginRoot, 'sidecars', 'monitor');
    try {
      if (stat(monitorDir).isDirectory()) {
        access(monitorDir, fsConstants.W_OK);
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Detect how Context Monitor is installed in `pluginRoot`.
 * Never mistakes a parent workspace repo for a Git install (only checks `pluginRoot/.git`).
 *
 * @param {string} pluginRoot
 * @param {{ execGit?: Function, isWritable?: (dir: string) => boolean, fsOps?: object }} [options]
 * @returns {Promise<{ mode: 'zip'|'git_clean'|'git_dirty'|'readonly', branch?: string, reason?: string }>}
 */
export async function detectInstallMode(pluginRoot, options = {}) {
  const rootAbs = resolve(pluginRoot);
  const stat = options.fsOps?.statSync || statSync;
  const writable =
    typeof options.isWritable === 'function'
      ? Boolean(options.isWritable(rootAbs))
      : checkDirectoryWritable(rootAbs, options.fsOps);

  if (!writable) {
    return { mode: 'readonly', reason: 'Plugin folder is read-only.' };
  }

  let hasGitDir = false;
  try {
    stat(join(rootAbs, '.git'));
    hasGitDir = true;
  } catch {
    hasGitDir = false;
  }

  if (!hasGitDir) {
    return { mode: 'zip' };
  }

  const execGit = options.execGit || defaultExecGit;
  try {
    const branchRes = await execGit(['rev-parse', '--abbrev-ref', 'HEAD'], rootAbs);
    const branch = branchRes.stdout.trim();
    if (branch !== 'main') {
      return {
        mode: 'git_dirty',
        branch,
        reason: `Git checkout is on branch "${branch || 'detached'}" instead of main.`,
      };
    }

    const statusRes = await execGit(['status', '--porcelain'], rootAbs);
    if (statusRes.stdout.trim() !== '') {
      return {
        mode: 'git_dirty',
        branch,
        reason: 'Git checkout has uncommitted local changes.',
      };
    }

    return { mode: 'git_clean', branch };
  } catch {
    return {
      mode: 'git_dirty',
      reason: 'Could not verify Git checkout state safely.',
    };
  }
}

function formatShellPath(targetPath, platform, homeDir) {
  const pathMod = platform === 'win32' ? win32Path : posixPath;
  const norm = pathMod.resolve(String(targetPath || '.'));
  if (!homeDir) return norm;
  const rawHome = pathMod.resolve(String(homeDir));

  if (platform === 'win32') {
    const baseHome = rawHome.length > 3 ? rawHome.replace(/\\+$/, '') : rawHome;
    const lowerNorm = norm.toLowerCase();
    const lowerHome = baseHome.toLowerCase();
    if (lowerNorm === lowerHome) return '$env:USERPROFILE';
    const prefix = lowerHome.endsWith('\\') ? lowerHome : `${lowerHome}\\`;
    if (lowerNorm.startsWith(prefix)) {
      const rest = norm.slice(baseHome.length).replace(/^\\+/, '');
      return `$env:USERPROFILE\\${rest}`;
    }
    return norm;
  }

  const baseHome = rawHome.length > 1 ? rawHome.replace(/\/+$/, '') : rawHome;
  if (norm === baseHome) return '~';
  const prefix = baseHome.endsWith('/') ? baseHome : `${baseHome}/`;
  if (norm.startsWith(prefix)) {
    return `~/${norm.slice(prefix.length)}`;
  }
  return norm;
}

function quotePosixShellPath(p) {
  if (p === '~') return '"$HOME"';
  if (p.startsWith('~/')) return `"$HOME/${p.slice(2)}"`;
  return `"${p}"`;
}

/**
 * Build an OS-tailored copyable fallback command for manual updates.
 * @param {{ installMode: string, pluginRoot: string, platform?: string, homeDir?: string }} options
 * @returns {string}
 */
export function buildFallbackCommand({
  installMode,
  pluginRoot,
  platform = process.platform,
  homeDir = homedir(),
}) {
  const pathMod = platform === 'win32' ? win32Path : posixPath;
  const resolvedRoot = pathMod.resolve(String(pluginRoot || '.'));
  const rootPath = formatShellPath(resolvedRoot, platform, homeDir);
  if (installMode === 'git_clean' || installMode === 'git_dirty') {
    if (platform === 'win32') {
      return `git -C "${rootPath}" pull --ff-only`;
    }
    return `git -C ${quotePosixShellPath(rootPath)} pull --ff-only`;
  }

  const parentDir = formatShellPath(pathMod.dirname(resolvedRoot), platform, homeDir);
  const zipUrl = `https://github.com/${REPO_OWNER}/${REPO_NAME}/releases/latest/download/${ZIP_ASSET_NAME}`;
  if (platform === 'win32') {
    return `$z = "$env:TEMP\\cm.zip"; Invoke-WebRequest -Uri "${zipUrl}" -OutFile $z; Expand-Archive -Force -Path $z -DestinationPath "${parentDir}"; Remove-Item $z`;
  }
  return `curl -fsSL -L ${zipUrl} -o /tmp/cm.zip && unzip -o /tmp/cm.zip -d ${quotePosixShellPath(parentDir)} && rm -f /tmp/cm.zip`;
}

function summarizeReleaseBody(body) {
  if (typeof body !== 'string' || !body.trim()) return '';
  const lines = body
    .split(/\r?\n/)
    .map((line) => line.replace(/^#+\s*/, '').replace(/^[-*]\s*/, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').trim())
    .filter((line) => line && !/^what'?s changed$/i.test(line) && !/^full changelog:/i.test(line));
  if (!lines.length) return '';
  const summary = lines.slice(0, 2).join(' · ');
  return summary.length > 180 ? `${summary.slice(0, 177).trimEnd()}…` : summary;
}

async function fetchWithTimeout(fetchImpl, url, init, timeoutMs, setT, clearT) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = 0;
  if (controller && timeoutMs > 0) {
    timer = setT(() => controller.abort(), timeoutMs);
    timer?.unref?.();
  }
  try {
    return await fetchImpl(url, {
      ...init,
      ...(controller ? { signal: controller.signal } : {}),
    });
  } finally {
    if (timer) clearT(timer);
  }
}

async function readResponseBuffer(res, maxBytes) {
  const lenHeader = res.headers?.get?.('content-length');
  if (lenHeader) {
    const declared = Number(lenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error('Downloaded response exceeds size limit.');
    }
  }
  let buf;
  if (typeof res.arrayBuffer === 'function') {
    buf = Buffer.from(await res.arrayBuffer());
  } else if (typeof res.text === 'function') {
    buf = Buffer.from(await res.text(), 'utf8');
  } else {
    throw new Error('Unexpected fetch response body.');
  }
  if (buf.length > maxBytes) {
    throw new Error('Downloaded response exceeds size limit.');
  }
  return buf;
}

function readDismissedVersion(stateFilePath, fsOps = {}) {
  if (!stateFilePath) return null;
  const read = fsOps.readFileSync || readFileSync;
  try {
    const parsed = JSON.parse(read(stateFilePath, 'utf8'));
    if (parsed && typeof parsed.dismissedVersion === 'string' && parseSemver(parsed.dismissedVersion)) {
      return parseSemver(parsed.dismissedVersion).normalized;
    }
  } catch {
    // Missing, unreadable, or corrupt state degrades cleanly to in-memory dismissal.
  }
  return null;
}

function writeDismissedVersion(stateFilePath, version, fsOps = {}) {
  if (!stateFilePath) return;
  const mkdir = fsOps.mkdirSync || mkdirSync;
  const write = fsOps.writeFileSync || writeFileSync;
  try {
    mkdir(dirname(stateFilePath), { recursive: true });
    write(stateFilePath, JSON.stringify({ dismissedVersion: version }, null, 2) + '\n', 'utf8');
  } catch {
    // Unwritable state file degrades cleanly to in-memory dismissal.
  }
}

/**
 * Create a disabled/inert updater snapshot (used when update checking is turned off).
 * @param {string} currentVersion
 */
export function createDisabledUpdateSnapshot(currentVersion) {
  return Object.freeze({
    state: 'idle',
    currentVersion: String(currentVersion || '1.4.0'),
    latestVersion: null,
    releaseUrl: RELEASES_PAGE_URL,
    releaseNotes: '',
    installMode: 'zip',
    canAutoUpdate: false,
    dismissed: false,
    fallbackCommand: '',
    error: null,
    checkedAt: null,
  });
}

/**
 * Create the background release checker and one-click updater controller.
 *
 * @param {object} options
 */
export function createUpdater(options = {}) {
  const currentVersion = parseSemver(String(options.currentVersion || '1.4.0'))?.normalized || String(options.currentVersion || '1.4.0');
  const pluginRoot = resolve(options.pluginRoot || process.cwd());
  const stateDir = options.stateDir !== undefined ? options.stateDir : process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || '';
  const stateFilePath = stateDir ? join(resolve(stateDir), STATE_FILENAME) : '';
  const fetchImpl = options.fetch || globalThis.fetch;
  const execGit = options.execGit || defaultExecGit;
  const fsOps = options.fsOps || {};
  const platform = options.platform || process.platform;
  const homeDir = options.homeDir ?? homedir();
  const exitFn = typeof options.exitFn === 'function' ? options.exitFn : (code) => process.exit(code);
  const setT = options.setTimeout || setTimeout;
  const clearT = options.clearTimeout || clearTimeout;
  const setInt = options.setInterval || setInterval;
  const clearInt = options.clearInterval || clearInterval;
  const now = options.now || (() => Date.now());
  const checkIntervalMs = options.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS;
  const initialDelayMs = options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
  const exitDelayMs = options.exitDelayMs ?? DEFAULT_EXIT_DELAY_MS;
  const fetchTimeoutMs = options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const downloadTimeoutMs = options.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;
  const limits = options.zipLimits || {};

  let stopped = false;
  let initialTimer = 0;
  let intervalTimer = 0;
  let exitTimer = 0;
  let checkInFlight = null;
  let applyInFlight = null;

  let state = 'idle';
  let latestVersion = null;
  let releaseUrl = RELEASES_PAGE_URL;
  let releaseNotes = '';
  let zipUrl = null;
  let sha256Url = null;
  let releaseEtag = null;
  let installMode = 'zip';
  let error = null;
  let checkedAt = null;
  let dismissedVersion = readDismissedVersion(stateFilePath, fsOps);

  function computeCanAutoUpdate() {
    if (!latestVersion || !isNewerStableVersion(latestVersion, currentVersion)) return false;
    if (installMode === 'git_clean') return true;
    if (installMode === 'zip') return Boolean(zipUrl && sha256Url);
    return false;
  }

  function getSnapshot() {
    const isDismissed = Boolean(latestVersion && dismissedVersion && dismissedVersion === latestVersion);
    return Object.freeze({
      state,
      currentVersion,
      latestVersion,
      releaseUrl,
      releaseNotes,
      installMode,
      canAutoUpdate: computeCanAutoUpdate(),
      dismissed: isDismissed,
      fallbackCommand: buildFallbackCommand({ installMode, pluginRoot, platform, homeDir }),
      error,
      checkedAt,
    });
  }

  function getSignature() {
    const snap = getSnapshot();
    return `${snap.state}|${snap.latestVersion || ''}|${snap.installMode}|${snap.canAutoUpdate ? 1 : 0}|${snap.dismissed ? 1 : 0}|${snap.error || ''}`;
  }

  function isBusyState() {
    return (
      state === 'downloading' ||
      state === 'verifying' ||
      state === 'installing' ||
      state === 'restarting'
    );
  }

  async function refreshInstallMode() {
    const detected = await detectInstallMode(pluginRoot, {
      execGit,
      isWritable: options.isWritable,
      fsOps,
    });
    installMode = detected.mode;
    return detected;
  }

  async function checkNow() {
    if (stopped || typeof fetchImpl !== 'function') return getSnapshot();
    if (checkInFlight) return checkInFlight;

    checkInFlight = (async () => {
      try {
        const headers = {
          Accept: 'application/vnd.github+json',
          'User-Agent': `antigravity-context-monitor/${currentVersion}`,
          'X-GitHub-Api-Version': '2022-11-28',
        };
        if (releaseEtag) headers['If-None-Match'] = releaseEtag;

        const res = await fetchWithTimeout(
          fetchImpl,
          RELEASES_API_URL,
          { method: 'GET', headers },
          fetchTimeoutMs,
          setT,
          clearT
        );
        if (stopped) return getSnapshot();

        checkedAt = new Date(now()).toISOString();

        if (res.status === 304) {
          return getSnapshot();
        }
        if (!res.ok) {
          return getSnapshot();
        }

        const nextEtag = res.headers?.get?.('etag');
        if (nextEtag) releaseEtag = nextEtag;

        const data = await res.json();
        if (stopped || !data || typeof data !== 'object') return getSnapshot();
        if (data.draft === true || data.prerelease === true) {
          if (!isBusyState()) {
            state = 'idle';
            latestVersion = null;
          }
          return getSnapshot();
        }

        const parsedTag = parseSemver(String(data.tag_name || ''));
        if (!parsedTag || !isNewerStableVersion(parsedTag.normalized, currentVersion)) {
          if (!isBusyState()) {
            state = 'idle';
            latestVersion = null;
            zipUrl = null;
            sha256Url = null;
            error = null;
          }
          return getSnapshot();
        }

        const assets = Array.isArray(data.assets) ? data.assets : [];
        const zipAsset = assets.find((a) => a?.name === ZIP_ASSET_NAME);
        const shaAsset = assets.find((a) => a?.name === SHA256_ASSET_NAME);
        const nextZipUrl = isAllowedReleaseAssetUrl(zipAsset?.browser_download_url)
          ? zipAsset.browser_download_url
          : null;
        const nextShaUrl = isAllowedReleaseAssetUrl(shaAsset?.browser_download_url)
          ? shaAsset.browser_download_url
          : null;

        // Require both archive and checksum assets before advertising a release.
        if (!nextZipUrl || !nextShaUrl) {
          return getSnapshot();
        }

        await refreshInstallMode();
        if (stopped) return getSnapshot();

        if (!isBusyState()) {
          latestVersion = parsedTag.normalized;
          releaseUrl = sanitizeReleaseUrl(data.html_url);
          releaseNotes = summarizeReleaseBody(data.body);
          zipUrl = nextZipUrl;
          sha256Url = nextShaUrl;
          error = null;
          state = 'available';
        }
      } catch {
        // Background release checks fail silently so live telemetry stays unaffected.
      } finally {
        checkInFlight = null;
      }
      return getSnapshot();
    })();

    return checkInFlight;
  }

  function scheduleRestart() {
    state = 'restarting';
    error = null;
    if (exitTimer) clearT(exitTimer);
    exitTimer = setT(() => {
      exitTimer = 0;
      if (!stopped) exitFn(0);
    }, exitDelayMs);
    exitTimer?.unref?.();
  }

  async function runZipPipeline(targetVersion, targetZipUrl, targetShaUrl) {
    try {
      const detected = await refreshInstallMode();
      if (stopped) return;
      if (detected.mode === 'git_dirty' || detected.mode === 'readonly') {
        throw new Error(
          detected.mode === 'git_dirty'
            ? 'Cannot auto-update a Git checkout with local changes or a non-main branch.'
            : 'Cannot auto-update because the plugin folder is read-only.'
        );
      }

      if (!isAllowedReleaseAssetUrl(targetZipUrl) || !isAllowedReleaseAssetUrl(targetShaUrl)) {
        throw new Error('Release download URL failed origin verification.');
      }

      const headers = { 'User-Agent': `antigravity-context-monitor/${currentVersion}` };
      const [zipRes, shaRes] = await Promise.all([
        fetchWithTimeout(fetchImpl, targetZipUrl, { method: 'GET', headers }, downloadTimeoutMs, setT, clearT),
        fetchWithTimeout(fetchImpl, targetShaUrl, { method: 'GET', headers }, fetchTimeoutMs, setT, clearT),
      ]);
      if (stopped) return;

      if (!zipRes.ok) {
        throw new Error(`Could not download release archive (HTTP ${zipRes.status}).`);
      }
      if (!shaRes.ok) {
        throw new Error(`Release checksum file is missing or unavailable (HTTP ${shaRes.status}).`);
      }

      const zipBuf = await readResponseBuffer(zipRes, limits.maxZipBytes ?? MAX_ZIP_BYTES);
      const shaBuf = await readResponseBuffer(shaRes, 64 * 1024);
      if (stopped) return;

      state = 'verifying';
      const expectedHash = parseSha256Sum(shaBuf.toString('utf8'), ZIP_ASSET_NAME);
      if (!expectedHash) {
        throw new Error('Release checksum file is invalid or missing context-monitor.zip.');
      }
      if (!verifySha256(zipBuf, expectedHash)) {
        throw new Error('Downloaded archive failed SHA-256 checksum verification.');
      }

      const entries = extractZipEntries(zipBuf, limits);
      validateExtractedRelease(entries, targetVersion);
      if (stopped) return;

      // Re-check install mode immediately before mutating files on disk.
      const preWriteCheck = await refreshInstallMode();
      if (preWriteCheck.mode !== 'zip') {
        throw new Error('Plugin directory changed before install; auto-update aborted safely.');
      }

      state = 'installing';
      applyEntriesWithRollback(pluginRoot, entries, fsOps);
      if (stopped) return;

      scheduleRestart();
    } catch (err) {
      if (stopped) return;
      state = 'error';
      error = String(err?.message || 'Update failed unexpectedly.');
    } finally {
      applyInFlight = null;
    }
  }

  async function runGitPipeline() {
    try {
      const detected = await refreshInstallMode();
      if (stopped) return;
      if (detected.mode !== 'git_clean') {
        throw new Error(
          detected.reason || 'Git checkout is not on a clean main branch; update manually.'
        );
      }

      state = 'installing';
      await execGit(['pull', '--ff-only'], pluginRoot);
      if (stopped) return;

      const read = fsOps.readFileSync || readFileSync;
      let manifest;
      try {
        manifest = JSON.parse(read(join(pluginRoot, 'plugin.json'), 'utf8'));
      } catch {
        throw new Error('Updated plugin.json could not be parsed after git pull.');
      }
      if (manifest?.name !== 'context-monitor') {
        throw new Error('Updated plugin.json does not match context-monitor.');
      }
      if (!isNewerStableVersion(String(manifest?.version || ''), currentVersion)) {
        throw new Error(
          `Git pull finished, but plugin.json is still at v${manifest?.version || currentVersion} instead of a newer release.`
        );
      }

      scheduleRestart();
    } catch (err) {
      if (stopped) return;
      state = 'error';
      error = String(err?.message || 'Git fast-forward update failed.');
    } finally {
      applyInFlight = null;
    }
  }

  /**
   * Synchronous trigger for POST /api/update/apply.
   * Transitions synchronously to `downloading` and runs the async pipeline in the background.
   */
  function applyUpdate() {
    if (stopped) {
      return { ok: false, error: 'Updater has stopped.', update: getSnapshot() };
    }
    if (isBusyState()) {
      return { ok: true, inProgress: true, update: getSnapshot() };
    }
    if (!latestVersion || !isNewerStableVersion(latestVersion, currentVersion)) {
      return { ok: false, error: 'No newer release is available.', update: getSnapshot() };
    }
    if (installMode === 'git_dirty') {
      return {
        ok: false,
        error: 'One-click update is disabled on dirty or non-main Git checkouts.',
        update: getSnapshot(),
      };
    }
    if (installMode === 'readonly') {
      return {
        ok: false,
        error: 'One-click update is disabled because the plugin folder is read-only.',
        update: getSnapshot(),
      };
    }
    if (installMode === 'zip' && (!zipUrl || !sha256Url)) {
      state = 'error';
      error = 'Release archive or checksum asset is missing.';
      return { ok: false, error, update: getSnapshot() };
    }

    dismissedVersion = null;
    error = null;
    state = 'downloading';

    const targetVersion = latestVersion;
    const targetZip = zipUrl;
    const targetSha = sha256Url;
    applyInFlight =
      installMode === 'git_clean'
        ? runGitPipeline()
        : runZipPipeline(targetVersion, targetZip, targetSha);

    return { ok: true, update: getSnapshot() };
  }

  /**
   * Dismiss notifications for the given version (defaults to current `latestVersion`).
   * @param {string} [version]
   */
  function dismiss(version) {
    if (isBusyState()) {
      return { ok: false, update: getSnapshot() };
    }
    const raw = version || latestVersion;
    const parsed = parseSemver(String(raw || ''));
    if (!parsed) {
      return { ok: false, update: getSnapshot() };
    }
    dismissedVersion = parsed.normalized;
    writeDismissedVersion(stateFilePath, dismissedVersion, fsOps);
    if (state === 'error') {
      state = 'available';
      error = null;
    }
    return { ok: true, update: getSnapshot() };
  }

  function start() {
    if (stopped) return;
    if (initialTimer || intervalTimer) return;
    initialTimer = setT(() => {
      initialTimer = 0;
      checkNow();
    }, Math.max(0, Number(initialDelayMs) || 0));
    initialTimer?.unref?.();

    if (checkIntervalMs > 0) {
      intervalTimer = setInt(() => {
        checkNow();
      }, checkIntervalMs);
      intervalTimer?.unref?.();
    }
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    if (initialTimer) clearT(initialTimer);
    if (intervalTimer) clearInt(intervalTimer);
    if (exitTimer) clearT(exitTimer);
    initialTimer = 0;
    intervalTimer = 0;
    exitTimer = 0;
  }

  function whenApplySettled() {
    return applyInFlight || Promise.resolve();
  }

  return {
    getSnapshot,
    getSignature,
    checkNow,
    applyUpdate,
    dismiss,
    start,
    stop,
    whenApplySettled,
  };
}
