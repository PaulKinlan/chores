/**
 * Per-Chore Alarm Scheduler & Jitter Guard
 *
 * Pure scheduling calculations + Chrome Alarms synchronization so every
 * enabled chore gets its own independent `chore:<id>` schedule.
 */

import type { Chore, ChoreSchedule } from './chores';

export const CHORE_ALARM_PREFIX = 'chore:';
export const CHORE_LAST_SCHEDULED_KEY = '__chores_last_scheduled_map';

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
 * Synchronizes a single chore's Chrome alarm to match its enabled state & schedule.
 */
export async function syncChoreAlarm(chore: Chore, forceReset = false): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.alarms) return;
  const name = choreAlarmName(chore.id);

  if (!chore.enabled || chore.schedule.kind === 'manual') {
    await chrome.alarms.clear(name);
    return;
  }

  if (chore.schedule.kind === 'interval') {
    const mins = Math.max(1, chore.schedule.intervalMinutes ?? 30);
    const existing = await chrome.alarms.get(name);
    if (!forceReset && existing && existing.periodInMinutes === mins) {
      return;
    }
    await chrome.alarms.clear(name);
    await chrome.alarms.create(name, {
      delayInMinutes: mins,
      periodInMinutes: mins,
    });
    return;
  }

  // Daily or weekly: schedule exact next wall-clock timestamp; rescheduled after each firing
  const nextWhen = computeNextRunAt(chore.schedule, Date.now());
  if (!nextWhen) {
    await chrome.alarms.clear(name);
    return;
  }

  const existing = await chrome.alarms.get(name);
  if (!forceReset && existing && Math.abs(existing.scheduledTime - nextWhen) < 60_000) {
    return;
  }

  await chrome.alarms.clear(name);
  await chrome.alarms.create(name, { when: nextWhen });
}

/**
 * Reconciles all `chore:*` alarms against the persisted chores list,
 * removing orphaned alarms for deleted or disabled chores.
 */
export async function syncAllChoreAlarms(chores: Chore[], forceReset = false): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.alarms) return;
  const activeNames = new Set<string>();

  for (const chore of chores) {
    if (chore.enabled && chore.schedule.kind !== 'manual') {
      activeNames.add(choreAlarmName(chore.id));
    }
    await syncChoreAlarm(chore, forceReset);
  }

  const existingAlarms = await chrome.alarms.getAll();
  for (const alarm of existingAlarms) {
    if (alarm.name.startsWith(CHORE_ALARM_PREFIX) && !activeNames.has(alarm.name)) {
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
