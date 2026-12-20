/**
 * Chores Full Workspace Controller (Side Panel & Full Tab)
 *
 * Powers:
 *   - My Chores (list, toggle, Run, Dry Run, Edit, Duplicate, Delete, Export/Import)
 *   - Quick Create (natural-language AI chore drafting + rationale + 1-click permission grant)
 *   - Chore Gallery (curated templates adapted from prompt-in-a-box)
 *   - History & Undo (reversible Action History + Audit Log)
 *   - Native <dialog> Chore Editor (schedule, idle gate, events, shortcuts, scoped permissions, 0-token local script compiler)
 */

import { getConfig, activeKey } from './config';
import {
  createChoreFromTemplate,
  exportChoresJson,
  getChorePermissionStatus,
  requestChorePermissions,
  SUPPORTED_EVENT_TRIGGERS,
  type Chore,
  type ChoreCategory,
  type ChoreDraft,
  type ChorePermissionStatus,
  type ChoreScheduleKind,
  type ChoreShortcutSlot,
} from './chores';
import { CHORE_GALLERY } from './chore-gallery';
import {
  formatScheduleSummary,
  getPausedScheduleNotices,
  parseChoreAlarmName,
  type PausedScheduleNotice,
} from './chore-scheduler';
import {
  ONBOARDING_STATE_KEY,
  computeTomorrowMorningMs,
  escapeHtml,
  formatNextRunLabel,
  formatProviderBadgeLabel,
  formatResumeLabel,
  normalizeDryRunActions,
  relativeTime,
  resolveActiveUndoToasts,
  resolveOnboardingPromptKind,
  type DryRunActionItem,
  type OnboardingState,
} from './ui-format';
import {
  ACTIVE_UNDO_TOASTS_KEY,
  type ActiveUndoToast,
} from './undo-toast';
import {
  CHORE_ICON_IDS,
  CHORE_ICONS,
  getChoreIconDef,
  normalizeChoreIcon,
  renderChoreIconSvg,
  renderChoreIconTile,
  renderUiIcon,
  type ChoreIconId,
} from './icons';
import {
  MAX_CHORE_IMAGES,
  VoiceDictationController,
  extractImageFilesFromClipboard,
  formatBytesCompact,
  isVoiceDictationSupported,
  prepareImageAttachment,
  type ChoreImageAttachment,
} from './chore-input';
import type { ActionHistoryEntry } from './action-history';
import type { AuditEntry, AuditIndexEntry } from './audit';
import type { AgentLogEvent } from './logger';
import { formatDebugBundleMarkdown, type ChoresDebugBundle } from './debug-bundle';
import type { BrowserDiscoveryReport } from './chore-discovery';

const COMMON_OPTIONAL_PERMS: Array<{ id: string; label: string; hint: string }> = [
  { id: 'tabs', label: 'Tabs', hint: 'List, move, pin, mute, close tabs' },
  { id: 'tabGroups', label: 'Tab Groups', hint: 'Create, rename, color, collapse groups' },
  { id: 'bookmarks', label: 'Bookmarks', hint: 'Read, search, organize bookmarks' },
  { id: 'history', label: 'History', hint: 'Query browsing history for digests' },
  { id: 'readingList', label: 'Reading List', hint: 'Read & save Chrome Reading List items' },
  { id: 'downloads', label: 'Downloads', hint: 'Inspect download history & events' },
  { id: 'scripting', label: 'Page Reading', hint: 'Read webpage content / take screenshots' },
  { id: 'sessions', label: 'Closed Sessions', hint: 'Inspect & restore recently closed tabs' },
  { id: 'topSites', label: 'Top Sites', hint: 'Read most visited sites' },
  { id: 'clipboardWrite', label: 'Clipboard Write', hint: 'Copy snippets to clipboard' },
  { id: 'contextMenus', label: 'Context Menus', hint: 'Add right-click actions' },
];

type WorkspaceTab = 'my-chores' | 'create' | 'gallery' | 'discover' | 'history';

interface DryRunPreviewState {
  summary: string;
  actions: DryRunActionItem[];
}

let chores: Chore[] = [];
let permStatusById = new Map<string, ChorePermissionStatus>();
let nextRunById = new Map<string, number>();
let dryRunPreviewById = new Map<string, DryRunPreviewState>();
let activeUndoStack: ActiveUndoToast[] = [];
let pausedNotices: PausedScheduleNotice[] = [];
let latestDiscoveryReport: BrowserDiscoveryReport | null = null;
let currentEditorMemory: Record<string, unknown> | null = null;
let hasConfiguredApiKey = false;
let onboardingState: OnboardingState = {};
let grantedPermsSet = new Set<string>();
let grantedOriginsSet = new Set<string>();
let activeTab: WorkspaceTab = 'my-chores';
let galleryCategory: 'all' | ChoreCategory = 'all';
let searchQuery = '';
let editingChoreId: string | null = null;
let editingTemplateId: string | undefined = undefined;
let selectedEditorIcon: ChoreIconId = 'sparkles';
let pendingEditorFeedbackMeta: {
  previousRoutine?: Chore['routine'];
  routineSource?: 'user';
} | null = null;
let editorFeedbackImages: ChoreImageAttachment[] = [];
let editorFeedbackVoice: VoiceDictationController | null = null;
let latestDraft: { draft: ChoreDraft; permissionReasons: Record<string, string[]> } | null = null;
let draftImages: ChoreImageAttachment[] = [];
let voiceController: VoiceDictationController | null = null;

function $(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el;
}

let toastTimer: number | null = null;
function showToast(msg: string): void {
  const el = $('status-toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    el.classList.add('hidden');
  }, 3000);
}

async function sendBg<T = any>(msg: Record<string, unknown>): Promise<T> {
  return (await chrome.runtime.sendMessage(msg)) as T;
}

async function refreshGrantedPermissions(): Promise<void> {
  try {
    const all = await chrome.permissions.getAll();
    grantedPermsSet = new Set(all.permissions ?? []);
    grantedOriginsSet = new Set(all.origins ?? []);
  } catch {
    grantedPermsSet = new Set();
    grantedOriginsSet = new Set();
  }
}

async function refreshApiKeyBadge(): Promise<void> {
  const cfg = await getConfig();
  const hasKey = Boolean(activeKey(cfg));
  hasConfiguredApiKey = hasKey;
  const badge = $('mgr-key-badge');
  badge.textContent = formatProviderBadgeLabel(cfg.provider, hasKey);
  if (hasKey) {
    badge.className = 'pill pill-success';
    badge.title = `${cfg.provider} · ${cfg.model}`;
  } else {
    badge.className = 'pill pill-warn';
    badge.title = 'Configure AI provider & API key';
  }
  renderOnboardingPrompt();
}

async function loadOnboardingState(): Promise<void> {
  try {
    const stored = await chrome.storage.local.get(ONBOARDING_STATE_KEY);
    const raw = stored[ONBOARDING_STATE_KEY];
    onboardingState = raw && typeof raw === 'object' ? (raw as OnboardingState) : {};
  } catch {
    onboardingState = {};
  }
  renderOnboardingPrompt();
}

async function updateOnboardingState(patch: Partial<OnboardingState>): Promise<void> {
  onboardingState = { ...onboardingState, ...patch };
  try {
    await chrome.storage.local.set({ [ONBOARDING_STATE_KEY]: onboardingState });
  } catch {
    // ignore
  }
  renderOnboardingPrompt();
}

function renderOnboardingPrompt(): void {
  const card = $('mgr-onboarding-card');
  const dot = $('nav-discover-dot');
  const kind = resolveOnboardingPromptKind(hasConfiguredApiKey, onboardingState);
  dot.classList.toggle('hidden', kind !== 'ai-discover');

  if (kind === 'none') {
    card.classList.add('hidden');
    card.innerHTML = '';
    return;
  }

  card.classList.remove('hidden');
  if (kind === 'ai-discover') {
    card.innerHTML = `
      <div class="onboarding-card-top">
        <div>
          <h2 class="onboarding-card-title">Discover chores for your browser</h2>
          <p class="onboarding-card-desc">Let AI inspect your open tabs, groups, and browsing patterns to suggest personalized chores.</p>
        </div>
        <button type="button" id="mgr-onboard-dismiss" class="btn btn-xs btn-icon" aria-label="Dismiss">${renderUiIcon('close', 13)}</button>
      </div>
      <div class="onboarding-card-actions">
        <button type="button" id="mgr-onboard-ai-discover" class="btn btn-primary btn-xs">${renderUiIcon('compass', 13)} Run AI Discover</button>
        <button type="button" id="mgr-onboard-local-scan" class="btn btn-soft btn-xs">0-Token Scan</button>
      </div>`;
    document.getElementById('mgr-onboard-ai-discover')?.addEventListener('click', () => {
      switchTab('discover');
      void runBrowserDiscovery(true);
    });
    document.getElementById('mgr-onboard-local-scan')?.addEventListener('click', () => {
      switchTab('discover');
      void runBrowserDiscovery(false);
    });
    document.getElementById('mgr-onboard-dismiss')?.addEventListener('click', () => {
      void updateOnboardingState({ aiDiscoverDismissed: true });
    });
  } else {
    card.innerHTML = `
      <div class="onboarding-card-top">
        <div>
          <h2 class="onboarding-card-title">Unlock AI Discover &amp; voice chores</h2>
          <p class="onboarding-card-desc">Add an API key in Settings to let AI scan your browser patterns and draft chores. 0-token local chores work without a key.</p>
        </div>
        <button type="button" id="mgr-onboard-dismiss" class="btn btn-xs btn-icon" aria-label="Dismiss">${renderUiIcon('close', 13)}</button>
      </div>
      <div class="onboarding-card-actions">
        <button type="button" id="mgr-onboard-set-key" class="btn btn-primary btn-xs">Set API Key</button>
        <button type="button" id="mgr-onboard-local-scan" class="btn btn-soft btn-xs">0-Token Scan</button>
      </div>`;
    document.getElementById('mgr-onboard-set-key')?.addEventListener('click', () => {
      chrome.runtime.openOptionsPage();
    });
    document.getElementById('mgr-onboard-local-scan')?.addEventListener('click', () => {
      switchTab('discover');
      void runBrowserDiscovery(false);
    });
    document.getElementById('mgr-onboard-dismiss')?.addEventListener('click', () => {
      void updateOnboardingState({ welcomeDismissed: true });
    });
  }
}

async function refreshUndoBanner(): Promise<void> {
  const stored = await chrome.storage.local.get([ACTIVE_UNDO_TOASTS_KEY, 'activeUndoToast']);
  activeUndoStack = resolveActiveUndoToasts(stored);
  const top = activeUndoStack[0];
  const banner = $('mgr-undo-banner');
  const countBadge = $('mgr-undo-count');
  if (top?.message) {
    $('mgr-undo-text').textContent = top.message;
    $('mgr-btn-undo-toast').textContent = top.undoLabel || 'Undo';
    if (activeUndoStack.length > 1) {
      const moreCount = activeUndoStack.length - 1;
      countBadge.textContent = `+${moreCount} more`;
      countBadge.title = activeUndoStack
        .slice(1)
        .map((t) => t.message)
        .join(' | ');
      countBadge.classList.remove('hidden');
    } else {
      countBadge.textContent = '';
      countBadge.classList.add('hidden');
    }
    banner.classList.remove('hidden');
  } else {
    countBadge.textContent = '';
    countBadge.classList.add('hidden');
    banner.classList.add('hidden');
  }
}

async function refreshChoreAlarms(): Promise<void> {
  nextRunById = new Map();
  try {
    if (chrome.alarms?.getAll) {
      const alarms = await chrome.alarms.getAll();
      for (const alarm of alarms) {
        const choreId = parseChoreAlarmName(alarm.name);
        if (choreId && typeof alarm.scheduledTime === 'number') {
          nextRunById.set(choreId, alarm.scheduledTime);
        }
      }
    }
  } catch {
    // ignore
  }
}

function applyLiveRunStatus(
  status?: { active?: boolean; statusText?: string; contextSummary?: { actionLabel?: string } },
  choreName?: string,
  queueLength = 0,
): void {
  const banner = $('mgr-running-banner');
  if (status?.active) {
    const name = choreName || status.contextSummary?.actionLabel || '';
    const detail = status.statusText || 'Running chore...';
    const prefix = name && !detail.includes(name) ? `${name}: ` : '';
    const queueSuffix = queueLength > 0 ? ` (+${queueLength} queued)` : '';
    $('mgr-running-text').textContent = `${prefix}${detail}${queueSuffix}`;
    banner.classList.remove('hidden');
  } else {
    banner.classList.add('hidden');
  }
}

async function refreshRunningStatus(): Promise<void> {
  try {
    const res = await sendBg<{
      active: boolean;
      choreName?: string;
      queueLength?: number;
      status?: { active?: boolean; statusText?: string; contextSummary?: { actionLabel?: string } };
    }>({
      type: 'get-run-status',
    });
    if (res?.active) {
      applyLiveRunStatus(
        { ...(res.status ?? {}), active: true },
        res.choreName,
        res.queueLength ?? 0,
      );
    } else {
      applyLiveRunStatus({ active: false });
    }
  } catch {
    // ignore
  }
}

function renderPausedBanner(): void {
  pausedNotices = getPausedScheduleNotices(chores);
  const banner = $('mgr-paused-banner');
  const countBadge = $('mgr-paused-count');
  const top = pausedNotices[0];
  if (!top) {
    banner.classList.add('hidden');
    countBadge.classList.add('hidden');
    return;
  }
  $('mgr-paused-text').textContent = top.message;
  if (pausedNotices.length > 1) {
    countBadge.textContent = `+${pausedNotices.length - 1} more`;
    countBadge.classList.remove('hidden');
  } else {
    countBadge.textContent = '';
    countBadge.classList.add('hidden');
  }
  banner.classList.remove('hidden');
}

async function loadChores(): Promise<void> {
  await Promise.all([refreshGrantedPermissions(), refreshChoreAlarms()]);
  const res = await sendBg<{ ok: boolean; chores?: Chore[] }>({ type: 'list-chores' });
  chores = res?.chores ?? [];
  permStatusById = new Map();
  for (const chore of chores) {
    permStatusById.set(chore.id, await getChorePermissionStatus(chore));
  }
  const activeCount = chores.filter((c) => c.enabled).length;
  $('mgr-subtitle').textContent = `${activeCount} active · ${chores.length} configured chores`;
  renderPausedBanner();
  renderMyChores();
  renderGallery();
}

