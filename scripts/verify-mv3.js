#!/usr/bin/env node
/**
 * Automated Manifest V3 integrity verification for the Chores Chrome extension.
 *
 * Checks:
 *   1. `manifest.json` is valid MV3 and every referenced file exists on disk.
 *   2. Every icon PNG (`icon-16.png`, `icon-32.png`, `icon-48.png`, `icon-128.png`)
 *      matches its declared pixel dimensions via `sharp`.
 *   3. Zero inline `<script>` blocks and zero inline `on[a-z]+=` event handlers
 *      in all `dist/*.html` files.
 *   4. Zero runtime dynamic `import(` expressions in `dist/background.js`
 *      (ignoring comments, string literals, template text, and regex literals).
 *   5. Zero emojis (`\p{Extended_Pictographic}`) in Chores source/UI files.
 *   6. Optional `--e2e` flag: boots the unpacked extension with Playwright /
 *      Chromium when available locally, or skips cleanly with an explicit notice.
 *
 * Usage:
 *   node scripts/verify-mv3.js
 *   node scripts/verify-mv3.js --e2e
 */

import sharp from 'sharp';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const CHORES_EMOJI_CHECK_FILES = [
  'src/popup.html',
  'src/popup.ts',
  'src/sidepanel.html',
  'src/manager.ts',
  'src/chores.ts',
  'src/chore-gallery.ts',
  'src/chore-ai.ts',
  'src/chore-input.ts',
  'src/chore-discovery.ts',
  'src/debug-bundle.ts',
  'src/logger.ts',
  'src/background.ts',
];

const REQUIRED_ICONS = [
  { file: 'icon-16.png', size: 16 },
  { file: 'icon-32.png', size: 32 },
  { file: 'icon-48.png', size: 48 },
  { file: 'icon-128.png', size: 128 },
];

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'in',
  'instanceof',
  'typeof',
  'void',
  'delete',
  'new',
  'yield',
  'await',
  'of',
  'else',
  'do',
]);

/**
 * Verifies that `manifest.json` is valid Manifest V3 and that every referenced
 * asset in `background`, `action`, `options_ui`, `side_panel`, `icons`, and
 * `sandbox` exists on disk under `rootDir`.
 *
 * @param {string} rootDir
 */
