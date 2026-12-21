/**
 * Chores MV3 Service Worker
 *
 * Orchestrates user-defined recurring, event-driven, and manual browser chores:
 *   1. Seeds curated starter chores on first install (paused until user enables).
 *   2. Syncs per-chore Chrome alarms (`chore:<id>`) for interval, daily, and weekly runs.
 *   3. Enforces per-chore permission scoping (`granted ∩ chore.permissions`), idle gating,
 *      and dry-run simulation across both LLM agent runs and zero-token local scripts.
 *   4. Executes zero-token `code_mode` routines directly in the MV3 sandbox (even without
 *      an API key!) with optional automatic fallback to the Pi SDK LLM agent loop.
 *   5. Records full OPFS audit traces + reversible Action History tagged per chore.
 */

import { buildToolSet, buildCodeModeToolSet } from './tools';
import { toPiAgentTools } from './tools/define';
import { getEnabledProviderToolNames } from './provider-tools';
import {
  createExtensionModels,
  resolveExtensionModel,
  runPiAgentLoop,
  estimateFallbackCost,
  type PiAgentHooks,
} from './pi-runtime';
import {
  getConfig,
  getStaticConfig,
  activeKey,
  isLocalProvider,
  type Config,
  type Provider,
  type StaticConfig,
} from './config';
import { checkChromeAiAvailability, isChromeAiUsable } from './chrome-ai-provider';
import {
  writeAudit,
  getAuditIndex,
  getAuditEntry,
  clearAudit,
  newRunId,
  type AuditEntry,
  type AuditToolCall,
} from './audit';
import {
  getArtifact,
  deleteArtifact,
  clearArtifacts,
  listArtifacts,
} from './artifacts';
import { startEvents } from './events/dispatcher';
import {
  drainEventsBatch,
  enqueueEvent,
  MAX_EVENTS_PER_BATCH,
} from './events/queue';
import { recordToolMutationFromCall } from './events/mutation-guard';
import {
  isAuthorizedExtensionSender,
  isAllowedContentScriptMessage,
  checkMessagePolicy,
} from './security/message-guard';
import {
  activateStartupCooldown,
  checkEventRunCircuitBreaker,
  startServiceWorkerKeepalive,
} from './lifecycle';
import { sanitizeUntrustedText, wrapUntrustedBrowserData } from './security/untrusted';
import { readStateValue, writeStateValue, resolveStateKey } from './storage/state-keys';
import {
  setCurrentRunId,
  setCurrentChoreContext,
  undoActionById,
  undoLastRun,
  listActionHistory,
} from './action-history';
import {
  emitAgentLog,
  createRunStreamLogger,
  getLiveLogs,
  clearLiveLogs,
  registerActiveRun,
  unregisterActiveRun,
  updateActiveRunContext,
  getActiveRunMeta,
  abortActiveRun,
  reconcileStaleRunStatus,
  type RunContextSummary,
} from './logger';
import {
  setActiveRunToolContext,
  clearActiveRunToolContext,
  handleCodeModeToolCall,
  handleCodeModeChromeCall,
  handleCodeModeLog,
  buildRuntimeCodeModePrompt,
  executeCodeMode,
  tryRunSavedEventScripts,
} from './code-mode';
import {
  setActiveChoreIdForRoutineTool,
  setRoutineSandboxValidator,
} from './tools/chore-save-routine';
import {
  setActiveChoreIdForLearningTool,
  setRecordLearningHandler,
} from './tools/chore-record-learning';
import {
  ACTIVE_UNDO_TOASTS_KEY,
  dismissUndoToastById,
  type ActiveUndoToast,
  type SortSnapshot,
} from './undo-toast';
import {
  setChromeBridgeDryRun,
  getChromeBridgeDryRun,
  setChromeBridgeAllowedPermissions,
  getChromeBridgeAllowedPermissions,
} from './chrome-bridge';
import {
  CHORES_STORAGE_KEY,
  clearPendingPermissionAction,
  getPendingPermissionAction,
  listChores,
  getChore,
  normalizeChore,
  saveChore,
  deleteChore,
  setChoreEnabled,
  markChorePauseReminderState,
  addChoreAdvice,
  removeChoreAdvice,
  addChorePendingLearning,
  approveChorePendingLearning,
  dismissChorePendingLearning,
  recordChoreRunResult,
  rollbackChoreRoutine,
  getChorePermissionStatus,
  parseImportedChoresJson,
  type Chore,
} from './chores';
import {
  ensureDefaultChoresSeeded,
  upgradeGalleryChoresWithoutRoutines,
} from './chore-seeding';
import {
  choreAlarmName,
  parseChoreAlarmName,
  parseChoreResumeAlarmName,
  parseChorePausedReminderAlarmName,
  formatPausedDuration,
  formatScheduleSummary,
  syncChoreAlarm,
  syncAllChoreAlarms,
  shouldSkipChoreIntervalAlarm,
  recordChoreScheduledRunAt,
  getChoreLastScheduledRunAt,
} from './chore-scheduler';
import {
  DEFAULT_GUARDRAILS,
  loadGuardrails,
  checkDailyBudget,
  checkPerChoreEventRateLimit,
  shouldDedupeQueuedRun,
  evaluateConsecutiveFailure,
} from './chore-guardrails';
import {
  draftChoreFromDescription,
  compileChoreToRoutine,
  refineChoreWithFeedback,
  discoverWorkflowsWithAI,
} from './chore-ai';
import {
  analyzeBrowserPatterns,
  deriveUndoLearningSuggestion,
  extractDomainsFromText,
  listInteractionSignals,
  recordInteractionSignal,
} from './chore-discovery';
import { CHORE_GALLERY } from './chore-gallery';
import { assembleDebugBundle } from './debug-bundle';

const BOOT_SWEEP_ALARM = '__chores_boot_sweep';

interface QueuedChoreRun {
  choreId: string;
  choreOverride?: Chore;
  trigger: AuditEntry['trigger'];
  customUserMessage?: string;
  triggerEvent?: { at: number; source: string; payload: unknown };
  dryRun?: boolean;
  resolve: (entry: AuditEntry) => void;
  reject: (err: unknown) => void;
}

const runQueue: QueuedChoreRun[] = [];
let isProcessingRunQueue = false;