function renderDryRunActionsListHtml(actions: DryRunActionItem[]): string {
  if (actions.length === 0) return '';
  return `<ul class="dryrun-action-list">${actions
    .map(
      (act) =>
        `<li><code class="dryrun-tool">${escapeHtml(act.tool)}</code><span>${escapeHtml(act.summary)}</span></li>`,
    )
    .join('')}</ul>`;
}

function renderMyChores(): void {
  const container = $('mgr-chore-list');
  const q = searchQuery.trim().toLowerCase();
  const filtered = q
    ? chores.filter(
        (c) =>
          c.name.toLowerCase().includes(q) ||
          c.description.toLowerCase().includes(q) ||
          c.category.toLowerCase().includes(q),
      )
    : chores;

  if (filtered.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <strong>${q ? 'No matching chores' : 'No chores configured yet'}</strong>
        <p>${q ? 'Try a different search term.' : 'Create one with plain English in Quick Create or install a starter from the Chore Gallery.'}</p>
        <div class="chore-actions-left" style="justify-content:center">
          <button id="empty-go-create" class="btn btn-primary btn-xs">${renderUiIcon('sparkles', 12)} Quick Create</button>
          <button id="empty-go-gallery" class="btn btn-soft btn-xs">Browse Gallery</button>
        </div>
      </div>`;
    document.getElementById('empty-go-create')?.addEventListener('click', () => switchTab('create'));
    document.getElementById('empty-go-gallery')?.addEventListener('click', () => switchTab('gallery'));
    return;
  }

  container.innerHTML = filtered
    .map((chore) => {
      const permSt = permStatusById.get(chore.id);
      const missingPerms = [
        ...(permSt?.missingPermissions ?? []),
        ...(permSt?.missingOrigins ?? []),
      ];
      const sched = formatScheduleSummary(chore.schedule, chore.eventTriggers);
      const nextRunLabel =
        chore.enabled && chore.schedule.kind !== 'manual'
          ? formatNextRunLabel(nextRunById.get(chore.id))
          : null;
      const resumeLabel = !chore.enabled ? formatResumeLabel(chore.resumeAt) : null;
      const isRoutine = Boolean(chore.routine?.enabled && chore.routine.code?.trim());
      const isHybrid = isRoutine && chore.routine?.fallbackToAgent !== false;
      const modeLabel = isRoutine
        ? isHybrid
          ? '0-token + AI'
          : '0-token script'
        : 'AI agent';
      const modeClass = isRoutine ? 'subline-success' : 'subline-accent';
      const dryPreview = dryRunPreviewById.get(chore.id);
      const choreExt = chore as Chore & {
        autoPausedReason?: string;
        consecutiveErrors?: number;
      };
      const autoPausedReason =
        typeof choreExt.autoPausedReason === 'string' ? choreExt.autoPausedReason.trim() : '';

      const autoPauseBannerHtml = autoPausedReason
        ? `<div class="chore-autopause-banner" role="status">${renderChoreIconSvg('shield', 13)}<div><strong>Auto-paused:</strong> ${escapeHtml(autoPausedReason)}</div></div>`
        : '';

      const adviceCount = chore.adviceLog?.length ?? 0;
      const topLearning = chore.pendingLearnings?.[0];
      const learningCardHtml = topLearning
        ? `<div class="learning-suggestion-card" role="status">
            <div class="learning-suggestion-body">
              <strong>Learned from your browser:</strong> ${escapeHtml(topLearning.text)}
              ${topLearning.reason ? `<div class="field-hint">${escapeHtml(topLearning.reason)}</div>` : ''}
            </div>
            <div class="chore-actions-right">
              <button type="button" class="btn btn-primary btn-xs mgr-approve-learning" data-id="${escapeHtml(chore.id)}" data-learning-id="${escapeHtml(topLearning.id)}">Add Rule</button>
              <button type="button" class="btn btn-xs mgr-dismiss-learning" data-id="${escapeHtml(chore.id)}" data-learning-id="${escapeHtml(topLearning.id)}">Dismiss</button>
            </div>
          </div>`
        : '';

      const showSnoozeStrip =
        !chore.enabled &&
        !autoPausedReason &&
        chore.schedule.kind !== 'manual' &&
        Boolean(chore.pausedAt) &&
        !resumeLabel;
      const snoozeStripHtml = showSnoozeStrip
        ? `<div class="snooze-strip">
            <span class="field-hint">Paused — don't forget to re-enable. Auto-resume in:</span>
            <button type="button" class="btn btn-xs mgr-snooze-preset" data-id="${escapeHtml(chore.id)}" data-mode="1h">1h</button>
            <button type="button" class="btn btn-xs mgr-snooze-preset" data-id="${escapeHtml(chore.id)}" data-mode="4h">4h</button>
            <button type="button" class="btn btn-xs mgr-snooze-preset" data-id="${escapeHtml(chore.id)}" data-mode="tomorrow">Tomorrow 9:00</button>
          </div>`
        : '';

      let statusHtml = '';
      if (dryPreview) {
        statusHtml = `<div class="chore-last-run status-dryrun"><strong class="inline-heading">${renderUiIcon('flask', 12)} Dry-run preview:</strong> ${escapeHtml(dryPreview.summary)}${renderDryRunActionsListHtml(dryPreview.actions)}</div>`;
      } else if (chore.lastSummary) {
        const cls = chore.lastStatus === 'error' ? 'status-error' : '';
        statusHtml = `<div class="chore-last-run ${cls}" title="${escapeHtml(chore.lastSummary)}">${escapeHtml(chore.lastSummary)} <span style="opacity:0.75">· ${relativeTime(chore.lastRunAt)} · ${chore.runCount} run${chore.runCount === 1 ? '' : 's'}</span></div>`;
      }

      const sublineParts = [
        `<span>${escapeHtml(sched)}</span>`,
        ...(nextRunLabel ? [`<span>${escapeHtml(nextRunLabel)}</span>`] : []),
        `<span class="${modeClass}">${modeLabel}</span>`,
        ...(adviceCount > 0 ? [`<span class="subline-accent">${adviceCount} rule${adviceCount === 1 ? '' : 's'}</span>`] : []),
      ];

      const alertPillsHtml = [
        resumeLabel ? `<span class="pill pill-warn">${renderChoreIconSvg('hourglass', 11)} ${escapeHtml(resumeLabel)}</span>` : '',
        autoPausedReason ? `<span class="pill pill-danger">Auto-paused</span>` : '',
        missingPerms.length > 0
          ? `<span class="pill pill-warn">Needs: ${escapeHtml(missingPerms.join(', '))}</span>`
          : '',
      ]
        .filter(Boolean)
        .join('');

      return `
        <article class="chore-card ${chore.enabled ? '' : 'paused'}">
          <div class="chore-card-top">
            <div class="chore-identity">
              ${renderChoreIconTile(chore.icon, 18)}
              <div class="chore-title-wrap">
                <h3 class="chore-name">${escapeHtml(chore.name)}</h3>
                <p class="chore-desc">${escapeHtml(chore.description || 'Custom browser chore')}</p>
              </div>
            </div>
            <label class="switch" title="${chore.enabled ? 'Pause chore' : 'Enable chore'}">
              <input type="checkbox" class="mgr-toggle" data-id="${escapeHtml(chore.id)}" ${chore.enabled ? 'checked' : ''} />
              <span class="switch-track"></span>
            </label>
          </div>
          <div class="chore-subline">${sublineParts.join('<span class="subline-sep">·</span>')}</div>
          ${alertPillsHtml ? `<div class="chore-meta">${alertPillsHtml}</div>` : ''}
          ${autoPauseBannerHtml}
          ${learningCardHtml}
          ${snoozeStripHtml}
          ${statusHtml}
          <div class="chore-actions">
            <div class="chore-actions-left">
              ${
                missingPerms.length > 0
                  ? `<button class="btn btn-warn btn-xs mgr-grant" data-id="${escapeHtml(chore.id)}">Grant Access</button>`
                  : `<button class="btn btn-primary btn-xs mgr-run" data-id="${escapeHtml(chore.id)}">${renderUiIcon('play', 12)} Run</button>
                     <button class="btn btn-xs mgr-dryrun" data-id="${escapeHtml(chore.id)}">${renderUiIcon('flask', 12)} Dry Run</button>`
              }
            </div>
            <div class="chore-actions-right">
              <button class="btn btn-soft btn-xs mgr-feedback" data-id="${escapeHtml(chore.id)}" title="Type or speak feedback to adjust this chore" aria-label="Feedback">${renderUiIcon('mic', 12)}</button>
              <button class="btn btn-xs mgr-edit" data-id="${escapeHtml(chore.id)}">Edit</button>
              <details class="card-more-menu">
                <summary class="btn btn-xs btn-icon" aria-label="More actions for ${escapeHtml(chore.name)}">${renderUiIcon('more', 14)}</summary>
                <div class="card-more-popover">
                  <button type="button" class="menu-item mgr-undo-chore" data-id="${escapeHtml(chore.id)}">${renderUiIcon('undo', 12)} Undo Last Run</button>
                  <button type="button" class="menu-item mgr-dup" data-id="${escapeHtml(chore.id)}">${renderUiIcon('copy', 12)} Duplicate</button>
                  <button type="button" class="menu-item menu-item-danger mgr-del" data-id="${escapeHtml(chore.id)}">${renderUiIcon('close', 12)} Delete</button>
                </div>
              </details>
            </div>
          </div>
        </article>`;
    })
    .join('');

  container.querySelectorAll<HTMLInputElement>('.mgr-toggle').forEach((el) => {
    el.addEventListener('change', async () => {
      const id = el.dataset.id!;
      const chore = chores.find((c) => c.id === id);
      if (!chore) return;
      if (el.checked) {
        const cachedStatus = permStatusById.get(id);
        if (!cachedStatus || !cachedStatus.ready) {
          const req = await requestChorePermissions(chore, {
            precomputedStatus: cachedStatus,
            pendingAction: { kind: 'enable-chore', choreId: id },
          });
          if (!req.granted) {
            el.checked = false;
            showToast('Permission prompt dismissed — chore stays paused.');
            return;
          }
        }
      }
      await sendBg({ type: 'toggle-chore', choreId: id, enabled: el.checked });
      showToast(el.checked ? `Enabled "${chore.name}"` : `Paused "${chore.name}"`);
      await loadChores();
    });
  });

  container.querySelectorAll<HTMLButtonElement>('.mgr-grant').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const chore = chores.find((c) => c.id === btn.dataset.id);
      if (!chore) return;
      const req = await requestChorePermissions(chore, {
        precomputedStatus: permStatusById.get(chore.id),
      });
      if (req.granted) {
        await sendBg({ type: 'sync-chores' });
        showToast(`Permissions granted for "${chore.name}"!`);
      } else {
        showToast('Permissions were not granted.');
      }
      await loadChores();
    });
  });

  container.querySelectorAll<HTMLButtonElement>('.mgr-run').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await runChore(btn.dataset.id!, false, btn);
    });
  });

  container.querySelectorAll<HTMLButtonElement>('.mgr-dryrun').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await runChore(btn.dataset.id!, true, btn);
    });
  });

  container.querySelectorAll<HTMLButtonElement>('.mgr-undo-chore').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const res = await sendBg<{ ok: boolean; message?: string }>({
        type: 'undo-chore-last-run',
        choreId: btn.dataset.id,
      });
      showToast(res?.message || (res?.ok ? 'Reverted!' : 'Nothing to undo'));
      await refreshUndoBanner();
    });
  });

  container.querySelectorAll<HTMLButtonElement>('.mgr-approve-learning').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await sendBg({
        type: 'approve-chore-learning',
        choreId: btn.dataset.id,
        learningId: btn.dataset.learningId,
      });
      showToast('Added learned rule to chore advice!');
      await loadChores();
    });
  });

  container.querySelectorAll<HTMLButtonElement>('.mgr-dismiss-learning').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await sendBg({
        type: 'dismiss-chore-learning',
        choreId: btn.dataset.id,
        learningId: btn.dataset.learningId,
      });
      await loadChores();
    });
  });

  container.querySelectorAll<HTMLButtonElement>('.mgr-snooze-preset').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.id!;
      const mode = btn.dataset.mode;
      const resumeAt =
        mode === '1h'
          ? Date.now() + 60 * 60_000
          : mode === '4h'
            ? Date.now() + 4 * 60 * 60_000
            : computeTomorrowMorningMs();
      await sendBg({ type: 'snooze-chore', choreId: id, resumeAt });
      showToast(
        mode === 'tomorrow'
          ? 'Will auto-resume tomorrow at 09:00'
          : `Will auto-resume in ${mode}`,
      );
      await loadChores();
    });
  });

  container.querySelectorAll<HTMLButtonElement>('.mgr-feedback').forEach((btn) => {
    btn.addEventListener('click', () => {
      const chore = chores.find((c) => c.id === btn.dataset.id);
      if (chore) openEditor(chore, { focusFeedback: true });
    });
  });

  container.querySelectorAll<HTMLButtonElement>('.mgr-edit').forEach((btn) => {
    btn.addEventListener('click', () => {
      const chore = chores.find((c) => c.id === btn.dataset.id);
      if (chore) openEditor(chore);
    });
  });

  container.querySelectorAll<HTMLButtonElement>('.mgr-dup').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const chore = chores.find((c) => c.id === btn.dataset.id);
      if (!chore) return;
      await sendBg({
        type: 'save-chore',
        chore: {
          ...chore,
          id: undefined,
          name: `${chore.name} (Copy)`,
          enabled: false,
          shortcutSlot: null,
        },
      });
      showToast(`Duplicated "${chore.name}"`);
      await loadChores();
    });
  });

  container.querySelectorAll<HTMLButtonElement>('.mgr-del').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const chore = chores.find((c) => c.id === btn.dataset.id);
      if (!chore) return;
      if (!window.confirm(`Delete chore "${chore.name}"?`)) return;
      await sendBg({ type: 'delete-chore', choreId: chore.id });
      showToast(`Deleted "${chore.name}"`);
      await loadChores();
    });
  });
}

async function runChore(
  choreId: string,
  dryRun: boolean,
  triggerBtn: HTMLButtonElement,
): Promise<void> {
  const prevHtml = triggerBtn.innerHTML;
  triggerBtn.disabled = true;
  triggerBtn.textContent = dryRun ? 'Simulating...' : 'Running...';
  try {
    const entry = await sendBg<AuditEntry>({
      type: 'run-chore',
      choreId,
      dryRun,
    });
    if (dryRun) {
      const actions = normalizeDryRunActions(
        (entry as (AuditEntry & { dryRunActions?: unknown }) | undefined)?.dryRunActions,
      );
      dryRunPreviewById.set(choreId, {
        summary: entry?.summary || 'Dry-run finished',
        actions,
      });
      showToast('Dry run complete — no browser changes were made.');
    } else {
      dryRunPreviewById.delete(choreId);
      showToast(entry?.summary || 'Chore completed');
    }
    await Promise.all([loadChores(), refreshUndoBanner()]);
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err));
  } finally {
    triggerBtn.disabled = false;
    triggerBtn.innerHTML = prevHtml;
  }
}

// ─── Gallery ────────────────────────────────────────────────────────

function renderGallery(): void {
  const grid = $('gallery-grid');
  const installedByTemplate = new Map<string, Chore[]>();
  for (const chore of chores) {
    if (!chore.templateId) continue;
    const list = installedByTemplate.get(chore.templateId) ?? [];
    list.push(chore);
    installedByTemplate.set(chore.templateId, list);
  }

  const templates =
    galleryCategory === 'all'
      ? CHORE_GALLERY
      : CHORE_GALLERY.filter((t) => t.category === galleryCategory);

  grid.innerHTML = templates
    .map((tpl) => {
      const sched = formatScheduleSummary(tpl.schedule, tpl.eventTriggers);
      const installedCopies = installedByTemplate.get(tpl.templateId) ?? [];
      const primaryCopy = installedCopies[0];
      const anyEnabled = installedCopies.some((c) => c.enabled);
      const isRoutine = Boolean(tpl.routine?.enabled);
      const isHybrid = isRoutine && tpl.routine?.fallbackToAgent !== false;

      const installedBadge =
        installedCopies.length > 0
          ? anyEnabled
            ? `<span class="pill pill-success">${renderUiIcon('check', 11)} Active${installedCopies.length > 1 ? ` (${installedCopies.length})` : ''}</span>`
            : `<span class="pill pill-accent">Installed (Paused)${installedCopies.length > 1 ? ` · ${installedCopies.length}` : ''}</span>`
          : '';

      const actionsHtml = primaryCopy
        ? `
            <div class="chore-actions-left">
              <button class="btn btn-soft btn-xs gal-configure" data-chore-id="${escapeHtml(primaryCopy.id)}">
                Configure
              </button>
              ${
                !anyEnabled
                  ? `<button class="btn btn-primary btn-xs gal-enable-existing" data-chore-id="${escapeHtml(primaryCopy.id)}">Enable</button>`
                  : ''
              }
            </div>
            <div class="chore-actions-right">
              <button class="btn btn-xs gal-add-variant" data-tpl="${escapeHtml(tpl.templateId)}" title="Create another copy of this template with a different schedule or settings">
                + Add Variant
              </button>
            </div>`
        : `
            <div class="chore-actions-left">
              <button class="btn btn-primary btn-xs gal-add-enable" data-tpl="${escapeHtml(tpl.templateId)}">
                ${renderUiIcon('plus', 12)} Add &amp; Enable
              </button>
              <button class="btn btn-xs gal-add-paused" data-tpl="${escapeHtml(tpl.templateId)}">
                Add Paused
              </button>
            </div>`;

      return `
        <article class="chore-card">
          <div class="chore-card-top">
            <div class="chore-identity">
              ${renderChoreIconTile(tpl.icon, 18)}
              <div class="chore-title-wrap">
                <h3 class="chore-name">${escapeHtml(tpl.name)}</h3>
                <p class="chore-desc">${escapeHtml(tpl.description)}</p>
              </div>
            </div>
          </div>
          <div class="chore-meta">
            <span class="pill">${escapeHtml(sched)}</span>
            ${isRoutine ? `<span class="pill pill-success">${renderUiIcon('bolt', 12)} ${isHybrid ? '0-token + AI hybrid' : '0-token script'}</span>` : ''}
            ${installedBadge}
          </div>
          <div class="field-hint">Permissions: ${escapeHtml(tpl.permissions.join(', ') || 'None')}</div>
          <div class="chore-actions">
            ${actionsHtml}
          </div>
        </article>`;
    })
    .join('');

  grid.querySelectorAll<HTMLButtonElement>('.gal-configure').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = chores.find((c) => c.id === btn.dataset.choreId);
      if (target) {
        openEditor(target);
      }
    });
  });

  grid.querySelectorAll<HTMLButtonElement>('.gal-enable-existing').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const target = chores.find((c) => c.id === btn.dataset.choreId);
      if (!target) return;
      const cachedStatus = permStatusById.get(target.id);
      if (!cachedStatus || !cachedStatus.ready) {
        const req = await requestChorePermissions(target, {
          precomputedStatus: cachedStatus,
          pendingAction: { kind: 'enable-chore', choreId: target.id },
        });
        if (!req.granted) {
          showToast('Permissions were not granted — chore stays paused.');
          return;
        }
      }
      await sendBg({ type: 'toggle-chore', choreId: target.id, enabled: true });
      showToast(`Enabled "${target.name}"!`);
      await loadChores();
    });
  });

  grid.querySelectorAll<HTMLButtonElement>('.gal-add-variant').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tpl = CHORE_GALLERY.find((t) => t.templateId === btn.dataset.tpl);
      if (!tpl) return;
      const existingCount = (installedByTemplate.get(tpl.templateId) ?? []).length;
      const variant = createChoreFromTemplate(tpl, false);
      variant.name = `${tpl.name} (${existingCount + 1})`;
      // Open directly in the editor as a new unsaved variant so the user can customize
      // its schedule/rules before saving (avoiding accidental conflicting duplicates).
      openEditor({ ...variant, id: '' });
      editingChoreId = null;
      $('editor-title').textContent = `New Variant of "${tpl.name}"`;
    });
  });

  grid.querySelectorAll<HTMLButtonElement>('.gal-add-enable').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const tpl = CHORE_GALLERY.find((t) => t.templateId === btn.dataset.tpl);
      if (!tpl) return;
      const candidate = createChoreFromTemplate(tpl, true);
      const req = await requestChorePermissions(candidate, {
        pendingAction: {
          kind: 'save-and-enable-chore',
          chore: candidate,
        },
      });
      candidate.enabled = req.granted;
      await sendBg({ type: 'save-chore', chore: candidate });
      showToast(
        req.granted
          ? `Added & enabled "${tpl.name}"!`
          : `Added "${tpl.name}" (paused — permissions needed).`,
      );
      await loadChores();
      switchTab('my-chores');
    });
  });

  grid.querySelectorAll<HTMLButtonElement>('.gal-add-paused').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const tpl = CHORE_GALLERY.find((t) => t.templateId === btn.dataset.tpl);
      if (!tpl) return;
      const candidate = createChoreFromTemplate(tpl, false);
      await sendBg({ type: 'save-chore', chore: candidate });
      showToast(`Added "${tpl.name}" (paused)`);
      await loadChores();
      switchTab('my-chores');
    });
  });
}

// ─── Quick Create (AI: Text, Voice & Images) ───────────────────────

function renderDraftImages(): void {
  const strip = $('ai-attachment-strip');
  if (draftImages.length === 0) {
    strip.classList.add('hidden');
    strip.innerHTML = '';
    return;
  }
  strip.classList.remove('hidden');
  strip.innerHTML = draftImages
    .map(
      (img) => `
      <div class="attachment-card">
        <img src="${escapeHtml(img.dataUrl)}" alt="${escapeHtml(img.name)}" class="attachment-thumb" />
        <div class="attachment-meta">
          <div class="attachment-name" title="${escapeHtml(img.name)}">${escapeHtml(img.name)}</div>
          <div class="attachment-size">${formatBytesCompact(img.sizeBytes)}</div>
        </div>
        <button type="button" class="attachment-remove" data-img-id="${escapeHtml(img.id)}" aria-label="Remove image">
          ${renderUiIcon('close', 13)}
        </button>
      </div>`,
    )
    .join('');

  strip.querySelectorAll<HTMLButtonElement>('.attachment-remove').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.imgId;
      draftImages = draftImages.filter((item) => item.id !== id);
      renderDraftImages();
    });
  });
}

async function addDraftImageFiles(files: FileList | File[]): Promise<void> {
  const list = Array.from(files);
  if (list.length === 0) return;

  for (const file of list) {
    if (draftImages.length >= MAX_CHORE_IMAGES) {
      showToast(`You can attach up to ${MAX_CHORE_IMAGES} images per chore draft.`);
      break;
    }
    try {
      const att = await prepareImageAttachment(file);
      draftImages.push(att);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  }
  renderDraftImages();
}

function updateVoiceStatusBar(opts: {
  visible: boolean;
  isError?: boolean;
  text?: string;
  showOpenTabAction?: boolean;
}): void {
  const bar = $('ai-voice-status');
  if (!opts.visible) {
    bar.classList.add('hidden');
    bar.classList.remove('voice-error');
    bar.innerHTML = '';
    return;
  }
  bar.classList.remove('hidden');
  bar.classList.toggle('voice-error', Boolean(opts.isError));
  bar.innerHTML = `
    <span class="voice-status-text">
      ${opts.isError ? '' : '<span class="pulse-dot"></span>'}
      <span>${escapeHtml(opts.text || '')}</span>
    </span>
    ${
      opts.showOpenTabAction
        ? '<button type="button" id="btn-ai-mic-open-tab" class="btn btn-xs">Open in Tab to Allow Mic</button>'
        : ''
    }`;
  document.getElementById('btn-ai-mic-open-tab')?.addEventListener('click', async () => {
    await chrome.tabs.create({ url: chrome.runtime.getURL('dist/sidepanel.html#create') });
  });
}

function renderAiDraft(): void {
  const box = $('ai-draft-result');
  if (!latestDraft) {
    box.classList.add('hidden');
    box.innerHTML = '';
    return;
  }

  const { draft, permissionReasons } = latestDraft;
  const sched = formatScheduleSummary(
    {
      kind: draft.schedule?.kind ?? 'manual',
      intervalMinutes: draft.schedule?.intervalMinutes,
      timeOfDay: draft.schedule?.timeOfDay,
      daysOfWeek: draft.schedule?.daysOfWeek,
      waitForIdle: draft.schedule?.waitForIdle,
    },
    draft.eventTriggers,
  );
  const perms = [...(draft.permissions ?? []), ...(draft.hostPermissions ?? [])];
  const reasonsHtml = perms
    .map((p) => {
      const r = permissionReasons[p]?.[0];
      return `<li><code>${escapeHtml(p)}</code>${r ? ` — ${escapeHtml(r)}` : ''}</li>`;
    })
    .join('');

  box.classList.remove('hidden');
  box.innerHTML = `
    <div class="chore-card-top">
      <div class="chore-identity">
        ${renderChoreIconTile(draft.icon, 18)}
        <div class="chore-title-wrap">
          <h3 class="chore-name">${escapeHtml(draft.name)}</h3>
          <p class="chore-desc">${escapeHtml(draft.description)}</p>
        </div>
      </div>
      <span class="pill pill-accent">${escapeHtml(sched)}</span>
    </div>
    <div class="chore-meta">
      <span class="pill">Category: ${escapeHtml(draft.category || 'custom')}</span>
      ${draft.routine?.enabled ? `<span class="pill pill-success">${renderUiIcon('bolt', 12)} Includes 0-token local script</span>` : ''}
    </div>
    ${
      perms.length > 0
        ? `<div>
            <div class="section-heading">Requested Permissions</div>
            <ul style="margin:4px 0 0 18px;padding:0;font-size:12px;color:var(--text-muted)">${reasonsHtml}</ul>
          </div>`
        : ''
    }
    <div class="field">
      <label>Drafted Instructions</label>
      <pre style="margin:0;white-space:pre-wrap;font-family:var(--mono);font-size:11.5px;background:var(--bg);padding:10px;border-radius:8px;border:1px solid var(--border);max-height:220px;overflow:auto">${escapeHtml(draft.prompt)}</pre>
    </div>
    <div class="toolbar-row">
      <button id="ai-draft-discard" class="btn btn-xs">Discard</button>
      <div class="chore-actions-right">
        <button id="ai-draft-edit" class="btn btn-soft">Customize in Editor</button>
        <button id="ai-draft-save-enable" class="btn btn-primary">Grant Permissions &amp; Enable</button>
      </div>
    </div>`;

  $('ai-draft-discard').addEventListener('click', () => {
    latestDraft = null;
    renderAiDraft();
  });

  $('ai-draft-edit').addEventListener('click', async () => {
    if (!latestDraft) return;
    const res = await sendBg<{ ok: boolean; chore?: Chore }>({
      type: 'save-chore',
      chore: { ...latestDraft.draft, enabled: false },
    });
    latestDraft = null;
    renderAiDraft();
    await loadChores();
    switchTab('my-chores');
    if (res?.chore) openEditor(res.chore);
  });

  $('ai-draft-save-enable').addEventListener('click', async () => {
    if (!latestDraft) return;
    const d = latestDraft.draft;
    const req = await requestChorePermissions(
      {
        permissions: d.permissions ?? [],
        hostPermissions: d.hostPermissions ?? [],
      },
      {
        pendingAction: {
          kind: 'save-and-enable-chore',
          chore: { ...d, enabled: true },
        },
      },
    );
    const res = await sendBg<{ ok: boolean; chore?: Chore }>({
      type: 'save-chore',
      chore: { ...d, enabled: req.granted },
    });
    latestDraft = null;
    renderAiDraft();
    showToast(
      req.granted
        ? `Created & enabled "${res.chore?.name || d.name}"!`
        : 'Saved paused (permissions not granted).',
    );
    await loadChores();
    switchTab('my-chores');
  });
}

// ─── History & Undo ────────────────────────────────────────────────

function formatDebugJsonPreview(val: unknown, maxChars = 8000): string {
  try {
    const raw = JSON.stringify(val ?? null, null, 2);
    if (!raw) return 'null';
    if (raw.length <= maxChars) return raw;
    return `${raw.slice(0, maxChars)}\n... [truncated ${raw.length - maxChars} chars — use Copy Run JSON or Download Full JSON for complete output]`;
  } catch {
    return String(val ?? '');
  }
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

async function loadLiveLogs(): Promise<void> {
  try {
    const res = await sendBg<{ logs?: AgentLogEvent[] }>({ type: 'get-live-logs' });
    const logs = Array.isArray(res?.logs) ? res.logs : [];
    $('mgr-live-logs-count').textContent = String(logs.length);
    const listEl = $('mgr-live-logs-list');
    if (logs.length === 0) {
      listEl.innerHTML = `<div class="field-hint" style="padding:8px 0">No live execution events captured yet. Run a chore to inspect step-by-step telemetry here.</div>`;
      return;
    }
    const recent = [...logs].reverse().slice(0, 80);
    listEl.innerHTML = recent
      .map((ev) => {
        const t = new Date(ev.timestamp).toLocaleTimeString();
        const stepTag = ev.step !== undefined ? `<span class="live-log-time">step ${ev.step + 1}</span>` : '';
        const bodyText = ev.body ? `<pre class="debug-pre">${escapeHtml(ev.body)}</pre>` : '';
        const dataText =
          ev.data !== undefined
            ? `<pre class="debug-pre">${escapeHtml(formatDebugJsonPreview(ev.data, 2000))}</pre>`
            : '';
        return `
          <div class="live-log-row">
            <div class="live-log-head">
              <span class="live-log-time">${escapeHtml(t)}</span>
              <span class="live-log-badge ch-${escapeHtml(ev.channel)}">${escapeHtml(ev.channel)}</span>
              ${stepTag}
              <span class="live-log-title">${escapeHtml(ev.title)}</span>
            </div>
            ${bodyText}
            ${dataText}
          </div>`;
      })
      .join('');
  } catch {
    // ignore
  }
}

async function loadHistoryTab(): Promise<void> {
  const [histRes, auditRes] = await Promise.all([
    sendBg<{ ok: boolean; history?: ActionHistoryEntry[] }>({
      type: 'get-action-history',
      limit: 40,
    }),
    sendBg<AuditIndexEntry[]>({ type: 'get-audit-index' }),
    loadLiveLogs(),
  ]);

  const history = histRes?.history ?? [];
  const histEl = $('mgr-action-history');
  if (history.length === 0) {
    histEl.innerHTML = `<div class="empty-state">No browser mutations recorded yet.</div>`;
  } else {
    histEl.innerHTML = history
      .map((item) => {
        const iconHtml = item.choreIcon
          ? `<span class="history-icon tone-${getChoreIconDef(item.choreIcon).tone}">${renderChoreIconSvg(item.choreIcon, 13)}</span>`
          : '';
        return `
      <div class="history-item ${item.undone ? 'undone' : ''}">
        <div>
          <div class="history-title history-title-row">${iconHtml}<span>${escapeHtml(item.label)}</span></div>
          <div class="history-sub">${escapeHtml(item.choreName || item.toolName)} · ${relativeTime(item.timestamp)}${item.detail ? ` · ${escapeHtml(item.detail)}` : ''}</div>
        </div>
        ${
          item.undone
            ? '<span class="pill">Undone</span>'
            : `<button class="btn btn-xs mgr-undo-item" data-action-id="${escapeHtml(item.id)}">Undo</button>`
        }
      </div>`;
      })
      .join('');

    histEl.querySelectorAll<HTMLButtonElement>('.mgr-undo-item').forEach((btn) => {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        const res = await sendBg<{ ok: boolean; message?: string }>({
          type: 'undo-action',
          actionId: btn.dataset.actionId,
        });
        showToast(res?.message || 'Reverted');
        await loadHistoryTab();
      });
    });
  }

  const runs = Array.isArray(auditRes) ? auditRes.slice(0, 30) : [];
  const auditEl = $('mgr-audit-list');
  if (runs.length === 0) {
    auditEl.innerHTML = `<div class="empty-state">No runs logged yet.</div>`;
  } else {
    auditEl.innerHTML = runs
      .map((r) => {
        const iconHtml = r.choreIcon
          ? `<span class="history-icon tone-${getChoreIconDef(r.choreIcon).tone}">${renderChoreIconSvg(r.choreIcon, 13)}</span>`
          : '';
        return `
      <div class="history-item" style="flex-direction:column;align-items:stretch;gap:8px">
        <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:10px">
          <div style="min-width:0;flex:1">
            <div class="history-title history-title-row">
              ${iconHtml}<span>${escapeHtml(r.choreName || 'Chore run')}</span>
              ${r.dryRun ? '<span class="pill pill-accent">Dry Run</span>' : ''}
              ${r.executionMode === 'routine' ? `<span class="pill pill-success">${renderUiIcon('bolt', 11)} 0-token</span>` : ''}
            </div>
            <div class="history-sub">${escapeHtml(r.summary)}</div>
            <div class="history-sub">
              ${relativeTime(r.startedAt)} · trigger: ${escapeHtml(r.trigger || 'manual')} · ${r.toolCallCount} tool call${r.toolCallCount === 1 ? '' : 's'} · ${r.executionMode === 'routine' ? '0 tokens ($0.00)' : `${r.totalTokens ?? 0} tokens ($${(r.estimatedCost || 0).toFixed(4)})`}
            </div>
          </div>
          <div class="chore-actions-right">
            <span class="pill ${r.status === 'ok' ? 'pill-success' : r.status === 'error' ? 'pill-danger' : 'pill-warn'}">${escapeHtml(r.status)}</span>
            <button type="button" class="btn btn-xs mgr-inspect-run" data-run-id="${escapeHtml(r.runId)}">Details</button>
          </div>
        </div>
        <div class="run-details-box hidden" id="run-details-${escapeHtml(r.runId)}"></div>
      </div>`;
      })
      .join('');

    auditEl.querySelectorAll<HTMLButtonElement>('.mgr-inspect-run').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const runId = btn.dataset.runId!;
        const box = document.getElementById(`run-details-${runId}`);
        if (!box) return;
        if (!box.classList.contains('hidden')) {
          box.classList.add('hidden');
          btn.textContent = 'Details';
          return;
        }
        btn.disabled = true;
        btn.textContent = 'Loading...';
        try {
          const entry = await sendBg<AuditEntry | null>({ type: 'get-audit-entry', runId });
          if (!entry) {
            box.textContent = 'Detailed trace not found.';
          } else {
            const inputTok = entry.tokens?.input ?? 0;
            const outputTok = entry.tokens?.output ?? 0;
            const totalTok = inputTok + outputTok;
            const costStr = `$${(entry.tokens?.estimatedCost ?? 0).toFixed(4)}`;
            const durMs =
              typeof entry.finishedAt === 'number'
                ? Math.max(0, entry.finishedAt - entry.startedAt)
                : null;
            const finalTextHtml =
              entry.finalText && entry.finalText.trim()
                ? `<div style="margin-top:6px"><div class="section-heading" style="margin:0 0 3px">Full Response</div><div class="run-final-text">${escapeHtml(entry.finalText.trim())}</div></div>`
                : '';
            const callsHtml = (entry.toolCalls || [])
              .map(
                (tc, idx) =>
                  `<div style="margin-top:6px">
                    <div class="field-hint"><strong>#${idx + 1} ${escapeHtml(tc.name)}</strong> (${tc.durationMs ?? 0}ms)${tc.error ? ' — error' : ''}</div>
                    <pre class="debug-pre">args: ${escapeHtml(formatDebugJsonPreview(tc.args ?? {}, 4000))}\nresult: ${escapeHtml(formatDebugJsonPreview(tc.result ?? tc.error ?? null, 8000))}</pre>
                  </div>`,
              )
              .join('');
            const dryActions = normalizeDryRunActions(
              (entry as AuditEntry & { dryRunActions?: unknown }).dryRunActions,
            );
            const dryActionsHtml =
              dryActions.length > 0
                ? `<div class="chore-last-run status-dryrun" style="margin-top:6px"><strong>Planned actions (${dryActions.length}):</strong>${renderDryRunActionsListHtml(dryActions)}</div>`
                : '';
            box.innerHTML = `
              <div class="run-details-header">
                <div class="field-hint">
                  Run <code>${escapeHtml(entry.runId)}</code> · ${escapeHtml(entry.provider)} / ${escapeHtml(entry.model)} · Steps: ${entry.steps ?? 0}${durMs !== null ? ` · ${(durMs / 1000).toFixed(1)}s` : ''} · Tokens: ${totalTok} (${inputTok} in / ${outputTok} out, ${costStr})
                </div>
                <button type="button" class="btn btn-xs mgr-copy-run-json">${renderUiIcon('copy', 12)} Copy Run JSON</button>
              </div>
              ${entry.error ? `<div class="chore-last-run status-error" style="margin-top:4px">${escapeHtml(entry.error)}</div>` : ''}
              ${finalTextHtml}
              ${dryActionsHtml}
              ${callsHtml || '<div class="field-hint" style="margin-top:4px">No tool calls recorded.</div>'}
            `;
            box.querySelector<HTMLButtonElement>('.mgr-copy-run-json')?.addEventListener('click', async () => {
              const ok = await copyTextToClipboard(JSON.stringify(entry, null, 2));
              showToast(ok ? 'Copied full run JSON to clipboard' : 'Could not copy to clipboard');
            });
          }
          box.classList.remove('hidden');
          btn.textContent = 'Hide';
        } finally {
          btn.disabled = false;
        }
      });
    });
  }
}

// ─── Chore Editor Modal ────────────────────────────────────────────

function updateScheduleFieldVisibility(): void {
  const kind = ($('ed-sched-kind') as HTMLSelectElement).value as ChoreScheduleKind;
  $('ed-interval-wrap').classList.toggle('hidden', kind !== 'interval');
  $('ed-time-wrap').classList.toggle('hidden', kind !== 'daily' && kind !== 'weekly');
  $('ed-days-wrap').classList.toggle('hidden', kind !== 'weekly');
}

function renderEditorChecklists(chore: Partial<Chore>): void {
  const selectedEvents = new Set(chore.eventTriggers ?? []);
  const evGrid = $('ed-events-grid');
  evGrid.innerHTML = SUPPORTED_EVENT_TRIGGERS.map(
    (ev) => `
    <label class="check-item" title="${escapeHtml(ev.hint)}">
      <input type="checkbox" class="ed-event-cb" value="${escapeHtml(ev.id)}" data-perm="${escapeHtml(ev.permission)}" ${selectedEvents.has(ev.id) ? 'checked' : ''} />
      <span><strong>${escapeHtml(ev.label)}</strong><div class="field-hint">${escapeHtml(ev.id)}</div></span>
    </label>`,
  ).join('');

  const selectedPerms = new Set(chore.permissions ?? []);
  const permGrid = $('ed-perms-grid');
  permGrid.innerHTML = COMMON_OPTIONAL_PERMS.map((p) => {
    const isGranted = grantedPermsSet.has(p.id);
    return `
      <label class="check-item" title="${escapeHtml(p.hint)}">
        <input type="checkbox" class="ed-perm-cb" value="${escapeHtml(p.id)}" ${selectedPerms.has(p.id) ? 'checked' : ''} />
        <span>
          <strong>${escapeHtml(p.label)}</strong>
          <div class="field-hint">${isGranted ? 'Granted' : 'Will request'}</div>
        </span>
      </label>`;
  }).join('');

  // Auto-check required permission when an event trigger is checked
  evGrid.querySelectorAll<HTMLInputElement>('.ed-event-cb').forEach((cb) => {
    cb.addEventListener('change', () => {
      if (cb.checked && cb.dataset.perm) {
        const permCb = permGrid.querySelector<HTMLInputElement>(
          `.ed-perm-cb[value="${cb.dataset.perm}"]`,
        );
        if (permCb) permCb.checked = true;
      }
    });
  });
}

function renderEditorIconPicker(selected: ChoreIconId): void {
  selectedEditorIcon = selected;
  const grid = $('ed-icon-picker');
  grid.innerHTML = CHORE_ICON_IDS.map((iconId) => {
    const def = CHORE_ICONS[iconId];
    const isSelected = iconId === selectedEditorIcon;
    return `
      <button
        type="button"
        class="icon-picker-btn ${isSelected ? 'selected' : ''}"
        data-icon-id="${iconId}"
        role="radio"
        aria-checked="${isSelected}"
        title="${escapeHtml(def.label)}"
      >
        ${renderChoreIconSvg(iconId, 18)}
      </button>`;
  }).join('');

  grid.querySelectorAll<HTMLButtonElement>('.icon-picker-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = normalizeChoreIcon(btn.dataset.iconId);
      selectedEditorIcon = next;
      const iconSum = document.getElementById('ed-icon-summary');
      if (iconSum) iconSum.textContent = getChoreIconDef(next).label;
      grid.querySelectorAll<HTMLButtonElement>('.icon-picker-btn').forEach((b) => {
        const active = b.dataset.iconId === next;
        b.classList.toggle('selected', active);
        b.setAttribute('aria-checked', String(active));
      });
    });
  });
}

function updateRollbackButtonVisibility(chore?: Chore): void {
  const rollbackBtn = $('btn-ed-rollback-routine') as HTMLButtonElement;
  const prevRoutine = (
    chore as (Chore & { previousRoutine?: { code?: string } }) | undefined
  )?.previousRoutine;
  const hasPrevious = Boolean(
    chore?.id &&
      prevRoutine &&
      typeof prevRoutine.code === 'string' &&
      prevRoutine.code.trim().length > 0,
  );
  rollbackBtn.classList.toggle('hidden', !hasPrevious);
}

function renderEditorFeedbackImages(): void {
  const strip = $('ed-feedback-attachments');
  if (editorFeedbackImages.length === 0) {
    strip.classList.add('hidden');
    strip.innerHTML = '';
    return;
  }
  strip.classList.remove('hidden');
  strip.innerHTML = editorFeedbackImages
    .map(
      (img) => `
      <div class="attachment-card">
        <img src="${escapeHtml(img.dataUrl)}" alt="${escapeHtml(img.name)}" class="attachment-thumb" />
        <div class="attachment-meta">
          <div class="attachment-name" title="${escapeHtml(img.name)}">${escapeHtml(img.name)}</div>
          <div class="attachment-size">${formatBytesCompact(img.sizeBytes)}</div>
        </div>
        <button type="button" class="attachment-remove" data-fb-img-id="${escapeHtml(img.id)}" aria-label="Remove image">
          ${renderUiIcon('close', 12)}
        </button>
      </div>`,
    )
    .join('');

  strip.querySelectorAll<HTMLButtonElement>('.attachment-remove').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.fbImgId;
      editorFeedbackImages = editorFeedbackImages.filter((item) => item.id !== id);
      renderEditorFeedbackImages();
    });
  });
}

async function addEditorFeedbackFiles(files: FileList | File[]): Promise<void> {
  for (const file of Array.from(files)) {
    if (editorFeedbackImages.length >= MAX_CHORE_IMAGES) {
      showToast(`Up to ${MAX_CHORE_IMAGES} images can be attached.`);
      break;
    }
    try {
      editorFeedbackImages.push(await prepareImageAttachment(file));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  }
  renderEditorFeedbackImages();
}

function updateEditorFeedbackVoiceStatus(opts: {
  visible: boolean;
  isError?: boolean;
  text?: string;
  showOpenTabAction?: boolean;
}): void {
  const bar = $('ed-feedback-voice-status');
  if (!opts.visible) {
    bar.classList.add('hidden');
    bar.classList.remove('voice-error');
    bar.innerHTML = '';
    return;
  }
  bar.classList.remove('hidden');
  bar.classList.toggle('voice-error', Boolean(opts.isError));
  bar.innerHTML = `
    <span class="voice-status-text">
      ${opts.isError ? '' : '<span class="pulse-dot"></span>'}
      <span>${escapeHtml(opts.text || '')}</span>
    </span>
    ${
      opts.showOpenTabAction
        ? `<button type="button" id="btn-ed-fb-mic-tab" class="btn btn-xs">Open in Tab to Allow Mic</button>`
        : ''
    }`;
  document.getElementById('btn-ed-fb-mic-tab')?.addEventListener('click', async () => {
    const hash = editingChoreId ? `#feedback:${editingChoreId}` : '';
    await chrome.tabs.create({ url: chrome.runtime.getURL(`dist/sidepanel.html${hash}`) });
  });
}

