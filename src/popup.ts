/**
 * Chores Popup Controller
 *
 * Compact daily control center:
 *   - Toggle chores on/off (with just-in-time Chrome optional permission prompts)
 *   - One-click Run Now, Dry Run preview, and Undo
 *   - Quick natural-language AI chore drafter
 *   - Explicit button to open the full Side Panel workspace
 */

import { getConfig, activeKey } from './config';
import {
  getChorePermissionStatus,
  requestChorePermissions,
  type Chore,
  type ChoreDraft,
  type ChorePermissionStatus,
} from './chores';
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
  getChoreIconDef,
  renderChoreIconSvg,
  renderChoreIconTile,
  renderUiIcon,
} from './icons';
import {
  MAX_CHORE_IMAGES,
  VoiceDictationController,
  checkMicrophonePermissionState,
  extractImageFilesFromClipboard,
  formatBytesCompact,
  isVoiceDictationSupported,
  prepareImageAttachment,
  type ChoreImageAttachment,
} from './chore-input';
import type { ActionHistoryEntry } from './action-history';
import type { AuditEntry, AuditIndexEntry } from './audit';
import { formatDebugBundleMarkdown, type ChoresDebugBundle } from './debug-bundle';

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
let hasConfiguredApiKey = false;
let onboardingState: OnboardingState = {};
let feedbackOpenChoreId: string | null = null;
let feedbackDraftByChoreId = new Map<string, string>();
let pendingRefinementByChoreId = new Map<
  string,
  {
    updatedChore: Chore;
    changeSummary: string;
    routineUpdated: boolean;
    dryRunPreview?: DryRunPreviewState;
  }
>();
let cardVoiceController: VoiceDictationController | null = null;
let pendingDraft: ChoreDraft | null = null;
let quickImages: ChoreImageAttachment[] = [];
let quickVoiceController: VoiceDictationController | null = null;
let currentTab: 'chores' | 'activity' = 'chores';
let statusPollTimer: number | null = null;
let alarmRefreshTimer: number | null = null;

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
  }, 2600);
}

async function sendBg<T = any>(msg: Record<string, unknown>): Promise<T> {
  return (await chrome.runtime.sendMessage(msg)) as T;
}

