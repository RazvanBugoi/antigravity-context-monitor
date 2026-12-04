import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import {
  DEFAULT_EXIT_DELAY_MS,
  RELEASES_API_URL,
  RELEASES_PAGE_URL,
  RELEASE_DOWNLOAD_PREFIX,
  SHA256_ASSET_NAME,
  ZIP_ASSET_NAME,
  applyEntriesWithRollback,
  buildFallbackCommand,
  compareSemver,
  computeCrc32,
  createUpdater,
  detectInstallMode,
  extractZipEntries,
  isAllowedReleaseAssetUrl,
  isAllowlistedRelPath,
  isNewerStableVersion,
  parseSemver,
  parseSha256Sum,
  sanitizeReleaseUrl,
  validateExtractedRelease,
  verifySha256,
} from '../updater.mjs';
import { STATIC_ROUTES } from '../service.mjs';
import { createFakeClock } from './dom-harness.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MONITOR_DIR = dirname(__dirname);
const REPO_ROOT = dirname(dirname(MONITOR_DIR));
const CAN_TEST_CHMOD = process.platform !== 'win32' && process.getuid?.() !== 0;

function makeTempDir(prefix = 'cm-upd-test-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

/**
 * Pure-Node ZIP archive builder for deterministic tests (supports STORE=0, DEFLATE=8, unix modes, raw overrides).
 * @param {Array<{ name: string, content?: string|Buffer, method?: 0|8, unixMode?: number, crcOverride?: number, flags?: number }>} entries
 */
function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const item of entries) {
    const nameBuf = Buffer.from(item.name, 'utf8');
    const rawData =
      item.content === undefined
        ? Buffer.alloc(0)
        : Buffer.isBuffer(item.content)
          ? item.content
          : Buffer.from(item.content, 'utf8');
    const method = item.method ?? 8;
    const compData = method === 8 ? deflateRawSync(rawData) : rawData;
    const crc = item.crcOverride !== undefined ? item.crcOverride >>> 0 : computeCrc32(rawData);
    const flags = item.flags ?? 0;
    const unixMode = item.unixMode ?? (item.name.endsWith('/') ? 0o040755 : 0o100644);
    const extAttrs = (unixMode << 16) >>> 0;

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4); // version needed
    lh.writeUInt16LE(flags, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(0, 10);
    lh.writeUInt16LE(0, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(compData.length, 18);
    lh.writeUInt32LE(rawData.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);

    localParts.push(lh, nameBuf, compData);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE((3 << 8) | 20, 4); // Unix host + version 2.0
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compData.length, 20);
    cd.writeUInt32LE(rawData.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(extAttrs, 38);
    cd.writeUInt32LE(offset, 42);

    centralParts.push(cd, nameBuf);
    offset += lh.length + nameBuf.length + compData.length;
  }

  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function buildValidReleaseZip(version = '1.4.0', extraEntries = []) {
  const entries = [
    { name: 'context-monitor/', method: 0 },
    { name: 'context-monitor/sidecars/', method: 0 },
    { name: 'context-monitor/sidecars/monitor/', method: 0 },
    {
      name: 'context-monitor/plugin.json',
      content: JSON.stringify({ name: 'context-monitor', version }, null, 2),
      method: 8,
    },
    {
      name: 'context-monitor/README.md',
      content: `# Context Monitor v${version}\n`,
      method: 0,
    },
    {
      name: 'context-monitor/sidecars/monitor/package.json',
      content: JSON.stringify({ name: 'context_monitor', version, type: 'module' }, null, 2),
      method: 8,
    },
    {
      name: 'context-monitor/sidecars/monitor/main.mjs',
      content: `// main v${version}\n`,
      method: 8,
    },
    {
      name: 'context-monitor/sidecars/monitor/service.mjs',
      content: `// service v${version}\n`,
      method: 8,
    },
    {
      name: 'context-monitor/sidecars/monitor/index.html',
      content: `<!doctype html><title>v${version}</title>\n`,
      method: 8,
    },
    ...extraEntries,
  ];
  const zipBuf = buildZip(entries);
  const shaHex = createHash('sha256').update(zipBuf).digest('hex');
  const shaText = `${shaHex}  ${ZIP_ASSET_NAME}\n`;
  return { zipBuf, shaHex, shaText };
}

function seedPluginRoot(dir, version = '1.3.0') {
  mkdirSync(join(dir, 'sidecars', 'monitor'), { recursive: true });
  writeFileSync(
    join(dir, 'plugin.json'),
    JSON.stringify({ name: 'context-monitor', version }, null, 2)
  );
  writeFileSync(join(dir, 'README.md'), `# Context Monitor v${version}\n`);
  writeFileSync(
    join(dir, 'sidecars', 'monitor', 'package.json'),
    JSON.stringify({ name: 'context_monitor', version, type: 'module' }, null, 2)
  );
  writeFileSync(join(dir, 'sidecars', 'monitor', 'main.mjs'), `// main v${version}\n`);
  writeFileSync(join(dir, 'sidecars', 'monitor', 'service.mjs'), `// service v${version}\n`);
  writeFileSync(join(dir, 'sidecars', 'monitor', 'index.html'), `<!doctype html><title>v${version}</title>\n`);
}

function makeReleaseJson(version, opts = {}) {
  const tag = opts.tag ?? `v${version}`;
  const assets = opts.assets ?? [
    {
      name: ZIP_ASSET_NAME,
      browser_download_url: `${RELEASE_DOWNLOAD_PREFIX}${tag}/${ZIP_ASSET_NAME}`,
    },
    {
      name: SHA256_ASSET_NAME,
      browser_download_url: `${RELEASE_DOWNLOAD_PREFIX}${tag}/${SHA256_ASSET_NAME}`,
    },
  ];
  return {
    tag_name: tag,
    draft: Boolean(opts.draft),
    prerelease: Boolean(opts.prerelease),
    html_url: opts.htmlUrl ?? `https://github.com/RazvanBugoi/antigravity-context-monitor/releases/tag/${tag}`,
    body: opts.body ?? `## What's Changed\n- Added calm updater\n- Improved reliability\n`,
    assets,
  };
}

function mockResponse({ status = 200, json, buffer, text, headers = {} } = {}) {
  const headerMap = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        return headerMap.get(String(name).toLowerCase()) ?? null;
      },
    },
    async json() {
      if (json !== undefined) return json;
      return JSON.parse(String(text ?? ''));
    },
    async arrayBuffer() {
      const b = buffer ?? Buffer.from(String(text ?? ''), 'utf8');
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    },
    async text() {
      if (text !== undefined) return text;
      return Buffer.from(buffer || '').toString('utf8');
    },
  };
}

