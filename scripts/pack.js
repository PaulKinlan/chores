#!/usr/bin/env node
/**
 * Zero-dependency production release packager for the Chores MV3 Chrome extension.
 *
 * By default:
 *   1. Runs `npm run build:prod`
 *   2. Runs `node scripts/verify-mv3.js`
 *   3. Packages the strict allowlisted extension files into `chores-<version>.zip`
 *      and `chores.zip`.
 *
 * Flags:
 *   --skip-build   Skip `npm run build:prod` (package against existing `dist/`).
 *   --skip-verify  Skip `node scripts/verify-mv3.js` (for quick local archive tests).
 *
 * Usage:
 *   node scripts/pack.js
 *   node scripts/pack.js --skip-build
 */

import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

const ROOT_ALLOWLIST_EXACT = new Set(['manifest.json', 'config.json', 'LICENSE']);

/**
 * Recursively collects non-`.map` files under `distDir` using POSIX relative paths.
 *
 * @param {string} absDir
 * @param {string} relPrefix
 * @param {string[]} out
 */
function walkDist(absDir, relPrefix, out) {
  const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    const name = entry.name;
    // Skip hidden dotfiles/dotdirs (e.g. .DS_Store, .git, .env*)
    if (name.startsWith('.')) continue;

    const absPath = join(absDir, name);
    const relPath = posix.join(relPrefix, name);

    if (entry.isDirectory()) {
      walkDist(absPath, relPath, out);
      continue;
    }

    if (!entry.isFile()) continue;

    const lower = name.toLowerCase();
    if (lower.endsWith('.map') || lower.endsWith('.zip')) continue;

    out.push(relPath);
  }
}

/**
 * Pure helper that collects ONLY production release files for the extension:
 *   - `manifest.json`
 *   - `config.json`
 *   - `icon*.png` in the repository root
 *   - `LICENSE`
 *   - All non-`.map` files under `dist/` (including `dist/chunks/*`)
 *
 * Strictly excludes `src/`, `tests/`, `node_modules/`, `.git/`, `*.map`,
 * `CHROMEWEBSTORE.md`, `.env*`, and `*.zip`.
 *
 * @param {string} rootDir
 * @returns {string[]} Deterministically sorted POSIX relative file paths.
 */
export function collectReleaseFiles(rootDir) {
  if (!existsSync(rootDir)) {
    throw new Error(`Extension root directory does not exist: ${rootDir}`);
  }

  /** @type {string[]} */
  const collected = [];
  const rootEntries = readdirSync(rootDir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );

  for (const entry of rootEntries) {
    if (!entry.isFile()) continue;
    const name = entry.name;
    if (ROOT_ALLOWLIST_EXACT.has(name) || /^icon[^/]*\.png$/i.test(name)) {
      collected.push(name);
    }
  }

  const distDir = join(rootDir, 'dist');
  if (existsSync(distDir) && statSync(distDir).isDirectory()) {
    walkDist(distDir, 'dist', collected);
  }

  collected.sort();
  return collected;
}

// Precomputed IEEE 802.3 CRC-32 lookup table for the pure-Node ZIP fallback.
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/**
 * @param {Buffer} buf
 * @returns {number}
 */
function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Pure-Node zero-dependency ZIP writer (DEFLATE / STORE) used as fallback when
 * the system `zip` binary is unavailable.
 *
 * @param {string} rootDir
 * @param {string[]} relFiles
 * @param {string} outZipPath
 */
export function createZipPureNode(rootDir, relFiles, outZipPath) {
  /** @type {Buffer[]} */
  const localParts = [];
  /** @type {Buffer[]} */
  const centralParts = [];
  let offset = 0;

  for (const relPath of relFiles) {
    const absPath = join(rootDir, ...relPath.split('/'));
    const raw = readFileSync(absPath);
    const deflated = deflateRawSync(raw, { level: 9 });
    const useDeflate = deflated.length < raw.length;
    const payload = useDeflate ? deflated : raw;
    const method = useDeflate ? 8 : 0;
    const checksum = crc32(raw);
    const nameBuf = Buffer.from(relPath, 'utf8');

    // Local file header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // signature
    localHeader.writeUInt16LE(20, 4); // version needed (2.0)
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8); // compression method
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0x5421, 12); // mod date (2022-01-01)
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra len

    localParts.push(localHeader, nameBuf, payload);

    // Central directory file header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // signature
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12); // mod time
    centralHeader.writeUInt16LE(0x5421, 14); // mod date
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra len
    centralHeader.writeUInt16LE(0, 32); // comment len
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(0, 38); // external attrs
    centralHeader.writeUInt32LE(offset, 42); // relative offset of local header

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // EOCD signature
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // start disk
  eocd.writeUInt16LE(relFiles.length, 8); // entries on this disk
  eocd.writeUInt16LE(relFiles.length, 10); // total entries
  eocd.writeUInt32LE(centralDirBuf.length, 12); // central dir size
  eocd.writeUInt32LE(offset, 16); // central dir offset
  eocd.writeUInt16LE(0, 20); // comment len

  writeFileSync(outZipPath, Buffer.concat([...localParts, centralDirBuf, eocd]));
}

