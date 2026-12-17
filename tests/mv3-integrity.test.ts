import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';

import {
  verifyManifestAssets,
  verifyIconDimensions,
  checkHtmlCspCompliance,
  checkNoDynamicImport,
} from '../scripts/verify-mv3.js';
import { collectReleaseFiles, createZipPureNode } from '../scripts/pack.js';

const REPO_ROOT = process.cwd();

test('verifyManifestAssets validates manifest.json and all referenced extension assets', () => {
  const result = verifyManifestAssets(REPO_ROOT);
  assert.equal(result.ok, true, `Expected manifest assets to pass, got: ${result.errors.join('; ')}`);
  assert.equal(result.manifest?.manifest_version, 3);
  assert.ok(result.checkedFiles.includes('dist/background.js'));
  assert.ok(result.checkedFiles.includes('dist/popup.html'));
  assert.ok(result.checkedFiles.includes('dist/options.html'));
  assert.ok(result.checkedFiles.includes('dist/sidepanel.html'));
  assert.ok(result.checkedFiles.includes('dist/sandbox.html'));
  assert.ok(result.checkedFiles.includes('icon-128.png'));
});

test('verifyManifestAssets flags invalid manifest_version and missing files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'chores-manifest-test-'));
  try {
    writeFileSync(
      join(dir, 'manifest.json'),
      JSON.stringify({
        manifest_version: 2,
        name: 'Broken',
        version: '0.1.0',
        description: 'Missing assets',
        background: { service_worker: 'dist/missing-bg.js' },
        action: { default_popup: 'dist/missing-popup.html' },
        icons: { '16': 'icon-16.png' },
      }),
    );

    const result = verifyManifestAssets(dir);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes('manifest_version')));
    assert.ok(result.errors.some((e) => e.includes('dist/missing-bg.js')));
    assert.ok(result.errors.some((e) => e.includes('dist/missing-popup.html')));
    assert.ok(result.errors.some((e) => e.includes('icon-16.png')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyIconDimensions confirms exact pixel dimensions for icon-16/32/48/128 PNGs', async () => {
  const result = await verifyIconDimensions(REPO_ROOT);
  assert.equal(result.ok, true, `Expected icon dimensions to pass, got: ${result.errors.join('; ')}`);

  const byFile = new Map(result.checked.map((c) => [c.file, c]));
  for (const size of [16, 32, 48, 128]) {
    const entry = byFile.get(`icon-${size}.png`);
    assert.ok(entry, `Expected icon-${size}.png to be checked`);
    assert.equal(entry.width, size);
    assert.equal(entry.height, size);
  }
});

test('verifyIconDimensions rejects icons whose actual PNG dimensions mismatch declared sizes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chores-icon-test-'));
  try {
    const png16 = await sharp({
      create: { width: 16, height: 16, channels: 4, background: { r: 99, g: 102, b: 241, alpha: 1 } },
    })
      .png()
      .toBuffer();

    // Write a 16x16 PNG for all four sizes so 32/48/128 fail dimension checks.
    for (const size of [16, 32, 48, 128]) {
      writeFileSync(join(dir, `icon-${size}.png`), png16);
    }

    const result = await verifyIconDimensions(dir);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes('icon-32.png') && e.includes('16x16')));
    assert.ok(result.errors.some((e) => e.includes('icon-48.png') && e.includes('16x16')));
    assert.ok(result.errors.some((e) => e.includes('icon-128.png') && e.includes('16x16')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkHtmlCspCompliance passes valid external-script HTML and catches inline scripts and handlers', () => {
  const validHtml = `
    <!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <title>Chores</title>
      </head>
      <body>
        <!-- <script>ignored in comment</script> <button onclick="ignored()"> -->
        <button id="run" data-hint="onclick=not-a-handler">Run</button>
        <script type="module" src="popup.js"></script>
      </body>
    </html>
  `;
  const validRes = checkHtmlCspCompliance(validHtml);
  assert.equal(validRes.ok, true, `Valid HTML should pass: ${validRes.errors.join('; ')}`);

  const inlineScriptHtml = `
    <html><body><script>console.log('bad')</script></body></html>
  `;
  const inlineScriptRes = checkHtmlCspCompliance(inlineScriptHtml);
  assert.equal(inlineScriptRes.ok, false);
  assert.ok(inlineScriptRes.errors.some((e) => e.includes('Inline <script>')));

  const inlineHandlerHtml = `
    <html><body>
      <button onclick="runNow()">Go</button>
      <img src="icon.png" onError="steal()" />
      <script src="popup.js"></script>
    </body></html>
  `;
  const inlineHandlerRes = checkHtmlCspCompliance(inlineHandlerHtml);
  assert.equal(inlineHandlerRes.ok, false);
  assert.ok(inlineHandlerRes.errors.some((e) => /onclick/i.test(e)));
  assert.ok(inlineHandlerRes.errors.some((e) => /onerror/i.test(e)));

  // Also verify built dist/*.html files comply with MV3 CSP.
  const distDir = join(REPO_ROOT, 'dist');
  if (existsSync(distDir)) {
    const htmlFiles = readdirSync(distDir).filter((f) => f.endsWith('.html'));
    assert.ok(htmlFiles.length > 0, 'Expected built HTML files in dist/');
    for (const file of htmlFiles) {
      const res = checkHtmlCspCompliance(readFileSync(join(distDir, file), 'utf8'));
      assert.equal(res.ok, true, `dist/${file} failed CSP check: ${res.errors.join('; ')}`);
    }
  }
});