test('semver parsing, comparison, URL validation, and path allowlist enforce strict rules', () => {
  assert.deepEqual(parseSemver('v1.4.0'), {
    major: 1,
    minor: 4,
    patch: 0,
    prerelease: null,
    normalized: '1.4.0',
  });
  assert.equal(parseSemver('not-a-version'), null);
  assert.equal(compareSemver('1.4.0', '1.3.9'), 1);
  assert.equal(compareSemver('1.3.0', '1.3.0'), 0);
  assert.equal(compareSemver('1.2.9', '1.3.0'), -1);
  assert.equal(compareSemver('1.4.0', '1.4.0-rc.1'), 1);

  assert.equal(isNewerStableVersion('v1.4.0', '1.3.0'), true);
  assert.equal(isNewerStableVersion('v1.3.0', '1.3.0'), false);
  assert.equal(isNewerStableVersion('v1.2.0', '1.3.0'), false);
  assert.equal(isNewerStableVersion('v1.4.0-beta.1', '1.3.0'), false);
  assert.equal(isNewerStableVersion('invalid', '1.3.0'), false);

  assert.equal(
    isAllowedReleaseAssetUrl(`${RELEASE_DOWNLOAD_PREFIX}v1.4.0/${ZIP_ASSET_NAME}`),
    true
  );
  assert.equal(
    isAllowedReleaseAssetUrl('http://github.com/RazvanBugoi/antigravity-context-monitor/releases/download/v1.4.0/context-monitor.zip'),
    false
  );
  assert.equal(
    isAllowedReleaseAssetUrl('https://github.com/evil/antigravity-context-monitor/releases/download/v1.4.0/context-monitor.zip'),
    false
  );
  assert.equal(
    sanitizeReleaseUrl('https://github.com/RazvanBugoi/antigravity-context-monitor/releases/tag/v1.4.0'),
    'https://github.com/RazvanBugoi/antigravity-context-monitor/releases/tag/v1.4.0'
  );
  assert.equal(sanitizeReleaseUrl('https://evil.example/releases/tag/v1.4.0'), RELEASES_PAGE_URL);

  assert.equal(isAllowlistedRelPath('plugin.json'), true);
  assert.equal(isAllowlistedRelPath('assets/logo.svg'), true);
  assert.equal(isAllowlistedRelPath('sidecars/monitor/updater.mjs'), true);
  assert.equal(isAllowlistedRelPath('../escape.js'), false);
  assert.equal(isAllowlistedRelPath('sidecars/monitor/../evil.js'), false);
  assert.equal(isAllowlistedRelPath('/etc/passwd'), false);
  assert.equal(isAllowlistedRelPath('C:\\Windows\\evil.dll'), false);
  assert.equal(isAllowlistedRelPath('.git/config'), false);
  assert.equal(isAllowlistedRelPath('.github/workflows/release.yml'), false);
  assert.equal(isAllowlistedRelPath('sidecars/monitor/a\0b.js'), false);
});