// Validate agent-authored or AI-refined routines inside the MV3 sandbox against a
// dry-run scoped toolset before persisting them onto a chore.
async function validateRoutineInSandbox(chore: Chore, code: string): Promise<{ ok: boolean; error?: string }> {
  const dryRunTools = await buildCodeModeToolSet(chore.prompt, {
    allowedPermissions: chore.permissions,
    dryRun: true,
  });
  const prevBridgeDryRun = getChromeBridgeDryRun();
  const prevAllowedPerms = getChromeBridgeAllowedPermissions();
  setChromeBridgeDryRun(true);
  setChromeBridgeAllowedPermissions(chore.permissions);
  try {
    const outcome = await executeCodeMode({
      code,
      input: {
        choreId: chore.id,
        choreName: chore.name,
        trigger: 'manual',
        dryRun: true,
        settings: chore.settings ?? {},
        advice: (chore.adviceLog ?? []).map((a) => a.text),
        event: null,
        now: Date.now(),
      },
      timeoutMs: 15_000,
      maxToolCalls: 40,
      runContext: {
        runId: `validate_${Date.now()}`,
        tools: dryRunTools,
        allowedPermissions: chore.permissions,
      },
    });
    if (!outcome.ok) {
      return { ok: false, error: outcome.error || 'Sandbox execution failed.' };
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    setChromeBridgeDryRun(prevBridgeDryRun);
    setChromeBridgeAllowedPermissions(prevAllowedPerms);
  }
}

setRoutineSandboxValidator(async ({ choreId, code }) => {
  const targetChore = await getChore(choreId);
  if (!targetChore) {
    return { ok: false, error: `Chore '${choreId}' not found.` };
  }
  return await validateRoutineInSandbox(targetChore, code);
});

setRecordLearningHandler(async ({ choreId, text, reason, evidence }) => {
  const res = await addChorePendingLearning(choreId, { text, reason, evidence });
  if (res.added) {
    chrome.runtime.sendMessage({ type: 'chores-updated', choreId }).catch(() => {});
  }
  return { ok: Boolean(res.chore), suggestionId: res.suggestionId };
});

async function syncAllSchedules(forceReset = false): Promise<void> {
  try {
    const chores = await listChores();
    await syncAllChoreAlarms(chores, forceReset);
  } catch (err) {
    console.warn('[Chores] Failed to sync chore alarms:', err);
  }
}

async function runBootChores(): Promise<void> {
  try {
    const chores = await listChores();
    const bootChores = chores.filter(
      (c) =>
        c.enabled &&
        (c.schedule.runOnStartup || Boolean(c.routine?.enabled && c.routine.runOnBoot)),
    );
    for (const chore of bootChores) {
      const permSt = await getChorePermissionStatus(chore);
      if (!permSt.ready) continue;
      void queueChoreRun({
        choreId: chore.id,
        trigger: 'startup',
      }).catch((err) =>
        console.warn(`[Chores] Boot chore '${chore.name}' failed:`, err),
      );
    }
  } catch (err) {
    console.warn('[Chores] boot sweep failed:', err);
  }
}

// ─── Lifecycle ─────────────────────────────────────────────────────

chrome.runtime.onInstalled.addListener(async (details) => {
  await ensureDefaultChoresSeeded();
  const upgraded = await upgradeGalleryChoresWithoutRoutines();
  if (upgraded > 0) {
    log(`Upgraded ${upgraded} installed gallery chore(s) with 0-token code_mode scripts.`);
  }
  await syncAllSchedules(true);
  await startEvents(handleDispatchedEvent, fastPathEventRunner).catch(() => {});

  if (details.reason === 'install') {
    const cfg = await getConfig();
    if (!cfg.onboarded) {
      log('Installed Chores with starter templates ready.');
    }
  } else if (details.reason === 'update') {
    void runBootChores();
  }
});

chrome.runtime.onStartup.addListener(async () => {
  const cooldownMs = 10_000;
  await activateStartupCooldown(cooldownMs);
  await upgradeGalleryChoresWithoutRoutines();
  await syncAllSchedules(false);
  await startEvents(handleDispatchedEvent, fastPathEventRunner).catch(() => {});

  // Use a durable MV3 alarm instead of setTimeout so boot chores still fire if SW suspends
  try {
    await chrome.alarms?.create(BOOT_SWEEP_ALARM, { when: Date.now() + cooldownMs + 500 });
  } catch {
    setTimeout(() => {
      void runBootChores();
    }, cooldownMs + 500);
  }
});

chrome.alarms?.onAlarm?.addListener(async (alarm) => {
  // 0. Durable boot sweep alarm (`__chores_boot_sweep`)
  if (alarm.name === BOOT_SWEEP_ALARM) {
    await runBootChores();
    return;
  }

  // 1. Timed auto-resume alarm (`chore-resume:<id>`)
  const resumeChoreId = parseChoreResumeAlarmName(alarm.name);
  if (resumeChoreId) {
    const chore = await getChore(resumeChoreId);
    if (!chore || chore.enabled) {
      await chrome.alarms.clear(alarm.name);
      return;
    }
    const permSt = await getChorePermissionStatus(chore);
    if (!permSt.ready) {
      log(`Skipped auto-resume for '${chore.name}' — missing permissions.`);
      return;
    }
    const resumed = await setChoreEnabled(chore.id, true);
    if (resumed) {
      await syncChoreAlarm(resumed, true);
      startEvents(handleDispatchedEvent, fastPathEventRunner).catch(() => {});
      chrome.runtime.sendMessage({ type: 'chores-updated', choreId: resumed.id }).catch(() => {});
      log(`Auto-resumed snoozed chore '${resumed.name}'.`);
      try {
        if (chrome.notifications?.create) {
          await chrome.notifications.create(`chore-resumed-${resumed.id}-${Date.now()}`, {
            type: 'basic',
            iconUrl: chrome.runtime.getURL('icon-128.png'),
            title: `Chore resumed: ${resumed.name}`,
            message: `Your snooze ended, so "${resumed.name}" is back on its schedule (${formatScheduleSummary(resumed.schedule, resumed.eventTriggers)}).`,
          });
        }
      } catch {
        // ignore notification errors
      }
    }
    return;
  }

  // 2. Proactive missed-schedule reminder (`chore-paused-reminder:<id>`)
  const reminderChoreId = parseChorePausedReminderAlarmName(alarm.name);
  if (reminderChoreId) {
    const chore = await getChore(reminderChoreId);
    if (
      !chore ||
      chore.enabled ||
      chore.schedule.kind === 'manual' ||
      chore.autoPausedReason ||
      !chore.pausedAt ||
      (chore.resumeAt && chore.resumeAt > Date.now()) ||
      (chore.pauseReminderSentAt && chore.pauseReminderSentAt >= chore.pausedAt) ||
      (chore.pauseReminderDismissedAt && chore.pauseReminderDismissedAt >= chore.pausedAt)
    ) {
      await chrome.alarms.clear(alarm.name);
      return;
    }

    const guardrailsCfg = await loadGuardrails();
    if (!guardrailsCfg.pauseRemindersEnabled) {
      return;
    }

    const now = Date.now();
    await markChorePauseReminderState(chore.id, { sentAt: now });
    const ago = formatPausedDuration(chore.pausedAt, now);
    const schedLabel = formatScheduleSummary(chore.schedule, chore.eventTriggers);
    const msg = `Your schedule for "${chore.name}" (${schedLabel}) is turned off (paused ${ago}), so the task couldn't run.`;

    await writeAudit({
      runId: newRunId(),
      startedAt: now,
      finishedAt: now,
      trigger: 'alarm',
      status: 'skipped',
      provider: 'schedule-paused',
      model: 'none',
      summary: msg,
      toolCalls: [],
      tokens: { input: 0, output: 0, estimatedCost: 0 },
      choreId: chore.id,
      choreName: chore.name,
      choreIcon: chore.icon,
    });
    chrome.runtime.sendMessage({ type: 'chores-updated', choreId: chore.id }).catch(() => {});

    try {
      if (chrome.notifications?.create) {
        await chrome.notifications.create(`paused-reminder:${chore.id}`, {
          type: 'basic',
          iconUrl: chrome.runtime.getURL('icon-128.png'),
          title: `Schedule paused: ${chore.name}`,
          message: msg,
          buttons: [{ title: 'Turn Back On' }, { title: 'Keep Paused' }],
        });
      }
    } catch {
      // ignore notification errors
    }
    return;
  }

  // 3. Regular scheduled chore run (`chore:<id>`)
  const choreId = parseChoreAlarmName(alarm.name);
  if (!choreId) return;

  const chore = await getChore(choreId);
  if (!chore || !chore.enabled || chore.schedule.kind === 'manual') {
    await chrome.alarms.clear(alarm.name);
    return;
  }

  // Guard against Chrome catch-up wake jitter on interval schedules
  if (chore.schedule.kind === 'interval') {
    const lastScheduled = await getChoreLastScheduledRunAt(chore.id);
    const guard = shouldSkipChoreIntervalAlarm({
      schedule: chore.schedule,
      lastScheduledRunAt: lastScheduled,
    });
    if (guard.skip) {
      log(
        `Skipping premature alarm for '${chore.name}' (${guard.elapsedSec ?? 0}s since last scheduled run).`,
      );
      return;
    }
  }

  await recordChoreScheduledRunAt(chore.id, Date.now());
  await queueChoreRun({ choreId: chore.id, trigger: 'alarm' });

  // Daily and weekly alarms are one-shot exact timestamps; schedule next occurrence now
  if (chore.schedule.kind === 'daily' || chore.schedule.kind === 'weekly') {
    const refreshed = await getChore(chore.id);
    if (refreshed) {
      await syncChoreAlarm(refreshed, true);
    }
  }
});

// Keyboard shortcuts (run-chore-1, run-chore-2, run-chore-3)
chrome.commands?.onCommand?.addListener(async (command) => {
  const chores = await listChores();
  const match = chores.find((c) => c.shortcutSlot === command);
  if (!match) {
    log(`Shortcut '${command}' pressed, but no chore is assigned to it.`);
    return;
  }
  void queueChoreRun({
    choreId: match.id,
    trigger: 'manual',
    customUserMessage: `Triggered via keyboard shortcut (${command}). Run immediately.`,
  }).catch((err) => console.warn('[Chores] command trigger failed:', err));
});

// React to chore changes in storage (keep alarms & event listeners in sync)
chrome.storage?.onChanged?.addListener((changes, areaName) => {
  if (areaName === 'local' && changes[CHORES_STORAGE_KEY]) {
    void syncAllSchedules(false);
  }
});

// Complete staged enable / save-and-enable actions immediately when Chrome grants
// optional permissions (essential because Chrome destroys popups when showing the
// native permission prompt, so the popup's post-request code never runs).
chrome.permissions?.onAdded?.addListener(() => {
  void (async () => {
    try {
      const pending = await getPendingPermissionAction();
      if (!pending) return;

      if (pending.kind === 'enable-chore') {
        const chore = await getChore(pending.choreId);
        if (!chore) {
          await clearPendingPermissionAction();
          return;
        }
        const status = await getChorePermissionStatus(chore);
        if (!status.ready) return;

        await clearPendingPermissionAction();
        if (!chore.enabled) {
          const updated = await setChoreEnabled(chore.id, true);
          if (updated) {
            await syncChoreAlarm(updated, true);
            startEvents(handleDispatchedEvent, fastPathEventRunner).catch(() => {});
            chrome.runtime.sendMessage({ type: 'chores-updated', choreId: updated.id }).catch(() => {});
            log(`Auto-enabled chore '${updated.name}' after permissions were granted.`);
          }
        }
      } else if (pending.kind === 'save-and-enable-chore') {
        const candidate = normalizeChore({ ...pending.chore, enabled: true });
        const status = await getChorePermissionStatus(candidate);
        if (!status.ready) return;

        await clearPendingPermissionAction();
        const saved = await saveChore(candidate);
        await syncChoreAlarm(saved, true);
        startEvents(handleDispatchedEvent, fastPathEventRunner).catch(() => {});
        chrome.runtime.sendMessage({ type: 'chores-updated', choreId: saved.id }).catch(() => {});
        log(`Auto-saved & enabled chore '${saved.name}' after permissions were granted.`);
      }
    } catch (err) {
      console.warn('[Chores] Failed to complete pending permission action:', err);
    }
  })();
});

// Initial boot reconciliation
void ensureDefaultChoresSeeded()
  .then(() => upgradeGalleryChoresWithoutRoutines())
  .then(() => syncAllSchedules(false));
void reconcileStaleRunStatus();

chrome.notifications?.onClicked?.addListener((notificationId) => {
  if (notificationId.startsWith('artifact-')) {
    const artifactId = notificationId.replace('artifact-', '');
    chrome.tabs.create({
      url: chrome.runtime.getURL(`dist/artifacts.html?id=${artifactId}`),
    });
  } else if (notificationId.startsWith('paused-reminder:')) {
    chrome.notifications?.clear?.(notificationId).catch?.(() => {});
    chrome.tabs.create({
      url: chrome.runtime.getURL('dist/sidepanel.html'),
    });
  }
});

chrome.notifications?.onButtonClicked?.addListener(async (notificationId, buttonIndex) => {
  if (!notificationId.startsWith('paused-reminder:')) return;
  const choreId = notificationId.slice('paused-reminder:'.length);
  chrome.notifications?.clear?.(notificationId).catch?.(() => {});
  if (!choreId) return;

  if (buttonIndex === 0) {
    const chore = await getChore(choreId);
    if (!chore) return;
    const permSt = await getChorePermissionStatus(chore);
    if (!permSt.ready) {
      await chrome.tabs.create({
        url: chrome.runtime.getURL(`dist/sidepanel.html#edit:${choreId}`),
      });
      return;
    }
    const updated = await setChoreEnabled(choreId, true);
    if (updated) {
      await syncChoreAlarm(updated, true);
      startEvents(handleDispatchedEvent, fastPathEventRunner).catch(() => {});
      chrome.runtime.sendMessage({ type: 'chores-updated', choreId: updated.id }).catch(() => {});
      log(`Re-enabled paused chore '${updated.name}' from notification.`);
    }
  } else if (buttonIndex === 1) {
    await markChorePauseReminderState(choreId, { dismissedAt: Date.now() });
    const refreshed = await getChore(choreId);
    if (refreshed) {
      await syncChoreAlarm(refreshed, false);
    }
    chrome.runtime.sendMessage({ type: 'chores-updated', choreId }).catch(() => {});
  }
});

// ─── Event Routing to Subscribed Chores ────────────────────────────

const handleDispatchedEvent = async (ev?: {
  at: number;
  source: string;
  payload: unknown;
}): Promise<void> => {
  if (!ev) return;
  const chores = await listChores();
  // Routine-enabled chores already executed via fastPathEventRunner above; avoid duplicate runs.
  const matching = chores.filter(
    (c) =>
      c.enabled &&
      Array.isArray(c.eventTriggers) &&
      c.eventTriggers.includes(ev.source) &&
      !(c.routine?.enabled && c.routine.code.trim()),
  );
  for (const chore of matching) {
    void queueChoreRun({
      choreId: chore.id,
      trigger: 'event',
      triggerEvent: ev,
    }).catch((err) => console.warn(`[Chores] Event run for '${chore.name}' failed:`, err));
  }
};

const fastPathEventRunner = async (ev: {
  at: number;
  source: string;
  payload: unknown;
}) => {
  // 1. Run any enabled event-triggered chore's zero-token local script directly (0 LLM tokens)
  const chores = await listChores();
  const matchingRoutineChores = chores.filter(
    (c) =>
      c.enabled &&
      Array.isArray(c.eventTriggers) &&
      c.eventTriggers.includes(ev.source) &&
      Boolean(c.routine?.enabled && c.routine.code.trim()),
  );

  let allHandled = matchingRoutineChores.length > 0;
  for (const chore of matchingRoutineChores) {
    try {
      const entry = await queueChoreRun({
        choreId: chore.id,
        trigger: 'event',
        triggerEvent: ev,
      });
      if (entry.status === 'error') {
        allHandled = false;
      }
    } catch {
      allHandled = false;
    }
  }

  // If every matching event chore ran its own pipeline above (and no non-routine chore also subscribes),
  // consume the event so handleDispatchedEvent doesn't duplicate the run.
  const hasNonRoutineSubscriber = chores.some(
    (c) =>
      c.enabled &&
      Array.isArray(c.eventTriggers) &&
      c.eventTriggers.includes(ev.source) &&
      !(c.routine?.enabled && c.routine.code.trim()),
  );
  if (allHandled && !hasNonRoutineSubscriber) {
    return { handled: true, scriptName: matchingRoutineChores.map((c) => c.id).join(',') };
  }

  // 2. Also run any agent-saved standalone `code_mode` event scripts (`__pib_saved_scripts`)
  return await tryRunSavedEventScripts(ev, async () => {
    return await buildCodeModeToolSet('');
  });
};

startEvents(handleDispatchedEvent, fastPathEventRunner).catch((err) => {
  console.warn('[Chores] events bootstrap failed:', err);
});

// ─── Extension UI RPC Router ───────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.target === 'offscreen') return false;

  if (isAllowedContentScriptMessage(sender, chrome.runtime.id, msg)) {
    const rawMsg = msg as { channel: string; payload?: unknown; wakeNow?: boolean };
    const safeChannel = sanitizeUntrustedText(rawMsg.channel, 64);
    const safePayload = {
      channel: safeChannel,
      tabId: sender.tab?.id ?? null,
      url: sanitizeUntrustedText(sender.tab?.url || sender.url || '', 300),
      data: rawMsg.payload ?? null,
    };
    (async () => {
      try {
        await enqueueEvent({
          at: Date.now(),
          source: 'contentScript.message',
          triggersRun: rawMsg.wakeNow === true,
          payload: safePayload,
        });
        sendResponse({ ok: true, queued: true });
      } catch (err) {
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    })();
    return true;
  }

  if (
    !isAuthorizedExtensionSender(
      sender,
      chrome.runtime.id,
      chrome.runtime.getURL(''),
    )
  ) {
    sendResponse({ error: 'Unauthorized message sender' });
    return false;
  }

  (async () => {
    try {
      const msgType = typeof msg?.type === 'string' ? msg.type : '';
      const cfg = await getConfig();
      const policy = checkMessagePolicy(msgType, cfg.ui);
      if (!policy.allowed) {
        sendResponse({ error: policy.error });
        return;
      }

      if (msgType === 'list-chores') {
        await ensureDefaultChoresSeeded();
        const chores = await listChores();
        sendResponse({ ok: true, chores });
      } else if (msgType === 'get-chore') {
        const chore = await getChore(String(msg.choreId || ''));
        sendResponse({ ok: Boolean(chore), chore });
      } else if (msgType === 'save-chore') {
        await clearPendingPermissionAction();
        const saved = await saveChore(msg.chore);
        await syncChoreAlarm(saved, true);
        startEvents(handleDispatchedEvent, fastPathEventRunner).catch(() => {});
        sendResponse({ ok: true, chore: saved });
      } else if (msgType === 'delete-chore') {
        const choreId = String(msg.choreId || '');
        const deleted = await deleteChore(choreId);
        await syncAllSchedules(false);
        sendResponse({ ok: deleted });
      } else if (msgType === 'toggle-chore') {
        await clearPendingPermissionAction();
        const choreId = String(msg.choreId || '');
        const enabled = Boolean(msg.enabled);
        const resumeAt =
          typeof msg.resumeAt === 'number' && Number.isFinite(msg.resumeAt)
            ? msg.resumeAt
            : msg.resumeAt === null
              ? null
              : undefined;
        const updated = await setChoreEnabled(choreId, enabled, { resumeAt });
        if (updated) {
          await syncChoreAlarm(updated, true);
          startEvents(handleDispatchedEvent, fastPathEventRunner).catch(() => {});
          chrome.runtime.sendMessage({ type: 'chores-updated', choreId: updated.id }).catch(() => {});
        }
        sendResponse({ ok: Boolean(updated), chore: updated });
      } else if (msgType === 'snooze-chore') {
        const choreId = String(msg.choreId || '');
        const resumeAt = Number(msg.resumeAt);
        if (!Number.isFinite(resumeAt) || resumeAt <= Date.now()) {
          sendResponse({ ok: false, error: 'Invalid snooze resume time' });
          return;
        }
        const updated = await setChoreEnabled(choreId, false, { resumeAt });
        if (updated) {
          await syncChoreAlarm(updated, true);
          chrome.runtime.sendMessage({ type: 'chores-updated', choreId: updated.id }).catch(() => {});
        }
        sendResponse({ ok: Boolean(updated), chore: updated });
      } else if (msgType === 'dismiss-pause-reminder') {
        const choreId = String(msg.choreId || '');
        const updated = await markChorePauseReminderState(choreId, { dismissedAt: Date.now() });
        if (updated) {
          await syncChoreAlarm(updated, false);
          chrome.notifications?.clear?.(`paused-reminder:${choreId}`).catch?.(() => {});
          chrome.runtime.sendMessage({ type: 'chores-updated', choreId: updated.id }).catch(() => {});
        }
        sendResponse({ ok: Boolean(updated), chore: updated });
      } else if (msgType === 'import-chores') {
        const parsed = parseImportedChoresJson(String(msg.json || ''));
        const savedList: Chore[] = [];
        for (const item of parsed) {
          savedList.push(await saveChore(item));
        }
        await syncAllSchedules(false);
        sendResponse({ ok: true, importedCount: savedList.length, chores: savedList });
      } else if (msgType === 'run-chore') {
        const choreId = String(msg.choreId || '');
        const dryRun = Boolean(msg.dryRun);
        const customUserMessage =
          typeof msg.customUserMessage === 'string' ? msg.customUserMessage : undefined;
        const entry = await queueChoreRun({
          choreId,
          trigger: 'manual',
          dryRun,
          customUserMessage,
        });
        sendResponse(entry);
      } else if (msgType === 'draft-chore') {
        const description = String(msg.description || '');
        const attachments = Array.isArray(msg.attachments) ? msg.attachments : undefined;
        const drafted = await draftChoreFromDescription(description, cfg, attachments);
        sendResponse({ ok: true, ...drafted });
      } else if (msgType === 'refine-chore') {
        const chore = await getChore(String(msg.choreId || ''));
        if (!chore) {
          sendResponse({ ok: false, error: 'Chore not found' });
          return;
        }
        const feedback = String(msg.feedback || '');
        const attachments = Array.isArray(msg.attachments) ? msg.attachments : undefined;
        const refined = await refineChoreWithFeedback(chore, feedback, cfg, attachments);
        let routineValidated = true;
        let validationWarning: string | undefined;

        // Dry-run validate any AI-updated local script before presenting/saving it
        if (refined.routineUpdated && refined.updatedChore.routine?.code?.trim()) {
          const check = await validateRoutineInSandbox(
            refined.updatedChore,
            refined.updatedChore.routine.code,
          );
          if (!check.ok) {
            routineValidated = false;
            validationWarning = `Updated instructions cleanly, but kept the previous local script because the edited script failed dry-run validation (${check.error || 'syntax/runtime error'}).`;
            refined.updatedChore = normalizeChore({
              ...refined.updatedChore,
              routine: chore.routine,
              previousRoutine: chore.previousRoutine,
            });
            refined.routineUpdated = false;
          }
        }

        sendResponse({
          ok: true,
          updatedChore: refined.updatedChore,
          changeSummary: validationWarning
            ? `${refined.changeSummary} (${validationWarning})`
            : refined.changeSummary,
          permissionReasons: refined.permissionReasons,
          routineUpdated: refined.routineUpdated,
          routineValidated,
        });
      } else if (msgType === 'compile-chore-routine') {
        const chore = await getChore(String(msg.choreId || ''));
        if (!chore) {
          sendResponse({ ok: false, error: 'Chore not found' });
          return;
        }
        const compiled = await compileChoreToRoutine(chore, cfg);
        sendResponse({ ok: true, ...compiled });
      } else if (msgType === 'rollback-chore-routine') {
        const choreId = String(msg.choreId || '');
        const updated = await rollbackChoreRoutine(choreId);
        if (updated) {
          await syncChoreAlarm(updated, false);
          chrome.runtime.sendMessage({ type: 'chores-updated', choreId: updated.id }).catch(() => {});
        }
        sendResponse({
          ok: Boolean(updated),
          chore: updated,
          ...(updated ? {} : { error: 'No previous routine available to roll back.' }),
        });
      } else if (msgType === 'reset-chore-template') {
        const choreId = String(msg.choreId || '');
        const existing = await getChore(choreId);
        const tpl = existing?.templateId
          ? CHORE_GALLERY.find((t) => t.templateId === existing.templateId)
          : undefined;
        if (!existing || !tpl) {
          sendResponse({ ok: false, error: 'Gallery template not found for this chore.' });
          return;
        }
        const previousRoutine = existing.routine?.code?.trim()
          ? { ...existing.routine }
          : existing.previousRoutine;
        const reset = await saveChore({
          ...existing,
          description: tpl.description,
          prompt: tpl.prompt,
          templateVersion: tpl.templateVersion ?? 1,
          ...(previousRoutine ? { previousRoutine } : {}),
          ...(tpl.routine ? { routine: { ...tpl.routine, updatedAt: Date.now() } } : {}),
          ...(tpl.settings ? { settings: { ...tpl.settings } } : {}),
        });
        await syncChoreAlarm(reset, false);
        chrome.runtime.sendMessage({ type: 'chores-updated', choreId: reset.id }).catch(() => {});
        sendResponse({ ok: true, chore: reset });
      } else if (msgType === 'get-debug-bundle') {
        const maxRuns =
          typeof msg.maxRuns === 'number' && Number.isFinite(msg.maxRuns)
            ? Math.max(1, Math.min(50, Math.floor(msg.maxRuns)))
            : 20;
        const [
          choresList,
          auditIndex,
          liveRes,
          actionHist,
          guardrailsCfg,
          allPerms,
          allAlarms,
          allStorage,
        ] = await Promise.all([
          listChores(),
          getAuditIndex(),
          getLiveLogs(),
          listActionHistory(50),
          loadGuardrails(),
          chrome.permissions?.getAll ? chrome.permissions.getAll().catch(() => ({})) : Promise.resolve({}),
          chrome.alarms?.getAll ? chrome.alarms.getAll().catch(() => []) : Promise.resolve([]),
          chrome.storage?.local?.get ? chrome.storage.local.get(null).catch(() => ({})) : Promise.resolve({}),
        ]);

        const runs = await Promise.all(
          auditIndex.slice(0, maxRuns).map(async (idx) => {
            const full = await getAuditEntry(idx.runId);
            return full ?? idx;
          }),
        );

        const choreMemory: Record<string, unknown> = {};
        if (allStorage && typeof allStorage === 'object') {
          for (const [k, v] of Object.entries(allStorage as Record<string, unknown>)) {
            if (k.startsWith('state:chore_') || k.startsWith('chore_')) {
              choreMemory[k.replace(/^state:/, '')] = v;
            }
          }
        }

        const bundle = assembleDebugBundle({
          manifest: chrome.runtime?.getManifest ? chrome.runtime.getManifest() : null,
          config: cfg,
          guardrails: guardrailsCfg,
          permissions: allPerms as { permissions?: string[]; origins?: string[] },
          alarms: allAlarms.map((a) => ({
            name: a.name,
            choreId: parseChoreAlarmName(a.name),
            scheduledTime: a.scheduledTime,
            periodInMinutes: a.periodInMinutes,
          })),
          chores: choresList,
          choreMemory,
          runs,
          liveStatus: liveRes.status,
          liveLogs: liveRes.logs,
          actionHistory: actionHist,
        });
        sendResponse({ ok: true, bundle });
      } else if (msgType === 'dry-run-chore-draft') {
        const rawDraft = msg.chore as Partial<Chore> & { name: string };
        if (!rawDraft || typeof rawDraft !== 'object') {
          sendResponse({ ok: false, error: 'Missing draft chore payload' });
          return;
        }
        const candidate = normalizeChore(rawDraft);
        const entry = await executeChoreRun({
          choreId: candidate.id,
          choreOverride: candidate,
          trigger: 'manual',
          dryRun: true,
          resolve: () => {},
          reject: () => {},
        });
        sendResponse(entry);
      } else if (msgType === 'get-chore-memory') {
        const choreId = String(msg.choreId || '');
        const memoryKey = `chore_${choreId.replace(/[^a-zA-Z0-9_]/g, '_')}_memory`;
        const value = await readStateValue(memoryKey);
        sendResponse({ ok: true, key: memoryKey, value });
      } else if (msgType === 'update-chore-memory') {
        const choreId = String(msg.choreId || '');
        const memoryKey = `chore_${choreId.replace(/[^a-zA-Z0-9_]/g, '_')}_memory`;
        if (msg.value === null || msg.value === undefined) {
          const { fullKey } = resolveStateKey(memoryKey);
          await chrome.storage.local.remove(fullKey);
        } else {
          await writeStateValue(memoryKey, msg.value);
        }
        sendResponse({ ok: true, key: memoryKey });
      } else if (msgType === 'add-chore-advice') {
        const choreId = String(msg.choreId || '');
        const text = String(msg.text || '');
        const source =
          msg.source === 'voice' || msg.source === 'observed' ? msg.source : 'typed';
        const updated = await addChoreAdvice(choreId, { text, source });
        if (updated) {
          chrome.runtime.sendMessage({ type: 'chores-updated', choreId: updated.id }).catch(() => {});
        }
        sendResponse({ ok: Boolean(updated), chore: updated });
      } else if (msgType === 'remove-chore-advice') {
        const choreId = String(msg.choreId || '');
        const adviceId = String(msg.adviceId || '');
        const updated = await removeChoreAdvice(choreId, adviceId);
        if (updated) {
          chrome.runtime.sendMessage({ type: 'chores-updated', choreId: updated.id }).catch(() => {});
        }
        sendResponse({ ok: Boolean(updated), chore: updated });
      } else if (msgType === 'bake-advice-into-chore') {
        const chore = await getChore(String(msg.choreId || ''));
        if (!chore) {
          sendResponse({ ok: false, error: 'Chore not found' });
          return;
        }
        const pendingAdvice = (chore.adviceLog ?? []).filter((a) => !a.appliedToRoutine);
        if (pendingAdvice.length === 0) {
          sendResponse({ ok: false, error: 'No unbaked follow-on advice entries to apply.' });
          return;
        }
        const combined = pendingAdvice.map((a, i) => `${i + 1}. ${a.text}`).join('\n');
        const refined = await refineChoreWithFeedback(chore, combined, cfg);
        let routineValidated = true;
        if (refined.routineUpdated && refined.updatedChore.routine?.code?.trim()) {
          const check = await validateRoutineInSandbox(
            refined.updatedChore,
            refined.updatedChore.routine.code,
          );
          if (!check.ok) {
            routineValidated = false;
            refined.updatedChore = normalizeChore({
              ...refined.updatedChore,
              routine: chore.routine,
              previousRoutine: chore.previousRoutine,
            });
            refined.routineUpdated = false;
          }
        }
        const bakedLog = (chore.adviceLog ?? []).map((a) => ({
          ...a,
          appliedToRoutine: true,
        }));
        const saved = await saveChore({
          ...refined.updatedChore,
          adviceLog: bakedLog,
        });
        chrome.runtime.sendMessage({ type: 'chores-updated', choreId: saved.id }).catch(() => {});
        sendResponse({
          ok: true,
          chore: saved,
          changeSummary: refined.changeSummary,
          routineUpdated: refined.routineUpdated,
          routineValidated,
        });
      } else if (msgType === 'approve-chore-learning') {
        const choreId = String(msg.choreId || '');
        const learningId = String(msg.learningId || '');
        const updated = await approveChorePendingLearning(choreId, learningId);
        if (updated) {
          chrome.runtime.sendMessage({ type: 'chores-updated', choreId: updated.id }).catch(() => {});
        }
        sendResponse({ ok: Boolean(updated), chore: updated });
      } else if (msgType === 'dismiss-chore-learning') {
        const choreId = String(msg.choreId || '');
        const learningId = String(msg.learningId || '');
        const updated = await dismissChorePendingLearning(choreId, learningId);
        if (updated) {
          chrome.runtime.sendMessage({ type: 'chores-updated', choreId: updated.id }).catch(() => {});
        }
        sendResponse({ ok: Boolean(updated), chore: updated });
      } else if (msgType === 'analyze-browser-discovery') {
        const useAi = Boolean(msg.useAi);
        const existingChores = await listChores();
        const permsObj = chrome.permissions?.getAll
          ? await chrome.permissions.getAll().catch(() => ({ permissions: [] as string[] }))
          : { permissions: [] as string[] };
        const granted = new Set<string>(permsObj.permissions ?? []);

        const [tabsRaw, groupsRaw, historyRaw, downloadsRaw, readingListRaw, signals] =
          await Promise.all([
            granted.has('tabs') && chrome.tabs?.query
              ? chrome.tabs.query({}).catch(() => [])
              : Promise.resolve([]),
            granted.has('tabGroups') && chrome.tabGroups?.query
              ? chrome.tabGroups.query({}).catch(() => [])
              : Promise.resolve([]),
            granted.has('history') && chrome.history?.search
              ? chrome.history
                  .search({ text: '', startTime: Date.now() - 7 * 24 * 60 * 60_000, maxResults: 150 })
                  .catch(() => [])
              : Promise.resolve([]),
            granted.has('downloads') && chrome.downloads?.search
              ? chrome.downloads.search({ state: 'complete', limit: 40 }).catch(() => [])
              : Promise.resolve([]),
            granted.has('readingList') && (chrome as unknown as { readingList?: { query?: (opts: object) => Promise<Array<{ hasBeenRead?: boolean }>> } }).readingList?.query
              ? (chrome as unknown as { readingList: { query: (opts: object) => Promise<Array<{ hasBeenRead?: boolean }>> } }).readingList
                  .query({})
                  .catch(() => [])
              : Promise.resolve([]),
            listInteractionSignals(),
          ]);

        const choreMemoryById: Record<string, unknown> = {};
        for (const c of existingChores) {
          const memKey = `chore_${c.id.replace(/[^a-zA-Z0-9_]/g, '_')}_memory`;
          const val = await readStateValue(memKey).catch(() => null);
          if (val && typeof val === 'object') {
            choreMemoryById[c.id] = val;
          }
        }

        const report = analyzeBrowserPatterns({
          tabs: tabsRaw.map((t) => {
            const url = t.url || t.pendingUrl || '';
            let domain = '';
            try {
              domain = new URL(url).hostname.toLowerCase().replace(/^www\./, '');
            } catch {
              // ignore
            }
            return {
              id: t.id,
              url,
              title: t.title,
              domain,
              groupId: t.groupId,
              pinned: t.pinned,
              active: t.active,
              audible: t.audible,
              incognito: t.incognito,
              lastAccessed: t.lastAccessed,
            };
          }),
          groups: groupsRaw.map((g) => ({
            id: g.id,
            title: g.title,
            color: g.color,
          })),
          history: historyRaw,
          downloads: downloadsRaw,
          unreadReadingListCount: Array.isArray(readingListRaw)
            ? readingListRaw.filter((r) => !r?.hasBeenRead).length
            : 0,
          signals,
          existingChores,
          choreMemoryById,
        });

        let aiError: string | undefined;
        if (useAi) {
          if (!activeKey(cfg)) {
            aiError = `No ${cfg.provider} API key configured. Showing 0-token local suggestions.`;
          } else {
            try {
              const aiResult = await discoverWorkflowsWithAI(
                report.distilledSummary,
                existingChores,
                cfg,
              );
              report.choreSuggestions = [...aiResult.choreSuggestions, ...report.choreSuggestions];
              report.adviceSuggestions = [
                ...aiResult.adviceSuggestions,
                ...report.adviceSuggestions,
              ];
            } catch (err) {
              aiError = err instanceof Error ? err.message : String(err);
            }
          }
        }

        sendResponse({ ok: true, report, ...(aiError ? { aiError } : {}) });
      } else if (msgType === 'get-chore-alarms') {
        const alarmMap: Record<string, number> = {};
        if (chrome.alarms?.getAll) {
          const allAlarms = await chrome.alarms.getAll();
          for (const alarm of allAlarms) {
            const choreId = parseChoreAlarmName(alarm.name);
            if (choreId && typeof alarm.scheduledTime === 'number') {
              alarmMap[choreId] = alarm.scheduledTime;
            }
          }
        }
        sendResponse(alarmMap);
      } else if (msgType === 'sync-chores' || msgType === 'reschedule-alarm') {
        await syncAllSchedules(true);
        startEvents(handleDispatchedEvent, fastPathEventRunner).catch(() => {});
        sendResponse({ ok: true });
      } else if (msgType === 'test-provider') {
        sendResponse(await testProvider(msg.config as Partial<Config>));
      } else if (msgType === 'check-chrome-ai') {
        const availability = await checkChromeAiAvailability();
        sendResponse({ ok: true, availability, usable: isChromeAiUsable(availability) });
      } else if (msgType === 'complete-onboarding') {
        sendResponse({ ok: true, bootstrapTriggered: false });
      } else if (msgType === 'get-audit-index') {
        sendResponse(await getAuditIndex());
      } else if (msgType === 'get-audit-entry') {
        sendResponse(await getAuditEntry(msg.runId as string));
      } else if (msgType === 'clear-audit') {
        await clearAudit();
        sendResponse({ ok: true });
      } else if (msgType === 'list-artifacts') {
        sendResponse(await listArtifacts());
      } else if (msgType === 'get-artifact') {
        sendResponse(await getArtifact(msg.artifactId as string));
      } else if (msgType === 'delete-artifact') {
        await deleteArtifact(msg.artifactId as string);
        sendResponse({ ok: true });
      } else if (msgType === 'clear-artifacts') {
        await clearArtifacts();
        sendResponse({ ok: true });
      } else if (msgType === 'get-action-history') {
        const history = await listActionHistory(
          msg.limit || 40,
          typeof msg.choreId === 'string' ? msg.choreId : undefined,
        );
        sendResponse({ ok: true, history });
      } else if (msgType === 'undo-action') {
        const recent = await listActionHistory(50);
        const undoneTarget = recent.find((h) => h.id === msg.actionId);
        const res = await undoActionById(msg.actionId);
        if (res?.ok && undoneTarget?.choreId) {
          void recordUndoLearningSignal(undoneTarget);
        }
        sendResponse(res);
      } else if (msgType === 'undo-chore-last-run') {
        const choreId = typeof msg.choreId === 'string' ? msg.choreId : undefined;
        const recent = await listActionHistory(30, choreId);
        const lastTarget = recent.find((h) => !h.undone);
        const journalRes = await undoLastRun(choreId);
        if (journalRes?.ok && lastTarget?.choreId) {
          void recordUndoLearningSignal(lastTarget);
        }
        sendResponse(journalRes);
      } else if (msgType === 'action-toast-undo') {
        const stored = await chrome.storage.local.get([ACTIVE_UNDO_TOASTS_KEY, 'activeUndoToast']);
        const stack = Array.isArray(stored[ACTIVE_UNDO_TOASTS_KEY])
          ? (stored[ACTIVE_UNDO_TOASTS_KEY] as ActiveUndoToast[])
          : stored.activeUndoToast
            ? [stored.activeUndoToast as ActiveUndoToast]
            : [];
        const targetId = typeof msg.toastId === 'string' ? msg.toastId : stack[0]?.id;
        const targetToast = stack.find((t) => t.id === targetId) ?? stack[0];

        // Use EITHER the tab snapshot OR the action journal — never double-revert both!
        let snapRes: { ok: boolean; restoredTabs: number; error?: string } = {
          ok: false,
          restoredTabs: 0,
        };
        let journalRes: { ok: boolean; message?: string } = { ok: false };
        if (targetToast?.snapshot) {
          snapRes = await restoreTabSnapshot(targetToast.snapshot as SortSnapshot);
        } else {
          journalRes = await undoLastRun(targetToast?.choreId);
        }

        if ((snapRes.ok || journalRes.ok) && targetToast?.choreId) {
          void recordUndoLearningSignal({
            choreId: targetToast.choreId,
            choreName: targetToast.choreName,
            toolName: 'action_toast_undo',
            label: targetToast.message,
          });
        }

        if (targetToast) {
          const remaining = dismissUndoToastById(stack, targetToast.id);
          if (remaining.length > 0) {
            await chrome.storage.local.set({
              [ACTIVE_UNDO_TOASTS_KEY]: remaining,
              activeUndoToast: remaining[0],
              ...(remaining[0].snapshot ? { lastSortSnapshot: remaining[0].snapshot } : {}),
            });
          } else {
            await chrome.storage.local.remove([
              ACTIVE_UNDO_TOASTS_KEY,
              'activeUndoToast',
              'lastSortSnapshot',
            ]);
            try {
              await chrome.action.setBadgeText({ text: '' });
              await chrome.action.setTitle({ title: chrome.runtime.getManifest().name });
            } catch {
              // ignore
            }
          }
        }
        chrome.runtime.sendMessage({ type: 'action-history-updated' }).catch(() => {});
        sendResponse({ ok: snapRes.ok || journalRes.ok, snapRes, journalRes });
      } else if (msgType === 'action-toast-dismiss') {
        const stored = await chrome.storage.local.get([ACTIVE_UNDO_TOASTS_KEY, 'activeUndoToast']);
        const stack = Array.isArray(stored[ACTIVE_UNDO_TOASTS_KEY])
          ? (stored[ACTIVE_UNDO_TOASTS_KEY] as ActiveUndoToast[])
          : stored.activeUndoToast
            ? [stored.activeUndoToast as ActiveUndoToast]
            : [];
        const targetId = typeof msg.toastId === 'string' ? msg.toastId : stack[0]?.id;
        const remaining = targetId ? dismissUndoToastById(stack, targetId) : [];
        if (remaining.length > 0) {
          await chrome.storage.local.set({
            [ACTIVE_UNDO_TOASTS_KEY]: remaining,
            activeUndoToast: remaining[0],
            ...(remaining[0].snapshot ? { lastSortSnapshot: remaining[0].snapshot } : {}),
          });
        } else {
          await chrome.storage.local.remove([
            ACTIVE_UNDO_TOASTS_KEY,
            'activeUndoToast',
            'lastSortSnapshot',
          ]);
        }
        try {
          if (remaining.length === 0) {
            await chrome.action.setBadgeText({ text: '' });
            await chrome.action.setTitle({ title: chrome.runtime.getManifest().name });
          }
        } catch {
          // ignore
        }
        sendResponse({ ok: true, remainingCount: remaining.length });
      } else if (msgType === 'get-live-logs') {
        sendResponse(await getLiveLogs());
      } else if (msgType === 'get-run-status') {
        const meta = getActiveRunMeta();
        const { status } = await getLiveLogs();
        sendResponse({
          active: Boolean(meta),
          runId: meta?.runId || '',
          startedAt: meta?.startedAt || 0,
          choreName: meta?.contextSummary?.actionLabel || status?.contextSummary?.actionLabel || '',
          queueLength: runQueue.length,
          contextSummary: meta?.contextSummary || status?.contextSummary,
          status,
        });
      } else if (msgType === 'stop-run') {
        const stopped = await abortActiveRun();
        sendResponse({ ok: true, stopped });
      } else if (msgType === 'clear-live-logs') {
        await clearLiveLogs();
        sendResponse({ ok: true });
      } else if (msgType === 'code-mode-tool-call') {
        sendResponse(await handleCodeModeToolCall(msg));
      } else if (msgType === 'code-mode-chrome-call') {
        sendResponse(await handleCodeModeChromeCall(msg));
      } else if (msgType === 'code-mode-log') {
        sendResponse(await handleCodeModeLog(msg));
      } else {
        sendResponse({ error: `unknown message type: ${msg?.type}` });
      }
    } catch (err) {
      sendResponse({ error: err instanceof Error ? err.message : String(err) });
    }
  })();
  return true;
});