test('checkNoDynamicImport catches real import() calls while ignoring string literals, comments, and regexes', () => {
  const safeCode = `
    // Don't fail on comments mentioning import('node:fs') or apostrophes
    /* Multi-line comment: import('./chunk.js') */
    const doubleQuoted = "Set globalThis.File to import('node:buffer').File";
    const singleQuoted = 'Example: import("node:os")';
    const templateText = \`Docs mention import('node:path') safely\`;
    const quoteRegex = /["']/g;
    const obj = { import: (x) => x };
    obj.import('method-call');
    const fn = () => Promise.reject(new Error("disabled"));
  `;
  const safeRes = checkNoDynamicImport(safeCode);
  assert.equal(safeRes.ok, true, `Safe code should pass: ${safeRes.errors.join('; ')}`);
  assert.equal(safeRes.matches.length, 0);

  const unsafeCode = `
    // Don't let an apostrophe in a comment hide the dynamic import below!
    const regex = /["']/g;
    const msg = "string literal import('ignored')";
    const loader = (specifier) => import(__rewriteRelativeImportExtension(specifier));
  `;
  const unsafeRes = checkNoDynamicImport(unsafeCode);
  assert.equal(unsafeRes.ok, false);
  assert.equal(unsafeRes.matches.length, 1);
  assert.equal(unsafeRes.matches[0].line, 5);

  const templateExprUnsafe = 'const x = `${await import("./lazy.js")}`;';
  const templateRes = checkNoDynamicImport(templateExprUnsafe);
  assert.equal(templateRes.ok, false);
  assert.equal(templateRes.matches.length, 1);
});

test('collectReleaseFiles includes only allowlisted release assets and strictly excludes dev/sensitive files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'chores-pack-test-'));
  try {
    mkdirSync(join(dir, 'dist', 'chunks'), { recursive: true });
    mkdirSync(join(dir, 'src'), { recursive: true });
    mkdirSync(join(dir, 'tests'), { recursive: true });
    mkdirSync(join(dir, 'node_modules', 'some-pkg'), { recursive: true });
    mkdirSync(join(dir, '.git'), { recursive: true });

    // Allowed release files
    writeFileSync(join(dir, 'manifest.json'), '{"manifest_version":3,"version":"0.1.0"}');
    writeFileSync(join(dir, 'config.json'), '{}');
    writeFileSync(join(dir, 'LICENSE'), 'Apache-2.0');
    writeFileSync(join(dir, 'icon-16.png'), 'png');
    writeFileSync(join(dir, 'icon-128.png'), 'png');
    writeFileSync(join(dir, 'dist', 'background.js'), 'console.log(1);');
    writeFileSync(join(dir, 'dist', 'popup.html'), '<html></html>');
    writeFileSync(join(dir, 'dist', 'chunks', 'chunk-ABC.js'), 'export const a = 1;');

    // Strictly excluded files
    writeFileSync(join(dir, 'dist', 'background.js.map'), '{}');
    writeFileSync(join(dir, 'dist', 'chunks', 'chunk-ABC.js.map'), '{}');
    writeFileSync(join(dir, 'src', 'popup.ts'), 'export {};');
    writeFileSync(join(dir, 'tests', 'chores.test.ts'), 'export {};');
    writeFileSync(join(dir, 'node_modules', 'some-pkg', 'index.js'), 'module.exports = {};');
    writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main');
    writeFileSync(join(dir, 'CHROMEWEBSTORE.md'), '# Store guide');
    writeFileSync(join(dir, '.env'), 'SECRET=123');
    writeFileSync(join(dir, '.env.local'), 'API_KEY=xyz');
    writeFileSync(join(dir, 'chores.zip'), 'zip');
    writeFileSync(join(dir, 'chores-0.1.0.zip'), 'zip');
    writeFileSync(join(dir, 'package.json'), '{}');

    const files = collectReleaseFiles(dir);
    assert.deepEqual(files, [
      'LICENSE',
      'config.json',
      'dist/background.js',
      'dist/chunks/chunk-ABC.js',
      'dist/popup.html',
      'icon-128.png',
      'icon-16.png',
      'manifest.json',
    ]);

    // Verify none of the forbidden prefixes/patterns appear in repo root collection either.
    const repoFiles = collectReleaseFiles(REPO_ROOT);
    assert.ok(repoFiles.includes('manifest.json'));
    assert.ok(repoFiles.includes('config.json'));
    assert.ok(repoFiles.includes('LICENSE'));
    assert.ok(repoFiles.includes('icon-128.png'));
    assert.ok(repoFiles.some((f) => f === 'dist/background.js'));
    for (const f of repoFiles) {
      assert.ok(!f.startsWith('src/'), `Unexpected src/ file in release list: ${f}`);
      assert.ok(!f.startsWith('tests/'), `Unexpected tests/ file in release list: ${f}`);
      assert.ok(!f.startsWith('node_modules/'), `Unexpected node_modules/ file in release list: ${f}`);
      assert.ok(!f.startsWith('.git/'), `Unexpected .git/ file in release list: ${f}`);
      assert.ok(!f.endsWith('.map'), `Unexpected sourcemap in release list: ${f}`);
      assert.ok(!f.endsWith('.zip'), `Unexpected zip archive in release list: ${f}`);
      assert.ok(f !== 'CHROMEWEBSTORE.md', 'CHROMEWEBSTORE.md must not be packaged');
      assert.ok(!f.startsWith('.env'), `Unexpected env file in release list: ${f}`);
    }

    // Verify pure-Node ZIP fallback creates a valid PKZIP archive.
    const outZip = join(dir, 'fallback-test.zip');
    createZipPureNode(dir, files, outZip);
    const zipBuf = readFileSync(outZip);
    assert.equal(zipBuf.readUInt32LE(0), 0x04034b50, 'Expected PKZIP local header signature');
    assert.ok(zipBuf.length > 100);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
