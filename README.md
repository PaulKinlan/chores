# Chores

A Chrome Manifest V3 extension for defining, scheduling, and running recurring browser chores — inspired by [Prompt in a Box](../prompt-in-a-box) and its `sorting-hat-browser` extension, reimagined so anyone can run a personal suite of browser chores side by side in one extension.

## What You Can Do

- **Quick Create with Plain English**: Describe a task (e.g., *"Every weekday at 5pm when I'm idle, close social media tabs I haven't used in 2 hours"*) and AI drafts clean instructions, a schedule, and only the minimal Chrome permissions required.
- **Curated Chore Gallery**: One-click install proven chores adapted from Prompt in a Box — including **Sorting Hat**, **Duplicate Tab Sweeper**, **Domain Auto-Grouper**, **Stale Tab Closer**, **Bookmark Tidier**, **Bookmark Duplicate Audit**, **Auto Reading List**, **Daily Browsing Digest**, **Download Tracker**, and **Friday Weekly Review**.
- **Independent Schedules, Idle Gate & Events**: Give every chore its own cadence (`Every N minutes`, `Daily at HH:MM`, `Weekly on chosen days`, `Browser startup`, `Manual / Keyboard Shortcut`), optional **Wait for Idle** protection so scheduled sweeps never interrupt active work, and **Chrome Event Triggers** (`tabs.onRemoved`, `downloads.onChanged`, `bookmarks.onCreated`, etc.).
- **Zero-Token Local Scripts (`code_mode`)**: Deterministic chores (like Duplicate Tab Sweeper, Domain Auto-Grouper, and Stale Tab Closer) run directly inside Chrome's isolated MV3 sandbox in ~30ms with **0 LLM tokens** (and don't even need an API key!). Convert any custom chore into a local script with one click in the editor.
- **Least-Privilege Permissions per Chore**: Base manifest permissions stay minimal (`storage`, `alarms`, `offscreen`, `sidePanel`, `idle`, `notifications`). Chrome optional permissions (`tabs`, `tabGroups`, `bookmarks`, `history`, `downloads`, `readingList`, `scripting`, `<all_urls>`) are requested just-in-time when you enable a chore, and each chore's runtime toolset is strictly intersected with its own permission list.
- **Dry Run Preview & One-Click Undo**: Test any chore in **Dry Run** mode before letting it touch your browser (mutating tools are simulated cleanly), and revert real mutations anytime via the Undo banner or **History & Undo** journal.

## Quick Start

```sh
npm install
npm run icons     # regenerate icon-*.png files (already included)
npm run build     # bundle extension into dist/
```

1. Open `chrome://extensions`, enable **Developer mode**, and click **Load unpacked** pointing at this repository root (`/Users/paulkinlan/Code/chores`).
2. Click the **Chores** toolbar icon:
   - You'll see starter chores ready to enable (paused by default until you turn them on).
   - Enable **Duplicate Tab Sweeper** immediately (runs locally at 0 tokens — no API key needed!), or open **Settings (⚙️)** to add a **Google Gemini**, **Anthropic Claude**, or **OpenAI GPT** API key for **Sorting Hat**, digests, and **Quick Create (AI)**.
3. Click **Workspace** in the popup to open the full Side Panel workspace with **My Chores**, **Quick Create**, **Chore Gallery**, **History & Undo**, and the **Chore Editor**.

## Development & Verification

```sh
npm run typecheck   # TypeScript type checking (tsc --noEmit)
npm test            # Pure-Node unit tests (node scripts/run-tests.js)
npm run watch       # Incremental esbuild watch mode
npm run build:prod  # Minified production build
```

## Architecture

- [`manifest.json`](manifest.json) — Minimal MV3 base permissions, optional permissions, 3 keyboard shortcut slots (`run-chore-1..3`), Side Panel, and strict no-`eval` CSP + isolated sandbox page.
- [`src/chores.ts`](src/chores.ts) — Multi-chore data model, mutex-safe `chrome.storage.local` store, permission status & just-in-time requester, JSON export/import.
- [`src/chore-scheduler.ts`](src/chore-scheduler.ts) — Per-chore `chore:<id>` Chrome alarm scheduler (`interval`, `daily`, `weekly`) and wake-jitter guard.
- [`src/chore-gallery.ts`](src/chore-gallery.ts) — Curated starter chores & pre-built zero-token `code_mode` scripts.
- [`src/chore-ai.ts`](src/chore-ai.ts) — Natural-language Chore Drafter (cross-checked with deterministic `inferPermissionsFromPrompt`) and 0-token local script compiler.
- [`src/background.ts`](src/background.ts) — Multi-chore service worker: alarm/event/shortcut dispatch, idle gate, per-chore tool & dry-run scoping, zero-token routine fast path, Pi SDK agent loop, OPFS audit, and per-chore Undo history.
- [`src/popup.html`](src/popup.html) / [`src/popup.ts`](src/popup.ts) — Fast daily popup dashboard & quick AI drafter.
- [`src/sidepanel.html`](src/sidepanel.html) / [`src/manager.ts`](src/manager.ts) — Full workspace (My Chores, Quick Create, Gallery, History & Undo, and native `<dialog>` Chore Editor).
