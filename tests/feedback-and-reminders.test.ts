import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CHORES_STORAGE_KEY,
  markChorePauseReminderState,
  normalizeChore,
  setChoreEnabled,
} from '../src/chores';
import {
  chorePausedReminderAlarmName,
  choreResumeAlarmName,
  computePausedReminderAt,
  getPausedScheduleNotices,
  parseChorePausedReminderAlarmName,
  parseChoreResumeAlarmName,
  syncChoreAlarm,
} from '../src/chore-scheduler';
import { applyRefinedChorePatch } from '../src/chore-ai';
import { CHORE_GALLERY } from '../src/chore-gallery';
import { upgradeGalleryChoresWithoutRoutines } from '../src/chore-seeding';

test('applyRefinedChorePatch applies feedback to prompt + routine, saves previousRoutine, and protects against gallery overwrite', async () => {
  const tpl = CHORE_GALLERY.find((t) => t.templateId === 'sorting-hat')!;
  const existing = normalizeChore({
    id: 'sorting-hat',
    templateId: 'sorting-hat',
    templateVersion: 1,
    name: tpl.name,
    icon: tpl.icon,
    category: tpl.category,
    description: tpl.description,
    prompt: tpl.prompt,
    enabled: true,
    permissions: [...tpl.permissions],
    schedule: { ...tpl.schedule },
    routine: { ...tpl.routine! },
    runCount: 7,
  });

  const updatedCode = `${existing.routine!.code}\n// Never touch jetski tabs`;
  const refined = applyRefinedChorePatch(existing, {
    changeSummary: 'Added a rule to never group or move Jetski tabs in both instructions and the 0-token script.',
    prompt: `${existing.prompt}\n- Never group, move, or close tabs matching "jetski".`,
    updateRoutine: true,
    routineCode: updatedCode,
  });

  assert.equal(refined.routineUpdated, true);
  assert.equal(refined.updatedChore.id, 'sorting-hat');
  assert.equal(refined.updatedChore.enabled, true);
  assert.equal(refined.updatedChore.runCount, 7);
  assert.ok(refined.updatedChore.prompt.includes('jetski'));
  assert.equal(refined.updatedChore.routine?.source, 'user', 'refined routine must be marked user-owned');
  assert.equal(refined.updatedChore.previousRoutine?.code, existing.routine!.code);

  // Verify future gallery upgrades will NOT overwrite the user's feedback-refined routine
  const store: Record<string, unknown> = {
    [CHORES_STORAGE_KEY]: [refined.updatedChore],
  };
  const prevChrome = (globalThis as any).chrome;
  (globalThis as any).chrome = {
    storage: {
      local: {
        get: async (key: string | string[]) => {
          if (typeof key === 'string') return { [key]: store[key] };
          const out: Record<string, unknown> = {};
          for (const k of key) out[k] = store[k];
          return out;
        },
        set: async (patch: Record<string, unknown>) => Object.assign(store, patch),
      },
    },
  };
  try {
    const upgraded = await upgradeGalleryChoresWithoutRoutines();
    assert.equal(upgraded, 0, 'gallery auto-upgrade must never clobber user-refined feedback rules');
  } finally {
    (globalThis as any).chrome = prevChrome;
  }
});

test('setChoreEnabled tracks pausedAt, resumeAt snooze, and clears pause state on re-enable', async () => {
  const store: Record<string, unknown> = {
    [CHORES_STORAGE_KEY]: [
      normalizeChore({
        id: 'sorting-hat',
        name: 'Sorting Hat',
        icon: 'sorting-hat',
        category: 'tabs',
        description: 'Tab organizer',
        prompt: 'Sort tabs',
        enabled: true,
        permissions: ['tabs', 'tabGroups'],
        schedule: { kind: 'interval', intervalMinutes: 15, waitForIdle: true },
      }),
    ],
  };
  const prevChrome = (globalThis as any).chrome;
  (globalThis as any).chrome = {
    storage: {
      local: {
        get: async (key: string | string[]) => {
          if (typeof key === 'string') return { [key]: store[key] };
          const out: Record<string, unknown> = {};
          for (const k of key) out[k] = store[k];
          return out;
        },
        set: async (patch: Record<string, unknown>) => Object.assign(store, patch),
      },
    },
  };

  try {
    const paused = await setChoreEnabled('sorting-hat', false);
    assert.ok(paused);
    assert.equal(paused.enabled, false);
    assert.equal(typeof paused.pausedAt, 'number');

    const resumeAt = Date.now() + 3_600_000;
    const snoozed = await setChoreEnabled('sorting-hat', false, { resumeAt });
    assert.equal(snoozed?.resumeAt, Math.round(resumeAt));

    const dismissed = await markChorePauseReminderState('sorting-hat', {
      sentAt: Date.now(),
      dismissedAt: Date.now(),
    });
    assert.ok(dismissed?.pauseReminderSentAt);
    assert.ok(dismissed?.pauseReminderDismissedAt);

    const resumed = await setChoreEnabled('sorting-hat', true);
    assert.equal(resumed?.enabled, true);
    assert.equal(resumed?.pausedAt, undefined);
    assert.equal(resumed?.resumeAt, undefined);
    assert.equal(resumed?.pauseReminderSentAt, undefined);
    assert.equal(resumed?.pauseReminderDismissedAt, undefined);
  } finally {
    (globalThis as any).chrome = prevChrome;
  }
});

