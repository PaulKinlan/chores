/**
 * Per-Chore Alarm Scheduler & Jitter Guard
 *
 * Pure scheduling calculations + Chrome Alarms synchronization so every
 * enabled chore gets its own independent `chore:<id>` schedule.
 */

import type { Chore, ChoreSchedule } from './chores';

export const CHORE_ALARM_PREFIX = 'chore:';
export const CHORE_RESUME_ALARM_PREFIX = 'chore-resume:';
export const CHORE_PAUSED_REMINDER_PREFIX = 'chore-paused-reminder:';
export const CHORE_LAST_SCHEDULED_KEY = '__chores_last_scheduled_map';

const MIN_PAUSED_INTERVAL_REMINDER_MS = 30 * 60_000; // Wait at least 30m before nudging about paused interval chores

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function choreAlarmName(choreId: string): string {
  return `${CHORE_ALARM_PREFIX}${choreId}`;
}

export function parseChoreAlarmName(alarmName: string): string | null {
  if (!alarmName || !alarmName.startsWith(CHORE_ALARM_PREFIX)) {
    return null;
  }
  const id = alarmName.slice(CHORE_ALARM_PREFIX.length).trim();
  return id || null;
}

export function choreResumeAlarmName(choreId: string): string {
  return `${CHORE_RESUME_ALARM_PREFIX}${choreId}`;
}

export function parseChoreResumeAlarmName(alarmName: string): string | null {
  if (!alarmName || !alarmName.startsWith(CHORE_RESUME_ALARM_PREFIX)) {
    return null;
  }
  const id = alarmName.slice(CHORE_RESUME_ALARM_PREFIX.length).trim();
  return id || null;
}

export function chorePausedReminderAlarmName(choreId: string): string {
  return `${CHORE_PAUSED_REMINDER_PREFIX}${choreId}`;
}

export function parseChorePausedReminderAlarmName(alarmName: string): string | null {
  if (!alarmName || !alarmName.startsWith(CHORE_PAUSED_REMINDER_PREFIX)) {
    return null;
  }
  const id = alarmName.slice(CHORE_PAUSED_REMINDER_PREFIX.length).trim();
  return id || null;
}

/**
 * Computes when a proactive "your schedule is turned off" reminder should fire
 * for a paused scheduled chore.
 *
 * - For `daily` / `weekly`: right at the first missed scheduled run time after `pausedAt`.
 * - For `interval`: at `max(pausedAt + interval, pausedAt + 30m)` so quick toggles don't nag.
 * - For `manual`: returns `null` (no recurring schedule to miss).
 */
export function computePausedReminderAt(
  schedule: ChoreSchedule,
  pausedAtMs: number,
): number | null {
  if (!schedule || schedule.kind === 'manual' || !Number.isFinite(pausedAtMs) || pausedAtMs <= 0) {
    return null;
  }
  const nextScheduled = computeNextRunAt(schedule, pausedAtMs);
  if (!nextScheduled) return null;
  if (schedule.kind === 'interval') {
    return Math.max(nextScheduled, pausedAtMs + MIN_PAUSED_INTERVAL_REMINDER_MS);
  }
  return nextScheduled;
}

export interface PausedScheduleNotice {
  choreId: string;
  choreName: string;
  pausedAt: number;
  missedSince: number;
  scheduleLabel: string;
  message: string;
}

export function formatPausedDuration(pausedAtMs: number, nowMs: number = Date.now()): string {
  const diffSec = Math.max(0, Math.round((nowMs - pausedAtMs) / 1000));
  if (diffSec < 60) return 'just now';
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.round(diffHr / 24);
  return `${diffDays}d ago`;
}

/**
 * Returns paused scheduled chores that have missed at least one scheduled run
 * and haven't been snoozed (`resumeAt`) or dismissed by the user.
 */