async function openWorkspace(hash = ''): Promise<void> {
  try {
    if (chrome.sidePanel?.open) {
      const win = await chrome.windows.getCurrent();
      if (win.id !== undefined) {
        if (hash) {
          await chrome.storage.local.set({ __chores_workspace_nav: hash });
        }
        await chrome.sidePanel.open({ windowId: win.id });
        window.close();
        return;
      }
    }
  } catch {
    // Fallback to opening manager in a full tab
  }
  const url = chrome.runtime.getURL(`dist/sidepanel.html${hash ? `#${hash}` : ''}`);
  await chrome.tabs.create({ url });
  window.close();
}

async function refreshApiKeyBadge(): Promise<void> {
  const cfg = await getConfig();
  const hasKey = Boolean(activeKey(cfg));
  hasConfiguredApiKey = hasKey;
  const badge = $('btn-key-status');
  badge.textContent = formatProviderBadgeLabel(cfg.provider, hasKey);
  if (hasKey) {
    badge.className = 'pill pill-success';
    badge.title = `Active model: ${cfg.provider} · ${cfg.model}. Click to change in Settings.`;
  } else {
    badge.className = 'pill pill-warn';
    badge.title = 'Add an API key for AI chores (0-token scripts still work without a key)';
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
  const card = $('popup-onboarding-card');
  const kind = resolveOnboardingPromptKind(hasConfiguredApiKey, onboardingState);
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
          <h2 class="onboarding-card-title">Try AI Discover</h2>
          <p class="onboarding-card-desc">Scan your open tabs and patterns with AI to suggest tailored chores.</p>
        </div>
        <button type="button" id="popup-onboard-dismiss" class="btn btn-xs btn-icon" aria-label="Dismiss">${renderUiIcon('close', 13)}</button>
      </div>
      <div class="onboarding-card-actions">
        <button type="button" id="popup-onboard-ai-discover" class="btn btn-primary btn-xs">${renderUiIcon('compass', 12)} Run AI Discover</button>
        <button type="button" id="popup-onboard-later" class="btn btn-xs">Not now</button>
      </div>`;
    document.getElementById('popup-onboard-ai-discover')?.addEventListener('click', () => {
      void openWorkspace('discover-ai');
    });
    document.getElementById('popup-onboard-later')?.addEventListener('click', () => {
      void updateOnboardingState({ aiDiscoverDismissed: true });
    });
    document.getElementById('popup-onboard-dismiss')?.addEventListener('click', () => {
      void updateOnboardingState({ aiDiscoverDismissed: true });
    });
  } else {
    card.innerHTML = `
      <div class="onboarding-card-top">
        <div>
          <h2 class="onboarding-card-title">Set up AI Discover</h2>
          <p class="onboarding-card-desc">Add an API key to let AI suggest chores from your browser habits.</p>
        </div>
        <button type="button" id="popup-onboard-dismiss" class="btn btn-xs btn-icon" aria-label="Dismiss">${renderUiIcon('close', 13)}</button>
      </div>
      <div class="onboarding-card-actions">
        <button type="button" id="popup-onboard-set-key" class="btn btn-primary btn-xs">Set API Key</button>
      </div>`;
    document.getElementById('popup-onboard-set-key')?.addEventListener('click', () => {
      chrome.runtime.openOptionsPage();
    });
    document.getElementById('popup-onboard-dismiss')?.addEventListener('click', () => {
      void updateOnboardingState({ welcomeDismissed: true });
    });
  }
}

async function refreshUndoBanner(): Promise<void> {
  const stored = await chrome.storage.local.get([ACTIVE_UNDO_TOASTS_KEY, 'activeUndoToast']);
  activeUndoStack = resolveActiveUndoToasts(stored);
  const top = activeUndoStack[0];
  const banner = $('undo-banner');
  const countBadge = $('undo-banner-count');
  if (top?.message) {
    $('undo-banner-text').textContent = top.message;
    $('btn-undo-banner').textContent = top.undoLabel || 'Undo';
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

function applyLiveRunStatus(status?: { active?: boolean; statusText?: string; step?: number; contextSummary?: { actionLabel?: string } }, choreName?: string, queueLength = 0): void {
  const banner = $('running-banner');
  if (status?.active) {
    const name = choreName || status.contextSummary?.actionLabel || '';
    const detail = status.statusText || 'Running chore...';
    const prefix = name && !detail.includes(name) ? `${name}: ` : '';
    const queueSuffix = queueLength > 0 ? ` (+${queueLength} queued)` : '';
    $('running-banner-text').textContent = `${prefix}${detail}${queueSuffix}`;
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
      status?: { active?: boolean; statusText?: string; step?: number; contextSummary?: { actionLabel?: string } };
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

function renderPausedReminderBanner(): void {
  pausedNotices = getPausedScheduleNotices(chores);
  const banner = $('paused-reminder-banner');
  const countBadge = $('paused-reminder-count');
  const top = pausedNotices[0];
  if (!top) {
    banner.classList.add('hidden');
    countBadge.classList.add('hidden');
    return;
  }
  $('paused-reminder-text').textContent = top.message;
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
  const [res] = await Promise.all([
    sendBg<{ ok: boolean; chores?: Chore[] }>({ type: 'list-chores' }),
    refreshChoreAlarms(),
  ]);
  chores = res?.chores ?? [];
  permStatusById = new Map();
  for (const chore of chores) {
    const st = await getChorePermissionStatus(chore);
    permStatusById.set(chore.id, st);
  }
  const activeCount = chores.filter((c) => c.enabled).length;
  $('popup-subtitle').textContent =
    activeCount > 0
      ? `${activeCount} active · ${chores.length} total`
      : `${chores.length} ready to enable`;
  renderPausedReminderBanner();
  renderChoresList();
}

function renderDryRunPreviewBox(preview: DryRunPreviewState): string {
  const actionsHtml =
    preview.actions.length > 0
      ? `<ul class="dryrun-action-list">${preview.actions
          .map(
            (act) =>
              `<li><code class="dryrun-tool">${escapeHtml(act.tool)}</code><span>${escapeHtml(act.summary)}</span></li>`,
          )
          .join('')}</ul>`
      : '';
  return `<div class="chore-last-run status-dryrun"><strong>Dry-run preview:</strong> ${escapeHtml(preview.summary)}${actionsHtml}</div>`;
}

function renderChoresList(): void {
  const container = $('popup-chore-list');
  if (chores.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <strong>No chores yet</strong>
        <p>Describe a task above or pick a ready-made chore from the Gallery.</p>
      </div>`;
    return;
  }

  container.innerHTML = chores
    .map((chore) => {
      const permStatus = permStatusById.get(chore.id);
      const missingPerms = [
        ...(permStatus?.missingPermissions ?? []),
        ...(permStatus?.missingOrigins ?? []),
      ];
      const scheduleLabel = formatScheduleSummary(chore.schedule, chore.eventTriggers);
      const nextRunLabel =
        chore.enabled && chore.schedule.kind !== 'manual'
          ? formatNextRunLabel(nextRunById.get(chore.id))
          : null;
      const resumeLabel = !chore.enabled ? formatResumeLabel(chore.resumeAt) : null;
      const isRoutine = Boolean(chore.routine?.enabled && chore.routine.code?.trim());
      const dryPreview = dryRunPreviewById.get(chore.id);
      const isFeedbackOpen = feedbackOpenChoreId === chore.id;
      const pendingRefine = pendingRefinementByChoreId.get(chore.id);
      const adviceCount = chore.adviceLog?.length ?? 0;
      const topLearning = chore.pendingLearnings?.[0];
      const choreExt = chore as Chore & {
        autoPausedReason?: string;
        consecutiveErrors?: number;
      };
      const autoPausedReason =
        typeof choreExt.autoPausedReason === 'string' ? choreExt.autoPausedReason.trim() : '';

      const autoPauseBannerHtml = autoPausedReason
        ? `<div class="chore-autopause-banner" role="status">${renderChoreIconSvg('shield', 13)}<div><strong>Auto-paused:</strong> ${escapeHtml(autoPausedReason)}</div></div>`
        : '';

      const learningBannerHtml = topLearning
        ? `<div class="learning-suggestion-card" role="status">
            <div class="learning-suggestion-body">
              <strong>Learned from your browser:</strong> ${escapeHtml(topLearning.text)}
              ${topLearning.reason ? `<div class="field-hint">${escapeHtml(topLearning.reason)}</div>` : ''}
            </div>
            <div class="chore-actions-right">
              <button type="button" class="btn btn-primary btn-xs btn-approve-learning" data-id="${escapeHtml(chore.id)}" data-learning-id="${escapeHtml(topLearning.id)}">Add Rule</button>
              <button type="button" class="btn btn-xs btn-dismiss-learning" data-id="${escapeHtml(chore.id)}" data-learning-id="${escapeHtml(topLearning.id)}">Dismiss</button>
            </div>
          </div>`
        : '';

      const showSnoozeChips =
        !chore.enabled &&
        !autoPausedReason &&
        chore.schedule.kind !== 'manual' &&
        Boolean(chore.pausedAt) &&
        !resumeLabel;
      const snoozeBarHtml = showSnoozeChips
        ? `<div class="snooze-strip">
            <span class="field-hint">Paused — auto-resume:</span>
            <button type="button" class="btn btn-xs btn-snooze-preset" data-id="${escapeHtml(chore.id)}" data-mode="1h">1h</button>
            <button type="button" class="btn btn-xs btn-snooze-preset" data-id="${escapeHtml(chore.id)}" data-mode="4h">4h</button>
            <button type="button" class="btn btn-xs btn-snooze-preset" data-id="${escapeHtml(chore.id)}" data-mode="tomorrow">Tomorrow 9:00</button>
          </div>`
        : '';

      const feedbackBoxHtml = isFeedbackOpen
        ? `<div class="inline-feedback-box" data-feedback-id="${escapeHtml(chore.id)}">
            <form class="inline-feedback-form" data-id="${escapeHtml(chore.id)}">
              <input
                type="text"
                class="input inline-feedback-input"
                data-id="${escapeHtml(chore.id)}"
                placeholder="Type or speak advice (e.g. Don't group jetski tabs ever)"
                value="${escapeHtml(feedbackDraftByChoreId.get(chore.id) || '')}"
              />
              <button type="button" class="btn btn-xs btn-icon btn-card-mic" data-id="${escapeHtml(chore.id)}" title="Speak feedback into microphone" aria-label="Speak feedback">
                ${renderUiIcon('mic', 13)}
              </button>
            </form>
            <div class="chore-actions-right" style="justify-content:space-between">
              <button type="button" class="btn btn-xs btn-card-add-advice" data-id="${escapeHtml(chore.id)}" title="Instantly save as a standing rule at 0 tokens (no API key needed)">
                ${renderUiIcon('plus', 12)} Save Rule (0-token)
              </button>
              <button type="button" class="btn btn-primary btn-xs btn-card-refine" data-id="${escapeHtml(chore.id)}" title="Use AI to rewrite instructions & update 0-token script">
                ${renderUiIcon('sparkles', 12)} Rewrite with AI
              </button>
            </div>
            <div class="voice-status-bar hidden card-voice-status" data-id="${escapeHtml(chore.id)}"></div>
            ${
              pendingRefine
                ? `<div class="chore-last-run status-dryrun" style="margin-top:4px">
                    <strong>Proposed update:</strong> ${escapeHtml(pendingRefine.changeSummary)}
                    ${pendingRefine.dryRunPreview ? renderDryRunPreviewBox(pendingRefine.dryRunPreview) : ''}
                    <div class="chore-actions-right" style="margin-top:6px">
                      <button type="button" class="btn btn-soft btn-xs btn-preview-refine-dryrun" data-id="${escapeHtml(chore.id)}">${renderUiIcon('flask', 12)} Preview Dry Run</button>
                      <button type="button" class="btn btn-primary btn-xs btn-apply-refine" data-id="${escapeHtml(chore.id)}">Save Changes</button>
                      <button type="button" class="btn btn-xs btn-discard-refine" data-id="${escapeHtml(chore.id)}">Discard</button>
                    </div>
                  </div>`
                : ''
            }
          </div>`
        : '';

      let lastRunHtml = '';
      if (dryPreview) {
        lastRunHtml = renderDryRunPreviewBox(dryPreview);
      } else if (chore.lastSummary) {
        const cls = chore.lastStatus === 'error' ? 'status-error' : '';
        lastRunHtml = `<div class="chore-last-run ${cls}" title="${escapeHtml(chore.lastSummary)}">${escapeHtml(chore.lastSummary)} <span style="opacity:0.75">(${relativeTime(chore.lastRunAt)})</span></div>`;
      }

      const sublineParts = [
        `<span>${escapeHtml(scheduleLabel)}</span>`,
        ...(nextRunLabel ? [`<span>${escapeHtml(nextRunLabel)}</span>`] : []),
        ...(isRoutine
          ? [`<span class="subline-success">${chore.routine?.fallbackToAgent !== false ? '0-token + AI' : '0-token'}</span>`]
          : []),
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
        <article class="chore-card ${chore.enabled ? '' : 'paused'}" data-chore-id="${escapeHtml(chore.id)}">
          <div class="chore-card-top">
            <div class="chore-identity">
              ${renderChoreIconTile(chore.icon, 18)}
              <div class="chore-title-wrap">
                <h2 class="chore-name">${escapeHtml(chore.name)}</h2>
                <p class="chore-desc">${escapeHtml(chore.description || 'Custom browser chore')}</p>
              </div>
            </div>
            <label class="switch" title="${chore.enabled ? 'Pause chore' : 'Enable chore'}">
              <input type="checkbox" class="chore-toggle" data-id="${escapeHtml(chore.id)}" ${chore.enabled ? 'checked' : ''} />
              <span class="switch-track"></span>
            </label>
          </div>
          <div class="chore-subline">${sublineParts.join('<span class="subline-sep">·</span>')}</div>
          ${alertPillsHtml ? `<div class="chore-meta">${alertPillsHtml}</div>` : ''}
          ${autoPauseBannerHtml}
          ${learningBannerHtml}
          ${snoozeBarHtml}
          ${feedbackBoxHtml}
          ${lastRunHtml}
          <div class="chore-actions">
            <div class="chore-actions-left">
              ${
                missingPerms.length > 0
                  ? `<button class="btn btn-warn btn-xs btn-grant" data-id="${escapeHtml(chore.id)}">Grant Access</button>`
                  : `<button class="btn btn-primary btn-xs btn-run" data-id="${escapeHtml(chore.id)}">${renderUiIcon('play', 12)} Run</button>
                     <button class="btn btn-xs btn-dryrun" data-id="${escapeHtml(chore.id)}">${renderUiIcon('flask', 12)} Dry Run</button>`
              }
            </div>
            <div class="chore-actions-right">
              <button class="btn btn-soft btn-xs btn-feedback" data-id="${escapeHtml(chore.id)}" title="Type or speak feedback to adjust this chore">${renderUiIcon('mic', 12)} Feedback</button>
              <button class="btn btn-xs btn-edit" data-id="${escapeHtml(chore.id)}">Edit</button>
            </div>
          </div>
        </article>`;
    })
    .join('');

  container.querySelectorAll<HTMLInputElement>('.chore-toggle').forEach((input) => {
    input.addEventListener('change', async () => {
      const id = input.dataset.id!;
      const chore = chores.find((c) => c.id === id);
      if (!chore) return;

      if (input.checked) {
        const cachedStatus = permStatusById.get(id);
        if (!cachedStatus || !cachedStatus.ready) {
          const req = await requestChorePermissions(chore, {
            precomputedStatus: cachedStatus,
            pendingAction: { kind: 'enable-chore', choreId: id },
          });
          if (!req.granted) {
            input.checked = false;
            showToast('Permission request cancelled — chore remains paused.');
            return;
          }
        }
      }

      await sendBg({ type: 'toggle-chore', choreId: id, enabled: input.checked });
      showToast(input.checked ? `Enabled "${chore.name}"` : `Paused "${chore.name}"`);
      await loadChores();
    });
  });

  container.querySelectorAll<HTMLButtonElement>('.btn-grant').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.id!;
      const chore = chores.find((c) => c.id === id);
      if (!chore) return;
      const req = await requestChorePermissions(chore, {
        precomputedStatus: permStatusById.get(id),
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

  container.querySelectorAll<HTMLButtonElement>('.btn-run').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.id!;
      await runChoreFromPopup(id, false, btn);
    });
  });

  container.querySelectorAll<HTMLButtonElement>('.btn-dryrun').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.id!;
      await runChoreFromPopup(id, true, btn);
    });
  });

  container.querySelectorAll<HTMLButtonElement>('.btn-edit').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await openWorkspace(`edit:${btn.dataset.id!}`);
    });
  });

  container.querySelectorAll<HTMLButtonElement>('.btn-snooze-preset').forEach((btn) => {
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

  container.querySelectorAll<HTMLButtonElement>('.btn-feedback').forEach((btn) => {
    btn.addEventListener('click', () => {
      cardVoiceController?.stop();
      cardVoiceController = null;
      const id = btn.dataset.id!;
      feedbackOpenChoreId = feedbackOpenChoreId === id ? null : id;
      renderChoresList();
      if (feedbackOpenChoreId) {
        const input = container.querySelector<HTMLInputElement>(
          `.inline-feedback-input[data-id="${CSS.escape(id)}"]`,
        );
        input?.focus();
      }
    });
  });

  container.querySelectorAll<HTMLInputElement>('.inline-feedback-input').forEach((input) => {
    input.addEventListener('input', () => {
      const id = input.dataset.id!;
      feedbackDraftByChoreId.set(id, input.value);
    });
  });

  container.querySelectorAll<HTMLButtonElement>('.btn-card-mic').forEach((micBtn) => {
    if (!isVoiceDictationSupported()) {
      micBtn.disabled = true;
      micBtn.title = 'Voice dictation unavailable in this browser';
      return;
    }
    micBtn.addEventListener('click', async () => {
      const id = micBtn.dataset.id!;
      const permState = await checkMicrophonePermissionState();
      if (permState === 'prompt') {
        showToast('Opening tab to allow microphone once...');
        await chrome.tabs.create({
          url: chrome.runtime.getURL(`dist/sidepanel.html#mic-setup`),
        });
        return;
      }
      const input = container.querySelector<HTMLInputElement>(
        `.inline-feedback-input[data-id="${CSS.escape(id)}"]`,
      );
      const statusEl = container.querySelector<HTMLElement>(
        `.card-voice-status[data-id="${CSS.escape(id)}"]`,
      );
      if (cardVoiceController?.isListening()) {
        cardVoiceController.stop();
        return;
      }
      cardVoiceController = new VoiceDictationController({
        onStateChange: (listening) => {
          micBtn.classList.toggle('btn-recording', listening);
          micBtn.innerHTML = listening ? renderUiIcon('mic-stop', 13) : renderUiIcon('mic', 13);
          if (statusEl) {
            if (listening) {
              statusEl.classList.remove('hidden', 'voice-error');
              statusEl.innerHTML = `<span class="voice-status-text"><span class="pulse-dot"></span><span>Listening... speak your feedback</span></span>`;
            } else if (!statusEl.classList.contains('voice-error')) {
              statusEl.classList.add('hidden');
              statusEl.innerHTML = '';
            }
          }
        },
        onTranscript: (finalChunk, interimText) => {
          if (input && finalChunk.trim()) {
            const existing = input.value;
            const spacer = existing.length > 0 && !/\s$/.test(existing) ? ' ' : '';
            input.value = `${existing}${spacer}${finalChunk.trim()}`;
            feedbackDraftByChoreId.set(id, input.value);
          }
          if (statusEl) {
            statusEl.classList.remove('hidden', 'voice-error');
            statusEl.innerHTML = `<span class="voice-status-text"><span class="pulse-dot"></span><span>${escapeHtml(interimText.trim() ? `Listening: "${interimText.trim()}"` : 'Listening...')}</span></span>`;
          }
        },
        onError: (msg, code) => {
          if (statusEl) {
            statusEl.classList.remove('hidden');
            statusEl.classList.add('voice-error');
            const needTab = code === 'not-allowed' || code === 'service-not-allowed';
            statusEl.innerHTML = `<span class="voice-status-text"><span>${escapeHtml(msg)}</span></span>${needTab ? `<button type="button" class="btn btn-xs btn-card-mic-tab" data-id="${escapeHtml(id)}">Allow Mic in Tab</button>` : ''}`;
            statusEl.querySelector('.btn-card-mic-tab')?.addEventListener('click', async () => {
              await chrome.tabs.create({
                url: chrome.runtime.getURL(`dist/sidepanel.html#feedback:${id}`),
              });
              window.close();
            });
          }
        },
      });
      cardVoiceController.start();
    });
  });

  const triggerRefine = async (id: string, feedback: string, btn: HTMLButtonElement) => {
    cardVoiceController?.stop();
    const trimmed = feedback.trim();
    if (!trimmed) {
      showToast('Type or speak feedback first.');
      return;
    }
    btn.disabled = true;
    btn.textContent = 'Updating...';
    try {
      const res = await sendBg<{
        ok: boolean;
        updatedChore?: Chore;
        changeSummary?: string;
        routineUpdated?: boolean;
        error?: string;
      }>({
        type: 'refine-chore',
        choreId: id,
        feedback: trimmed,
      });
      if (!res?.ok || !res.updatedChore) {
        throw new Error(res?.error || 'Could not apply feedback');
      }
      pendingRefinementByChoreId.set(id, {
        updatedChore: res.updatedChore,
        changeSummary: res.changeSummary || 'Updated chore instructions.',
        routineUpdated: Boolean(res.routineUpdated),
      });
      renderChoresList();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      btn.disabled = false;
      btn.innerHTML = `${renderUiIcon('sparkles', 12)} Rewrite with AI`;
    }
  };

  container.querySelectorAll<HTMLFormElement>('.inline-feedback-form').forEach((form) => {
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const id = form.dataset.id!;
      const box = form.closest('.inline-feedback-box');
      const input = form.querySelector<HTMLInputElement>('.inline-feedback-input');
      const btn = box?.querySelector<HTMLButtonElement>('.btn-card-refine');
      if (btn) {
        await triggerRefine(id, input?.value || '', btn);
      }
    });
  });

  container.querySelectorAll<HTMLButtonElement>('.btn-card-refine').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.id!;
      const input = container.querySelector<HTMLInputElement>(
        `.inline-feedback-input[data-id="${CSS.escape(id)}"]`,
      );
      await triggerRefine(id, input?.value || '', btn);
    });
  });

  container.querySelectorAll<HTMLButtonElement>('.btn-card-add-advice').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.id!;
      const wasVoice = Boolean(cardVoiceController?.isListening());
      cardVoiceController?.stop();
      const input = container.querySelector<HTMLInputElement>(
        `.inline-feedback-input[data-id="${CSS.escape(id)}"]`,
      );
      const text = (input?.value || '').trim();
      if (!text) {
        showToast('Type or speak a standing rule first.');
        return;
      }
      btn.disabled = true;
      try {
        const res = await sendBg<{ ok: boolean }>({
          type: 'add-chore-advice',
          choreId: id,
          text,
          source: wasVoice ? 'voice' : 'typed',
        });
        if (!res?.ok) throw new Error('Could not save rule');
        feedbackDraftByChoreId.delete(id);
        feedbackOpenChoreId = null;
        showToast('Added standing rule (0 tokens)!');
        await loadChores();
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err));
      } finally {
        btn.disabled = false;
      }
    });
  });

  container.querySelectorAll<HTMLButtonElement>('.btn-preview-refine-dryrun').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.id!;
      const pending = pendingRefinementByChoreId.get(id);
      if (!pending) return;
      btn.disabled = true;
      btn.textContent = 'Simulating...';
      try {
        const entry = await sendBg<AuditEntry>({
          type: 'dry-run-chore-draft',
          chore: pending.updatedChore,
        });
        const actions = normalizeDryRunActions(
          (entry as (AuditEntry & { dryRunActions?: unknown }) | undefined)?.dryRunActions,
        );
        pending.dryRunPreview = {
          summary: entry?.summary || 'Dry-run simulation complete.',
          actions,
        };
        renderChoresList();
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err));
      } finally {
        btn.disabled = false;
      }
    });
  });

  container.querySelectorAll<HTMLButtonElement>('.btn-approve-learning').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.id!;
      const learningId = btn.dataset.learningId!;
      await sendBg({ type: 'approve-chore-learning', choreId: id, learningId });
      showToast('Added learned rule to chore advice!');
      await loadChores();
    });
  });

  container.querySelectorAll<HTMLButtonElement>('.btn-dismiss-learning').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.id!;
      const learningId = btn.dataset.learningId!;
      await sendBg({ type: 'dismiss-chore-learning', choreId: id, learningId });
      await loadChores();
    });
  });

  container.querySelectorAll<HTMLButtonElement>('.btn-apply-refine').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.id!;
      const pending = pendingRefinementByChoreId.get(id);
      if (!pending) return;
      const permSt = await getChorePermissionStatus(pending.updatedChore);
      if (!permSt.ready) {
        const req = await requestChorePermissions(pending.updatedChore, {
          precomputedStatus: permSt,
        });
        if (!req.granted) {
          showToast('New permissions were not granted — changes not saved.');
          return;
        }
      }
      await sendBg({ type: 'save-chore', chore: pending.updatedChore });
      pendingRefinementByChoreId.delete(id);
      feedbackDraftByChoreId.delete(id);
      feedbackOpenChoreId = null;
      showToast(`Saved feedback for "${pending.updatedChore.name}"!`);
      await loadChores();
    });
  });

  container.querySelectorAll<HTMLButtonElement>('.btn-discard-refine').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.id!;
      pendingRefinementByChoreId.delete(id);
      renderChoresList();
    });
  });
}