function populateEditorFields(chore?: Chore): void {
  renderEditorIconPicker(normalizeChoreIcon(chore?.icon));
  ($('ed-name') as HTMLInputElement).value = chore?.name || '';
  ($('ed-category') as HTMLSelectElement).value = chore?.category || 'custom';
  ($('ed-description') as HTMLInputElement).value = chore?.description || '';
  ($('ed-prompt') as HTMLTextAreaElement).value = chore?.prompt || '';

  const sched = chore?.schedule ?? { kind: 'interval', intervalMinutes: 30, waitForIdle: true };
  ($('ed-sched-kind') as HTMLSelectElement).value = sched.kind;
  ($('ed-interval-min') as HTMLInputElement).value = String(sched.intervalMinutes ?? 30);
  ($('ed-time-of-day') as HTMLInputElement).value = sched.timeOfDay || '18:00';
  ($('ed-wait-idle') as HTMLInputElement).checked = Boolean(sched.waitForIdle);
  ($('ed-run-startup') as HTMLInputElement).checked = Boolean(sched.runOnStartup);
  ($('ed-shortcut') as HTMLSelectElement).value = chore?.shortcutSlot || '';

  const activeDays = new Set(sched.daysOfWeek ?? [1, 2, 3, 4, 5]);
  $('ed-weekdays')
    .querySelectorAll<HTMLButtonElement>('.weekday-pill')
    .forEach((btn) => {
      const day = Number(btn.dataset.day);
      btn.classList.toggle('active', activeDays.has(day));
    });

  renderEditorChecklists(chore ?? { permissions: ['tabs'], eventTriggers: [] });
  ($('ed-host-all-urls') as HTMLInputElement).checked = Boolean(
    chore?.hostPermissions?.includes('<all_urls>'),
  );

  ($('ed-routine-enabled') as HTMLInputElement).checked = Boolean(chore?.routine?.enabled);
  ($('ed-routine-fallback') as HTMLInputElement).checked = chore?.routine?.fallbackToAgent !== false;
  ($('ed-routine-boot') as HTMLInputElement).checked = Boolean(chore?.routine?.runOnBoot);
  ($('ed-routine-code') as HTMLTextAreaElement).value = chore?.routine?.code || '';
  updateRollbackButtonVisibility(chore);
  updateScheduleFieldVisibility();
  updateEditorSectionSummaries(chore);
}