export function verifyManifestAssets(rootDir) {
  const errors = [];
  const checkedFiles = [];
  const manifestPath = join(rootDir, 'manifest.json');

  if (!existsSync(manifestPath)) {
    return {
      ok: false,
      errors: [`Missing manifest.json at ${manifestPath}`],
      checkedFiles,
      manifest: null,
    };
  }

  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    return {
      ok: false,
      errors: [`Failed to parse manifest.json: ${err instanceof Error ? err.message : String(err)}`],
      checkedFiles,
      manifest: null,
    };
  }

  if (manifest.manifest_version !== 3) {
    errors.push(`Expected manifest_version === 3, got ${JSON.stringify(manifest.manifest_version)}`);
  }

  for (const field of ['name', 'version', 'description']) {
    if (typeof manifest[field] !== 'string' || manifest[field].trim().length === 0) {
      errors.push(`Missing or empty required manifest field: "${field}"`);
    }
  }

  if (!manifest.background || typeof manifest.background.service_worker !== 'string') {
    errors.push('Missing required manifest field: "background.service_worker"');
  }

  /** @type {Array<{ source: string, relPath: string }>} */
  const refs = [];
  const addRef = (source, relPath) => {
    if (typeof relPath === 'string' && relPath.trim().length > 0) {
      refs.push({ source, relPath: relPath.trim() });
    }
  };

  addRef('background.service_worker', manifest.background?.service_worker);
  addRef('action.default_popup', manifest.action?.default_popup);

  if (typeof manifest.action?.default_icon === 'string') {
    addRef('action.default_icon', manifest.action.default_icon);
  } else if (manifest.action?.default_icon && typeof manifest.action.default_icon === 'object') {
    for (const [size, p] of Object.entries(manifest.action.default_icon)) {
      addRef(`action.default_icon.${size}`, p);
    }
  }

  addRef('options_ui.page', manifest.options_ui?.page);
  addRef('options_page', manifest.options_page);
  addRef('side_panel.default_path', manifest.side_panel?.default_path);

  if (manifest.icons && typeof manifest.icons === 'object') {
    for (const [size, p] of Object.entries(manifest.icons)) {
      addRef(`icons.${size}`, p);
    }
  }

  if (Array.isArray(manifest.sandbox?.pages)) {
    manifest.sandbox.pages.forEach((p, idx) => {
      addRef(`sandbox.pages[${idx}]`, p);
    });
  }

  const resolvedRoot = resolve(rootDir);
  const seen = new Set();

  for (const { source, relPath } of refs) {
    const absPath = resolve(resolvedRoot, relPath);
    if (!absPath.startsWith(resolvedRoot + '/') && absPath !== resolvedRoot) {
      errors.push(`Manifest reference ${source} ("${relPath}") escapes extension root`);
      continue;
    }
    if (!seen.has(relPath)) {
      seen.add(relPath);
      checkedFiles.push(relPath);
    }
    if (!existsSync(absPath)) {
      errors.push(`Manifest reference ${source} points to missing file: ${relPath}`);
    } else if (!statSync(absPath).isFile()) {
      errors.push(`Manifest reference ${source} is not a regular file: ${relPath}`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    checkedFiles,
    manifest,
  };
}

/**
 * Verifies every required extension icon PNG (`icon-16.png`, `icon-32.png`,
 * `icon-48.png`, `icon-128.png`) and any icon sizes referenced by `manifest.json`
 * have exact matching pixel dimensions using `sharp`.
 *
 * @param {string} rootDir
 */
export async function verifyIconDimensions(rootDir) {
  const errors = [];
  const checked = [];
  /** @type {Map<string, number>} */
  const expectations = new Map();

  for (const { file, size } of REQUIRED_ICONS) {
    expectations.set(file, size);
  }

  const manifestPath = join(rootDir, 'manifest.json');
  if (existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      const registerMap = (obj) => {
        if (!obj || typeof obj !== 'object') return;
        for (const [sizeKey, filePath] of Object.entries(obj)) {
          const parsedSize = Number(sizeKey);
          if (Number.isInteger(parsedSize) && parsedSize > 0 && typeof filePath === 'string') {
            expectations.set(filePath, parsedSize);
          }
        }
      };
      registerMap(manifest.icons);
      if (manifest.action?.default_icon && typeof manifest.action.default_icon === 'object') {
        registerMap(manifest.action.default_icon);
      }
    } catch {
      // Manifest parse errors are reported by verifyManifestAssets.
    }
  }

  for (const [relPath, expectedSize] of expectations.entries()) {
    const absPath = join(rootDir, relPath);
    if (!existsSync(absPath)) {
      errors.push(`Missing icon file: ${relPath} (expected ${expectedSize}x${expectedSize})`);
      checked.push({ file: relPath, expectedSize, width: undefined, height: undefined });
      continue;
    }

    try {
      const meta = await sharp(absPath).metadata();
      checked.push({
        file: relPath,
        expectedSize,
        width: meta.width,
        height: meta.height,
      });
      if (meta.format !== 'png') {
        errors.push(`Icon ${relPath} must be PNG, found format "${meta.format ?? 'unknown'}"`);
      }
      if (meta.width !== expectedSize || meta.height !== expectedSize) {
        errors.push(
          `Icon ${relPath} has dimensions ${meta.width}x${meta.height}, expected ${expectedSize}x${expectedSize}`,
        );
      }
    } catch (err) {
      errors.push(
        `Failed to inspect icon ${relPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
      checked.push({ file: relPath, expectedSize, width: undefined, height: undefined });
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    checked,
  };
}

/**
 * Checks an HTML string for MV3 Content Security Policy violations:
 *   - Inline `<script>` blocks (any `<script>` tag lacking a non-empty `src` attribute).
 *   - Inline DOM event handler attributes (`on[a-z]+=`, e.g. `onclick="..."`, `onerror=...`).
 *
 * @param {string} html
 */
export function checkHtmlCspCompliance(html) {
  const errors = [];
  const withoutComments = String(html).replace(/<!--[\s\S]*?-->/g, '');

  // 1. Check all <script ...> opening tags for a `src` attribute.
  const scriptTagRegex = /<script\b([^>]*)>/gi;
  for (const match of withoutComments.matchAll(scriptTagRegex)) {
    const attrs = match[1] ?? '';
    const hasSrc = /(?:^|[\s/])src\s*=\s*(?:"[^"]+"|'[^']+'|[^\s>"']+)/i.test(attrs);
    if (!hasSrc) {
      errors.push(`Inline <script> tag without src attribute: ${match[0]}`);
    }
  }

  // 2. Check all HTML opening tags for inline `on[a-z]+=` event handlers.
  const openTagRegex = /<[a-zA-Z][a-zA-Z0-9:-]*\b([^>]*)>/g;
  const inlineHandlerRegex = /(?:^|[\s/])(on[a-z]+)\s*=/gi;
  for (const tagMatch of withoutComments.matchAll(openTagRegex)) {
    const rawTag = tagMatch[0];
    const attrs = tagMatch[1] ?? '';
    // Remove attribute string values before scanning for attribute names so
    // values like `data-hint="onclick=foo"` are not misclassified as handlers.
    const attrsWithoutValues = attrs
      .replace(/=\s*"[^"]*"/g, '=""')
      .replace(/=\s*'[^']*'/g, "=''");
    for (const handlerMatch of attrsWithoutValues.matchAll(inlineHandlerRegex)) {
      errors.push(`Inline event handler "${handlerMatch[1]}=" in tag: ${rawTag.slice(0, 120)}`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
  };
}

/**
 * Replaces JS comments, string literals, template literal static text, and regex
 * literals with spaces (preserving newlines) so downstream code checks only see
 * real JavaScript expressions at accurate line numbers.
 *
 * @param {string} code
 * @returns {string}
 */
function stripJsNonCode(code) {
  const len = code.length;
  /** @type {string[]} */
  const out = [];
  /** @type {number[]} */
  const templateBraceDepths = [];
  let braceDepth = 0;
  let lastTokenKind = 'punct'; // 'punct' | 'ident' | 'keyword-regex' | 'number' | 'close'
  let i = 0;

  const isIdentStart = (c) =>
    (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_' || c === '$';
  const isIdentPart = (c) => isIdentStart(c) || (c >= '0' && c <= '9');

  const canStartRegex = () =>
    lastTokenKind === 'punct' || lastTokenKind === 'keyword-regex';

  while (i < len) {
    const ch = code[i];
    const next = i + 1 < len ? code[i + 1] : '';

    // Single-line comment
    if (ch === '/' && next === '/') {
      out.push('  ');
      i += 2;
      while (i < len && code[i] !== '\n') {
        out.push(' ');
        i += 1;
      }
      continue;
    }

    // Multi-line comment
    if (ch === '/' && next === '*') {
      out.push('  ');
      i += 2;
      while (i < len) {
        if (code[i] === '*' && i + 1 < len && code[i + 1] === '/') {
          out.push('  ');
          i += 2;
          break;
        }
        out.push(code[i] === '\n' ? '\n' : ' ');
        i += 1;
      }
      continue;
    }

    // Single or double-quoted string literal
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out.push(' ');
      i += 1;
      while (i < len) {
        const c = code[i];
        if (c === '\\') {
          out.push(' ');
          i += 1;
          if (i < len) {
            out.push(code[i] === '\n' ? '\n' : ' ');
            i += 1;
          }
          continue;
        }
        if (c === quote) {
          out.push(' ');
          i += 1;
          break;
        }
        if (c === '\n') {
          out.push('\n');
          i += 1;
          break;
        }
        out.push(' ');
        i += 1;
      }
      lastTokenKind = 'close';
      continue;
    }

    // Template literal start
    if (ch === '`') {
      out.push(' ');
      i += 1;
      while (i < len) {
        const c = code[i];
        if (c === '\\') {
          out.push(' ');
          i += 1;
          if (i < len) {
            out.push(code[i] === '\n' ? '\n' : ' ');
            i += 1;
          }
          continue;
        }
        if (c === '$' && i + 1 < len && code[i + 1] === '{') {
          templateBraceDepths.push(braceDepth);
          braceDepth += 1;
          out.push(' (');
          i += 2;
          lastTokenKind = 'punct';
          break;
        }
        if (c === '`') {
          out.push(' ');
          i += 1;
          lastTokenKind = 'close';
          break;
        }
        out.push(c === '\n' ? '\n' : ' ');
        i += 1;
      }
      continue;
    }

    // Closing brace of a `${...}` template expression resumes template text
    if (
      ch === '}' &&
      templateBraceDepths.length > 0 &&
      braceDepth - 1 === templateBraceDepths[templateBraceDepths.length - 1]
    ) {
      templateBraceDepths.pop();
      braceDepth -= 1;
      out.push(')');
      i += 1;
      while (i < len) {
        const c = code[i];
        if (c === '\\') {
          out.push(' ');
          i += 1;
          if (i < len) {
            out.push(code[i] === '\n' ? '\n' : ' ');
            i += 1;
          }
          continue;
        }
        if (c === '$' && i + 1 < len && code[i + 1] === '{') {
          templateBraceDepths.push(braceDepth);
          braceDepth += 1;
          out.push(' (');
          i += 2;
          lastTokenKind = 'punct';
          break;
        }
        if (c === '`') {
          out.push(' ');
          i += 1;
          lastTokenKind = 'close';
          break;
        }
        out.push(c === '\n' ? '\n' : ' ');
        i += 1;
      }
      continue;
    }

    // Regex literal (when `/` appears in expression-start position)
    if (ch === '/' && canStartRegex()) {
      out.push(' ');
      i += 1;
      let inCharClass = false;
      while (i < len) {
        const c = code[i];
        if (c === '\\') {
          out.push(' ');
          i += 1;
          if (i < len) {
            out.push(code[i] === '\n' ? '\n' : ' ');
            i += 1;
          }
          continue;
        }
        if (c === '[') {
          inCharClass = true;
          out.push(' ');
          i += 1;
          continue;
        }
        if (c === ']') {
          inCharClass = false;
          out.push(' ');
          i += 1;
          continue;
        }
        if (c === '/' && !inCharClass) {
          out.push(' ');
          i += 1;
          while (i < len && isIdentStart(code[i])) {
            out.push(' ');
            i += 1;
          }
          break;
        }
        if (c === '\n') {
          out.push('\n');
          i += 1;
          break;
        }
        out.push(' ');
        i += 1;
      }
      lastTokenKind = 'close';
      continue;
    }

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\v') {
      out.push(ch === '\n' ? '\n' : ' ');
      i += 1;
      continue;
    }

    // Identifiers and keywords
    if (isIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < len && isIdentPart(code[i])) {
        i += 1;
      }
      const word = code.slice(start, i);
      out.push(word);
      lastTokenKind = REGEX_PRECEDING_KEYWORDS.has(word) ? 'keyword-regex' : 'ident';
      continue;
    }

    // Numbers
    if (ch >= '0' && ch <= '9') {
      const start = i;
      i += 1;
      while (i < len && (isIdentPart(code[i]) || code[i] === '.')) {
        i += 1;
      }
      out.push(code.slice(start, i));
      lastTokenKind = 'number';
      continue;
    }

    // Braces and punctuation
    if (ch === '{') {
      braceDepth += 1;
      out.push(ch);
      i += 1;
      lastTokenKind = 'punct';
      continue;
    }
    if (ch === '}') {
      if (braceDepth > 0) braceDepth -= 1;
      out.push(ch);
      i += 1;
      lastTokenKind = 'punct';
      continue;
    }
    if (ch === ')' || ch === ']') {
      out.push(ch);
      i += 1;
      lastTokenKind = 'close';
      continue;
    }

    out.push(ch);
    i += 1;
    lastTokenKind = 'punct';
  }

  return out.join('');
}