// ─── Serialized Chore Execution Queue ──────────────────────────────

async function processRunQueue(): Promise<void> {
  if (isProcessingRunQueue) return;
  isProcessingRunQueue = true;

  try {
    while (runQueue.length > 0) {
      const next = runQueue.shift()!;
      try {
        const entry = await executeChoreRun(next);
        next.resolve(entry);
      } catch (err) {
        next.reject(err);
      }
    }
  } finally {
    isProcessingRunQueue = false;
  }
}

async function queueChoreRun(params: {
  choreId: string;
  trigger: AuditEntry['trigger'];
  customUserMessage?: string;
  triggerEvent?: { at: number; source: string; payload: unknown };
  dryRun?: boolean;
}): Promise<AuditEntry> {
  if (shouldDedupeQueuedRun(runQueue, params)) {
    const now = Date.now();
    return {
      runId: newRunId(),
      startedAt: now,
      finishedAt: now,
      trigger: params.trigger,
      status: 'skipped',
      provider: 'queue-dedupe',
      model: 'none',
      summary: `Skipped duplicate pending ${params.trigger} run for chore '${params.choreId}'.`,
      toolCalls: [],
      tokens: { input: 0, output: 0, estimatedCost: 0 },
      choreId: params.choreId,
      dryRun: Boolean(params.dryRun),
    };
  }
  return await new Promise<AuditEntry>((resolve, reject) => {
    runQueue.push({
      ...params,
      resolve,
      reject,
    });
    void processRunQueue();
  });
}