export function getPausedScheduleNotices(
  chores: Chore[],
  nowMs: number = Date.now(),
): PausedScheduleNotice[] {
  const notices: PausedScheduleNotice[] = [];
  for (const chore of chores) {
    if (chore.enabled) continue;
    if (chore.autoPausedReason) continue; // Auto-paused chores already show their dedicated error banner
    if (chore.schedule.kind === 'manual') continue;
    if (!chore.pausedAt || chore.pausedAt <= 0) continue;
    if (chore.resumeAt && chore.resumeAt > nowMs) continue; // User set an intentional auto-resume timer
    if (chore.pauseReminderDismissedAt && chore.pauseReminderDismissedAt >= chore.pausedAt) {
      continue;
    }

    const reminderAt = computePausedReminderAt(chore.schedule, chore.pausedAt);
    const hasTriggeredReminder = Boolean(
      chore.pauseReminderSentAt && chore.pauseReminderSentAt >= chore.pausedAt,
    );
    if (!hasTriggeredReminder && (!reminderAt || nowMs < reminderAt)) {
      continue;
    }

    const scheduleLabel = formatScheduleSummary(chore.schedule, chore.eventTriggers);
    const ago = formatPausedDuration(chore.pausedAt, nowMs);
    notices.push({
      choreId: chore.id,
      choreName: chore.name,
      pausedAt: chore.pausedAt,
      missedSince: reminderAt ?? chore.pausedAt,
      scheduleLabel,
      message: `"${chore.name}" is turned off (paused ${ago}), so its scheduled run (${scheduleLabel}) couldn't execute.`,
    });
  }
  notices.sort((a, b) => a.pausedAt - b.pausedAt);
  return notices;
}

/**
 * Computes the next wall-clock timestamp (ms) when a schedule should fire.
 * Returns `null` for manual-only schedules.
 */
export function computeNextRunAt(
  schedule: ChoreSchedule,
  nowMs: number = Date.now(),
): number | null {
  if (!schedule || schedule.kind === 'manual') {
    return null;
  }

  if (schedule.kind === 'interval') {
    const mins = Math.max(1, schedule.intervalMinutes ?? 30);
    return nowMs + mins * 60_000;
  }

  const timeStr = schedule.timeOfDay || '18:00';
  const match = timeStr.match(/^(\d{1,2}):(\d{2})$/);
  const targetHour = match ? Math.min(23, Math.max(0, Number(match[1]))) : 18;
  const targetMinute = match ? Math.min(59, Math.max(0, Number(match[2]))) : 0;

  if (schedule.kind === 'daily') {
    const candidate = new Date(nowMs);
    candidate.setHours(targetHour, targetMinute, 0, 0);
    // Require at least 15 seconds in the future so an immediately-fired alarm schedules tomorrow
    if (candidate.getTime() <= nowMs + 15_000) {
      candidate.setDate(candidate.getDate() + 1);
    }
    return candidate.getTime();
  }

  if (schedule.kind === 'weekly') {
    const days =
      Array.isArray(schedule.daysOfWeek) && schedule.daysOfWeek.length > 0
        ? schedule.daysOfWeek
        : [5];
    const daySet = new Set(days);

    for (let offset = 0; offset <= 7; offset++) {
      const candidate = new Date(nowMs);
      candidate.setDate(candidate.getDate() + offset);
      candidate.setHours(targetHour, targetMinute, 0, 0);
      if (daySet.has(candidate.getDay()) && candidate.getTime() > nowMs + 15_000) {
        return candidate.getTime();
      }
    }
    return null;
  }

  return null;
}

/**
 * Formats a chore's schedule & event triggers into a short human-readable badge.
 */