test('SHA-256 verification and pure-Node ZIP extractor handle valid archives and reject all unsafe/tampered inputs (UPD-03, UPD-04)', () => {
  const { zipBuf, shaHex, shaText } = buildValidReleaseZip('1.4.0');

  // SHA-256 parsing and timing-safe verification
  assert.equal(parseSha256Sum(shaText, ZIP_ASSET_NAME), shaHex);
  assert.equal(parseSha256Sum(`${shaHex} *${ZIP_ASSET_NAME}\n`, ZIP_ASSET_NAME), shaHex);
  assert.equal(parseSha256Sum(`${shaHex}\n`, ZIP_ASSET_NAME), shaHex);
  assert.equal(parseSha256Sum(`${shaHex}  other.zip\n`, ZIP_ASSET_NAME), null);
  assert.equal(parseSha256Sum('not-a-hash', ZIP_ASSET_NAME), null);

  assert.equal(verifySha256(zipBuf, shaHex), true);
  assert.equal(verifySha256(zipBuf, '0'.repeat(64)), false);
  assert.equal(verifySha256(zipBuf, 'short'), false);

  // Valid extraction (both STORE and DEFLATE entries)
  const entries = extractZipEntries(zipBuf);
  assert.equal(entries.length, 6);
  validateExtractedRelease(entries, '1.4.0');

  // Reject CRC-32 mismatch
  const badCrcZip = buildZip([
    { name: 'context-monitor/plugin.json', content: '{"name":"context-monitor","version":"1.4.0"}', crcOverride: 0xdeadbeef },
  ]);
  assert.throws(() => extractZipEntries(badCrcZip), /CRC-32/);

  // Reject zip-slip traversal
  const zipSlip = buildZip([
    { name: 'context-monitor/../../outside.txt', content: 'pwned', method: 0 },
  ]);
  assert.throws(() => extractZipEntries(zipSlip), /path traversal/i);

  // Reject absolute path
  const absZip = buildZip([{ name: '/etc/passwd', content: 'root', method: 0 }]);
  assert.throws(() => extractZipEntries(absZip), /absolute path/i);

  // Reject Unix symlink entry
  const symlinkZip = buildZip([
    { name: 'context-monitor/README.md', content: '/etc/passwd', method: 0, unixMode: 0o120777 },
  ]);
  assert.throws(() => extractZipEntries(symlinkZip), /symbolic link/i);

  // Reject disallowed path outside allowlist
  const disallowedZip = buildZip([
    { name: 'context-monitor/.git/hooks/pre-commit', content: '#!/bin/sh', method: 0 },
  ]);
  assert.throws(() => extractZipEntries(disallowedZip), /disallowed plugin path/i);

  // Reject entry count limit and size limits
  assert.throws(() => extractZipEntries(zipBuf, { maxEntries: 2 }), /entry limit/i);
  assert.throws(() => extractZipEntries(zipBuf, { maxEntryBytes: 10 }), /maximum size/i);
  assert.throws(() => extractZipEntries(zipBuf, { maxExtractedBytes: 20 }), /total extracted size/i);
  assert.throws(() => extractZipEntries(zipBuf, { maxZipBytes: 100 }), /maximum allowed size/i);

  // Reject encrypted entry and unsupported compression method
  const encZip = buildZip([
    { name: 'context-monitor/README.md', content: 'secret', method: 0, flags: 1 },
  ]);
  assert.throws(() => extractZipEntries(encZip), /Encrypted/i);

  // Reject wrong plugin.json name or version mismatch
  const wrongName = buildValidReleaseZip('1.4.0');
  const badNameEntries = extractZipEntries(wrongName.zipBuf).map((e) =>
    e.relPath === 'plugin.json'
      ? { relPath: e.relPath, data: Buffer.from(JSON.stringify({ name: 'other-plugin', version: '1.4.0' })) }
      : e
  );
  assert.throws(() => validateExtractedRelease(badNameEntries, '1.4.0'), /does not belong to context-monitor/i);
  assert.throws(() => validateExtractedRelease(entries, '1.5.0'), /does not match expected/i);
});