function updateEditorSectionSummaries(chore?: Chore): void {
  const iconSum = document.getElementById('ed-icon-summary');
  if (iconSum) iconSum.textContent = getChoreIconDef(selectedEditorIcon).label;

  const schedSum = document.getElementById('ed-sched-summary');
  if (schedSum) {
    const sched = chore?.schedule ?? { kind: 'interval' as const, intervalMinutes: 30, waitForIdle: true };
    schedSum.textContent = formatScheduleSummary(sched, chore?.eventTriggers);
  }

  const permsSum = document.getElementById('ed-perms-summary');
  if (permsSum) {
    const count = (chore?.permissions?.length ?? 0) + (chore?.hostPermissions?.length ?? 0);
    const cached = chore?.id ? permStatusById.get(chore.id) : undefined;
    const missing = cached ? cached.missingPermissions.length + cached.missingOrigins.length : 0;
    permsSum.textContent =
      missing > 0
        ? `${missing} missing`
        : count > 0
          ? `${count} selected`
          : 'None';
  }

  const routineSum = document.getElementById('ed-routine-summary');
  if (routineSum) {
    routineSum.textContent = chore?.routine?.enabled
      ? chore.routine.fallbackToAgent !== false
        ? 'Enabled (hybrid)'
        : 'Enabled (0-token)'
      : 'Off';
  }
}