/**
 * Packages the release files into `outZipPath`, preferring the system `zip` CLI
 * and falling back to `createZipPureNode` if `zip` is not installed.
 *
 * @param {string} rootDir
 * @param {string[]} relFiles
 * @param {string} outZipPath
 */
function writeZipArchive(rootDir, relFiles, outZipPath) {
  rmSync(outZipPath, { force: true });
  try {
    execFileSync('zip', ['-q', '-X', outZipPath, ...relFiles], {
      cwd: rootDir,
      stdio: 'inherit',
    });
    return 'zip-cli';
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
      createZipPureNode(rootDir, relFiles, outZipPath);
      return 'node-fallback';
    }
    throw err;
  }
}

/**
 * Builds, verifies, and packages the Chores extension into `chores-<version>.zip`
 * and `chores.zip`.
 *
 * @param {string} rootDir
 * @param {{ skipBuild?: boolean, skipVerify?: boolean }} [options]
 */
export function packExtension(rootDir, { skipBuild = false, skipVerify = false } = {}) {
  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';

  if (!skipBuild) {
    console.log('Running production build (`npm run build:prod`)...');
    execFileSync(npmBin, ['run', 'build:prod'], { cwd: rootDir, stdio: 'inherit' });
  }

  if (!skipVerify) {
    console.log('Running MV3 integrity verification (`node scripts/verify-mv3.js`)...');
    execFileSync(process.execPath, [join(rootDir, 'scripts', 'verify-mv3.js')], {
      cwd: rootDir,
      stdio: 'inherit',
    });
  }

  const manifestPath = join(rootDir, 'manifest.json');
  if (!existsSync(manifestPath)) {
    throw new Error(`Missing manifest.json at ${manifestPath}`);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const version = String(manifest.version ?? '').trim();
  if (!/^[0-9A-Za-z._-]+$/.test(version)) {
    throw new Error(`Invalid extension version in manifest.json: "${version}"`);
  }

  const files = collectReleaseFiles(rootDir);
  if (!files.includes('manifest.json')) {
    throw new Error('Release file list is missing manifest.json');
  }
  if (!files.some((f) => f.startsWith('dist/'))) {
    throw new Error('Release file list contains no built files under dist/');
  }

  const versionedZipName = `chores-${version}.zip`;
  const versionedZipPath = join(rootDir, versionedZipName);
  const latestZipPath = join(rootDir, 'chores.zip');

  const method = writeZipArchive(rootDir, files, versionedZipPath);
  rmSync(latestZipPath, { force: true });
  copyFileSync(versionedZipPath, latestZipPath);

  const bytes = statSync(versionedZipPath).size;
  return {
    version,
    files,
    versionedZipPath,
    latestZipPath,
    bytes,
    method,
  };
}

const currentFile = fileURLToPath(import.meta.url);
const isCliEntry =
  Boolean(process.argv[1]) &&
  resolve(process.argv[1]) === resolve(currentFile) &&
  basename(currentFile) === 'pack.js';

if (isCliEntry) {
  const repoRoot = resolve(dirname(currentFile), '..');
  const args = new Set(process.argv.slice(2));
  const skipBuild = args.has('--skip-build');
  const skipVerify = args.has('--skip-verify');

  try {
    const res = packExtension(repoRoot, { skipBuild, skipVerify });
    const kb = (res.bytes / 1024).toFixed(1);
    console.log(
      `Packaged ${res.files.length} files (${kb} KB via ${res.method}) -> chores-${res.version}.zip & chores.zip`,
    );
  } catch (err) {
    console.error(`Pack failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