async function runChoreFromPopup(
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
        summary: entry?.summary || 'Simulation complete',
        actions,
      });
      showToast('Dry run complete (no browser changes made)');
    } else if (entry?.status === 'ok') {
      dryRunPreviewById.delete(choreId);
      showToast(entry.summary || 'Chore completed');
    } else {
      showToast(entry?.summary || 'Chore did not complete');
    }
    await Promise.all([loadChores(), refreshUndoBanner()]);
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err));
  } finally {
    triggerBtn.disabled = false;
    triggerBtn.innerHTML = prevHtml;
  }
}

function renderQuickImages(): void {
  const strip = $('quick-attachment-strip');
  if (quickImages.length === 0) {
    strip.classList.add('hidden');
    strip.innerHTML = '';
    return;
  }
  strip.classList.remove('hidden');
  strip.innerHTML = quickImages
    .map(
      (img) => `
      <div class="attachment-card">
        <img src="${escapeHtml(img.dataUrl)}" alt="${escapeHtml(img.name)}" class="attachment-thumb" />
        <div class="attachment-meta">
          <div class="attachment-name" title="${escapeHtml(img.name)}">${escapeHtml(img.name)}</div>
          <div class="attachment-size">${formatBytesCompact(img.sizeBytes)}</div>
        </div>
        <button type="button" class="attachment-remove" data-img-id="${escapeHtml(img.id)}" aria-label="Remove image">
          ${renderUiIcon('close', 12)}
        </button>
      </div>`,
    )
    .join('');

  strip.querySelectorAll<HTMLButtonElement>('.attachment-remove').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.imgId;
      quickImages = quickImages.filter((item) => item.id !== id);
      renderQuickImages();
    });
  });
}

