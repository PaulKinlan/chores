# Chrome Web Store Submission Guide — Chores

This document contains the store listing copy, Chrome Web Store permission justifications, privacy and data use disclosures, packaging workflow, and pre-publish review checklist for **Chores** (`manifest_version: 3`).

---

## 1. Store Listing Copy

### Extension Name
**Chores**

### Short Summary (132-character limit)
> Define and run recurring browser chores — organize tabs, tidy bookmarks, summarize your day, and automate routine tasks with undo.

*(130 characters — matches `manifest.json` intent and fits the 132-character Chrome Web Store summary field.)*

### Category & Language
- **Category:** Productivity
- **Primary Language:** English

### Detailed Description (Function-First)

Chores lets you define, schedule, and run recurring browser maintenance tasks directly inside Chrome — from grouping tabs and closing duplicates to tidying bookmarks, summarizing daily browsing, and tracking downloads.

**Key Capabilities**
- **Curated Chore Gallery:** Install ready-to-use browser chores with one click, including Sorting Hat, Duplicate Tab Sweeper, Domain Auto-Grouper, Stale Tab Closer, Bookmark Tidier, Bookmark Duplicate Audit, Auto Reading List, Daily Browsing Digest, Download Tracker, and Friday Weekly Review.
- **Zero-Token Local Scripts (`code_mode`):** Deterministic chores (such as Duplicate Tab Sweeper, Domain Auto-Grouper, and Stale Tab Closer) run locally inside Chrome's isolated Manifest V3 sandbox in milliseconds with zero LLM API calls and no API key required. Convert custom chores into local scripts in the Chore Editor.
- **Plain-English Quick Create (Optional AI):** Connect your own Google Gemini, Anthropic Claude, or OpenAI API key to draft custom chores from natural language or run AI-assisted tasks like semantic tab grouping and daily digests.
- **Flexible Schedules, Idle Gate & Event Triggers:** Give every chore its own cadence (interval, daily, weekly, browser startup, keyboard shortcut, or manual trigger), optionally wait until Chrome is idle before running, or react to browser events such as completed downloads or newly created bookmarks.
- **Dry Run Preview & One-Click Undo:** Preview simulated actions in Dry Run mode before any tab, bookmark, or browser state is modified, and revert real changes at any time from the Undo banner or History & Undo log.
- **Per-Chore Least-Privilege Permissions:** Base permissions stay minimal. Every optional browser permission is requested just-in-time only when you enable a chore that needs it, and each chore's runtime toolset is strictly intersected with its own permission list.
- **Safety Guardrails:** Configure daily AI spend caps, maximum auto-close tab limits per automated run, and automatic pause after repeated errors in Settings.

---

## 2. Single Purpose Statement

> Chores provides a unified personal browser-task runner that lets users define, schedule, preview, execute, and undo recurring browser maintenance tasks (such as tab organization, bookmark cleanup, reading-list curation, and browsing digests) using strictly scoped per-chore permissions.

---

## 3. Permissions Justification

Use the exact explanations below in the Chrome Web Store Developer Dashboard **Privacy Practices → Permissions** section.

### Base `permissions` (Requested at Install)

| Permission | Plain-English Justification |
| --- | --- |
| `storage` | Persists the user's chore definitions, schedules, per-chore settings, safety guardrails, run audit metadata, undo snapshots, and locally stored LLM API keys in `chrome.storage.local`. |
| `alarms` | Drives per-chore recurring schedules (`interval`, `daily`, `weekly`) reliably across Manifest V3 service worker lifecycles via `chrome.alarms`. |
| `offscreen` | Creates a short-lived MV3 offscreen document on demand for DOM-only utilities that cannot run in a service worker (such as HTML parsing, clipboard bridges, and isolated sandbox execution coordination). |
| `sidePanel` | Opens the Chores Workspace in Chrome's native Side Panel so users can manage My Chores, Quick Create, the Chore Gallery, History & Undo, and the Chore Editor alongside their open tabs. |
| `idle` | Powers the optional "Wait for Idle" guardrail (`chrome.idle.queryState`) so scheduled background chores skip execution while the user is actively typing or browsing. |
| `notifications` | Displays desktop notifications when a chore explicitly notifies the user (for example, Daily Browsing Digest ready) or when a chore is automatically paused after repeated errors. |

### `optional_permissions` (Requested Just-in-Time Only When a Chore Needs Them)

None of the permissions below are requested at install. Each is requested via `chrome.permissions.request()` only when the user enables or runs a chore whose declared permission set includes it, and runtime tool access for every chore is restricted strictly to that chore's own declared permissions.

