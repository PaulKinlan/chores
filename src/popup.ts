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
  formatNextRunLabel,
  normalizeDryRunActions,
  resolveActiveUndoToasts,
  type DryRunActionItem,
} from './ui-format';
import {
  ACTIVE_UNDO_TOASTS_KEY,
  dismissUndoToastById,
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
let feedbackOpenChoreId: string | null = null;
let feedbackDraftByChoreId = new Map<string, string>();
let pendingRefinementByChoreId = new Map<
  string,
  { updatedChore: Chore; changeSummary: string; routineUpdated: boolean }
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

function escapeHtml(text: string): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function relativeTime(ts?: number): string {
  if (!ts) return 'Never run';
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return `${Math.round(diffHr / 24)}d ago`;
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
  const badge = $('btn-key-status');
  if (hasKey) {
    badge.className = 'pill pill-success';
    badge.textContent = `${cfg.provider} ready`;
    badge.title = `Active model: ${cfg.model}. Click to change in Settings.`;
  } else {
    badge.className = 'pill pill-warn';
    badge.textContent = 'Set API key';
    badge.title = 'Add an API key for AI chores (0-token scripts still work without a key)';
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

async function advanceUndoToastStack(dismissedId: string, clearBadgeIfEmpty: boolean): Promise<void> {
  const remaining = dismissUndoToastById(activeUndoStack, dismissedId);
  if (remaining.length > 0) {
    const nextTop = remaining[0];
    const patch: Record<string, unknown> = {
      [ACTIVE_UNDO_TOASTS_KEY]: remaining,
      activeUndoToast: nextTop,
    };
    if (nextTop.snapshot) {
      patch.lastSortSnapshot = nextTop.snapshot;
    }
    await chrome.storage.local.set(patch);
  } else {
    await chrome.storage.local.remove(ACTIVE_UNDO_TOASTS_KEY);
    if (clearBadgeIfEmpty) {
      await sendBg({ type: 'action-toast-dismiss' });
    }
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

async function refreshRunningStatus(): Promise<void> {
  try {
    const res = await sendBg<{ active: boolean; status?: { stepLabel?: string; lastTitle?: string } }>({
      type: 'get-run-status',
    });
    const banner = $('running-banner');
    if (res?.active) {
      const label = res.status?.stepLabel || res.status?.lastTitle || 'Running chore...';
      $('running-banner-text').textContent = label;
      banner.classList.remove('hidden');
    } else {
      banner.classList.add('hidden');
    }
  } catch {
    // ignore
  }
}

function computeTomorrowMorningMs(now = Date.now()): number {
  const d = new Date(now);
  d.setDate(d.getDate() + 1);
  d.setHours(9, 0, 0, 0);
  return d.getTime();
}

function formatResumeLabel(resumeAt?: number): string | null {
  if (!resumeAt || resumeAt <= Date.now()) return null;
  const label = formatNextRunLabel(resumeAt);
  return label ? label.replace(/^Next\s+/i, 'Resumes ') : null;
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
      const choreExt = chore as Chore & {
        autoPausedReason?: string;
        consecutiveErrors?: number;
      };
      const autoPausedReason =
        typeof choreExt.autoPausedReason === 'string' ? choreExt.autoPausedReason.trim() : '';

      const autoPauseBannerHtml = autoPausedReason
        ? `<div class="chore-autopause-banner" role="status">${renderChoreIconSvg('shield', 13)}<div><strong>Auto-paused:</strong> ${escapeHtml(autoPausedReason)}</div></div>`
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
                placeholder="Tell AI how to adjust this chore (e.g. Don't group jetski tabs ever)"
                value="${escapeHtml(feedbackDraftByChoreId.get(chore.id) || '')}"
              />
              <button type="button" class="btn btn-xs btn-icon btn-card-mic" data-id="${escapeHtml(chore.id)}" title="Speak feedback into microphone" aria-label="Speak feedback">
                ${renderUiIcon('mic', 13)}
              </button>
              <button type="submit" class="btn btn-primary btn-xs btn-card-refine" data-id="${escapeHtml(chore.id)}">
                ${renderUiIcon('sparkles', 12)} Update
              </button>
            </form>
            <div class="voice-status-bar hidden card-voice-status" data-id="${escapeHtml(chore.id)}"></div>
            ${
              pendingRefine
                ? `<div class="chore-last-run status-dryrun" style="margin-top:6px">
                    <strong>Proposed update:</strong> ${escapeHtml(pendingRefine.changeSummary)}
                    <div class="chore-actions-right" style="margin-top:6px">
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
        lastRunHtml = `<div class="chore-last-run ${cls}">${escapeHtml(chore.lastSummary)} <span style="opacity:0.75">(${relativeTime(chore.lastRunAt)})</span></div>`;
      }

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
          <div class="chore-meta">
            <span class="pill">${escapeHtml(scheduleLabel)}</span>
            ${nextRunLabel ? `<span class="pill pill-next">${renderChoreIconSvg('hourglass', 11)} ${escapeHtml(nextRunLabel)}</span>` : ''}
            ${resumeLabel ? `<span class="pill pill-warn">${renderChoreIconSvg('hourglass', 11)} ${escapeHtml(resumeLabel)}</span>` : ''}
            ${isRoutine ? `<span class="pill pill-success">${renderUiIcon('bolt', 12)} ${chore.routine?.fallbackToAgent !== false ? '0-token + AI' : '0-token'}</span>` : ''}
            ${autoPausedReason ? `<span class="pill pill-danger">Auto-paused</span>` : ''}
            ${
              missingPerms.length > 0
                ? `<span class="pill pill-warn">Needs: ${escapeHtml(missingPerms.join(', '))}</span>`
                : ''
            }
          </div>
          ${autoPauseBannerHtml}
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
    micBtn.addEventListener('click', () => {
      const id = micBtn.dataset.id!;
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

  container.querySelectorAll<HTMLFormElement>('.inline-feedback-form').forEach((form) => {
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      cardVoiceController?.stop();
      const id = form.dataset.id!;
      const input = form.querySelector<HTMLInputElement>('.inline-feedback-input');
      const feedback = (input?.value || '').trim();
      if (!feedback) {
        showToast('Type or speak feedback first.');
        return;
      }
      const btn = form.querySelector<HTMLButtonElement>('.btn-card-refine')!;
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
          feedback,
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
        btn.innerHTML = `${renderUiIcon('sparkles', 12)} Update`;
      }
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
    const res = await sendBg<{ ok: boolean }>({ type: 'action-toast-undo' });
    if (top) {
      await advanceUndoToastStack(top.id, false);
    }
    showToast(res?.ok ? 'Reverted last chore actions' : 'Nothing to undo');
    await Promise.all([refreshUndoBanner(), loadActivity()]);
  });

  $('btn-dismiss-banner').addEventListener('click', async () => {
    const top = activeUndoStack[0];
    if (top) {
      await advanceUndoToastStack(top.id, true);
    } else {
      await sendBg({ type: 'action-toast-dismiss' });
    }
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
    quickMicBtn.addEventListener('click', () => {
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
    }
  });
  chrome.permissions?.onAdded?.addListener(() => void loadChores());
  chrome.permissions?.onRemoved?.addListener(() => void loadChores());

  await Promise.all([refreshApiKeyBadge(), refreshUndoBanner(), refreshRunningStatus(), loadChores()]);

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