export function formatScheduleSummary(
  schedule: ChoreSchedule,
  eventTriggers?: string[],
): string {
  const parts: string[] = [];

  if (schedule.kind === 'interval') {
    const mins = Math.max(1, schedule.intervalMinutes ?? 30);
    if (mins % 60 === 0 && mins >= 60) {
      const hrs = mins / 60;
      parts.push(hrs === 1 ? 'Every hour' : `Every ${hrs}h`);
    } else {
      parts.push(`Every ${mins}m`);
    }
  } else if (schedule.kind === 'daily') {
    parts.push(`Daily at ${schedule.timeOfDay || '18:00'}`);
  } else if (schedule.kind === 'weekly') {
    const days = (schedule.daysOfWeek || [5])
      .filter((d) => d >= 0 && d <= 6)
      .map((d) => DAY_NAMES[d]);
    const dayLabel =
      days.length === 7
        ? 'Every day'
        : days.length === 5 && !days.includes('Sun') && !days.includes('Sat')
          ? 'Weekdays'
          : days.join(', ') || 'Fri';
    parts.push(`${dayLabel} at ${schedule.timeOfDay || '17:00'}`);
  }

  if (schedule.kind !== 'manual' && schedule.waitForIdle) {
    parts.push('when idle');
  }

  if (Array.isArray(eventTriggers) && eventTriggers.length > 0) {
    parts.push(
      eventTriggers.length === 1
        ? `on ${eventTriggers[0]}`
        : `on ${eventTriggers.length} events`,
    );
  }

  if (parts.length === 0) {
    return 'Manual only';
  }

  return parts.join(' · ');
}

/**
 * Guards against Chrome wake-up catch-up jitter double-firing an interval chore.
 */
export function shouldSkipChoreIntervalAlarm(opts: {
  schedule: ChoreSchedule;
  lastScheduledRunAt: number;
  now?: number;
}): { skip: boolean; elapsedSec?: number } {
  const { schedule, lastScheduledRunAt } = opts;
  const now = opts.now ?? Date.now();
  if (schedule.kind !== 'interval') {
    return { skip: false };
  }
  if (!lastScheduledRunAt || lastScheduledRunAt <= 0) {
    return { skip: false };
  }
  const mins = Math.max(1, schedule.intervalMinutes ?? 30);
  const minElapsedMs = mins * 60_000 * 0.85;
  const elapsedMs = now - lastScheduledRunAt;
  if (elapsedMs < minElapsedMs) {
    return {
      skip: true,
      elapsedSec: Math.max(0, Math.round(elapsedMs / 1000)),
    };
  }
  return { skip: false };
}

/**
 * Synchronizes a single chore's Chrome alarms:
 *   - `chore:<id>`: recurring/scheduled run alarm (when enabled)
 *   - `chore-resume:<id>`: auto-resume timer (when snoozed with `resumeAt`)
 *   - `chore-paused-reminder:<id>`: one-shot proactive missed-run reminder (when paused)
 */