async function queryIdleState(seconds: number): Promise<'active' | 'idle' | 'locked' | 'unknown'> {
  if (typeof chrome === 'undefined' || !chrome.idle?.queryState) {
    return 'unknown';
  }
  const interval = Math.max(15, Math.min(3600, Math.round(seconds || 60)));
  return await new Promise((resolve) => {
    try {
      chrome.idle.queryState(interval, (state) => resolve((state as 'active' | 'idle' | 'locked') ?? 'unknown'));
    } catch {
      resolve('unknown');
    }
  });
}

async function executeChoreRun(req: QueuedChoreRun): Promise<AuditEntry> {
  const isDryRun = Boolean(req.dryRun);
  const runId = newRunId();
  const startedAt = Date.now();
  const runToken = {};
  const abortController = new AbortController();

  const chore = req.choreOverride ?? (await getChore(req.choreId));
  if (!chore) {
    return {
      runId,
      startedAt,
      finishedAt: Date.now(),
      trigger: req.trigger,
      status: 'error',
      provider: 'system',
      model: 'none',
      summary: `Chore '${req.choreId}' not found.`,
      toolCalls: [],
      tokens: { input: 0, output: 0, estimatedCost: 0 },
      choreId: req.choreId,
      dryRun: isDryRun,
    };
  }

  setCurrentRunId(runId);
  setCurrentChoreContext({
    choreId: chore.id,
    choreName: chore.name,
    choreIcon: chore.icon,
  });
  registerActiveRun(runToken, {
    runId,
    startedAt,
    trigger: req.trigger,
    abortController,
    contextSummary: { actionLabel: chore.name },
  });
  const prevAllowedPerms = getChromeBridgeAllowedPermissions();
  setChromeBridgeAllowedPermissions(chore.permissions);
  if (isDryRun) {
    setChromeBridgeDryRun(true);
  }

  let keepalive: ReturnType<typeof startServiceWorkerKeepalive> | null = null;
  let streamLogger: ReturnType<typeof createRunStreamLogger> | null = null;
  let cfgProvider: Provider = 'google';
  let cfgModel = '';
  let guardrails = { ...DEFAULT_GUARDRAILS };
  const toolCalls: AuditToolCall[] = [];
  const dryRunActions: Array<{ tool: string; summary: string; args?: unknown }> = [];
  const onDryRunAction = isDryRun
    ? (action: { tool: string; summary: string; args?: unknown }) => {
        dryRunActions.push(action);
      }
    : undefined;
  let tokens = { input: 0, output: 0, estimatedCost: 0 };

  const finalize = async (entry: AuditEntry): Promise<AuditEntry> => {
    const enrichedEntry: AuditEntry =
      isDryRun && dryRunActions.length > 0 && !entry.dryRunActions
        ? { ...entry, dryRunActions }
        : entry;
    await writeAudit(enrichedEntry);
    if (!isDryRun) {
      if (enrichedEntry.status === 'error') {
        const failureEval = evaluateConsecutiveFailure({
          consecutiveErrors: chore.consecutiveErrors,
          maxConsecutiveErrors: guardrails.maxConsecutiveErrors,
          trigger: req.trigger,
        });
        if (failureEval.shouldAutoPause) {
          const autoPausedReason = `Auto-paused after ${failureEval.nextCount} consecutive automatic errors. Last error: ${enrichedEntry.summary.slice(0, 140)}`;
          await setChoreEnabled(chore.id, false);
          await recordChoreRunResult(chore.id, {
            runId: enrichedEntry.runId,
            at: enrichedEntry.finishedAt ?? Date.now(),
            status: enrichedEntry.status,
            summary: enrichedEntry.summary,
            incrementCount: false,
            consecutiveErrors: failureEval.nextCount,
            autoPausedReason,
          });
          try {
            await chrome.alarms?.clear(choreAlarmName(chore.id));
          } catch {
            // ignore
          }
          try {
            if (chrome.notifications?.create) {
              await chrome.notifications.create(`chore-autopaused-${chore.id}-${Date.now()}`, {
                type: 'basic',
                iconUrl: chrome.runtime.getURL('icon-128.png'),
                title: `Chore auto-paused: ${chore.name}`,
                message: autoPausedReason,
              });
            }
          } catch {
            // ignore notification errors
          }
        } else {
          await recordChoreRunResult(chore.id, {
            runId: enrichedEntry.runId,
            at: enrichedEntry.finishedAt ?? Date.now(),
            status: enrichedEntry.status,
            summary: enrichedEntry.summary,
            incrementCount: false,
            consecutiveErrors: failureEval.nextCount,
          });
        }
      } else {
        await recordChoreRunResult(chore.id, {
          runId: enrichedEntry.runId,
          at: enrichedEntry.finishedAt ?? Date.now(),
          status: enrichedEntry.status,
          summary: enrichedEntry.summary,
          incrementCount: enrichedEntry.status === 'ok',
        });
      }
    }
    try {
      chrome.runtime
        .sendMessage({ type: 'chores-updated', choreId: chore.id, entry: enrichedEntry })
        .catch(() => {});
    } catch {
      // ignore
    }
    return enrichedEntry;
  };

  try {
    const cfg = await getConfig();
    cfgProvider = cfg.provider;
    cfgModel = cfg.model;
    guardrails = await loadGuardrails();

    // 1. Event storm circuit breaker (per-chore first so one noisy chore never starves others)
    if (req.trigger === 'event') {
      const perChoreLimit = checkPerChoreEventRateLimit(chore.id, {
        maxRuns: 8,
        windowMs: 5 * 60_000,
      });
      if (!perChoreLimit.allowed) {
        const retrySec = Math.ceil(perChoreLimit.retryAfterMs / 1000);
        const msg = `Chore "${chore.name}" event rate-limited (${perChoreLimit.recentCount} runs in 5m; retry in ~${retrySec}s).`;
        return await finalize({
          runId,
          startedAt,
          finishedAt: Date.now(),
          trigger: req.trigger,
          status: 'skipped',
          provider: cfg.provider,
          model: cfg.model,
          summary: msg,
          toolCalls: [],
          tokens,
          choreId: chore.id,
          choreName: chore.name,
          choreIcon: chore.icon,
          dryRun: isDryRun,
        });
      }

      const cb = await checkEventRunCircuitBreaker({ maxRuns: 15, windowMs: 5 * 60_000 });
      if (!cb.allowed) {
        const retrySec = Math.ceil(cb.retryAfterMs / 1000);
        const msg = `Event run rate-limited (${cb.recentCount} runs in 5m; retry in ~${retrySec}s).`;
        return await finalize({
          runId,
          startedAt,
          finishedAt: Date.now(),
          trigger: req.trigger,
          status: 'skipped',
          provider: cfg.provider,
          model: cfg.model,
          summary: msg,
          toolCalls: [],
          tokens,
          choreId: chore.id,
          choreName: chore.name,
          choreIcon: chore.icon,
          dryRun: isDryRun,
        });
      }
    }

    // 2. Permission check (strictly verify this chore's optional permissions are granted)
    const permStatus = await getChorePermissionStatus(chore);
    if (!permStatus.ready) {
      const missingList = [
        ...permStatus.missingPermissions,
        ...permStatus.missingOrigins,
      ].join(', ');
      const msg = `Missing Chrome permission(s) for "${chore.name}": ${missingList}. Click Grant Permissions on the chore card.`;
      void emitAgentLog(
        {
          runId,
          channel: 'error',
          title: `${chore.name}: Missing permissions`,
          body: msg,
        },
        'Permissions needed',
      );
      return await finalize({
        runId,
        startedAt,
        finishedAt: Date.now(),
        trigger: req.trigger,
        status: 'skipped',
        provider: cfg.provider,
        model: cfg.model,
        summary: msg,
        toolCalls: [],
        tokens,
        choreId: chore.id,
        choreName: chore.name,
        choreIcon: chore.icon,
        dryRun: isDryRun,
      });
    }

    // 3. Idle gate for scheduled alarm runs (bypassed on manual / dry-run)
    if (req.trigger === 'alarm' && chore.schedule.waitForIdle && !isDryRun) {
      const idleState = await queryIdleState(chore.schedule.idleSeconds ?? 60);
      if (idleState === 'active') {
        const msg = `Skipped scheduled run for "${chore.name}" while browser is active (waiting for idle).`;
        void emitAgentLog(
          {
            runId,
            channel: 'run-complete',
            title: `${chore.name}: Waiting for idle`,
            body: msg,
          },
          'Waiting for idle',
        );
        return await finalize({
          runId,
          startedAt,
          finishedAt: Date.now(),
          trigger: req.trigger,
          status: 'skipped',
          provider: 'idle-gate',
          model: 'none',
          summary: msg,
          toolCalls: [],
          tokens,
          choreId: chore.id,
          choreName: chore.name,
          choreIcon: chore.icon,
          dryRun: false,
        });
      }
    }

    keepalive = startServiceWorkerKeepalive(abortController);

    // Build strictly chore-scoped toolsets
    const maxAutoCloseTabs =
      req.trigger !== 'manual' && !isDryRun ? guardrails.maxAutoCloseTabs : undefined;
    const scopedCodeModeTools = await buildCodeModeToolSet(chore.prompt, {
      allowedPermissions: chore.permissions,
      dryRun: isDryRun,
      onDryRunAction,
      maxAutoCloseTabs,
    });

    setActiveRunToolContext({
      runId,
      tools: scopedCodeModeTools,
      allowedPermissions: chore.permissions,
      recordToolCall: (call) => toolCalls.push(call),
      signal: abortController.signal,
    });

    let routineHandoffNote: string | undefined;

    // 4. Zero-Token Local Routine Fast Path (works even WITHOUT an API key!)
    if (chore.routine?.enabled && chore.routine.code.trim()) {
      const routineLabel = `${isDryRun ? '[DRY-RUN] ' : ''}${chore.name} (0-token local script)`;
      void emitAgentLog(
        {
          runId,
          channel: 'run-start',
          title: routineLabel,
          body: chore.routine.description || 'Executing sandboxed local script (0 LLM tokens).',
          data: {
            choreId: chore.id,
            choreName: chore.name,
            trigger: req.trigger,
            dryRun: isDryRun,
            executionMode: 'routine',
          },
        },
        routineLabel,
      );

      const routineOutcome = await executeCodeMode(
        {
          code: chore.routine.code,
          input: {
            choreId: chore.id,
            choreName: chore.name,
            trigger: req.trigger,
            dryRun: isDryRun,
            settings: chore.settings ?? {},
            advice: (chore.adviceLog ?? []).map((a) => a.text),
            event: req.triggerEvent ?? null,
            now: Date.now(),
          },
          timeoutMs: 45_000,
          maxToolCalls: 120,
          signal: abortController.signal,
        },
        abortController.signal,
      );

      const resObj =
        routineOutcome.result && typeof routineOutcome.result === 'object'
          ? (routineOutcome.result as Record<string, unknown>)
          : null;
      const explicitlyUnhandled = resObj?.handled === false;

      if (routineOutcome.ok && !explicitlyUnhandled) {
        const summaryText =
          typeof resObj?.summary === 'string' && resObj.summary.trim()
            ? resObj.summary.trim()
            : `${isDryRun ? '[DRY-RUN] ' : ''}Completed local script (${routineOutcome.toolCallsExecuted} tool calls in ${routineOutcome.durationMs}ms).`;

        void emitAgentLog(
          {
            runId,
            channel: 'run-complete',
            title: `${chore.name} finished (0 tokens)`,
            body: summaryText,
            data: routineOutcome.result,
          },
          'Complete',
        );

        return await finalize({
          runId,
          startedAt,
          finishedAt: Date.now(),
          trigger: req.trigger,
          status: 'ok',
          provider: 'local-routine',
          model: 'code_mode',
          summary: isDryRun && !summaryText.startsWith('[DRY-RUN]') ? `[DRY-RUN] ${summaryText}` : summaryText,
          finalText: JSON.stringify(routineOutcome.result ?? { ok: true }, null, 2),
          steps: 1,
          toolCalls,
          tokens: { input: 0, output: 0, estimatedCost: 0 },
          choreId: chore.id,
          choreName: chore.name,
          choreIcon: chore.icon,
          dryRun: isDryRun,
          executionMode: 'routine',
        });
      }

      // If fallback to LLM agent is disabled, return the routine result/error directly
      if (chore.routine.fallbackToAgent === false) {
        const errText = routineOutcome.error || 'Local script returned handled: false';
        return await finalize({
          runId,
          startedAt,
          finishedAt: Date.now(),
          trigger: req.trigger,
          status: routineOutcome.ok ? 'skipped' : 'error',
          provider: 'local-routine',
          model: 'code_mode',
          summary: errText,
          error: routineOutcome.error,
          toolCalls,
          tokens: { input: 0, output: 0, estimatedCost: 0 },
          choreId: chore.id,
          choreName: chore.name,
          choreIcon: chore.icon,
          dryRun: isDryRun,
          executionMode: 'routine',
        });
      }

      const candidateIds = Array.isArray(resObj?.candidateTabIds)
        ? (resObj.candidateTabIds as unknown[]).filter((n): n is number => typeof n === 'number')
        : [];
      const candidateNote =
        candidateIds.length > 0
          ? ` Focus on candidate ungrouped tab IDs: [${candidateIds.join(', ')}].`
          : '';
      routineHandoffNote =
        typeof resObj?.reason === 'string' && resObj.reason.trim()
          ? `Zero-token pre-pass completed initial checks and handed off remaining work: ${resObj.reason.trim()}${candidateNote}`
          : routineOutcome.error
            ? `Zero-token pre-pass encountered an error (${routineOutcome.error}); execute the full chore now.`
            : undefined;

      log(`Local routine for '${chore.name}' requested fallback to AI agent.`);
    }

    // 5. Pi SDK LLM Agent Loop Path
    // Enforce daily LLM spend budget (0-token local routines and manual dry runs are always allowed)
    if (!(isDryRun && req.trigger === 'manual') && guardrails.dailyBudgetUsd > 0) {
      const auditIndex = await getAuditIndex();
      const budget = checkDailyBudget({
        auditIndex,
        dailyBudgetUsd: guardrails.dailyBudgetUsd,
      });
      if (!budget.allowed) {
        const msg = `Daily LLM budget reached ($${budget.spentTodayUsd.toFixed(2)} / $${budget.budgetUsd.toFixed(2)} spent today). Skipping AI run for "${chore.name}". Adjust the daily budget in Options or use a 0-token local script.`;
        void emitAgentLog(
          {
            runId,
            channel: 'error',
            title: `${chore.name}: Daily budget reached`,
            body: msg,
          },
          'Daily budget reached',
        );
        return await finalize({
          runId,
          startedAt,
          finishedAt: Date.now(),
          trigger: req.trigger,
          status: 'skipped',
          provider: cfg.provider,
          model: cfg.model,
          summary: msg,
          toolCalls,
          tokens,
          choreId: chore.id,
          choreName: chore.name,
          choreIcon: chore.icon,
          dryRun: isDryRun,
          executionMode: 'agent',
        });
      }
    }

    const apiKey = activeKey(cfg);
    if (!apiKey) {
      const msg = `No ${cfg.provider} API key configured. Open Settings to add a key (or enable a 0-token local script on this chore).`;
      void emitAgentLog(
        {
          runId,
          channel: 'error',
          title: `${chore.name}: Missing API key`,
          body: msg,
        },
        'Missing API key',
      );
      return await finalize({
        runId,
        startedAt,
        finishedAt: Date.now(),
        trigger: req.trigger,
        status: 'skipped',
        provider: cfg.provider,
        model: cfg.model,
        summary: msg,
        toolCalls,
        tokens,
        choreId: chore.id,
        choreName: chore.name,
        choreIcon: chore.icon,
        dryRun: isDryRun,
        executionMode: 'agent',
      });
    }

    const customTools = await buildToolSet(chore.prompt, {
      allowedPermissions: chore.permissions,
      dryRun: isDryRun,
      onDryRunAction,
      maxAutoCloseTabs,
    });
    const agentTools = toPiAgentTools(customTools);
    const hasActiveRoutine = Boolean(chore.routine?.enabled && chore.routine.code?.trim());
    // When a chore already has an active 0-token pre-pass routine, keep the runtime
    // system prompt compact to avoid burning thousands of input tokens per step.
    const codeModePrompt = hasActiveRoutine
      ? ''
      : await buildRuntimeCodeModePrompt(scopedCodeModeTools);
    setActiveChoreIdForRoutineTool(chore.id);
    setActiveChoreIdForLearningTool(chore.id);
    const memoryKeyName = `chore_${chore.id.replace(/[^a-zA-Z0-9_]/g, '_')}_memory`;
    const systemPromptParts = [
      chore.prompt,
      hasActiveRoutine
        ? `## Chore Runtime Context
- Chore: ${chore.name} (id: \`${chore.id}\`), memory key: \`${memoryKeyName}\`.
- Prefer completing all mutations in ONE tool turn (or a single \`code_mode\` call) using the context already provided below.`
        : `## Chore Runtime Context & Fast Execution
- Chore Name: ${chore.name} (id: \`${chore.id}\`)
- Dedicated storage memory key prefix: \`${memoryKeyName}\` (use this key when persisting state with \`storage_get\`/\`storage_set\` so chores never overwrite each other).
- **Speed & Token Efficiency**: Prefer batching multi-item browser reads/mutations inside a single \`code_mode\` call instead of serial tool turns.
- **Repeatable Local Scripts**: Whenever this chore's rules can be executed deterministically (or its common case can run locally with \`{ handled: false }\` fallback for edge cases), call \`chore_save_routine\` with a clean async JS script so all future runs execute locally in ~30ms with 0 LLM tokens (set \`runOnBoot: true\` if the script should also re-run/re-register when Chrome starts).`,
    ];
    if (isDryRun) {
      systemPromptParts.push(
        `## DRY-RUN PREVIEW MODE\nYou are running in **DRY-RUN preview mode**. All mutating browser tools are simulated and will NOT modify real tabs, bookmarks, or storage. Still plan and call the exact tools you would run, then summarize clearly what WOULD happen in 2–5 bullet points.`,
      );
    }
    if (codeModePrompt) {
      systemPromptParts.push(codeModePrompt);
    }
    const fullSystemPrompt = systemPromptParts.join('\n\n');

    streamLogger = createRunStreamLogger(runId);
    const effectiveUserMsg = [req.customUserMessage, routineHandoffNote]
      .filter(Boolean)
      .join('\n\n') || undefined;
    const { userMessage, contextSummary } = await composeChoreUserMessage({
      chore,
      trigger: req.trigger,
      customUserMessage: effectiveUserMsg,
      triggerEvent: req.triggerEvent,
      dryRun: isDryRun,
    });
    updateActiveRunContext(runToken, contextSummary);

    const pendingByName = new Map<string, Array<{ at: number; args: unknown }>>();

    const hooks: PiAgentHooks = {
      onStepStart: async (event) => {
        if (abortController.signal.aborted) {
          throw new Error('Run stopped by user');
        }
        streamLogger?.setStep(event.step);
        void emitAgentLog(
          {
            runId,
            channel: 'step-start',
            step: event.step,
            title: `Step ${event.step + 1} (${event.tokensSoFar} tokens)`,
            data: { ...event, contextSummary, choreId: chore.id },
          },
          `Step ${event.step + 1}`,
        );
      },
      onPreToolUse: async (event) => {
        if (abortController.signal.aborted) {
          throw new Error('Run stopped by user');
        }
        if (!isDryRun) {
          recordToolMutationFromCall(event.toolName, event.args);
        }
        streamLogger?.flush();
        const key = `${event.step}:${event.toolName}`;
        const queue = pendingByName.get(key) ?? [];
        queue.push({ at: Date.now(), args: event.args });
        pendingByName.set(key, queue);
        void emitAgentLog(
          {
            runId,
            channel: 'tool-call',
            step: event.step,
            title: `${isDryRun ? '[DRY-RUN] ' : ''}Calling ${event.toolName}`,
            data: event.args,
          },
          `Executing ${event.toolName}...`,
        );
        return { decision: 'allow' };
      },
      onPostToolUse: async (event) => {
        streamLogger?.flush();
        const key = `${event.step}:${event.toolName}`;
        const queue = pendingByName.get(key);
        const pending = queue?.shift();
        if (queue && queue.length === 0) {
          pendingByName.delete(key);
        }
        if (!isDryRun) {
          recordToolMutationFromCall(event.toolName, pending?.args ?? event.args, event.result);
        }
        toolCalls.push({
          at: pending?.at ?? Date.now(),
          name: event.toolName,
          args: pending?.args ?? event.args,
          durationMs: event.durationMs,
          result: event.result,
        });
        void emitAgentLog(
          {
            runId,
            channel: 'tool-result',
            step: event.step,
            title: `Completed ${event.toolName} (${event.durationMs}ms)`,
            data: event.result,
            durationMs: event.durationMs,
          },
          `Completed ${event.toolName}`,
        );
      },
      onUsage: async (record) => {
        tokens.input += record.inputTokens;
        tokens.output += record.outputTokens;
        tokens.estimatedCost += record.estimatedCost;
      },
      onComplete: async (event) => {
        streamLogger?.flush();
        const totalTokens =
          (event.usage?.totalInputTokens ?? 0) + (event.usage?.totalOutputTokens ?? 0);
        void emitAgentLog(
          {
            runId,
            channel: 'run-complete',
            title: `${chore.name} completed (${event.totalSteps} steps, ${totalTokens} tokens)`,
            body: event.result,
            data: event.usage,
          },
          'Complete',
        );
      },
    };

    const startTitle = `${isDryRun ? '[DRY-RUN] ' : ''}${chore.name} (${req.trigger})`;
    void emitAgentLog(
      {
        runId,
        channel: 'run-start',
        title: startTitle,
        body: `Model: ${cfg.model} (${cfg.provider})${isDryRun ? ' — Dry-Run preview (no browser changes)' : ''}`,
        data: {
          choreId: chore.id,
          choreName: chore.name,
          trigger: req.trigger,
          provider: cfg.provider,
          model: cfg.model,
          dryRun: isDryRun,
          contextSummary,
        },
      },
      startTitle,
    );

    const models = createExtensionModels({
      getEnabledProviderTools: (provider) =>
        getEnabledProviderToolNames(provider, cfg.disabledProviderTools),
      onGoogleNativeData: streamLogger.onGoogleNativeData,
    });
    const model = resolveExtensionModel(models, cfg.provider, cfg.model);

    const result = await runPiAgentLoop({
      models,
      model,
      apiKey,
      systemPrompt: fullSystemPrompt,
      userMessage,
      tools: agentTools,
      maxIterations: 12,
      signal: abortController.signal,
      onPayload: streamLogger.onPayload,
      hooks,
      onAgentEvent: streamLogger.onAgentEvent,
    });

    if (tokens.estimatedCost === 0 && result.usage) {
      tokens = {
        input: result.usage.totalInputTokens,
        output: result.usage.totalOutputTokens,
        estimatedCost:
          result.usage.totalCost ||
          estimateFallbackCost(
            cfg.model,
            result.usage.totalInputTokens,
            result.usage.totalOutputTokens,
          ) ||
          0,
      };
    }

    const rawSummary = (result.text || '').trim().slice(0, 220) || '(completed)';
    return await finalize({
      runId,
      startedAt,
      finishedAt: Date.now(),
      trigger: req.trigger,
      status: 'ok',
      provider: cfg.provider,
      model: cfg.model,
      summary: isDryRun && !rawSummary.startsWith('[DRY-RUN]') ? `[DRY-RUN] ${rawSummary}` : rawSummary,
      finalText: result.text,
      steps: result.steps,
      toolCalls,
      tokens,
      choreId: chore.id,
      choreName: chore.name,
      choreIcon: chore.icon,
      dryRun: isDryRun,
      executionMode: 'agent',
    });
  } catch (err) {
    streamLogger?.flush();
    const didTimeout = keepalive?.timedOut() ?? false;
    const isAborted =
      !didTimeout &&
      (abortController.signal.aborted ||
        (err instanceof Error &&
          (err.name === 'AbortError' || err.message.includes('stopped by user'))));
    const errorMsg = didTimeout
      ? 'Run exceeded 4.5-minute MV3 service worker time limit'
      : isAborted
        ? 'Run stopped by user'
        : err instanceof Error
          ? err.message
          : String(err);

    void emitAgentLog(
      {
        runId,
        channel: 'error',
        title: isAborted
          ? `${chore.name}: Stopped`
          : `${chore.name}: ${errorMsg}`,
        body: err instanceof Error ? err.stack : undefined,
      },
      isAborted ? 'Stopped' : 'Failed',
    );

    return await finalize({
      runId,
      startedAt,
      finishedAt: Date.now(),
      trigger: req.trigger,
      status: isAborted ? 'stopped' : 'error',
      provider: cfgProvider,
      model: cfgModel,
      summary: errorMsg,
      error: err instanceof Error ? err.stack ?? err.message : String(err),
      toolCalls,
      tokens,
      choreId: chore.id,
      choreName: chore.name,
      choreIcon: chore.icon,
      dryRun: isDryRun,
      executionMode: 'agent',
    });
  } finally {
    setChromeBridgeAllowedPermissions(prevAllowedPerms);
    if (isDryRun) {
      setChromeBridgeDryRun(false);
    }
    keepalive?.stop();
    unregisterActiveRun(runToken);
    setCurrentChoreContext(null);
    setActiveChoreIdForRoutineTool(null);
    setActiveChoreIdForLearningTool(null);
    void reconcileStaleRunStatus();
    clearActiveRunToolContext();
  }
}