function renderEditorAdviceLog(chore?: Chore): void {
  const wrap = $('ed-advice-wrap');
  const listEl = $('ed-advice-list');
  const countEl = $('ed-advice-count');
  const bakeBtn = $('btn-ed-bake-advice');
  const entries = chore?.adviceLog ?? [];
  if (!chore?.id || entries.length === 0) {
    wrap.classList.add('hidden');
    listEl.innerHTML = '';
    countEl.textContent = '0';
    bakeBtn.classList.add('hidden');
    return;
  }
  wrap.classList.remove('hidden');
  countEl.textContent = String(entries.length);
  const hasUnbaked = entries.some((a) => !a.appliedToRoutine);
  bakeBtn.classList.toggle('hidden', !hasUnbaked);

  listEl.innerHTML = entries
    .map(
      (a) => `
      <div class="advice-item-row">
        <div style="min-width:0;flex:1">
          <span>${escapeHtml(a.text)}</span>
          <span class="pill" style="margin-left:6px;font-size:10px">${escapeHtml(a.source)}${a.appliedToRoutine ? ' · baked' : ''}</span>
        </div>
        <button type="button" class="memory-chip-remove ed-remove-advice" data-advice-id="${escapeHtml(a.id)}" aria-label="Remove advice">&times;</button>
      </div>`,
    )
    .join('');

  listEl.querySelectorAll<HTMLButtonElement>('.ed-remove-advice').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!editingChoreId) return;
      const res = await sendBg<{ ok: boolean; chore?: Chore }>({
        type: 'remove-chore-advice',
        choreId: editingChoreId,
        adviceId: btn.dataset.adviceId,
      });
      if (res?.chore) {
        renderEditorAdviceLog(res.chore);
        await loadChores();
      }
    });
  });
}

async function loadEditorMemory(choreId: string): Promise<void> {
  const panel = $('ed-memory-panel');
  const content = $('ed-memory-content');
  panel.classList.remove('hidden');
  content.innerHTML = `<div class="field-hint">Loading learned memory...</div>`;
  try {
    const res = await sendBg<{ ok: boolean; value?: unknown }>({
      type: 'get-chore-memory',
      choreId,
    });
    const mem = res?.value && typeof res.value === 'object' && !Array.isArray(res.value)
      ? (res.value as Record<string, unknown>)
      : null;
    currentEditorMemory = mem;
    renderEditorMemory(choreId);
  } catch {
    content.innerHTML = `<div class="field-hint">Could not load chore memory.</div>`;
  }
}

function renderEditorMemory(choreId: string): void {
  const content = $('ed-memory-content');
  const mem = currentEditorMemory;
  if (!mem || Object.keys(mem).length === 0) {
    content.innerHTML = `<div class="field-hint">No learned memory stored yet for this chore.</div>`;
    return;
  }

  const sections: string[] = [];
  if (Array.isArray(mem.excludedDomains) && mem.excludedDomains.length > 0) {
    sections.push(
      `<div class="memory-chip-group"><div class="field-hint"><strong>Excluded domains</strong> (click &times; to re-allow):</div><div class="chip-row" style="margin-top:4px">${(
        mem.excludedDomains as unknown[]
      )
        .map(
          (d) =>
            `<span class="memory-chip">${escapeHtml(String(d))}<button type="button" class="memory-chip-remove ed-mem-rm-domain" data-val="${escapeHtml(String(d))}">&times;</button></span>`,
        )
        .join('')}</div></div>`,
    );
  }
  if (mem.domainPreferences && typeof mem.domainPreferences === 'object') {
    const entries = Object.entries(mem.domainPreferences as Record<string, unknown>);
    if (entries.length > 0) {
      sections.push(
        `<div class="memory-chip-group"><div class="field-hint"><strong>Learned group preferences</strong> (${entries.length}):</div><div class="chip-row" style="margin-top:4px">${entries
          .slice(0, 20)
          .map(
            ([dom, grp]) =>
              `<span class="memory-chip">${escapeHtml(dom)} &rarr; ${escapeHtml(String(grp))}<button type="button" class="memory-chip-remove ed-mem-rm-pref" data-val="${escapeHtml(dom)}">&times;</button></span>`,
          )
          .join('')}</div></div>`,
      );
    }
  }
  if (mem.evaluatedLooseTabs && typeof mem.evaluatedLooseTabs === 'object') {
    const count = Object.keys(mem.evaluatedLooseTabs as Record<string, unknown>).length;
    if (count > 0) {
      sections.push(
        `<div class="memory-chip-group"><span class="field-hint">Reviewed standalone tabs cached: <strong>${count}</strong></span> <button type="button" id="btn-ed-mem-clear-loose" class="btn btn-xs">Clear Cache</button></div>`,
      );
    }
  }
  sections.push(
    `<details style="margin-top:8px"><summary class="field-hint" style="cursor:pointer">Raw memory JSON</summary><pre class="debug-pre">${escapeHtml(formatDebugJsonPreview(mem, 4000))}</pre></details>`,
  );
  content.innerHTML = sections.join('');

  const persistMem = async () => {
    await sendBg({ type: 'update-chore-memory', choreId, value: currentEditorMemory });
    renderEditorMemory(choreId);
    showToast('Updated chore memory');
  };

  content.querySelectorAll<HTMLButtonElement>('.ed-mem-rm-domain').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!currentEditorMemory || !Array.isArray(currentEditorMemory.excludedDomains)) return;
      currentEditorMemory.excludedDomains = currentEditorMemory.excludedDomains.filter(
        (d) => String(d) !== btn.dataset.val,
      );
      await persistMem();
    });
  });
  content.querySelectorAll<HTMLButtonElement>('.ed-mem-rm-pref').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!currentEditorMemory || typeof currentEditorMemory.domainPreferences !== 'object' || !currentEditorMemory.domainPreferences) return;
      delete (currentEditorMemory.domainPreferences as Record<string, unknown>)[btn.dataset.val!];
      await persistMem();
    });
  });
  document.getElementById('btn-ed-mem-clear-loose')?.addEventListener('click', async () => {
    if (!currentEditorMemory) return;
    currentEditorMemory.evaluatedLooseTabs = {};
    await persistMem();
  });
}

