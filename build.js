#!/usr/bin/env node
/**
 * esbuild driver for the Chores MV3 Chrome extension.
 *
 * Important MV3 Service Worker rule:
 *   Chrome disallows dynamic `import()` inside ServiceWorkerGlobalScope per the
 *   HTML spec. Therefore `src/background.ts` is bundled WITHOUT code splitting
 *   (`splitting: false`) so `@earendil-works/pi-ai`'s lazy provider imports are
 *   fully inlined into synchronous `Promise.resolve()` loaders with zero runtime
 *   `import()` calls. UI pages (`popup`, `manager`, `options`, `offscreen`,
 *   `artifacts-browser`) continue to use ESM chunk splitting.
 *
 * Usage:
 *   npm run build        # development build with linked sourcemaps
 *   npm run build:prod   # minified production build without sourcemaps
 *   npm run watch        # incremental watch mode
 */
import { build, context } from 'esbuild';
import { cpSync, mkdirSync, rmSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const watch = args.includes('--watch');
const prod = args.includes('--prod');
const outDir = 'dist';

/**
 * Strips Node-only dynamic `import()` helpers inside `@earendil-works/pi-ai`
 * (OAuth localhost callback server loader and `node:fs`/`node:os` helpers) so
 * `dist/background.js` contains zero runtime `import()` expressions.
 */
const stripNodeDynamicImportsPlugin = {
  name: 'strip-node-dynamic-imports',
  setup(pluginBuild) {
    pluginBuild.onLoad(
      { filter: /@earendil-works\/pi-ai\/dist\/auth\/oauth\/load\.js$/ },
      () => ({
        contents: `
          const unsupported = (name) => async () => {
            throw new Error(\`OAuth flow '\${name}' is not supported in browser extensions; use an API key.\`);
          };
          export function registerBundledOAuthFlowLoaders() {}
          export const loadAnthropicOAuth = unsupported('anthropic');
          export const loadOpenAICodexOAuth = unsupported('openai-codex');
          export const loadOpenAIChatGPTOAuth = unsupported('openai-chatgpt');
          export const loadGitHubCopilotOAuth = unsupported('github-copilot');
          export const loadGoogleAiUltraOAuth = unsupported('google-ai-ultra');
          export const loadOpenRouterOAuth = unsupported('openrouter');
          export const loadKimiCodingOAuth = unsupported('kimi-coding');
          export const loadMetaOAuth = unsupported('meta');
          export const loadXaiOAuth = unsupported('xai');
          export const loadRadiusOAuth = unsupported('radius');
        `,
        loader: 'js',
      }),
    );

    pluginBuild.onLoad(
      { filter: /@earendil-works\/pi-ai\/dist\/auth\/context\.js$/ },
      () => ({
        contents: `
          export function defaultProviderAuthContext() {
            return {
              async env() { return undefined; },
              async fileExists() { return false; },
            };
          }
        `,
        loader: 'js',
      }),
    );

    pluginBuild.onLoad(
      { filter: /@earendil-works\/pi-ai\/dist\/env-api-keys\.js$/ },
      (args) => {
        const src = readFileSync(args.path, 'utf8').replace(
          /const dynamicImport = \(specifier\) => import\([^)]+\);/,
          'const dynamicImport = () => Promise.reject(new Error("Node builtins unavailable in browser"));',
        );
        return { contents: src, loader: 'js' };
      },
    );
  },
};

const common = {
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['chrome120'],
  sourcemap: prod ? false : 'linked',
  minify: prod,
  logLevel: 'info',
  plugins: [stripNodeDynamicImportsPlugin],
  define: {
    'import.meta.vitest': 'undefined',
    __PIB_ENABLE_GOOGLE__: 'true',
    __PIB_ENABLE_ANTHROPIC__: 'true',
    __PIB_ENABLE_OPENAI__: 'true',
  },
};

const uiEntryPoints = [
  'src/popup.ts',
  'src/manager.ts',
  'src/options.ts',
  'src/offscreen.ts',
  'src/artifacts-browser.ts',
];

const staticAssets = [
  'popup.html',
  'sidepanel.html',
  'chores-ui.css',
  'ui-renderer.css',
  'options.html',
  'offscreen.html',
  'artifacts.html',
  'sandbox.html',
];

function assertNoDynamicImportInServiceWorker(filePath) {
  const code = readFileSync(filePath, 'utf8');
  // Strip single/double-quoted string literals so error messages mentioning `import('node:buffer')`
  // don't trigger false positives, while catching any real dynamic `import(...)` call.
  const withoutStrings = code
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/'(?:\\.|[^'\\])*'/g, "''");
  const match = withoutStrings.match(/\bimport\s*\(/);
  if (match) {
    const idx = match.index ?? 0;
    const snippet = withoutStrings.slice(Math.max(0, idx - 40), idx + 80);
    throw new Error(
      `Dynamic import() detected in MV3 service worker bundle (${filePath}): ${snippet}`,
    );
  }
}

mkdirSync(outDir, { recursive: true });
rmSync(join(outDir, 'chunks'), { recursive: true, force: true });

if (prod) {
  for (const f of readdirSync(outDir)) {
    if (f.endsWith('.map')) {
      rmSync(join(outDir, f), { force: true });
    }
  }
}

for (const asset of staticAssets) {
  cpSync(join('src', asset), join(outDir, asset));
}

if (watch) {
  const swCtx = await context({
    ...common,
    entryPoints: ['src/background.ts'],
    outfile: join(outDir, 'background.js'),
    splitting: false,
  });
  const uiCtx = await context({
    ...common,
    entryPoints: uiEntryPoints,
    outdir: outDir,
    splitting: true,
    chunkNames: 'chunks/[name]-[hash]',
  });
  const sandboxCtx = await context({
    ...common,
    entryPoints: ['src/sandbox.ts'],
    outfile: join(outDir, 'sandbox.js'),
    splitting: false,
  });
  await swCtx.watch();
  await uiCtx.watch();
  await sandboxCtx.watch();
  console.log(
    `Watching background.ts + ${uiEntryPoints.length} UI entries + sandbox.ts -> ${outDir}/`,
  );
} else {
  await build({
    ...common,
    entryPoints: ['src/background.ts'],
    outfile: join(outDir, 'background.js'),
    splitting: false,
  });
  assertNoDynamicImportInServiceWorker(join(outDir, 'background.js'));

  await build({
    ...common,
    entryPoints: uiEntryPoints,
    outdir: outDir,
    splitting: true,
    chunkNames: 'chunks/[name]-[hash]',
  });

  await build({
    ...common,
    entryPoints: ['src/sandbox.ts'],
    outfile: join(outDir, 'sandbox.js'),
    splitting: false,
  });
  console.log(`Build complete -> ${outDir}/ (service worker verified free of dynamic import())`);
}