| Optional Permission | Plain-English Justification |
| --- | --- |
| `tabs` | Reads open tab titles/URLs and performs tab organization actions (close duplicates, pin, mute, move, focus, open, or navigate) for tab-management chores. |
| `tabGroups` | Creates, updates, renames, colors, and ungroups Chrome tab groups for chores such as Sorting Hat and Domain Auto-Grouper. |
| `bookmarks` | Reads, searches, organizes, adds, and removes duplicate or stale bookmarks for Bookmark Tidier and Bookmark Duplicate Audit chores. |
| `history` | Queries recent browsing history entries for user-configured digests and weekly review chores (such as Daily Browsing Digest and Friday Weekly Review). |
| `downloads` | Lists completed downloads, reacts to `downloads.onChanged`, or saves user-requested exports for Download Tracker chores. |
| `readingList` | Queries and adds articles to Chrome's Reading List for Auto Reading List and research-capture chores. |
| `scripting` | Executes user-initiated page content extraction or page actions inside tabs when a chore is explicitly configured to read or interact with page contents. |
| `sessions` | Inspects recently closed tabs and windows for session recovery or browsing recap chores. |
| `topSites` | Reads Chrome's frequently visited sites when a user configures a digest or workspace-setup chore that references top sites. |
| `webNavigation` | Triggers user-configured event chores on navigation lifecycle events (such as page load completion). |
| `contextMenus` | Registers custom right-click context menu items when a chore creates an on-demand context-menu trigger. |
| `clipboardWrite` | Writes chore output (such as a digest summary or cleaned link list) to the clipboard when explicitly requested by a chore. |
| `clipboardRead` | Reads text from the clipboard when a user-defined chore explicitly processes copied text or URLs. |
| `cookies` | Reads or manages site cookies only when a user explicitly authors and grants permission to a cookie-hygiene chore. |
| `browsingData` | Clears user-selected cache or browsing data categories only when a user explicitly configures and authorizes a cleanup chore. |
| `pageCapture` | Captures an MHTML snapshot of a tab when a user configures an archival or offline-capture chore. |
| `search` | Runs a Chrome default-engine search query when explicitly invoked by a user's workflow chore. |
| `tts` | Speaks short chore summaries or reminders aloud via Chrome Text-to-Speech when explicitly configured by a chore. |
| `power` | Temporarily prevents system sleep while an explicitly authorized long-running user chore executes. |
| `system.cpu` | Allows user-authored diagnostic chores to check CPU usage before running heavy browser tasks. |
| `system.memory` | Allows user-authored tab-hygiene chores to inspect available system memory (for example, closing stale tabs only under memory pressure). |
| `system.storage` | Allows user-authored diagnostic or download-management chores to inspect attached storage devices. |
| `system.display` | Allows window-layout chores to query display bounds when arranging or resizing browser windows across monitors. |

### `host_permissions` (LLM Provider API Endpoints)

| Host Pattern | Plain-English Justification |
| --- | --- |
| `https://api.anthropic.com/*` | Calls the Anthropic Messages API directly from the user's browser when the user selects Anthropic Claude and supplies their own API key. |
| `https://generativelanguage.googleapis.com/*` | Calls the Google Gemini API directly from the user's browser when the user selects Google Gemini and supplies their own API key. |
| `https://api.openai.com/*` | Calls the OpenAI API directly from the user's browser when the user selects OpenAI and supplies their own API key. |

### `optional_host_permissions`

| Host Pattern | Plain-English Justification |
| --- | --- |
| `<all_urls>` | Never requested at install. Requested only when a user enables a specific chore that needs to read page content or capture screenshots across arbitrary open tabs (for example, summarizing articles on whichever site the user currently has open). |

### Isolated Sandbox & CSP Note
- Extension pages enforce `script-src 'self'; object-src 'none';` with zero inline scripts and zero remote code loading.
- `dist/sandbox.html` is declared in `manifest.json` under `sandbox.pages` with `connect-src 'none'`. It is used solely to execute user-owned / bundled local chore scripts (`code_mode`) and render saved artifacts with zero network access and zero direct Chrome API access; all tool invocations cross a strict message boundary enforced by the background service worker against the chore's own permission set.

---

## 4. Privacy & Data Use Disclosure