async function composeChoreUserMessage(opts: {
  chore: Chore;
  trigger: AuditEntry['trigger'];
  customUserMessage?: string;
  triggerEvent?: { at: number; source: string; payload: unknown };
  dryRun: boolean;
}): Promise<{ userMessage: string; contextSummary: RunContextSummary }> {
  const { chore, trigger, customUserMessage, triggerEvent, dryRun } = opts;
  const parts: string[] = [];

  if (customUserMessage) {
    parts.push(customUserMessage);
  } else if (dryRun) {
    parts.push(`Dry-run preview for chore "${chore.name}". Inspect state, simulate actions, and report clearly what would change.`);
  } else if (trigger === 'event' && triggerEvent) {
    parts.push(`Triggered by Chrome event "${triggerEvent.source}" for chore "${chore.name}".`);
  } else if (trigger === 'manual') {
    parts.push(`Manual run requested by user for chore "${chore.name}". Execute immediately.`);
  } else {
    parts.push(`Scheduled run (${trigger}) for chore "${chore.name}".`);
  }

  const contextSummary: RunContextSummary = {
    actionLabel: chore.name,
  };

  // Inject local time context
  const nowDate = new Date();
  const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const localHHMM = `${String(nowDate.getHours()).padStart(2, '0')}:${String(nowDate.getMinutes()).padStart(2, '0')}`;
  const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'local';
  parts.push(
    `Current local time: ${dayNames[nowDate.getDay()]} ${nowDate.getFullYear()}-${String(nowDate.getMonth() + 1).padStart(2, '0')}-${String(nowDate.getDate()).padStart(2, '0')} ${localHHMM} (dayOfWeek=${nowDate.getDay()}, timezone=${localTz}, epochMs=${nowDate.getTime()})`,
  );

  // Inject chore-specific settings if present
  if (chore.settings && Object.keys(chore.settings).length > 0) {
    parts.push(
      `Current chore preferences:\n\`\`\`json\n${JSON.stringify(chore.settings, null, 2)}\n\`\`\``,
    );
  }

  // Inject living follow-on advice log accumulated via voice, typing, or approved learnings
  if (Array.isArray(chore.adviceLog) && chore.adviceLog.length > 0) {
    const adviceLines = chore.adviceLog.map((a) => `- ${a.text}`).join('\n');
    parts.push(
      `## User Follow-on Advice & Standing Rules\nAlways follow these user-supplied standing rules (and if you create a Markdown artifact, briefly note any rule that shaped your output under "Applied Guidance"):\n${adviceLines}`,
    );
  }

  // Pre-inject this chore's persisted memory so the LLM doesn't spend an extra round-trip calling storage_get
  try {
    const memoryKey = `chore_${chore.id.replace(/[^a-zA-Z0-9_]/g, '_')}_memory`;
    const storedMemory = await readStateValue(memoryKey);
    if (storedMemory !== null && storedMemory !== undefined) {
      const serialized = JSON.stringify(storedMemory);
      if (serialized && serialized.length <= 4500) {
        parts.push(
          `Current chore memory (\`${memoryKey}\`):\n\`\`\`json\n${serialized}\n\`\`\``,
        );
      } else if (serialized) {
        parts.push(
          `Current chore memory (\`${memoryKey}\`, truncated to 4500 chars):\n\`\`\`json\n${serialized.slice(0, 4500)}\n\`\`\``,
        );
      }
    }
  } catch {
    // ignore memory pre-read failures
  }

  // Strictly scope pre-injected browser context to permissions THIS chore declared AND Chrome granted
  const chorePermSet = new Set(chore.permissions);
  const permStatus = await getChorePermissionStatus(chore);
  const grantedSet = new Set(permStatus.grantedPermissions);

  if (chorePermSet.has('tabs') && grantedSet.has('tabs') && chrome.tabs?.query) {
    try {
      const allTabs = await chrome.tabs.query({});
      const trimQueryStrings = allTabs.length > 20;
      const compactTabs = allTabs.map((t) => {
        const urlStr = t.url || t.pendingUrl || '';
        let domain = '';
        let canScript = false;
        let compactUrl = urlStr;
        try {
          const u = new URL(urlStr);
          domain = u.hostname.toLowerCase().replace(/^www\./i, '');
          canScript =
            (u.protocol === 'http:' || u.protocol === 'https:') &&
            !domain.includes('chromewebstore') &&
            !t.discarded;
          if (trimQueryStrings && !t.active && (u.search || u.hash)) {
            compactUrl = `${u.origin}${u.pathname}`;
          }
        } catch {
          // ignore
        }
        return {
          id: t.id,
          windowId: t.windowId,
          index: t.index,
          groupId: t.groupId ?? -1,
          ...(t.pinned ? { pinned: true } : {}),
          ...(t.active ? { active: true } : {}),
          ...(t.audible ? { audible: true } : {}),
          ...(t.incognito ? { incognito: true } : {}),
          ...(t.openerTabId !== undefined ? { openerTabId: t.openerTabId } : {}),
          domain,
          title: sanitizeUntrustedText(t.title ?? '', 120),
          url: sanitizeUntrustedText(compactUrl, trimQueryStrings ? 140 : 200),
          ...(canScript ? { canScript: true } : {}),
        };
      });

      const browserStateChunks: string[] = [
        `Current open browser tabs (${compactTabs.length}):\n\`\`\`json\n${JSON.stringify(compactTabs)}\n\`\`\``,
      ];

      contextSummary.tabCount = compactTabs.length;
      contextSummary.ungroupedCount = compactTabs.filter(
        (t) => !t.pinned && (t.groupId === -1 || t.groupId === undefined),
      ).length;
      contextSummary.sampleDomains = Array.from(
        new Set(compactTabs.map((t) => t.domain).filter(Boolean)),
      ).slice(0, 4);

      if (chorePermSet.has('tabGroups') && grantedSet.has('tabGroups') && chrome.tabGroups?.query) {
        const allGroups = await chrome.tabGroups.query({});
        const compactGroups = allGroups.map((g) => ({
          id: g.id,
          windowId: g.windowId,
          title: sanitizeUntrustedText(g.title || '', 80),
          color: g.color,
          collapsed: g.collapsed,
          tabCount: compactTabs.filter((t) => t.groupId === g.id).length,
        }));
        browserStateChunks.push(
          `Current tab groups (${compactGroups.length}):\n\`\`\`json\n${JSON.stringify(compactGroups)}\n\`\`\``,
        );
        contextSummary.groupCount = compactGroups.length;
      }

      parts.push(
        wrapUntrustedBrowserData('open_tabs_and_groups', browserStateChunks.join('\n\n')),
      );
    } catch {
      // ignore
    }
  }

  if (triggerEvent) {
    const line = `${new Date(triggerEvent.at).toISOString()} [${triggerEvent.source}] ${sanitizeUntrustedText(JSON.stringify(triggerEvent.payload), 800)}`;
    parts.push(
      `Triggering browser event:\n${wrapUntrustedBrowserData('trigger_event', line)}`,
    );
  } else if (trigger === 'event') {
    const { events } = await drainEventsBatch(MAX_EVENTS_PER_BATCH);
    const relevant = events.filter((e) => chore.eventTriggers.includes(e.source));
    if (relevant.length > 0) {
      const lines = relevant
        .map(
          (e) =>
            `  - ${new Date(e.at).toISOString()} [${e.source}] ${sanitizeUntrustedText(JSON.stringify(e.payload), 500)}`,
        )
        .join('\n');
      parts.push(`Recent browser events:\n${wrapUntrustedBrowserData('chrome_events', lines)}`);
    }
  }

  return {
    userMessage: parts.join('\n\n'),
    contextSummary,
  };
}