async function addQuickImageFiles(files: FileList | File[]): Promise<void> {
  for (const file of Array.from(files)) {
    if (quickImages.length >= MAX_CHORE_IMAGES) {
      showToast(`Up to ${MAX_CHORE_IMAGES} images can be attached.`);
      break;
    }
    try {
      quickImages.push(await prepareImageAttachment(file));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  }
  renderQuickImages();
}

function updateQuickVoiceStatus(opts: {
  visible: boolean;
  isError?: boolean;
  text?: string;
  showOpenTabAction?: boolean;
}): void {
  const bar = $('quick-voice-status');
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
        ? '<button type="button" id="btn-quick-mic-tab" class="btn btn-xs">Allow Mic in Tab</button>'
        : ''
    }`;
  document.getElementById('btn-quick-mic-tab')?.addEventListener('click', async () => {
    await chrome.tabs.create({ url: chrome.runtime.getURL('dist/sidepanel.html#create') });
    window.close();
  });
}

function renderPendingDraft(): void {
  const box = $('quick-draft-preview');
  if (!pendingDraft) {
    box.classList.add('hidden');
    box.innerHTML = '';
    return;
  }

  const d = pendingDraft;
  const sched = formatScheduleSummary(
    {
      kind: d.schedule?.kind ?? 'manual',
      intervalMinutes: d.schedule?.intervalMinutes,
      timeOfDay: d.schedule?.timeOfDay,
      daysOfWeek: d.schedule?.daysOfWeek,
      waitForIdle: d.schedule?.waitForIdle,
    },
    d.eventTriggers,
  );
  const perms = [...(d.permissions ?? []), ...(d.hostPermissions ?? [])];

  box.classList.remove('hidden');
  box.innerHTML = `
    <div class="chore-card-top">
      <div class="chore-identity">
        ${renderChoreIconTile(d.icon, 18)}
        <div class="chore-title-wrap">
          <h3 class="chore-name">${escapeHtml(d.name)}</h3>
          <p class="chore-desc">${escapeHtml(d.description)}</p>
        </div>
      </div>
      <button id="btn-cancel-draft" class="btn btn-xs btn-icon" aria-label="Cancel">${renderUiIcon('close', 13)}</button>
    </div>
    <div class="chore-meta">
      <span class="pill pill-accent">${escapeHtml(sched)}</span>
      ${d.routine?.enabled ? `<span class="pill pill-success">${renderUiIcon('bolt', 12)} 0-token script</span>` : ''}
      ${perms.length > 0 ? `<span class="pill">Permissions: ${escapeHtml(perms.join(', '))}</span>` : ''}
    </div>
    <div class="chore-actions">
      <div class="chore-actions-left">
        <button id="btn-save-enable-draft" class="btn btn-primary btn-xs">Grant &amp; Enable</button>
        <button id="btn-save-paused-draft" class="btn btn-xs">Save Paused</button>
      </div>
      <div class="chore-actions-right">
        <button id="btn-edit-draft" class="btn btn-soft btn-xs">Customize</button>
      </div>
    </div>
  `;

  $('btn-cancel-draft').addEventListener('click', () => {
    pendingDraft = null;
    renderPendingDraft();
  });

  $('btn-save-enable-draft').addEventListener('click', async () => {
    if (!pendingDraft) return;
    const draftCopy = { ...pendingDraft };
    const req = await requestChorePermissions(
      {
        permissions: draftCopy.permissions ?? [],
        hostPermissions: draftCopy.hostPermissions ?? [],
      },
      {
        pendingAction: {
          kind: 'save-and-enable-chore',
          chore: { ...draftCopy, enabled: true },
        },
      },
    );
    const res = await sendBg<{ ok: boolean; chore?: Chore }>({
      type: 'save-chore',
      chore: { ...draftCopy, enabled: req.granted },
    });
    pendingDraft = null;
    renderPendingDraft();
    showToast(
      req.granted
        ? `Added & enabled "${res.chore?.name || 'chore'}"!`
        : 'Saved chore paused (permissions not granted).',
    );
    await loadChores();
  });

  $('btn-save-paused-draft').addEventListener('click', async () => {
    if (!pendingDraft) return;
    const res = await sendBg<{ ok: boolean; chore?: Chore }>({
      type: 'save-chore',
      chore: { ...pendingDraft, enabled: false },
    });
    pendingDraft = null;
    renderPendingDraft();
    showToast(`Saved "${res.chore?.name || 'chore'}" (paused)`);
    await loadChores();
  });

  $('btn-edit-draft').addEventListener('click', async () => {
    if (!pendingDraft) return;
    const res = await sendBg<{ ok: boolean; chore?: Chore }>({
      type: 'save-chore',
      chore: { ...pendingDraft, enabled: false },
    });
    pendingDraft = null;
    if (res?.chore?.id) {
      await openWorkspace(`edit:${res.chore.id}`);
    }
  });
}

async function loadActivity(): Promise<void> {
  const [histRes, auditRes] = await Promise.all([
    sendBg<{ ok: boolean; history?: ActionHistoryEntry[] }>({
      type: 'get-action-history',
      limit: 12,
    }),
    sendBg<AuditIndexEntry[]>({ type: 'get-audit-index' }),
  ]);

  const history = histRes?.history ?? [];
  const histEl = $('popup-history-list');
  if (history.length === 0) {
    histEl.innerHTML = `<div class="empty-state">No reversible browser actions recorded yet.</div>`;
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
          <div class="history-sub">${escapeHtml(item.choreName || item.toolName)} · ${relativeTime(item.timestamp)}</div>
        </div>
        ${
          item.undone
            ? '<span class="pill">Undone</span>'
            : `<button class="btn btn-xs btn-undo-item" data-action-id="${escapeHtml(item.id)}">Undo</button>`
        }
      </div>`;
      })
      .join('');

    histEl.querySelectorAll<HTMLButtonElement>('.btn-undo-item').forEach((btn) => {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        const res = await sendBg<{ ok: boolean; message?: string }>({
          type: 'undo-action',
          actionId: btn.dataset.actionId,
        });
        showToast(res?.message || (res?.ok ? 'Reverted!' : 'Undo failed'));
        await loadActivity();
      });
    });
  }

  const runs = (Array.isArray(auditRes) ? auditRes : []).slice(0, 8);
  const runsEl = $('popup-runs-list');
  if (runs.length === 0) {
    runsEl.innerHTML = `<div class="empty-state">No chore runs yet.</div>`;
  } else {
    runsEl.innerHTML = runs
      .map((r) => {
        const iconHtml = r.choreIcon
          ? `<span class="history-icon tone-${getChoreIconDef(r.choreIcon).tone}">${renderChoreIconSvg(r.choreIcon, 13)}</span>`
          : '';
        return `
      <div class="history-item">
        <div style="min-width:0">
          <div class="history-title history-title-row">${iconHtml}<span>${escapeHtml(r.choreName || 'Chore run')}</span>${r.dryRun ? '<span class="pill pill-accent">Dry Run</span>' : ''}</div>
          <div class="history-sub">${escapeHtml(r.summary)}</div>
          <div class="history-sub">${relativeTime(r.startedAt)} · ${r.executionMode === 'routine' ? '0 tokens (local)' : `${r.totalTokens ?? 0} tokens`}</div>
        </div>
        <span class="pill ${r.status === 'ok' ? 'pill-success' : r.status === 'error' ? 'pill-danger' : 'pill-warn'}">${escapeHtml(r.status)}</span>
      </div>`;
      })
      .join('');
  }
}