function renderDiscoveryReport(report: BrowserDiscoveryReport): void {
  const insightsEl = $('discover-insights-row');
  insightsEl.innerHTML = report.insights
    .map(
      (ins) => `
      <div class="insight-card tone-${ins.tone}">
        <div class="insight-value">${escapeHtml(ins.value)}</div>
        <div class="insight-label">${escapeHtml(ins.label)}</div>
        ${ins.detail ? `<div class="insight-detail">${escapeHtml(ins.detail)}</div>` : ''}
      </div>`,
    )
    .join('');

  const advPanel = $('discover-advice-panel');
  const advList = $('discover-advice-list');
  if (report.adviceSuggestions.length === 0) {
    advPanel.classList.add('hidden');
    advList.innerHTML = '';
  } else {
    advPanel.classList.remove('hidden');
    advList.innerHTML = report.adviceSuggestions
      .map(
        (a) => `
        <div class="history-item">
          <div style="min-width:0;flex:1">
            <div class="history-title">${escapeHtml(a.choreName)}: ${escapeHtml(a.text)}</div>
            <div class="history-sub">${escapeHtml(a.reason)}${a.evidence ? ` · ${escapeHtml(a.evidence)}` : ''} · source: ${escapeHtml(a.source)}</div>
          </div>
          <button type="button" class="btn btn-primary btn-xs disc-add-advice" data-chore-id="${escapeHtml(a.choreId)}" data-text="${escapeHtml(a.text)}">Add Rule</button>
        </div>`,
      )
      .join('');
    advList.querySelectorAll<HTMLButtonElement>('.disc-add-advice').forEach((btn) => {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        await sendBg({
          type: 'add-chore-advice',
          choreId: btn.dataset.choreId,
          text: btn.dataset.text,
          source: 'observed',
        });
        btn.textContent = 'Added';
        showToast('Added rule to chore Follow-on Advice!');
        await loadChores();
      });
    });
  }

  const choresEl = $('discover-chores-list');
  if (report.choreSuggestions.length === 0) {
    choresEl.innerHTML = `<div class="empty-state" style="grid-column:1/-1">Your browser looks super tidy right now! Try <strong>Deep AI Suggestions</strong> for personalized creative workflows.</div>`;
    return;
  }
  choresEl.innerHTML = report.choreSuggestions
    .map(
      (s) => `
      <article class="chore-card">
        <div class="chore-card-top">
          <div class="chore-identity">
            ${renderChoreIconTile(s.icon, 18)}
            <div class="chore-title-wrap">
              <h3 class="chore-name">${escapeHtml(s.title)}</h3>
              <p class="chore-desc">${escapeHtml(s.reason)}</p>
            </div>
          </div>
        </div>
        <div class="chore-meta">
          <span class="pill ${s.source === 'ai' ? 'pill-accent' : 'pill-success'}">${s.source === 'ai' ? 'AI Suggested' : '0-token Pattern'}</span>
          <span class="pill">${escapeHtml(s.evidence)}</span>
        </div>
        <div class="chore-actions">
          <div class="chore-actions-left">
            <button type="button" class="btn btn-primary btn-xs disc-install" data-sug-id="${escapeHtml(s.id)}">Add &amp; Enable</button>
            <button type="button" class="btn btn-xs disc-customize" data-sug-id="${escapeHtml(s.id)}">Customize</button>
          </div>
        </div>
      </article>`,
    )
    .join('');

  choresEl.querySelectorAll<HTMLButtonElement>('.disc-install').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const sug = latestDiscoveryReport?.choreSuggestions.find((x) => x.id === btn.dataset.sugId);
      if (!sug) return;
      const tpl = sug.templateId ? CHORE_GALLERY.find((t) => t.templateId === sug.templateId) : undefined;
      const existingMatch = sug.templateId
        ? chores.find((c) => c.templateId === sug.templateId)
        : undefined;
      if (existingMatch) {
        const permSt = await getChorePermissionStatus(existingMatch);
        if (!permSt.ready) {
          const req = await requestChorePermissions(existingMatch, {
            precomputedStatus: permSt,
            pendingAction: { kind: 'enable-chore', choreId: existingMatch.id },
          });
          if (!req.granted) return;
        }
        await sendBg({ type: 'toggle-chore', choreId: existingMatch.id, enabled: true });
        showToast(`Enabled "${existingMatch.name}"!`);
      } else {
        const candidate = tpl ? createChoreFromTemplate(tpl, true) : { ...sug.draft, enabled: true };
        const req = await requestChorePermissions(
          {
            permissions: candidate.permissions ?? [],
            hostPermissions: candidate.hostPermissions ?? [],
          },
          {
            pendingAction: { kind: 'save-and-enable-chore', chore: candidate },
          },
        );
        await sendBg({ type: 'save-chore', chore: { ...candidate, enabled: req.granted } });
        showToast(req.granted ? `Added & enabled "${candidate.name}"!` : `Added "${candidate.name}" (paused).`);
      }
      await loadChores();
      switchTab('my-chores');
    });
  });

  choresEl.querySelectorAll<HTMLButtonElement>('.disc-customize').forEach((btn) => {
    btn.addEventListener('click', () => {
      const sug = latestDiscoveryReport?.choreSuggestions.find((x) => x.id === btn.dataset.sugId);
      if (!sug) return;
      const tpl = sug.templateId ? CHORE_GALLERY.find((t) => t.templateId === sug.templateId) : undefined;
      const base = tpl ? createChoreFromTemplate(tpl, false) : { ...sug.draft, enabled: false };
      openEditor({ ...(base as Chore), id: '' });
      editingChoreId = null;
      $('editor-title').textContent = `New Chore: ${sug.title}`;
    });
  });
}

async function runBrowserDiscovery(useAi: boolean): Promise<void> {
  const btn = (useAi ? $('btn-discover-ai') : $('btn-discover-local')) as HTMLButtonElement;
  btn.disabled = true;
  const origHtml = btn.innerHTML;
  btn.textContent = useAi ? 'Analyzing with AI...' : 'Analyzing...';
  try {
    const res = await sendBg<{
      ok: boolean;
      report?: BrowserDiscoveryReport;
      aiError?: string;
      error?: string;
    }>({ type: 'analyze-browser-discovery', useAi });
    if (!res?.ok || !res.report) {
      throw new Error(res?.error || 'Could not analyze browser patterns');
    }
    latestDiscoveryReport = res.report;
    renderDiscoveryReport(res.report);
    if (useAi && !res.aiError) {
      await updateOnboardingState({ aiDiscoverCompletedAt: Date.now() });
    }
    if (res.aiError) {
      showToast(`AI skipped: ${res.aiError}`);
    } else if (useAi) {
      showToast('Updated personalized workflow suggestions!');
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err));
  } finally {
    btn.disabled = false;
    btn.innerHTML = origHtml;
  }
}

function openEditor(chore?: Chore, options?: { focusFeedback?: boolean }): void {
  const dialog = $('chore-editor-dialog') as HTMLDialogElement;
  editingChoreId = chore?.id ? chore.id : null;
  editingTemplateId = chore?.templateId;
  pendingEditorFeedbackMeta = null;
  editorFeedbackImages = [];
  editorFeedbackVoice?.stop();
  renderEditorFeedbackImages();
  updateEditorFeedbackVoiceStatus({ visible: false });
  ($('ed-feedback-input') as HTMLTextAreaElement).value = '';
  const fbSummary = $('ed-feedback-summary');
  fbSummary.classList.add('hidden');
  fbSummary.textContent = '';
  $('ed-feedback-panel').classList.toggle('hidden', !editingChoreId);

  if (editingChoreId && chore) {
    renderEditorAdviceLog(chore);
    void loadEditorMemory(editingChoreId);
  } else {
    renderEditorAdviceLog(undefined);
    $('ed-memory-panel').classList.add('hidden');
  }

  $('editor-title').textContent = chore ? `Edit "${chore.name}"` : 'New Custom Chore';
  populateEditorFields(chore);

  const resetTplBtn = $('btn-ed-reset-template');
  const hasGalleryTemplate = Boolean(
    chore?.id &&
      chore?.templateId &&
      CHORE_GALLERY.some((t) => t.templateId === chore.templateId),
  );
  resetTplBtn.classList.toggle('hidden', !hasGalleryTemplate);

  const dryOut = $('ed-dryrun-output');
  dryOut.classList.add('hidden');
  dryOut.innerHTML = '';

  const permsSection = document.getElementById('ed-section-perms') as HTMLDetailsElement | null;
  if (permsSection) {
    const permSt = chore?.id ? permStatusById.get(chore.id) : undefined;
    permsSection.open = Boolean(permSt && !permSt.ready);
  }

  dialog.showModal();
  if (options?.focusFeedback && editingChoreId) {
    ($('ed-feedback-input') as HTMLTextAreaElement).focus();
  }
}

function collectEditorChore(): Partial<Chore> & { name: string } {
  const existing = editingChoreId ? chores.find((c) => c.id === editingChoreId) : undefined;
  const schedKind = ($('ed-sched-kind') as HTMLSelectElement).value as ChoreScheduleKind;
  const daysOfWeek: number[] = [];
  $('ed-weekdays')
    .querySelectorAll<HTMLButtonElement>('.weekday-pill.active')
    .forEach((btn) => daysOfWeek.push(Number(btn.dataset.day)));

  const permissions: string[] = [];
  $('ed-perms-grid')
    .querySelectorAll<HTMLInputElement>('.ed-perm-cb:checked')
    .forEach((cb) => permissions.push(cb.value));

  const eventTriggers: string[] = [];
  $('ed-events-grid')
    .querySelectorAll<HTMLInputElement>('.ed-event-cb:checked')
    .forEach((cb) => eventTriggers.push(cb.value));

  const hostPermissions = ($('ed-host-all-urls') as HTMLInputElement).checked
    ? ['<all_urls>']
    : [];

  const shortcutRaw = ($('ed-shortcut') as HTMLSelectElement).value;
  const shortcutSlot = (shortcutRaw || null) as ChoreShortcutSlot | null;

  const routineCode = ($('ed-routine-code') as HTMLTextAreaElement).value.trim();
  const routineEnabled = ($('ed-routine-enabled') as HTMLInputElement).checked && routineCode.length > 0;
  const routineFallback = ($('ed-routine-fallback') as HTMLInputElement).checked;
  const routineRunOnBoot = ($('ed-routine-boot') as HTMLInputElement).checked;

  return {
    ...(existing
      ? { id: existing.id, enabled: existing.enabled, templateId: existing.templateId, settings: existing.settings }
      : { enabled: false, ...(editingTemplateId ? { templateId: editingTemplateId } : {}) }),
    name: ($('ed-name') as HTMLInputElement).value.trim() || 'Untitled Chore',
    icon: selectedEditorIcon,
    category: ($('ed-category') as HTMLSelectElement).value as ChoreCategory,
    description: ($('ed-description') as HTMLInputElement).value.trim(),
    prompt: ($('ed-prompt') as HTMLTextAreaElement).value.trim(),
    permissions,
    hostPermissions,
    eventTriggers,
    shortcutSlot,
    schedule: {
      kind: schedKind,
      intervalMinutes: Number(($('ed-interval-min') as HTMLInputElement).value) || 30,
      timeOfDay: ($('ed-time-of-day') as HTMLInputElement).value || '18:00',
      daysOfWeek: daysOfWeek.length > 0 ? daysOfWeek : [5],
      waitForIdle: ($('ed-wait-idle') as HTMLInputElement).checked,
      runOnStartup: ($('ed-run-startup') as HTMLInputElement).checked,
    },
    routine: routineCode
      ? {
          enabled: routineEnabled,
          code: routineCode,
          fallbackToAgent: routineFallback,
          runOnBoot: routineRunOnBoot,
          source:
            pendingEditorFeedbackMeta?.routineSource ??
            (existing && routineCode !== (existing.routine?.code ?? '').trim()
              ? 'user'
              : existing?.routine?.source ?? 'user'),
          updatedAt: Date.now(),
        }
      : undefined,
    ...(pendingEditorFeedbackMeta?.previousRoutine
      ? { previousRoutine: pendingEditorFeedbackMeta.previousRoutine }
      : {}),
  };
}

function switchTab(tab: WorkspaceTab): void {
  activeTab = tab;
  document.querySelectorAll<HTMLButtonElement>('.nav-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tab);
  });
  $('tab-my-chores').classList.toggle('hidden', tab !== 'my-chores');
  $('tab-create').classList.toggle('hidden', tab !== 'create');
  $('tab-gallery').classList.toggle('hidden', tab !== 'gallery');
  $('tab-discover').classList.toggle('hidden', tab !== 'discover');
  $('tab-history').classList.toggle('hidden', tab !== 'history');

  if (tab === 'history') {
    void loadHistoryTab();
  } else if (tab === 'discover' && !latestDiscoveryReport) {
    void runBrowserDiscovery(false);
  }
}