async function recordUndoLearningSignal(action: {
  choreId?: string;
  choreName?: string;
  toolName?: string;
  label?: string;
  detail?: string;
}): Promise<void> {
  try {
    const prior = await listInteractionSignals();
    const domains = extractDomainsFromText(`${action.label || ''} ${action.detail || ''}`);
    await recordInteractionSignal({
      kind: 'chore-undo',
      choreId: action.choreId,
      choreName: action.choreName,
      toolName: action.toolName,
      label: action.label,
      domains,
    });
    const suggestion = deriveUndoLearningSuggestion(action, prior);
    if (suggestion && action.choreId) {
      const added = await addChorePendingLearning(action.choreId, suggestion);
      if (added.added) {
        chrome.runtime.sendMessage({ type: 'chores-updated', choreId: action.choreId }).catch(() => {});
      }
    }
  } catch {
    // Best-effort passive learning must never break undo
  }
}

async function restoreTabSnapshot(explicitSnapshot?: SortSnapshot): Promise<{ ok: boolean; restoredTabs: number; error?: string }> {
  try {
    type TabGroupColor = chrome.tabGroups.Color;
    interface StoredSnapshot {
      tabs?: Array<{ id: number; groupId: number; index: number; windowId: number }>;
      groups?: Array<{ id: number; title?: string; color?: TabGroupColor; collapsed?: boolean }>;
    }
    let snapshot: StoredSnapshot | undefined = explicitSnapshot as StoredSnapshot | undefined;
    if (!snapshot) {
      const stored = await chrome.storage.local.get(['activeUndoToast', 'lastSortSnapshot']);
      const toast = stored.activeUndoToast as { snapshot?: StoredSnapshot } | undefined;
      snapshot = (toast?.snapshot || stored.lastSortSnapshot) as StoredSnapshot | undefined;
    }

    if (!snapshot || !Array.isArray(snapshot.tabs)) {
      return { ok: false, restoredTabs: 0, error: 'No sort snapshot found to restore' };
    }

    const tabs = snapshot.tabs;
    const ungroupTabIds: number[] = [];
    const groupMap = new Map<number, { tabIds: number[]; windowId?: number }>();

    for (const t of tabs) {
      if (t.groupId === -1 || t.groupId === undefined) {
        ungroupTabIds.push(t.id);
      } else {
        const entry = groupMap.get(t.groupId) || { tabIds: [], windowId: t.windowId };
        entry.tabIds.push(t.id);
        groupMap.set(t.groupId, entry);
      }
    }

    if (ungroupTabIds.length > 0 && chrome.tabs?.ungroup) {
      try {
        await chrome.tabs.ungroup(ungroupTabIds as [number, ...number[]]);
      } catch {
        // ignore closed tabs
      }
    }

    const metaById = new Map<number, { title?: string; color?: TabGroupColor; collapsed?: boolean }>();
    for (const g of snapshot.groups || []) {
      metaById.set(g.id, g);
    }

    const restoredMeta: Array<{
      groupId: number;
      meta: { title?: string; color?: TabGroupColor; collapsed?: boolean };
    }> = [];

    for (const [oldGroupId, groupInfo] of groupMap.entries()) {
      if (groupInfo.tabIds.length === 0 || !chrome.tabs?.group) continue;
      try {
        const createProps =
          groupInfo.windowId !== undefined ? { windowId: groupInfo.windowId } : undefined;
        const newGroupId = await chrome.tabs.group({
          tabIds: groupInfo.tabIds as [number, ...number[]],
          createProperties: createProps,
        } as chrome.tabs.GroupOptions);
        const meta = metaById.get(oldGroupId);
        if (meta) restoredMeta.push({ groupId: newGroupId, meta });
      } catch {
        // ignore
      }
    }

    const sortedTabs = [...tabs].sort((a, b) => a.index - b.index);
    for (const t of sortedTabs) {
      try {
        await chrome.tabs.move(t.id, { index: t.index });
      } catch {
        // ignore
      }
    }

    if (chrome.tabGroups?.update) {
      for (const item of restoredMeta) {
        try {
          await chrome.tabGroups.update(item.groupId, {
            title: item.meta.title,
            color: item.meta.color,
            collapsed: item.meta.collapsed,
          });
        } catch {
          // ignore
        }
      }
    }

    await chrome.storage.local.remove(['activeUndoToast', 'lastSortSnapshot']);
    try {
      await chrome.action.setBadgeText({ text: '' });
      await chrome.action.setTitle({ title: chrome.runtime.getManifest().name });
      chrome.runtime.sendMessage({ type: 'action-history-updated' }).catch(() => {});
    } catch {
      // ignore
    }

    return { ok: true, restoredTabs: tabs.length };
  } catch (err) {
    return { ok: false, restoredTabs: 0, error: (err as Error).message };
  }
}