/**
 * Checks a JavaScript source/bundle string for runtime dynamic `import(`
 * expressions while ignoring string literals, comments, template literal text,
 * and regex literals.
 *
 * @param {string} code
 */
export function checkNoDynamicImport(code) {
  const source = String(code);
  const stripped = stripJsNonCode(source);
  const lines = source.split('\n');
  const strippedLines = stripped.split('\n');
  const errors = [];
  const matches = [];

  // Match `import(` when not preceded by `.`, `$`, or identifier chars (avoids `obj.import(` or `myImport(`).
  const dynamicImportRegex = /(?<![.$\w])import\s*\(/g;

  for (let lineIdx = 0; lineIdx < strippedLines.length; lineIdx += 1) {
    const sLine = strippedLines[lineIdx];
    for (const match of sLine.matchAll(dynamicImportRegex)) {
      const col = match.index ?? 0;
      const origLine = lines[lineIdx] ?? '';
      const snippet = origLine.slice(Math.max(0, col - 30), col + 70).trim();
      const lineNum = lineIdx + 1;
      matches.push({ line: lineNum, snippet });
      errors.push(`Dynamic import() found at line ${lineNum}: ${snippet}`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    matches,
  };
}

/**
 * Checks that none of the specified Chores source/UI files contain emoji
 * characters (`\p{Extended_Pictographic}`).
 *
 * @param {string} rootDir
 * @param {string[]} [files]
 */
export function checkNoEmojisInFiles(rootDir, files = CHORES_EMOJI_CHECK_FILES) {
  const errors = [];
  const checkedFiles = [];
  const emojiRegex = /\p{Extended_Pictographic}/gu;

  for (const relPath of files) {
    const absPath = join(rootDir, relPath);
    if (!existsSync(absPath)) {
      errors.push(`Expected source file missing for emoji check: ${relPath}`);
      continue;
    }
    checkedFiles.push(relPath);
    const lines = readFileSync(absPath, 'utf8').split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const matches = [...lines[i].matchAll(emojiRegex)];
      for (const m of matches) {
        errors.push(`Emoji "${m[0]}" found in ${relPath}:${i + 1}`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    checkedFiles,
  };
}

/**
 * Optional E2E smoke test that boots the unpacked MV3 extension in Chromium via
 * Playwright when available locally. Skips cleanly if Playwright or Chromium is
 * unavailable.
 *
 * @param {string} rootDir
 * @param {boolean} [requireE2e]
 */
async function runOptionalE2eSmokeCheck(rootDir, requireE2e = false) {
  let chromium;
  try {
    const pw = await import('playwright');
    chromium = pw.chromium;
  } catch {
    try {
      const pwCore = await import('playwright-core');
      chromium = pwCore.chromium;
    } catch {
      return {
        status: requireE2e ? 'failed' : 'skipped',
        message: 'Playwright is not installed locally; skipping headless Chromium extension boot check.',
      };
    }
  }

  if (!chromium) {
    return {
      status: requireE2e ? 'failed' : 'skipped',
      message: 'Playwright Chromium launcher unavailable; skipping E2E check.',
    };
  }

  const userDataDir = mkdtempSync(join(tmpdir(), 'chores-mv3-e2e-'));
  let context;
  try {
    context = await chromium.launchPersistentContext(userDataDir, {
      headless: false,
      args: [
        `--disable-extensions-except=${rootDir}`,
        `--load-extension=${rootDir}`,
        '--headless=new',
      ],
    });

    let [sw] = context.serviceWorkers();
    if (!sw) {
      sw = await context.waitForEvent('serviceworker', { timeout: 10000 });
    }
    const extensionId = new URL(sw.url()).host;

    const pagesToCheck = ['dist/popup.html', 'dist/sidepanel.html', 'dist/options.html'];
    const allErrors = [];
    for (const relPath of pagesToCheck) {
      const page = await context.newPage();
      const pageErrors = [];
      page.on('pageerror', (err) => pageErrors.push(`${relPath}: ${err.message}`));
      page.on('console', (msg) => {
        if (msg.type() === 'error') {
          pageErrors.push(`${relPath} [console.error]: ${msg.text()}`);
        }
      });
      await page.goto(`chrome-extension://${extensionId}/${relPath}`, {
        waitUntil: 'domcontentloaded',
        timeout: 10000,
      });
      await page.waitForTimeout(300);
      await page.close();
      allErrors.push(...pageErrors);
    }

    if (allErrors.length > 0) {
      return {
        status: 'failed',
        message: `Extension page errors during E2E boot:\n  - ${allErrors.join('\n  - ')}`,
      };
    }

    return {
      status: 'passed',
      message: `Service worker and ${pagesToCheck.length} UI pages booted cleanly (extensionId=${extensionId}).`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!requireE2e && /Executable doesn't exist|Failed to launch|ENOENT|browserType\.launch/i.test(msg)) {
      return {
        status: 'skipped',
        message: `Chromium binary unavailable locally (${msg.split('\n')[0]}); skipping E2E check.`,
      };
    }
    return {
      status: 'failed',
      message: `E2E extension boot failed: ${msg}`,
    };
  } finally {
    if (context) {
      await context.close().catch(() => {});
    }
    rmSync(userDataDir, { recursive: true, force: true });
  }
}

/**
 * Runs the complete MV3 verification suite against `rootDir`.
 *
 * @param {string} rootDir
 * @param {{ e2e?: boolean, requireE2e?: boolean }} [options]
 */
export async function runVerifyMv3(rootDir, { e2e = false, requireE2e = false } = {}) {
  const results = [];

  // 1. Manifest V3 & referenced assets
  const manifestRes = verifyManifestAssets(rootDir);
  results.push({
    name: 'Manifest V3 & referenced assets',
    status: manifestRes.ok ? 'passed' : 'failed',
    detail: manifestRes.ok
      ? `Validated manifest_version=3 and ${manifestRes.checkedFiles.length} referenced asset(s).`
      : manifestRes.errors.join('\n  - '),
    errors: manifestRes.errors,
  });

  // 2. Icon PNG exact pixel dimensions
  const iconRes = await verifyIconDimensions(rootDir);
  results.push({
    name: 'Icon PNG dimensions',
    status: iconRes.ok ? 'passed' : 'failed',
    detail: iconRes.ok
      ? `Verified ${iconRes.checked.length} PNG icon(s) match declared dimensions.`
      : iconRes.errors.join('\n  - '),
    errors: iconRes.errors,
  });

  // 3. CSP compliance in dist/*.html
  const distDir = join(rootDir, 'dist');
  const htmlErrors = [];
  let htmlCount = 0;
  if (!existsSync(distDir)) {
    htmlErrors.push(`Missing dist/ directory at ${distDir}`);
  } else {
    const htmlFiles = readdirSync(distDir)
      .filter((f) => f.endsWith('.html'))
      .sort();
    htmlCount = htmlFiles.length;
    if (htmlCount === 0) {
      htmlErrors.push('No HTML files found in dist/');
    }
    for (const file of htmlFiles) {
      const content = readFileSync(join(distDir, file), 'utf8');
      const res = checkHtmlCspCompliance(content);
      for (const err of res.errors) {
        htmlErrors.push(`dist/${file}: ${err}`);
      }
    }
  }
  results.push({
    name: 'HTML CSP compliance (no inline scripts or event handlers)',
    status: htmlErrors.length === 0 ? 'passed' : 'failed',
    detail:
      htmlErrors.length === 0
        ? `Checked ${htmlCount} HTML file(s) in dist/ with zero inline scripts/handlers.`
        : htmlErrors.join('\n  - '),
    errors: htmlErrors,
  });

  // 4. Zero dynamic import() in dist/background.js
  const bgPath = join(rootDir, 'dist', 'background.js');
  let bgRes;
  if (!existsSync(bgPath)) {
    bgRes = { ok: false, errors: [`Missing service worker bundle at ${bgPath}`], matches: [] };
  } else {
    bgRes = checkNoDynamicImport(readFileSync(bgPath, 'utf8'));
  }
  results.push({
    name: 'Service worker dynamic import() check',
    status: bgRes.ok ? 'passed' : 'failed',
    detail: bgRes.ok
      ? 'dist/background.js contains zero runtime dynamic import() calls.'
      : bgRes.errors.join('\n  - '),
    errors: bgRes.errors,
  });

  // 5. Zero emojis in Chores source/UI files
  const emojiRes = checkNoEmojisInFiles(rootDir);
  results.push({
    name: 'Zero emojis in Chores source/UI files',
    status: emojiRes.ok ? 'passed' : 'failed',
    detail: emojiRes.ok
      ? `Checked ${emojiRes.checkedFiles.length} source/UI file(s) with zero emojis.`
      : emojiRes.errors.join('\n  - '),
    errors: emojiRes.errors,
  });

  // 6. Optional --e2e check
  if (e2e) {
    const e2eRes = await runOptionalE2eSmokeCheck(rootDir, requireE2e);
    results.push({
      name: 'Playwright Chromium unpacked extension boot (--e2e)',
      status: e2eRes.status,
      detail: e2eRes.message,
      errors: e2eRes.status === 'failed' ? [e2eRes.message] : [],
    });
  }

  const ok = results.every((r) => r.status !== 'failed');
  return { ok, results };
}

const currentFile = fileURLToPath(import.meta.url);
const isCliEntry =
  Boolean(process.argv[1]) &&
  resolve(process.argv[1]) === resolve(currentFile) &&
  basename(currentFile) === 'verify-mv3.js';

if (isCliEntry) {
  const repoRoot = resolve(dirname(currentFile), '..');
  const e2e = process.argv.includes('--e2e');
  const requireE2e = process.argv.includes('--require-e2e');
  const { ok, results } = await runVerifyMv3(repoRoot, { e2e, requireE2e });

  for (const r of results) {
    const tag = r.status === 'passed' ? '[PASS]' : r.status === 'skipped' ? '[SKIP]' : '[FAIL]';
    console.log(`${tag} ${r.name}`);
    if (r.detail) {
      console.log(`       ${r.detail.replace(/\n/g, '\n       ')}`);
    }
  }

  if (!ok) {
    process.exitCode = 1;
  }
}