test('applyEntriesWithRollback restores all original files and removes temp/new files on mid-write FS failure (UPD-04)', () => {
  const dir = makeTempDir();
  try {
    seedPluginRoot(dir, '1.3.0');
    const origPlugin = readFileSync(join(dir, 'plugin.json'), 'utf8');
    const origReadme = readFileSync(join(dir, 'README.md'), 'utf8');

    const { zipBuf } = buildValidReleaseZip('1.4.0', [
      { name: 'context-monitor/assets/new-file.txt', content: 'brand new', method: 0 },
    ]);
    const entries = extractZipEntries(zipBuf);

    // Fail on the 5th rename (after several files have already been swapped in!)
    let renameCalls = 0;
    assert.throws(
      () =>
        applyEntriesWithRollback(dir, entries, {
          renameSync(src, dest) {
            renameCalls += 1;
            if (renameCalls === 5) {
              const err = new Error('Simulated disk error');
              err.code = 'EIO';
              throw err;
            }
            return renameSync(src, dest);
          },
        }),
      /Simulated disk error/
    );

    assert.equal(readFileSync(join(dir, 'plugin.json'), 'utf8'), origPlugin);
    assert.equal(readFileSync(join(dir, 'README.md'), 'utf8'), origReadme);
    assert.equal(existsSync(join(dir, 'assets', 'new-file.txt')), false);

    // Zero leftover temp/backup files
    const rootFiles = readdirSync(dir);
    assert.equal(rootFiles.some((f) => f.includes('.cm-upd-')), false);
    const monFiles = readdirSync(join(dir, 'sidecars', 'monitor'));
    assert.equal(monFiles.some((f) => f.includes('.cm-upd-')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('detectInstallMode and buildFallbackCommand classify zip, git_clean, git_dirty, and readonly installs (UPD-05)', async () => {
  const dir = makeTempDir();
  try {
    const zipDir = join(dir, 'zip-install');
    seedPluginRoot(zipDir, '1.3.0');
    assert.deepEqual(await detectInstallMode(zipDir), { mode: 'zip' });

    // Nested under a parent .git dir must STILL be detected as zip!
    const parentRepo = join(dir, 'workspace-repo');
    mkdirSync(join(parentRepo, '.git'), { recursive: true });
    const nestedZip = join(parentRepo, '.agents', 'plugins', 'context-monitor');
    seedPluginRoot(nestedZip, '1.3.0');
    assert.deepEqual(await detectInstallMode(nestedZip), { mode: 'zip' });

    // Git checkout modes via injected execGit
    const gitDir = join(dir, 'git-install');
    seedPluginRoot(gitDir, '1.3.0');
    mkdirSync(join(gitDir, '.git'), { recursive: true });

    const cleanMode = await detectInstallMode(gitDir, {
      execGit: async (args) =>
        args[0] === 'rev-parse' ? { stdout: 'main\n' } : { stdout: '' },
    });
    assert.equal(cleanMode.mode, 'git_clean');

    const dirtyStatus = await detectInstallMode(gitDir, {
      execGit: async (args) =>
        args[0] === 'rev-parse' ? { stdout: 'main\n' } : { stdout: ' M sidecars/monitor/app.js\n' },
    });
    assert.equal(dirtyStatus.mode, 'git_dirty');

    const featureBranch = await detectInstallMode(gitDir, {
      execGit: async (args) =>
        args[0] === 'rev-parse' ? { stdout: 'feat/my-branch\n' } : { stdout: '' },
    });
    assert.equal(featureBranch.mode, 'git_dirty');

    // Read-only detection (both injected and real chmod when supported)
    const roInjected = await detectInstallMode(zipDir, { isWritable: () => false });
    assert.equal(roInjected.mode, 'readonly');

    if (CAN_TEST_CHMOD) {
      const roDir = join(dir, 'readonly-install');
      seedPluginRoot(roDir, '1.3.0');
      chmodSync(roDir, 0o555);
      try {
        assert.equal((await detectInstallMode(roDir)).mode, 'readonly');
      } finally {
        chmodSync(roDir, 0o755);
      }
    }

    // OS-tailored fallback commands
    const macZipCmd = buildFallbackCommand({
      installMode: 'zip',
      pluginRoot: '/Users/alex/.gemini/config/plugins/context-monitor',
      platform: 'darwin',
      homeDir: '/Users/alex',
    });
    assert.ok(macZipCmd.includes('curl -fsSL -L'));
    assert.ok(macZipCmd.includes('unzip -o'));
    assert.ok(macZipCmd.includes('$HOME/.gemini/config/plugins'));

    const winZipCmd = buildFallbackCommand({
      installMode: 'readonly',
      pluginRoot: 'C:\\Users\\alex\\.gemini\\config\\plugins\\context-monitor',
      platform: 'win32',
      homeDir: 'C:\\Users\\alex',
    });
    assert.ok(winZipCmd.includes('Invoke-WebRequest'));
    assert.ok(winZipCmd.includes('Expand-Archive -Force'));

    const macGitCmd = buildFallbackCommand({
      installMode: 'git_dirty',
      pluginRoot: '/Users/alex/.gemini/config/plugins/context-monitor',
      platform: 'darwin',
      homeDir: '/Users/alex',
    });
    assert.equal(macGitCmd, 'git -C "$HOME/.gemini/config/plugins/context-monitor" pull --ff-only');

    // POSIX exact $HOME and sibling-prefix boundary
    assert.equal(
      buildFallbackCommand({
        installMode: 'git_dirty',
        pluginRoot: '/Users/alex',
        platform: 'darwin',
        homeDir: '/Users/alex',
      }),
      'git -C "$HOME" pull --ff-only'
    );
    const macHomeParentZip = buildFallbackCommand({
      installMode: 'zip',
      pluginRoot: '/Users/alex/context-monitor',
      platform: 'darwin',
      homeDir: '/Users/alex',
    });
    assert.ok(macHomeParentZip.includes('-d "$HOME"'), `expected "$HOME" in ${macHomeParentZip}`);
    const macSiblingCmd = buildFallbackCommand({
      installMode: 'git_dirty',
      pluginRoot: '/Users/alex2/plugins/context-monitor',
      platform: 'darwin',
      homeDir: '/Users/alex',
    });
    assert.equal(macSiblingCmd, 'git -C "/Users/alex2/plugins/context-monitor" pull --ff-only');

    // Windows path.win32 parent resolution & homeDir separator boundary
    assert.ok(
      winZipCmd.includes('-DestinationPath "$env:USERPROFILE\\.gemini\\config\\plugins"'),
      `expected Windows USERPROFILE parent in ${winZipCmd}`
    );
    const winSiblingCmd = buildFallbackCommand({
      installMode: 'git_dirty',
      pluginRoot: 'C:\\Users\\alex2\\plugins\\context-monitor',
      platform: 'win32',
      homeDir: 'C:\\Users\\alex',
    });
    assert.equal(winSiblingCmd, 'git -C "C:\\Users\\alex2\\plugins\\context-monitor" pull --ff-only');
    assert.equal(
      buildFallbackCommand({
        installMode: 'git_dirty',
        pluginRoot: 'C:\\Users\\alex',
        platform: 'win32',
        homeDir: 'C:\\Users\\alex',
      }),
      'git -C "$env:USERPROFILE" pull --ff-only'
    );
    assert.equal(DEFAULT_EXIT_DELAY_MS, 1500);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createUpdater covers UPD-01..UPD-06: check, silent failures, happy ZIP apply, tampered reject, git_clean/git_dirty, and persisted dismissal', async () => {
  const dir = makeTempDir();
  try {
    const pluginRoot = join(dir, 'plugin');
    const stateDir = join(dir, 'sidecar_data');
    seedPluginRoot(pluginRoot, '1.3.0');
    const clock = createFakeClock();
    const { zipBuf, shaText } = buildValidReleaseZip('1.4.0');

    // 1. UPD-02: Offline / 403 / draft / prerelease / current version stay idle & silent
    let releaseHandler = async () => {
      throw new Error('ECONNREFUSED');
    };
    const seenHeaders = [];
    const fetchMock = async (url, init = {}) => {
      seenHeaders.push({ url, headers: init.headers || {} });
      return releaseHandler(url, init);
    };

    const exitCodes = [];
    const updater = createUpdater({
      currentVersion: '1.3.0',
      pluginRoot,
      stateDir,
      fetch: fetchMock,
      exitFn: (code) => exitCodes.push(code),
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      setInterval: clock.setInterval,
      clearInterval: clock.clearInterval,
      now: clock.now,
      initialDelayMs: 500,
      checkIntervalMs: 10_000,
      exitDelayMs: 250,
    });

    try {
      await updater.checkNow();
      assert.equal(updater.getSnapshot().state, 'idle');

      // 403 rate limit stays silent
      releaseHandler = async () => mockResponse({ status: 403, text: 'rate limit' });
      await updater.checkNow();
      assert.equal(updater.getSnapshot().state, 'idle');

      // Draft and prerelease ignored
      releaseHandler = async () => mockResponse({ json: makeReleaseJson('1.4.0', { draft: true }) });
      await updater.checkNow();
      assert.equal(updater.getSnapshot().state, 'idle');

      releaseHandler = async () => mockResponse({ json: makeReleaseJson('1.4.0-rc.1', { prerelease: true }) });
      await updater.checkNow();
      assert.equal(updater.getSnapshot().state, 'idle');

      // Same version ignored
      releaseHandler = async () => mockResponse({ json: makeReleaseJson('1.3.0') });
      await updater.checkNow();
      assert.equal(updater.getSnapshot().state, 'idle');

      // 2. UPD-01: Valid v1.4.0 release with ETag, followed by 304 Not Modified with If-None-Match
      releaseHandler = async (url) => {
        if (url === RELEASES_API_URL) {
          return mockResponse({
            status: 200,
            headers: { etag: 'W/"rel-140"' },
            json: makeReleaseJson('1.4.0'),
          });
        }
        if (url.endsWith(ZIP_ASSET_NAME)) return mockResponse({ buffer: zipBuf });
        if (url.endsWith(SHA256_ASSET_NAME)) return mockResponse({ text: shaText });
        return mockResponse({ status: 404 });
      };

      const avail = await updater.checkNow();
      assert.equal(avail.state, 'available');
      assert.equal(avail.latestVersion, '1.4.0');
      assert.equal(avail.canAutoUpdate, true);
      assert.equal(avail.dismissed, false);

      // Next check sends If-None-Match and honors 304
      releaseHandler = async () => mockResponse({ status: 304 });
      await updater.checkNow();
      assert.equal(seenHeaders.at(-1).headers['If-None-Match'], 'W/"rel-140"');
      assert.equal(updater.getSnapshot().state, 'available');

      // 3. UPD-06: Dismiss persists across instances, and v1.5.0 resurfaces
      const disRes = updater.dismiss('1.4.0');
      assert.equal(disRes.ok, true);
      assert.equal(disRes.update.dismissed, true);

      const secondUpdater = createUpdater({
        currentVersion: '1.3.0',
        pluginRoot,
        stateDir,
        fetch: async () => mockResponse({ json: makeReleaseJson('1.4.0') }),
        setTimeout: clock.setTimeout,
        clearTimeout: clock.clearTimeout,
        setInterval: clock.setInterval,
        clearInterval: clock.clearInterval,
        now: clock.now,
      });
      await secondUpdater.checkNow();
      assert.equal(secondUpdater.getSnapshot().dismissed, true);
      secondUpdater.stop();

      // v1.5.0 resurfaces
      const thirdUpdater = createUpdater({
        currentVersion: '1.3.0',
        pluginRoot,
        stateDir,
        fetch: async () => mockResponse({ json: makeReleaseJson('1.5.0') }),
        setTimeout: clock.setTimeout,
        clearTimeout: clock.clearTimeout,
        setInterval: clock.setInterval,
        clearInterval: clock.clearInterval,
        now: clock.now,
      });
      await thirdUpdater.checkNow();
      assert.equal(thirdUpdater.getSnapshot().dismissed, false);
      assert.equal(thirdUpdater.getSnapshot().latestVersion, '1.5.0');
      thirdUpdater.stop();

      // 4. UPD-04: Tampered ZIP leaves pluginRoot untouched and enters error state
      releaseHandler = async (url) => {
        if (url.endsWith(ZIP_ASSET_NAME)) return mockResponse({ buffer: Buffer.from('corrupted-bytes') });
        if (url.endsWith(SHA256_ASSET_NAME)) return mockResponse({ text: shaText });
        return mockResponse({ status: 404 });
      };
      const badApply = updater.applyUpdate();
      assert.equal(badApply.ok, true);
      assert.equal(badApply.update.state, 'downloading');
      await updater.whenApplySettled();
      assert.equal(updater.getSnapshot().state, 'error');
      assert.match(updater.getSnapshot().error, /SHA-256/i);
      assert.equal(JSON.parse(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8')).version, '1.3.0');
      assert.deepEqual(exitCodes, []);

      // 5. UPD-03: Valid ZIP happy path replaces files and calls exitFn(0) after exitDelayMs
      releaseHandler = async (url) => {
        if (url.endsWith(ZIP_ASSET_NAME)) return mockResponse({ buffer: zipBuf });
        if (url.endsWith(SHA256_ASSET_NAME)) return mockResponse({ text: shaText });
        return mockResponse({ status: 404 });
      };
      const goodApply = updater.applyUpdate();
      assert.equal(goodApply.ok, true);
      assert.equal(goodApply.update.state, 'downloading');
      await updater.whenApplySettled();
      assert.equal(updater.getSnapshot().state, 'restarting');
      assert.equal(JSON.parse(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8')).version, '1.4.0');
      assert.equal(readFileSync(join(pluginRoot, 'README.md'), 'utf8'), '# Context Monitor v1.4.0\n');
      assert.deepEqual(exitCodes, []);

      await clock.advanceTime(250);
      assert.deepEqual(exitCodes, [0]);
    } finally {
      updater.stop();
    }

    // Verify timer cleanup after start() + stop()
    assert.deepEqual(clock.pendingTimers(), { timeouts: 0, intervals: 0, rafs: 0 });

    // 6. UPD-05: git_clean runs git pull --ff-only; git_dirty blocks apply
    const gitRoot = join(dir, 'git-plugin');
    seedPluginRoot(gitRoot, '1.3.0');
    mkdirSync(join(gitRoot, '.git'), { recursive: true });
    const gitCalls = [];
    const gitExitCodes = [];
    const gitUpdater = createUpdater({
      currentVersion: '1.3.0',
      pluginRoot: gitRoot,
      stateDir: '',
      fetch: async () => mockResponse({ json: makeReleaseJson('1.4.0') }),
      execGit: async (args) => {
        gitCalls.push(args);
        if (args[0] === 'rev-parse') return { stdout: 'main\n' };
        if (args[0] === 'status') return { stdout: '' };
        if (args[0] === 'pull') {
          writeFileSync(join(gitRoot, 'plugin.json'), JSON.stringify({ name: 'context-monitor', version: '1.4.0' }));
          return { stdout: 'Fast-forward\n' };
        }
        return { stdout: '' };
      },
      exitFn: (code) => gitExitCodes.push(code),
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      setInterval: clock.setInterval,
      clearInterval: clock.clearInterval,
      exitDelayMs: 100,
    });
    await gitUpdater.checkNow();
    assert.equal(gitUpdater.getSnapshot().installMode, 'git_clean');
    assert.equal(gitUpdater.getSnapshot().canAutoUpdate, true);
    gitUpdater.applyUpdate();
    await gitUpdater.whenApplySettled();
    assert.equal(gitUpdater.getSnapshot().state, 'restarting');
    assert.ok(gitCalls.some((a) => a[0] === 'pull' && a[1] === '--ff-only'));
    await clock.advanceTime(100);
    assert.deepEqual(gitExitCodes, [0]);
    gitUpdater.stop();

    // git_clean fails cleanly when git pull does not advance plugin.json past currentVersion
    const staleGitRoot = join(dir, 'git-plugin-stale');
    seedPluginRoot(staleGitRoot, '1.3.0');
    mkdirSync(join(staleGitRoot, '.git'), { recursive: true });
    const staleExitCodes = [];
    const staleGitUpdater = createUpdater({
      currentVersion: '1.3.0',
      pluginRoot: staleGitRoot,
      stateDir: '',
      fetch: async () => mockResponse({ json: makeReleaseJson('1.4.0') }),
      execGit: async (args) => {
        if (args[0] === 'rev-parse') return { stdout: 'main\n' };
        if (args[0] === 'status') return { stdout: '' };
        return { stdout: 'Already up to date.\n' };
      },
      exitFn: (code) => staleExitCodes.push(code),
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      setInterval: clock.setInterval,
      clearInterval: clock.clearInterval,
      exitDelayMs: 100,
    });
    await staleGitUpdater.checkNow();
    staleGitUpdater.applyUpdate();
    await staleGitUpdater.whenApplySettled();
    assert.equal(staleGitUpdater.getSnapshot().state, 'error');
    assert.match(staleGitUpdater.getSnapshot().error, /still at v1\.3\.0/i);
    await clock.advanceTime(200);
    assert.deepEqual(staleExitCodes, []);
    staleGitUpdater.stop();

    // git_dirty blocks apply
    const dirtyUpdater = createUpdater({
      currentVersion: '1.3.0',
      pluginRoot: gitRoot,
      stateDir: '',
      fetch: async () => mockResponse({ json: makeReleaseJson('1.4.0') }),
      execGit: async (args) =>
        args[0] === 'rev-parse' ? { stdout: 'main\n' } : { stdout: ' M README.md\n' },
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      setInterval: clock.setInterval,
      clearInterval: clock.clearInterval,
    });
    await dirtyUpdater.checkNow();
    assert.equal(dirtyUpdater.getSnapshot().installMode, 'git_dirty');
    assert.equal(dirtyUpdater.getSnapshot().canAutoUpdate, false);
    const blockedRes = dirtyUpdater.applyUpdate();
    assert.equal(blockedRes.ok, false);
    dirtyUpdater.stop();

    // Corrupt state file degrades cleanly to in-memory dismissal
    const badStateDir = join(dir, 'corrupt-state');
    mkdirSync(badStateDir, { recursive: true });
    writeFileSync(join(badStateDir, 'context-monitor-updater.json'), '{not-valid-json');
    const resilientUpdater = createUpdater({
      currentVersion: '1.3.0',
      pluginRoot,
      stateDir: badStateDir,
      fetch: async () => mockResponse({ json: makeReleaseJson('1.4.0') }),
    });
    assert.equal(resilientUpdater.getSnapshot().dismissed, false);
    resilientUpdater.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('packaging & route sync: STATIC_ROUTES, index.html, main.mjs, and release.yml stay 100% aligned', () => {
  const indexHtml = readFileSync(join(MONITOR_DIR, 'index.html'), 'utf8');
  const mainMjs = readFileSync(join(MONITOR_DIR, 'main.mjs'), 'utf8');
  const releaseYml = readFileSync(join(REPO_ROOT, '.github', 'workflows', 'release.yml'), 'utf8');

  // main.mjs uses STATIC_ROUTES from service.mjs and exposes all updater APIs
  assert.ok(mainMjs.includes('STATIC_ROUTES'));
  assert.ok(mainMjs.includes("'/api/update'"));
  assert.ok(mainMjs.includes("'/api/update/apply'"));
  assert.ok(mainMjs.includes("'/api/update/dismiss'"));
  assert.ok(mainMjs.includes('CONTEXT_MONITOR_DISABLE_UPDATE_CHECK'));

  // Every STATIC_ROUTES entry is loaded in index.html with ?v={{VERSION}} and copied in release.yml
  for (const [route, [filename]] of Object.entries(STATIC_ROUTES)) {
    assert.ok(
      indexHtml.includes(`${route}?v={{VERSION}}`),
      `index.html is missing versioned reference for ${route}`
    );
    assert.ok(
      releaseYml.includes(`sidecars/monitor/${filename}`),
      `release.yml is missing sidecars/monitor/${filename}`
    );
  }

  // Script load order: updater-ui.js between ui-utils.js and app.js
  const utilsIdx = indexHtml.indexOf('/ui-utils.js?v={{VERSION}}');
  const updaterIdx = indexHtml.indexOf('/updater-ui.js?v={{VERSION}}');
  const appIdx = indexHtml.indexOf('/app.js?v={{VERSION}}');
  assert.ok(utilsIdx !== -1 && updaterIdx > utilsIdx && appIdx > updaterIdx);

  // Every runtime file directly under sidecars/monitor/ is copied into context-monitor.zip in release.yml
  const runtimeFiles = readdirSync(MONITOR_DIR).filter((name) =>
    /\.(mjs|js|html|css|json)$/.test(name)
  );
  for (const file of runtimeFiles) {
    assert.ok(
      releaseYml.includes(`sidecars/monitor/${file}`),
      `release.yml is missing runtime file sidecars/monitor/${file}`
    );
  }
});