async function testProvider(patch: Partial<Config>): Promise<AuditEntry> {
  const runId = newRunId();
  const startedAt = Date.now();
  const base = await getConfig();
  const staticCfg: StaticConfig = await getStaticConfig();

  const allowedProviders =
    staticCfg.providers?.allowed && staticCfg.providers.allowed.length > 0
      ? staticCfg.providers.allowed
      : (['google', 'anthropic', 'openai', 'chrome-ai'] as Provider[]);

  const effectiveProvider: Provider =
    patch?.provider && allowedProviders.includes(patch.provider)
      ? patch.provider
      : base.provider;
  const effectiveModel =
    typeof patch?.model === 'string' && patch.model.trim() ? patch.model.trim() : base.model;

  const cfg: Config = {
    ...base,
    provider: effectiveProvider,
    model: effectiveModel,
    keys: { ...base.keys, ...(patch?.keys ?? {}) },
  };
  if (isLocalProvider(cfg.provider)) {
    const availability = await checkChromeAiAvailability();
    if (!isChromeAiUsable(availability)) {
      return {
        runId,
        startedAt,
        finishedAt: Date.now(),
        trigger: 'onboarding-test',
        status: 'skipped',
        provider: cfg.provider,
        model: cfg.model,
        summary: `Chrome Built-in AI status is "${availability}". Enable chrome://flags/#prompt-api-for-gemini-nano in Chrome 138+ (or choose a cloud provider).`,
        toolCalls: [],
        tokens: { input: 0, output: 0, estimatedCost: 0 },
      };
    }
  }
  const apiKey = activeKey(cfg);
  if (!apiKey) {
    return {
      runId,
      startedAt,
      finishedAt: Date.now(),
      trigger: 'onboarding-test',
      status: 'skipped',
      provider: cfg.provider,
      model: cfg.model,
      summary: `No ${cfg.provider} API key to test`,
      toolCalls: [],
      tokens: { input: 0, output: 0, estimatedCost: 0 },
    };
  }

  const abortController = new AbortController();
  const timeout = setTimeout(
    () => abortController.abort(new Error('Connection test timed out after 20s')),
    20_000,
  );

  try {
    const models = createExtensionModels({
      getEnabledProviderTools: () => new Set(),
    });
    const model = resolveExtensionModel(models, cfg.provider, cfg.model);
    const res = await models.completeSimple(
      model,
      {
        messages: [{ role: 'user', content: 'Reply with OK.', timestamp: Date.now() }],
      },
      {
        apiKey,
        maxTokens: 16,
        signal: abortController.signal,
      },
    );

    if (res.stopReason === 'error' || res.stopReason === 'aborted') {
      throw new Error(res.errorMessage || 'Provider error');
    }

    const responseText = res.content
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join('')
      .trim();

    const inputTokens =
      (res.usage?.input ?? 0) +
      (res.usage?.cacheRead ?? 0) +
      (res.usage?.cacheWrite ?? 0);
    const outputTokens = res.usage?.output ?? 0;
    const estimatedCost =
      (res.usage?.cost?.total && res.usage.cost.total > 0
        ? res.usage.cost.total
        : estimateFallbackCost(cfg.model, inputTokens, outputTokens)) || 0;

    const entry: AuditEntry = {
      runId,
      startedAt,
      finishedAt: Date.now(),
      trigger: 'onboarding-test',
      status: 'ok',
      provider: cfg.provider,
      model: cfg.model,
      summary: `Connection verified (${(responseText || 'OK').slice(0, 60)})`,
      finalText: responseText,
      steps: 1,
      toolCalls: [],
      tokens: { input: inputTokens, output: outputTokens, estimatedCost },
    };
    await writeAudit(entry);
    return entry;
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    const entry: AuditEntry = {
      runId,
      startedAt,
      finishedAt: Date.now(),
      trigger: 'onboarding-test',
      status: 'error',
      provider: cfg.provider,
      model: cfg.model,
      summary: errorMsg,
      error: err instanceof Error ? err.stack ?? err.message : String(err),
      toolCalls: [],
      tokens: { input: 0, output: 0, estimatedCost: 0 },
    };
    await writeAudit(entry);
    return entry;
  } finally {
    clearTimeout(timeout);
  }
}

function log(...args: unknown[]): void {
  console.log(`[${chrome.runtime.getManifest().name}]`, ...args);
}