async function consumeNavigationHint(): Promise<void> {
  const hash = window.location.hash.replace(/^#/, '');
  const stored = await chrome.storage.local.get('__chores_workspace_nav');
  const nav = hash || (typeof stored.__chores_workspace_nav === 'string' ? stored.__chores_workspace_nav : '');
  if (stored.__chores_workspace_nav) {
    await chrome.storage.local.remove('__chores_workspace_nav');
  }
  if (!nav) return;

  if (nav === 'gallery') {
    switchTab('gallery');
  } else if (nav === 'discover') {
    switchTab('discover');
  } else if (nav === 'discover-ai') {
    switchTab('discover');
    if (hasConfiguredApiKey) {
      void runBrowserDiscovery(true);
    } else {
      showToast('Add an API key in Settings for AI Discover — running 0-token scan instead.');
      void runBrowserDiscovery(false);
    }
  } else if (nav === 'mic-setup') {
    $('mgr-mic-setup-banner').classList.remove('hidden');
  } else if (nav === 'history') {
    switchTab('history');
  } else if (nav === 'create') {
    switchTab('create');
  } else if (nav.startsWith('edit:')) {
    const id = nav.slice(5);
    const target = chores.find((c) => c.id === id);
    if (target) openEditor(target);
  } else if (nav.startsWith('feedback:')) {
    const id = nav.slice(9);
    const target = chores.find((c) => c.id === id);
    if (target) openEditor(target, { focusFeedback: true });
  }
}

async function init(): Promise<void> {
  // Navigation tabs
  document.querySelectorAll<HTMLButtonElement>('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      switchTab((btn.dataset.tab as WorkspaceTab) || 'my-chores');
    });
  });

  // Header buttons
  $('mgr-btn-new').addEventListener('click', () => openEditor());
  $('mgr-btn-options').addEventListener('click', () => chrome.runtime.openOptionsPage());
  $('mgr-key-badge').addEventListener('click', () => chrome.runtime.openOptionsPage());
  $('mgr-btn-artifacts').addEventListener('click', () => {
    void chrome.tabs.create({ url: chrome.runtime.getURL('dist/artifacts.html') });
  });

  // Undo & Running banners
  $('mgr-btn-undo-toast').addEventListener('click', async () => {
    const top = activeUndoStack[0];
    const res = await sendBg<{ ok: boolean }>({
      type: 'action-toast-undo',
      ...(top?.id ? { toastId: top.id } : {}),
    });
    showToast(res?.ok ? 'Reverted last chore actions' : 'Nothing to undo');
    await Promise.all([refreshUndoBanner(), loadHistoryTab()]);
  });
  $('mgr-btn-dismiss-toast').addEventListener('click', async () => {
    const top = activeUndoStack[0];
    await sendBg({
      type: 'action-toast-dismiss',
      ...(top?.id ? { toastId: top.id } : {}),
    });
    await refreshUndoBanner();
  });

  // One-click Microphone setup banner
  $('mgr-btn-allow-mic').addEventListener('click', async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((t) => t.stop());
      $('mgr-mic-setup-text').textContent = 'Microphone enabled! Voice dictation now works in Popup & Workspace.';
      $('mgr-btn-allow-mic').classList.add('hidden');
      showToast('Microphone access granted!');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Microphone permission denied');
    }
  });
  $('mgr-btn-dismiss-mic').addEventListener('click', () => {
    $('mgr-mic-setup-banner').classList.add('hidden');
  });

  // Discover tab buttons
  $('btn-discover-local').addEventListener('click', () => void runBrowserDiscovery(false));
  $('btn-discover-ai').addEventListener('click', () => void runBrowserDiscovery(true));
  $('mgr-btn-stop').addEventListener('click', async () => {
    await sendBg({ type: 'stop-run' });
    showToast('Stopping active run...');
  });

  // Paused Schedule Reminder Banner actions
  $('mgr-btn-paused-enable').addEventListener('click', async () => {
    const top = pausedNotices[0];
    if (!top) return;
    const chore = chores.find((c) => c.id === top.choreId);
    if (!chore) return;
    const cached = permStatusById.get(chore.id);
    if (!cached || !cached.ready) {
      const req = await requestChorePermissions(chore, {
        precomputedStatus: cached,
        pendingAction: { kind: 'enable-chore', choreId: chore.id },
      });
      if (!req.granted) {
        showToast('Permissions were not granted — chore stays paused.');
        return;
      }
    }
    await sendBg({ type: 'toggle-chore', choreId: chore.id, enabled: true });
    showToast(`Turned "${chore.name}" back on!`);
    await loadChores();
  });
  $('mgr-btn-paused-snooze').addEventListener('click', async () => {
    const top = pausedNotices[0];
    if (!top) return;
    await sendBg({
      type: 'snooze-chore',
      choreId: top.choreId,
      resumeAt: Date.now() + 2 * 60 * 60_000,
    });
    showToast(`"${top.choreName}" will auto-resume in 2 hours.`);
    await loadChores();
  });
  $('mgr-btn-paused-dismiss').addEventListener('click', async () => {
    const top = pausedNotices[0];
    if (!top) return;
    await sendBg({ type: 'dismiss-pause-reminder', choreId: top.choreId });
    await loadChores();
  });

  // Search & Export/Import
  $('mgr-search').addEventListener('input', (ev) => {
    searchQuery = (ev.target as HTMLInputElement).value;
    renderMyChores();
  });
  $('mgr-btn-export').addEventListener('click', () => {
    const json = exportChoresJson(chores);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `chores-export-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast(`Exported ${chores.length} chores`);
  });
  $('mgr-btn-import').addEventListener('click', () => {
    ($('mgr-import-file') as HTMLInputElement).click();
  });
  $('mgr-import-file').addEventListener('change', async (ev) => {
    const input = ev.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const res = await sendBg<{ ok: boolean; importedCount?: number; error?: string }>({
        type: 'import-chores',
        json: text,
      });
      if (!res?.ok) throw new Error(res?.error || 'Import failed');
      showToast(`Imported ${res.importedCount ?? 0} chore(s) (paused for review)`);
      await loadChores();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      input.value = '';
    }
  });

  // Quick Create (AI: Text, Voice & Images)
  $('ai-idea-chips')
    .querySelectorAll<HTMLButtonElement>('.chip')
    .forEach((chip) => {
      chip.addEventListener('click', () => {
        ($('ai-chore-desc') as HTMLTextAreaElement).value = chip.dataset.idea || '';
      });
    });

  const micBtn = $('btn-ai-mic') as HTMLButtonElement;
  if (!isVoiceDictationSupported()) {
    micBtn.disabled = true;
    micBtn.title = 'Voice dictation is not available in this browser';
  } else {
    voiceController = new VoiceDictationController({
      onStateChange: (listening) => {
        micBtn.classList.toggle('btn-recording', listening);
        micBtn.innerHTML = listening
          ? `${renderUiIcon('mic-stop', 13)} Stop`
          : `${renderUiIcon('mic', 13)} Speak`;
        if (listening) {
          updateVoiceStatusBar({
            visible: true,
            text: 'Listening... speak your chore naturally',
          });
        } else if (!$('ai-voice-status').classList.contains('voice-error')) {
          updateVoiceStatusBar({ visible: false });
        }
      },
      onTranscript: (finalChunk, interimText) => {
        const textarea = $('ai-chore-desc') as HTMLTextAreaElement;
        if (finalChunk.trim()) {
          const existing = textarea.value;
          const spacer = existing.length > 0 && !/\s$/.test(existing) ? ' ' : '';
          textarea.value = `${existing}${spacer}${finalChunk.trim()}`;
        }
        updateVoiceStatusBar({
          visible: true,
          text: interimText.trim()
            ? `Listening: "${interimText.trim()}"`
            : 'Listening... speak your chore naturally',
        });
      },
      onError: (msg, code) => {
        updateVoiceStatusBar({
          visible: true,
          isError: true,
          text: msg,
          showOpenTabAction: code === 'not-allowed' || code === 'service-not-allowed',
        });
      },
    });
    micBtn.addEventListener('click', () => {
      updateVoiceStatusBar({ visible: false });
      voiceController?.toggle();
    });
  }

  $('btn-ai-image').addEventListener('click', () => {
    ($('ai-image-file') as HTMLInputElement).click();
  });
  $('ai-image-file').addEventListener('change', async (ev) => {
    const input = ev.target as HTMLInputElement;
    if (input.files && input.files.length > 0) {
      await addDraftImageFiles(input.files);
    }
    input.value = '';
  });

  const composerBox = $('ai-composer-box');
  $('ai-chore-desc').addEventListener('paste', async (ev) => {
    const files = extractImageFilesFromClipboard((ev as ClipboardEvent).clipboardData);
    if (files.length > 0) {
      ev.preventDefault();
      await addDraftImageFiles(files);
    }
  });
  composerBox.addEventListener('dragover', (ev) => {
    ev.preventDefault();
    composerBox.classList.add('drag-over');
  });
  composerBox.addEventListener('dragleave', () => {
    composerBox.classList.remove('drag-over');
  });
  composerBox.addEventListener('drop', async (ev) => {
    ev.preventDefault();
    composerBox.classList.remove('drag-over');
    const files = (ev as DragEvent).dataTransfer?.files;
    if (files && files.length > 0) {
      await addDraftImageFiles(files);
    }
  });

  $('btn-ai-draft').addEventListener('click', async () => {
    voiceController?.stop();
    const desc = ($('ai-chore-desc') as HTMLTextAreaElement).value.trim();
    if (!desc && draftImages.length === 0) {
      showToast('Describe the chore, speak into your mic, or attach an image first.');
      return;
    }
    const btn = $('btn-ai-draft') as HTMLButtonElement;
    btn.disabled = true;
    btn.textContent = 'Drafting with AI...';
    try {
      const res = await sendBg<{
        ok: boolean;
        draft?: ChoreDraft;
        permissionReasons?: Record<string, string[]>;
        error?: string;
      }>({
        type: 'draft-chore',
        description: desc,
        attachments: draftImages.map((img) => ({
          name: img.name,
          mimeType: img.mimeType,
          dataUrl: img.dataUrl,
        })),
      });
      if (!res?.ok || !res.draft) {
        throw new Error(res?.error || 'Failed to draft chore');
      }
      latestDraft = {
        draft: res.draft,
        permissionReasons: res.permissionReasons ?? {},
      };
      draftImages = [];
      renderDraftImages();
      updateVoiceStatusBar({ visible: false });
      renderAiDraft();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      btn.disabled = false;
      btn.innerHTML = `${renderUiIcon('sparkles', 14)} Draft Chore with AI`;
    }
  });

  // Gallery filters
  $('gallery-category-chips')
    .querySelectorAll<HTMLButtonElement>('.chip')
    .forEach((chip) => {
      chip.addEventListener('click', () => {
        galleryCategory = (chip.dataset.cat as 'all' | ChoreCategory) || 'all';
        $('gallery-category-chips')
          .querySelectorAll('.chip')
          .forEach((c) => c.classList.toggle('selected', c === chip));
        renderGallery();
      });
    });

  // History & Debug Logs actions
  $('mgr-btn-undo-last').addEventListener('click', async () => {
    const res = await sendBg<{ ok: boolean; message?: string }>({ type: 'undo-chore-last-run' });
    showToast(res?.message || 'Reverted');
    await loadHistoryTab();
  });
  $('mgr-btn-clear-audit').addEventListener('click', async () => {
    await sendBg({ type: 'clear-audit' });
    showToast('Audit log cleared');
    await loadHistoryTab();
  });
  $('mgr-btn-copy-debug').addEventListener('click', async () => {
    const btn = $('mgr-btn-copy-debug') as HTMLButtonElement;
    btn.disabled = true;
    try {
      const res = await sendBg<{ ok: boolean; bundle?: ChoresDebugBundle; error?: string }>({
        type: 'get-debug-bundle',
        maxRuns: 15,
      });
      if (!res?.ok || !res.bundle) {
        throw new Error(res?.error || 'Could not assemble debug bundle');
      }
      const md = formatDebugBundleMarkdown(res.bundle);
      const copied = await copyTextToClipboard(md);
      showToast(
        copied
          ? `Copied debug report (${res.bundle.runs.length} runs, keys redacted)`
          : 'Could not copy to clipboard',
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      btn.disabled = false;
    }
  });
  $('mgr-btn-download-debug').addEventListener('click', async () => {
    const btn = $('mgr-btn-download-debug') as HTMLButtonElement;
    btn.disabled = true;
    try {
      const res = await sendBg<{ ok: boolean; bundle?: ChoresDebugBundle; error?: string }>({
        type: 'get-debug-bundle',
        maxRuns: 30,
      });
      if (!res?.ok || !res.bundle) {
        throw new Error(res?.error || 'Could not assemble debug bundle');
      }
      const blob = new Blob([JSON.stringify(res.bundle, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `chores-debug-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      showToast(`Downloaded full debug JSON (${res.bundle.runs.length} runs)`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      btn.disabled = false;
    }
  });
  $('mgr-btn-refresh-live-logs').addEventListener('click', () => {
    void loadLiveLogs();
  });
  $('mgr-btn-clear-live-logs').addEventListener('click', async () => {
    await sendBg({ type: 'clear-live-logs' });
    showToast('Live execution stream cleared');
    await loadLiveLogs();
  });

  $('btn-ed-reset-template').addEventListener('click', async () => {
    if (!editingChoreId) return;
    const btn = $('btn-ed-reset-template') as HTMLButtonElement;
    btn.disabled = true;
    try {
      const res = await sendBg<{ ok: boolean; chore?: Chore; error?: string }>({
        type: 'reset-chore-template',
        choreId: editingChoreId,
      });
      if (!res?.ok || !res.chore) {
        throw new Error(res?.error || 'Could not reset to template');
      }
      ($('ed-description') as HTMLInputElement).value = res.chore.description || '';
      ($('ed-prompt') as HTMLTextAreaElement).value = res.chore.prompt || '';
      ($('ed-routine-code') as HTMLTextAreaElement).value = res.chore.routine?.code || '';
      ($('ed-routine-enabled') as HTMLInputElement).checked = Boolean(res.chore.routine?.enabled);
      ($('ed-routine-fallback') as HTMLInputElement).checked =
        res.chore.routine?.fallbackToAgent !== false;
      ($('ed-routine-boot') as HTMLInputElement).checked = Boolean(res.chore.routine?.runOnBoot);
      updateRollbackButtonVisibility(res.chore);
      showToast('Synced to latest built-in gallery template.');
      await loadChores();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      btn.disabled = false;
    }
  });

  // Editor modal events
  const dialog = $('chore-editor-dialog') as HTMLDialogElement;
  $('btn-close-editor').addEventListener('click', () => {
    editorFeedbackVoice?.stop();
    dialog.close();
  });
  $('btn-ed-cancel').addEventListener('click', () => {
    editorFeedbackVoice?.stop();
    dialog.close();
  });

  // Editor Feedback (Voice / Image / AI Refine)
  const edFbMicBtn = $('btn-ed-feedback-mic') as HTMLButtonElement;
  if (!isVoiceDictationSupported()) {
    edFbMicBtn.disabled = true;
    edFbMicBtn.title = 'Voice dictation is not available in this browser';
  } else {
    editorFeedbackVoice = new VoiceDictationController({
      onStateChange: (listening) => {
        edFbMicBtn.classList.toggle('btn-recording', listening);
        edFbMicBtn.innerHTML = listening
          ? `${renderUiIcon('mic-stop', 13)} Stop`
          : `${renderUiIcon('mic', 13)} Speak`;
        if (listening) {
          updateEditorFeedbackVoiceStatus({
            visible: true,
            text: 'Listening... describe how to adjust this chore',
          });
        } else if (!$('ed-feedback-voice-status').classList.contains('voice-error')) {
          updateEditorFeedbackVoiceStatus({ visible: false });
        }
      },
      onTranscript: (finalChunk, interimText) => {
        const textarea = $('ed-feedback-input') as HTMLTextAreaElement;
        if (finalChunk.trim()) {
          const existing = textarea.value;
          const spacer = existing.length > 0 && !/\s$/.test(existing) ? ' ' : '';
          textarea.value = `${existing}${spacer}${finalChunk.trim()}`;
        }
        updateEditorFeedbackVoiceStatus({
          visible: true,
          text: interimText.trim()
            ? `Listening: "${interimText.trim()}"`
            : 'Listening... describe how to adjust this chore',
        });
      },
      onError: (msg, code) => {
        updateEditorFeedbackVoiceStatus({
          visible: true,
          isError: true,
          text: msg,
          showOpenTabAction: code === 'not-allowed' || code === 'service-not-allowed',
        });
      },
    });
    edFbMicBtn.addEventListener('click', () => {
      updateEditorFeedbackVoiceStatus({ visible: false });
      editorFeedbackVoice?.toggle();
    });
  }

  $('btn-ed-feedback-image').addEventListener('click', () => {
    ($('ed-feedback-image-file') as HTMLInputElement).click();
  });
  $('ed-feedback-image-file').addEventListener('change', async (ev) => {
    const input = ev.target as HTMLInputElement;
    if (input.files && input.files.length > 0) {
      await addEditorFeedbackFiles(input.files);
    }
    input.value = '';
  });
  const edFbBox = $('ed-feedback-box');
  $('ed-feedback-input').addEventListener('paste', async (ev) => {
    const files = extractImageFilesFromClipboard((ev as ClipboardEvent).clipboardData);
    if (files.length > 0) {
      ev.preventDefault();
      await addEditorFeedbackFiles(files);
    }
  });
  edFbBox.addEventListener('dragover', (ev) => {
    ev.preventDefault();
    edFbBox.classList.add('drag-over');
  });
  edFbBox.addEventListener('dragleave', () => {
    edFbBox.classList.remove('drag-over');
  });
  edFbBox.addEventListener('drop', async (ev) => {
    ev.preventDefault();
    edFbBox.classList.remove('drag-over');
    const files = (ev as DragEvent).dataTransfer?.files;
    if (files && files.length > 0) {
      await addEditorFeedbackFiles(files);
    }
  });

  $('btn-ed-apply-feedback').addEventListener('click', async () => {
    if (!editingChoreId) return;
    editorFeedbackVoice?.stop();
    const feedback = ($('ed-feedback-input') as HTMLTextAreaElement).value.trim();
    if (!feedback && editorFeedbackImages.length === 0) {
      showToast('Type or speak feedback, or attach a screenshot first.');
      return;
    }
    const btn = $('btn-ed-apply-feedback') as HTMLButtonElement;
    btn.disabled = true;
    btn.textContent = 'Applying...';
    try {
      const res = await sendBg<{
        ok: boolean;
        updatedChore?: Chore;
        changeSummary?: string;
        routineUpdated?: boolean;
        error?: string;
      }>({
        type: 'refine-chore',
        choreId: editingChoreId,
        feedback,
        attachments: editorFeedbackImages.map((img) => ({
          name: img.name,
          mimeType: img.mimeType,
          dataUrl: img.dataUrl,
        })),
      });
      if (!res?.ok || !res.updatedChore) {
        throw new Error(res?.error || 'Could not apply feedback');
      }
      pendingEditorFeedbackMeta = {
        previousRoutine: res.updatedChore.previousRoutine,
        routineSource: res.routineUpdated ? 'user' : undefined,
      };
      populateEditorFields(res.updatedChore);
      ($('ed-feedback-input') as HTMLTextAreaElement).value = '';
      editorFeedbackImages = [];
      renderEditorFeedbackImages();
      updateEditorFeedbackVoiceStatus({ visible: false });
      const summaryEl = $('ed-feedback-summary');
      summaryEl.innerHTML = `<strong>Updated preview:</strong> ${escapeHtml(res.changeSummary || 'Applied feedback.')}<div class="chore-actions-right" style="margin-top:6px"><button type="button" id="btn-ed-preview-fb-dryrun" class="btn btn-soft btn-xs">${renderUiIcon('flask', 12)} Preview Dry Run (Unsaved)</button></div><div class="field-hint" style="margin-top:4px">Review the updated instructions${res.routineUpdated ? ' and 0-token local script' : ''} below, then click Save Chore.</div>`;
      summaryEl.classList.remove('hidden');
      document.getElementById('btn-ed-preview-fb-dryrun')?.addEventListener('click', async (ev) => {
        const dBtn = ev.currentTarget as HTMLButtonElement;
        dBtn.disabled = true;
        dBtn.textContent = 'Simulating...';
        try {
          const entry = await sendBg<AuditEntry>({
            type: 'dry-run-chore-draft',
            chore: collectEditorChore(),
          });
          const actions = normalizeDryRunActions(
            (entry as (AuditEntry & { dryRunActions?: unknown }) | undefined)?.dryRunActions,
          );
          const out = $('ed-dryrun-output');
          out.classList.remove('hidden');
          out.innerHTML = `<strong>Dry-run preview (unsaved):</strong> ${escapeHtml(entry?.summary || 'Simulation complete.')}${renderDryRunActionsListHtml(actions)}`;
        } finally {
          dBtn.disabled = false;
          dBtn.innerHTML = `${renderUiIcon('flask', 12)} Preview Dry Run (Unsaved)`;
        }
      });
      showToast('Feedback applied to editor — click Save Chore to keep.');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      btn.disabled = false;
      btn.innerHTML = `${renderUiIcon('sparkles', 12)} Apply Feedback with AI`;
    }
  });

  $('btn-ed-add-advice').addEventListener('click', async () => {
    if (!editingChoreId) return;
    const wasVoice = Boolean(editorFeedbackVoice?.isListening());
    editorFeedbackVoice?.stop();
    const text = ($('ed-feedback-input') as HTMLTextAreaElement).value.trim();
    if (!text) {
      showToast('Type or speak a standing rule first.');
      return;
    }
    const res = await sendBg<{ ok: boolean; chore?: Chore }>({
      type: 'add-chore-advice',
      choreId: editingChoreId,
      text,
      source: wasVoice ? 'voice' : 'typed',
    });
    if (res?.ok && res.chore) {
      ($('ed-feedback-input') as HTMLTextAreaElement).value = '';
      renderEditorAdviceLog(res.chore);
      showToast('Saved standing rule (0 tokens)!');
      await loadChores();
    }
  });

  $('btn-ed-bake-advice').addEventListener('click', async () => {
    if (!editingChoreId) return;
    const btn = $('btn-ed-bake-advice') as HTMLButtonElement;
    btn.disabled = true;
    btn.textContent = 'Baking...';
    try {
      const res = await sendBg<{
        ok: boolean;
        chore?: Chore;
        changeSummary?: string;
        routineUpdated?: boolean;
        error?: string;
      }>({ type: 'bake-advice-into-chore', choreId: editingChoreId });
      if (!res?.ok || !res.chore) {
        throw new Error(res?.error || 'Could not bake advice');
      }
      populateEditorFields(res.chore);
      renderEditorAdviceLog(res.chore);
      showToast(res.changeSummary || 'Baked follow-on advice into chore & script!');
      await loadChores();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      btn.disabled = false;
      btn.textContent = 'Bake into Script with AI';
    }
  });

  $('btn-ed-reset-memory').addEventListener('click', async () => {
    if (!editingChoreId) return;
    await sendBg({ type: 'update-chore-memory', choreId: editingChoreId, value: null });
    currentEditorMemory = null;
    renderEditorMemory(editingChoreId);
    showToast('Cleared learned memory for this chore.');
  });
  $('ed-sched-kind').addEventListener('change', updateScheduleFieldVisibility);
  $('ed-weekdays')
    .querySelectorAll<HTMLButtonElement>('.weekday-pill')
    .forEach((btn) => {
      btn.addEventListener('click', () => btn.classList.toggle('active'));
    });

  $('btn-ed-grant-perms').addEventListener('click', async () => {
    const draft = collectEditorChore();
    const req = await requestChorePermissions({
      permissions: draft.permissions ?? [],
      hostPermissions: draft.hostPermissions ?? [],
    });
    await refreshGrantedPermissions();
    renderEditorChecklists(draft);
    showToast(req.granted ? 'Permissions granted!' : 'Permissions not granted.');
    if (req.granted) {
      await sendBg({ type: 'sync-chores' });
    }
  });

  $('btn-ed-rollback-routine').addEventListener('click', async () => {
    if (!editingChoreId) return;
    const btn = $('btn-ed-rollback-routine') as HTMLButtonElement;
    btn.disabled = true;
    btn.textContent = 'Rolling back...';
    try {
      const res = await sendBg<{ ok: boolean; chore?: Chore; error?: string }>({
        type: 'rollback-chore-routine',
        choreId: editingChoreId,
      });
      if (!res?.ok || !res.chore) {
        throw new Error(res?.error || 'No previous local script available to restore');
      }
      ($('ed-routine-code') as HTMLTextAreaElement).value = res.chore.routine?.code || '';
      ($('ed-routine-enabled') as HTMLInputElement).checked = Boolean(res.chore.routine?.enabled);
      ($('ed-routine-fallback') as HTMLInputElement).checked =
        res.chore.routine?.fallbackToAgent !== false;
      ($('ed-routine-boot') as HTMLInputElement).checked = Boolean(res.chore.routine?.runOnBoot);
      updateRollbackButtonVisibility(res.chore);
      showToast('Restored previous local script.');
      await loadChores();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      btn.disabled = false;
      btn.innerHTML = `${renderUiIcon('undo', 13)} Rollback Previous Script`;
    }
  });

  $('btn-ed-compile-routine').addEventListener('click', async () => {
    const draft = collectEditorChore();
    const saveRes = await sendBg<{ ok: boolean; chore?: Chore }>({
      type: 'save-chore',
      chore: draft,
    });
    if (!saveRes?.chore) return;
    editingChoreId = saveRes.chore.id;
    const btn = $('btn-ed-compile-routine') as HTMLButtonElement;
    btn.disabled = true;
    btn.textContent = 'Generating...';
    try {
      const res = await sendBg<{
        ok: boolean;
        routine?: { code: string; fallbackToAgent?: boolean; runOnBoot?: boolean };
        notes?: string;
        error?: string;
      }>({ type: 'compile-chore-routine', choreId: saveRes.chore.id });
      if (!res?.ok || !res.routine) {
        throw new Error(res?.error || 'Could not generate local script');
      }
      ($('ed-routine-code') as HTMLTextAreaElement).value = res.routine.code;
      ($('ed-routine-enabled') as HTMLInputElement).checked = true;
      ($('ed-routine-fallback') as HTMLInputElement).checked = res.routine.fallbackToAgent !== false;
      ($('ed-routine-boot') as HTMLInputElement).checked = Boolean(res.routine.runOnBoot);
      showToast(res.notes || 'Generated 0-token local script! Test it with Dry Run.');
      await loadChores();
      const refreshed = chores.find((c) => c.id === editingChoreId);
      updateRollbackButtonVisibility(refreshed);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      btn.disabled = false;
      btn.innerHTML = `${renderUiIcon('sparkles', 13)} Generate Script with AI`;
    }
  });

  $('btn-ed-dryrun').addEventListener('click', async () => {
    const draft = collectEditorChore();
    const permSt = await getChorePermissionStatus({
      permissions: draft.permissions ?? [],
      hostPermissions: draft.hostPermissions ?? [],
    });
    if (!permSt.ready) {
      const req = await requestChorePermissions({
        permissions: draft.permissions ?? [],
        hostPermissions: draft.hostPermissions ?? [],
      });
      if (!req.granted) {
        showToast('Grant permissions first to test Dry Run.');
        return;
      }
      await refreshGrantedPermissions();
      renderEditorChecklists(draft);
    }

    const saveRes = await sendBg<{ ok: boolean; chore?: Chore }>({
      type: 'save-chore',
      chore: draft,
    });
    if (!saveRes?.chore) return;
    editingChoreId = saveRes.chore.id;

    const btn = $('btn-ed-dryrun') as HTMLButtonElement;
    const out = $('ed-dryrun-output');
    btn.disabled = true;
    btn.textContent = 'Simulating...';
    out.classList.remove('hidden');
    out.textContent = 'Running dry-run simulation (no browser state will be modified)...';
    try {
      const entry = await sendBg<AuditEntry>({
        type: 'run-chore',
        choreId: saveRes.chore.id,
        dryRun: true,
      });
      const tokenNote =
        entry.executionMode === 'routine'
          ? '0 tokens'
          : `${(entry.tokens?.input ?? 0) + (entry.tokens?.output ?? 0)} tokens`;
      const actions = normalizeDryRunActions(
        (entry as (AuditEntry & { dryRunActions?: unknown }) | undefined)?.dryRunActions,
      );
      out.innerHTML = `<strong>Dry-run result (${escapeHtml(tokenNote)}):</strong> ${escapeHtml(entry.summary || 'Dry-run finished')}${renderDryRunActionsListHtml(actions)}`;
      await loadChores();
    } catch (err) {
      out.textContent = `Dry-run error: ${err instanceof Error ? err.message : String(err)}`;
    } finally {
      btn.disabled = false;
      btn.innerHTML = `${renderUiIcon('flask', 14)} Test Dry Run`;
    }
  });

  $('chore-editor-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const draft = collectEditorChore();
    const res = await sendBg<{ ok: boolean; chore?: Chore }>({
      type: 'save-chore',
      chore: draft,
    });
    if (res?.ok) {
      dialog.close();
      showToast(`Saved "${res.chore?.name || draft.name}"`);
      await loadChores();
    }
  });

  // Close overflow popover menus when clicking outside or selecting an action
  document.addEventListener('click', (ev) => {
    const target = ev.target as HTMLElement | null;
    document.querySelectorAll<HTMLDetailsElement>('details.card-more-menu[open]').forEach((menu) => {
      if (!target || !menu.contains(target) || target.closest('.menu-item')) {
        menu.open = false;
      }
    });
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === 'chores-updated' || msg?.type === 'action-history-updated') {
      void loadChores();
      void refreshUndoBanner();
      if (activeTab === 'history') {
        void loadHistoryTab();
      }
    } else if (msg?.type === 'agent-log') {
      if (msg.status) {
        applyLiveRunStatus(msg.status);
      }
      if (activeTab === 'history') {
        void loadLiveLogs();
      }
    }
  });
  chrome.storage?.onChanged?.addListener((changes, areaName) => {
    if (areaName !== 'local') return;
    if (changes[ONBOARDING_STATE_KEY]) {
      const next = changes[ONBOARDING_STATE_KEY].newValue;
      onboardingState = next && typeof next === 'object' ? (next as OnboardingState) : {};
      renderOnboardingPrompt();
    }
    if (changes.keys || changes.provider || changes.model) {
      void refreshApiKeyBadge();
    }
  });
  chrome.permissions?.onAdded?.addListener(() => void loadChores());
  chrome.permissions?.onRemoved?.addListener(() => void loadChores());

  await Promise.all([
    loadOnboardingState(),
    refreshApiKeyBadge(),
    refreshUndoBanner(),
    refreshRunningStatus(),
    loadChores(),
  ]);
  await consumeNavigationHint();

  const statusInterval = window.setInterval(() => {
    void refreshRunningStatus();
  }, 1800);
  const alarmInterval = window.setInterval(() => {
    if (activeTab === 'my-chores') {
      void refreshChoreAlarms().then(() => renderMyChores());
    }
  }, 30_000);
  window.addEventListener('pagehide', () => {
    voiceController?.stop();
    editorFeedbackVoice?.stop();
    window.clearInterval(statusInterval);
    window.clearInterval(alarmInterval);
  });
}

void init();