### Data Storage & Network Architecture
- **100% Local State & Credentials:** User API keys, chore definitions, schedules, audit logs, generated artifacts (OPFS), and undo snapshots are stored exclusively in the user's local browser profile (`chrome.storage.local` and Origin Private File System).
- **Zero Telemetry, Analytics, or Developer Servers:** Chores collects no usage analytics, crash telemetry, advertising identifiers, or browsing metrics, and never transmits data to any developer-operated backend or proxy server.
- **Direct User-to-Provider AI Calls Only:** When a user chooses to configure an API key and runs an AI-powered chore (or uses Quick Create), requests go directly from Chrome to the user's selected LLM provider (`generativelanguage.googleapis.com`, `api.anthropic.com`, or `api.openai.com`) containing only the prompt and tool outputs permitted for that specific chore.
- **Zero-Network Local Scripts:** Built-in and user-compiled `code_mode` routines run entirely offline inside Chrome's isolated MV3 sandbox (`connect-src 'none'`) and make zero external network requests.

### Chrome Web Store Data Usage Disclosures
- **Does the extension collect or transmit user data?** Only when the user explicitly supplies their own LLM API key and triggers an AI-powered chore or AI draft; in that case, the relevant chore context (for example, tab titles/URLs for a tab-grouping chore) is sent directly to the user's chosen LLM provider API.
- **Certify Limited Use compliance:**
  - Data is never sold to third parties.
  - Data is never used or transferred for purposes unrelated to the user's explicitly configured chores.
  - Data is never used to determine creditworthiness or for lending purposes.

---

## 5. Packaging & Release Workflow

Run the automated checks and build the clean release archive from the repository root:

```sh
npm run typecheck    # TypeScript static verification (tsc --noEmit)
npm test             # Pure-Node unit test suite (including MV3 integrity checks)
npm run pack         # Runs build:prod -> verify:mv3 -> creates chores-<version>.zip & chores.zip
```

### What `npm run pack` Does
1. Executes `npm run build:prod` (minified production build in `dist/` with sourcemaps stripped).
2. Executes `npm run verify:mv3` (`node scripts/verify-mv3.js`), verifying:
   - `manifest.json` is valid MV3 and every referenced file exists on disk.
   - `icon-16.png`, `icon-32.png`, `icon-48.png`, and `icon-128.png` have exact matching PNG pixel dimensions.
   - Zero inline `<script>` blocks and zero inline `on[a-z]+=` event handlers in `dist/*.html`.
   - Zero runtime dynamic `import()` expressions in `dist/background.js`.
   - Zero emoji characters in Chores source/UI files.
3. Collects only allowlisted runtime files (`manifest.json`, `config.json`, `icon*.png`, `LICENSE`, and non-`.map` files under `dist/`) into `chores-<version>.zip` and `chores.zip`. Source files (`src/`), tests (`tests/`), `node_modules/`, `.git/`, sourcemaps (`*.map`), `CHROMEWEBSTORE.md`, `.env*`, and existing `*.zip` archives are strictly excluded.

To test packaging against an already-built `dist/` directory without rebuilding:

```sh
node scripts/pack.js --skip-build
```

To run the optional Playwright/Chromium unpacked extension smoke test when Playwright is installed locally:

```sh
node scripts/verify-mv3.js --e2e
```

---

## 6. Pre-Publish Review Checklist

- [ ] Bump `version` consistently in `manifest.json`, `package.json`, and `config.json`.
- [ ] Run `npm run typecheck` and `npm test` — zero errors, all tests passing.
- [ ] Run `npm run pack` — verify `verify:mv3` passes and `chores-<version>.zip` is produced cleanly.
- [ ] Inspect archive contents (`unzip -l chores-<version>.zip`) to confirm zero `.map`, `src/`, `tests/`, `node_modules/`, `.env`, or documentation files are present.
- [ ] Load the unzipped package cleanly in a fresh Chrome profile (`chrome://extensions` → Developer mode → Load unpacked):
  - [ ] Verify service worker activates with zero console errors.
  - [ ] Enable and run **Duplicate Tab Sweeper** (zero-token local script) without entering an API key and test **Undo**.
  - [ ] Open the Side Panel Workspace (`My Chores`, `Quick Create`, `Chore Gallery`, `History & Undo`) and Options page (`Settings`, `Safety & Guardrails`).
  - [ ] Test **Dry Run** mode and verify no real tabs/bookmarks/artifacts are modified.
- [ ] Prepare store graphics:
  - [ ] Store icon (`128x128` PNG — `icon-128.png`).
  - [ ] Screenshots (`1280x800` or `640x400` PNG/JPEG) showing the Popup, Side Panel Workspace, Chore Gallery, Dry Run Preview, and Undo flow.
  - [ ] Small promo tile (`440x280` PNG/JPEG).
- [ ] Complete Chrome Web Store Developer Dashboard Privacy Practices tab using Sections 2–4 above and include a note for reviewers explaining that zero-token gallery chores (such as Duplicate Tab Sweeper and Domain Auto-Grouper) work out-of-the-box without an API key.