test('computePausedReminderAt and getPausedScheduleNotices handle grace period, snooze, dismiss, and manual chores', () => {
  const base = new Date(2026, 6, 15, 10, 0, 0, 0).getTime();

  // Manual chore never gets a missed-schedule reminder
  assert.equal(computePausedReminderAt({ kind: 'manual' }, base), null);

  // Short 15m interval enforces 30m minimum grace period before nagging
  assert.equal(
    computePausedReminderAt({ kind: 'interval', intervalMinutes: 15 }, base),
    base + 30 * 60_000,
  );
  // Longer 60m interval waits full 60m
  assert.equal(
    computePausedReminderAt({ kind: 'interval', intervalMinutes: 60 }, base),
    base + 60 * 60_000,
  );

  const mkChore = (overrides: Record<string, unknown>) =>
    normalizeChore({
      id: 'c1',
      name: 'Sorting Hat',
      icon: 'sorting-hat',
      category: 'tabs',
      description: 'Sort',
      prompt: 'Sort tabs',
      enabled: false,
      permissions: ['tabs'],
      schedule: { kind: 'interval', intervalMinutes: 15, waitForIdle: true },
      pausedAt: base,
      ...overrides,
    });

  // 10m after pausing -> too soon, no notice yet
  assert.equal(getPausedScheduleNotices([mkChore({})], base + 10 * 60_000).length, 0);

  // 45m after pausing -> proactive notice appears
  const notices = getPausedScheduleNotices([mkChore({})], base + 45 * 60_000);
  assert.equal(notices.length, 1);
  assert.ok(notices[0].message.includes('Sorting Hat'));
  assert.ok(notices[0].message.includes('turned off'));

  // Snoozed with future resumeAt -> suppressed
  assert.equal(
    getPausedScheduleNotices([mkChore({ resumeAt: base + 120 * 60_000 })], base + 45 * 60_000).length,
    0,
  );

  // Dismissed -> suppressed
  assert.equal(
    getPausedScheduleNotices([mkChore({ pauseReminderDismissedAt: base + 35 * 60_000 })], base + 45 * 60_000)
      .length,
    0,
  );

  // Auto-paused error chore -> handled by dedicated error banner, not paused reminder
  assert.equal(
    getPausedScheduleNotices([mkChore({ autoPausedReason: 'Auto-paused after 4 errors' })], base + 45 * 60_000)
      .length,
    0,
  );
});

test('resume & paused-reminder alarm names round-trip and syncChoreAlarm schedules the right alarm', async () => {
  assert.equal(parseChoreResumeAlarmName(choreResumeAlarmName('sorting-hat')), 'sorting-hat');
  assert.equal(parseChoreResumeAlarmName('chore:sorting-hat'), null);
  assert.equal(
    parseChorePausedReminderAlarmName(chorePausedReminderAlarmName('sorting-hat')),
    'sorting-hat',
  );
  assert.equal(parseChorePausedReminderAlarmName('chore:sorting-hat'), null);

  const alarms = new Map<string, { name: string; scheduledTime: number; periodInMinutes?: number }>();
  const prevChrome = (globalThis as any).chrome;
  (globalThis as any).chrome = {
    alarms: {
      get: async (name: string) => alarms.get(name),
      getAll: async () => Array.from(alarms.values()),
      clear: async (name: string) => alarms.delete(name),
      create: async (name: string, info: { when?: number; delayInMinutes?: number; periodInMinutes?: number }) => {
        alarms.set(name, {
          name,
          scheduledTime: info.when ?? Date.now() + (info.delayInMinutes ?? 1) * 60_000,
          periodInMinutes: info.periodInMinutes,
        });
      },
    },
  };

  try {
    const now = Date.now();
    // Paused scheduled chore without snooze -> creates paused-reminder alarm
    await syncChoreAlarm(
      normalizeChore({
        id: 'sorting-hat',
        name: 'Sorting Hat',
        icon: 'sorting-hat',
        category: 'tabs',
        description: 'Sort',
        prompt: 'Sort',
        enabled: false,
        permissions: ['tabs'],
        schedule: { kind: 'interval', intervalMinutes: 15 },
        pausedAt: now,
      }),
    );
    assert.ok(alarms.has('chore-paused-reminder:sorting-hat'));
    assert.ok(!alarms.has('chore:sorting-hat'));
    assert.ok(!alarms.has('chore-resume:sorting-hat'));

    // Snoozed chore -> replaces reminder with chore-resume alarm
    await syncChoreAlarm(
      normalizeChore({
        id: 'sorting-hat',
        name: 'Sorting Hat',
        icon: 'sorting-hat',
        category: 'tabs',
        description: 'Sort',
        prompt: 'Sort',
        enabled: false,
        permissions: ['tabs'],
        schedule: { kind: 'interval', intervalMinutes: 15 },
        pausedAt: now,
        resumeAt: now + 3_600_000,
      }),
    );
    assert.ok(alarms.has('chore-resume:sorting-hat'));
    assert.ok(!alarms.has('chore-paused-reminder:sorting-hat'));
  } finally {
    (globalThis as any).chrome = prevChrome;
  }
});