function switchTab(tab: 'chores' | 'activity'): void {
  currentTab = tab;
  document.querySelectorAll<HTMLButtonElement>('.nav-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tab);
  });
  $('view-chores').classList.toggle('hidden', tab !== 'chores');
  $('view-activity').classList.toggle('hidden', tab !== 'activity');
  if (tab === 'activity') {
    void loadActivity();
  }
}

async function init(): Promise<void> {
  document.querySelectorAll<HTMLButtonElement>('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      switchTab((btn.dataset.tab as 'chores' | 'activity') || 'chores');
    });
  });

  $('btn-open-panel').addEventListener('click', () => void openWorkspace());
  $('btn-browse-gallery').addEventListener('click', () => void openWorkspace('gallery'));
  $('btn-open-discover').addEventListener('click', () => void openWorkspace('discover'));
  $('btn-view-all-history').addEventListener('click', () => void openWorkspace('history'));
  $('btn-copy-debug-logs').addEventListener('click', async () => {
    const btn = $('btn-copy-debug-logs') as HTMLButtonElement;
    btn.disabled = true;
    try {
      const res = await sendBg<{ ok: boolean; bundle?: ChoresDebugBundle; error?: string }>({
        type: 'get-debug-bundle',
        maxRuns: 10,
      });
      if (!res?.ok || !res.bundle) {
        throw new Error(res?.error || 'Could not collect debug logs');
      }
      const md = formatDebugBundleMarkdown(res.bundle);
      await navigator.clipboard.writeText(md);
      showToast(`Copied debug report (${res.bundle.runs.length} runs, keys redacted)`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      btn.disabled = false;
    }
  });
  $('btn-options').addEventListener('click', () => chrome.runtime.openOptionsPage());
  $('btn-key-status').addEventListener('click', () => chrome.runtime.openOptionsPage());
  $('btn-open-artifacts').addEventListener('click', () => {
    void chrome.tabs.create({ url: chrome.runtime.getURL('dist/artifacts.html') });
  });

  $('btn-undo-banner').addEventListener('click', async () => {
    const top = activeUndoStack[0];
    const res = await sendBg<{ ok: boolean }>({
      type: 'action-toast-undo',
      ...(top?.id ? { toastId: top.id } : {}),
    });
    showToast(res?.ok ? 'Reverted last chore actions' : 'Nothing to undo');
    await Promise.all([refreshUndoBanner(), loadActivity()]);
  });

  $('btn-dismiss-banner').addEventListener('click', async () => {
    const top = activeUndoStack[0];
    await sendBg({
      type: 'action-toast-dismiss',
      ...(top?.id ? { toastId: top.id } : {}),
    });
    await refreshUndoBanner();
  });

  $('btn-undo-last').addEventListener('click', async () => {
    const res = await sendBg<{ ok: boolean; message?: string }>({ type: 'undo-chore-last-run' });
    showToast(res?.message || 'Reverted');
    await loadActivity();
  });

  $('btn-stop-run').addEventListener('click', async () => {
    await sendBg({ type: 'stop-run' });
    showToast('Stopping active run...');
  });

  $('btn-paused-enable').addEventListener('click', async () => {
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

  $('btn-paused-snooze').addEventListener('click', async () => {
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

  $('btn-paused-dismiss').addEventListener('click', async () => {
    const top = pausedNotices[0];
    if (!top) return;
    await sendBg({ type: 'dismiss-pause-reminder', choreId: top.choreId });
    await loadChores();
  });

  const quickMicBtn = $('btn-quick-mic') as HTMLButtonElement;
  if (!isVoiceDictationSupported()) {
    quickMicBtn.disabled = true;
    quickMicBtn.title = 'Voice dictation unavailable in this browser';
  } else {
    quickVoiceController = new VoiceDictationController({
      onStateChange: (listening) => {
        quickMicBtn.classList.toggle('btn-recording', listening);
        quickMicBtn.innerHTML = listening
          ? renderUiIcon('mic-stop', 13)
          : renderUiIcon('mic', 13);
        if (listening) {
          updateQuickVoiceStatus({ visible: true, text: 'Listening...' });
        } else if (!$('quick-voice-status').classList.contains('voice-error')) {
          updateQuickVoiceStatus({ visible: false });
        }
      },
      onTranscript: (finalChunk, interimText) => {
        const input = $('quick-create-input') as HTMLInputElement;
        if (finalChunk.trim()) {
          const existing = input.value;
          const spacer = existing.length > 0 && !/\s$/.test(existing) ? ' ' : '';
          input.value = `${existing}${spacer}${finalChunk.trim()}`;
        }
        updateQuickVoiceStatus({
          visible: true,
          text: interimText.trim() ? `Listening: "${interimText.trim()}"` : 'Listening...',
        });
      },
      onError: (msg, code) => {
        updateQuickVoiceStatus({
          visible: true,
          isError: true,
          text: msg,
          showOpenTabAction: code === 'not-allowed' || code === 'service-not-allowed',
        });
      },
    });
    quickMicBtn.addEventListener('click', async () => {
      const permState = await checkMicrophonePermissionState();
      if (permState === 'prompt') {
        showToast('Opening tab to allow microphone once...');
        await chrome.tabs.create({
          url: chrome.runtime.getURL('dist/sidepanel.html#mic-setup'),
        });
        return;
      }
      updateQuickVoiceStatus({ visible: false });
      quickVoiceController?.toggle();
    });
  }

  $('btn-quick-image').addEventListener('click', () => {
    ($('quick-image-file') as HTMLInputElement).click();
  });
  $('quick-image-file').addEventListener('change', async (ev) => {
    const input = ev.target as HTMLInputElement;
    if (input.files && input.files.length > 0) {
      await addQuickImageFiles(input.files);
    }
    input.value = '';
  });
  $('quick-create-input').addEventListener('paste', async (ev) => {
    const files = extractImageFilesFromClipboard((ev as ClipboardEvent).clipboardData);
    if (files.length > 0) {
      ev.preventDefault();
      await addQuickImageFiles(files);
    }
  });

  $('quick-create-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    quickVoiceController?.stop();
    const input = $('quick-create-input') as HTMLInputElement;
    const desc = input.value.trim();
    if (!desc && quickImages.length === 0) {
      showToast('Describe a chore, speak into your mic, or attach an image.');
      return;
    }
    const btn = $('btn-quick-draft') as HTMLButtonElement;
    btn.disabled = true;
    btn.textContent = 'Drafting...';
    try {
      const res = await sendBg<{ ok: boolean; draft?: ChoreDraft; error?: string }>({
        type: 'draft-chore',
        description: desc,
        attachments: quickImages.map((img) => ({
          name: img.name,
          mimeType: img.mimeType,
          dataUrl: img.dataUrl,
        })),
      });
      if (!res?.ok || !res.draft) {
        throw new Error(res?.error || 'Could not draft chore');
      }
      pendingDraft = res.draft;
      input.value = '';
      quickImages = [];
      renderQuickImages();
      updateQuickVoiceStatus({ visible: false });
      renderPendingDraft();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      btn.disabled = false;
      btn.innerHTML = `${renderUiIcon('sparkles', 13)} Draft`;
    }
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === 'chores-updated' || msg?.type === 'action-history-updated') {
      void loadChores();
      void refreshUndoBanner();
      if (currentTab === 'activity') {
        void loadActivity();
      }
    } else if (msg?.type === 'agent-log' && msg.status) {
      applyLiveRunStatus(msg.status);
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

  statusPollTimer = window.setInterval(() => {
    void refreshRunningStatus();
  }, 1500);
  alarmRefreshTimer = window.setInterval(() => {
    if (currentTab === 'chores') {
      void refreshChoreAlarms().then(() => renderChoresList());
    }
  }, 30_000);
  window.addEventListener('pagehide', () => {
    quickVoiceController?.stop();
    cardVoiceController?.stop();
    if (statusPollTimer) window.clearInterval(statusPollTimer);
    if (alarmRefreshTimer) window.clearInterval(alarmRefreshTimer);
  });
}

void init();