export async function syncChoreAlarm(chore: Chore, forceReset = false): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.alarms) return;
  const runName = choreAlarmName(chore.id);
  const resumeName = choreResumeAlarmName(chore.id);
  const reminderName = chorePausedReminderAlarmName(chore.id);
  const now = Date.now();

  if (!chore.enabled) {
    await chrome.alarms.clear(runName);

    // 1. Auto-resume timer if the user snoozed this chore temporarily
    if (chore.resumeAt && chore.resumeAt > now + 5_000) {
      await chrome.alarms.clear(reminderName);
      const existingResume = await chrome.alarms.get(resumeName);
      if (!existingResume || Math.abs(existingResume.scheduledTime - chore.resumeAt) > 15_000) {
        await chrome.alarms.clear(resumeName);
        await chrome.alarms.create(resumeName, { when: chore.resumeAt });
      }
      return;
    }
    await chrome.alarms.clear(resumeName);

    // 2. Proactive missed-schedule reminder (once per pause session for scheduled chores)
    const alreadyNotified = Boolean(
      chore.pauseReminderSentAt && chore.pausedAt && chore.pauseReminderSentAt >= chore.pausedAt,
    );
    const alreadyDismissed = Boolean(
      chore.pauseReminderDismissedAt &&
        chore.pausedAt &&
        chore.pauseReminderDismissedAt >= chore.pausedAt,
    );
    if (
      chore.schedule.kind !== 'manual' &&
      chore.pausedAt &&
      !chore.autoPausedReason &&
      !alreadyNotified &&
      !alreadyDismissed
    ) {
      const reminderWhen = computePausedReminderAt(chore.schedule, chore.pausedAt);
      if (reminderWhen) {
        const targetWhen = Math.max(now + 10_000, reminderWhen);
        const existingRem = await chrome.alarms.get(reminderName);
        if (!existingRem || Math.abs(existingRem.scheduledTime - targetWhen) > 60_000) {
          await chrome.alarms.clear(reminderName);
          await chrome.alarms.create(reminderName, { when: targetWhen });
        }
        return;
      }
    }
    await chrome.alarms.clear(reminderName);
    return;
  }

  // Chore is enabled — clear any pause/resume helper alarms
  await Promise.all([chrome.alarms.clear(resumeName), chrome.alarms.clear(reminderName)]);

  if (chore.schedule.kind === 'manual') {
    await chrome.alarms.clear(runName);
    return;
  }

  if (chore.schedule.kind === 'interval') {
    const mins = Math.max(1, chore.schedule.intervalMinutes ?? 30);
    const existing = await chrome.alarms.get(runName);
    if (!forceReset && existing && existing.periodInMinutes === mins) {
      return;
    }
    await chrome.alarms.clear(runName);
    await chrome.alarms.create(runName, {
      delayInMinutes: mins,
      periodInMinutes: mins,
    });
    return;
  }

  // Daily or weekly: schedule exact next wall-clock timestamp; rescheduled after each firing
  const nextWhen = computeNextRunAt(chore.schedule, now);
  if (!nextWhen) {
    await chrome.alarms.clear(runName);
    return;
  }

  const existing = await chrome.alarms.get(runName);
  if (!forceReset && existing && Math.abs(existing.scheduledTime - nextWhen) < 60_000) {
    return;
  }

  await chrome.alarms.clear(runName);
  await chrome.alarms.create(runName, { when: nextWhen });
}

/**
 * Reconciles all `chore:*`, `chore-resume:*`, and `chore-paused-reminder:*` alarms
 * against the persisted chores list, removing orphaned alarms for deleted chores.
 */
export async function syncAllChoreAlarms(chores: Chore[], forceReset = false): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.alarms) return;
  const knownIds = new Set<string>(chores.map((c) => c.id));

  for (const chore of chores) {
    await syncChoreAlarm(chore, forceReset);
  }

  const existingAlarms = await chrome.alarms.getAll();
  for (const alarm of existingAlarms) {
    const runId = parseChoreAlarmName(alarm.name);
    if (runId && !knownIds.has(runId)) {
      await chrome.alarms.clear(alarm.name);
      continue;
    }
    const resumeId = parseChoreResumeAlarmName(alarm.name);
    if (resumeId && !knownIds.has(resumeId)) {
      await chrome.alarms.clear(alarm.name);
      continue;
    }
    const reminderId = parseChorePausedReminderAlarmName(alarm.name);
    if (reminderId && !knownIds.has(reminderId)) {
      await chrome.alarms.clear(alarm.name);
    }
  }
}

export async function recordChoreScheduledRunAt(choreId: string, at: number): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) return;
  const stored = await chrome.storage.local.get(CHORE_LAST_SCHEDULED_KEY);
  const map =
    stored[CHORE_LAST_SCHEDULED_KEY] && typeof stored[CHORE_LAST_SCHEDULED_KEY] === 'object'
      ? { ...(stored[CHORE_LAST_SCHEDULED_KEY] as Record<string, number>) }
      : {};
  map[choreId] = at;
  await chrome.storage.local.set({ [CHORE_LAST_SCHEDULED_KEY]: map });
}

export async function getChoreLastScheduledRunAt(choreId: string): Promise<number> {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) return 0;
  const stored = await chrome.storage.local.get(CHORE_LAST_SCHEDULED_KEY);
  const map = stored[CHORE_LAST_SCHEDULED_KEY] as Record<string, number> | undefined;
  return typeof map?.[choreId] === 'number' ? map[choreId] : 0;
}
