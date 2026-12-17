import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeChore,
  computeChorePermissionStatus,
  exportChoresJson,
  parseImportedChoresJson,
  createChoreFromTemplate,
  isPendingPermissionActionValid,
} from '../src/chores';
import { CHORE_GALLERY } from '../src/chore-gallery';
import {
  choreAlarmName,
  parseChoreAlarmName,
  computeNextRunAt,
  formatScheduleSummary,
  shouldSkipChoreIntervalAlarm,
} from '../src/chore-scheduler';
import { extractJsonObject } from '../src/chore-ai';
import {
  CHORE_ICON_IDS,
  normalizeChoreIcon,
  renderChoreIconTile,
  renderUiIcon,
} from '../src/icons';
import {
  formatBytesCompact,
  parseAttachmentImageData,
} from '../src/chore-input';
import { buildToolSet } from '../src/tools';
import { tabGroup } from '../src/tools/tab-group';

test('normalizeChore enforces safe bounds and derives event/idle permissions', () => {
  const chore = normalizeChore({
    name: 'Download Digest',
    description: 'Tracks completed downloads',
    prompt: 'Summarize downloads',
    permissions: ['invalidPerm', 'notifications'],
    eventTriggers: ['downloads.onChanged'],
    schedule: {
      kind: 'interval',
      intervalMinutes: 0,
      waitForIdle: true,
    },
  });

  assert.equal(chore.schedule.kind, 'interval');
  assert.equal(chore.schedule.intervalMinutes, 1);
  assert.equal(chore.schedule.waitForIdle, true);
  assert.ok(chore.permissions.includes('downloads'), 'event trigger should imply downloads permission');
  assert.ok(chore.permissions.includes('idle'), 'waitForIdle should imply idle permission');
  assert.ok(!chore.permissions.includes('invalidPerm'), 'unknown permissions must be stripped');
});

test('computeChorePermissionStatus separates base, granted, and missing optional permissions', () => {
  const status = computeChorePermissionStatus(
    {
      permissions: ['storage', 'idle', 'tabs', 'tabGroups', 'bookmarks'],
      hostPermissions: ['<all_urls>'],
    },
    ['tabs'],
    [],
  );

  assert.equal(status.ready, false);
  assert.deepEqual(status.grantedPermissions, ['tabs']);
  assert.deepEqual(status.missingPermissions, ['tabGroups', 'bookmarks']);
  assert.deepEqual(status.missingOrigins, ['<all_urls>']);

  const readyStatus = computeChorePermissionStatus(
    {
      permissions: ['storage', 'tabs'],
      hostPermissions: ['<all_urls>'],
    },
    ['tabs'],
    ['<all_urls>'],
  );
  assert.equal(readyStatus.ready, true);
  assert.deepEqual(readyStatus.missingPermissions, []);
  assert.deepEqual(readyStatus.missingOrigins, []);
});

test('isPendingPermissionActionValid enforces action shapes and TTL', () => {
  const now = 1_000_000;
  assert.equal(
    isPendingPermissionActionValid({ kind: 'enable-chore', choreId: 'sorting-hat', createdAt: now - 5_000 }, now),
    true,
  );
  assert.equal(
    isPendingPermissionActionValid({ kind: 'enable-chore', choreId: 'sorting-hat', createdAt: now - 180_000 }, now),
    false,
  );
  assert.equal(
    isPendingPermissionActionValid({ kind: 'save-and-enable-chore', chore: { name: 'Custom' }, createdAt: now - 1_000 }, now),
    true,
  );
  assert.equal(isPendingPermissionActionValid({ kind: 'enable-chore', choreId: '', createdAt: now }, now), false);
});

test('exportChoresJson and parseImportedChoresJson round-trip safely with enabled=false', () => {
  const tpl = CHORE_GALLERY[0];
  const original = createChoreFromTemplate(tpl, true);
  const raw = exportChoresJson([original]);
  const imported = parseImportedChoresJson(raw);

  assert.equal(imported.length, 1);
  assert.equal(imported[0].name, original.name);
  assert.equal(imported[0].enabled, false, 'imported chores must start paused for permission review');
  assert.deepEqual(imported[0].permissions, original.permissions);
});

test('CHORE_GALLERY templates all ship with syntactically valid code_mode routines and custom SVG icons', () => {
  assert.ok(CHORE_GALLERY.length >= 10);
  const seen = new Set<string>();
  const validIcons = new Set<string>(CHORE_ICON_IDS);
  for (const tpl of CHORE_GALLERY) {
    assert.ok(tpl.templateId && !seen.has(tpl.templateId), `duplicate templateId: ${tpl.templateId}`);
    seen.add(tpl.templateId);
    assert.ok(tpl.name.trim().length > 0);
    assert.ok(validIcons.has(tpl.icon), `template ${tpl.templateId} must use a custom SVG icon ID, got: ${tpl.icon}`);
    assert.ok(tpl.prompt.trim().length > 20);
    assert.ok(
      tpl.routine?.enabled && tpl.routine.code.trim().length > 30,
      `template ${tpl.templateId} must ship with an enabled code_mode routine`,
    );
    // Verify JS syntax of every gallery routine compiles cleanly
    assert.doesNotThrow(
      () => new Function('tools', 'input', `return (async () => {\n${tpl.routine!.code}\n})();`),
      `syntax error in gallery routine for ${tpl.templateId}`,
    );
    // Verify scripts never use legacy invalid tool param names
    assert.ok(
      !/tools\.tab_close\(\s*\{\s*tabId\s*:/.test(tpl.routine.code),
      `${tpl.templateId} must pass tabIds array to tab_close`,
    );
    assert.ok(
      !/tools\.artifact_create\([^)]*mimeType\s*:/.test(tpl.routine.code),
      `${tpl.templateId} must pass kind: 'markdown' to artifact_create`,
    );
    const normalized = createChoreFromTemplate(tpl, false);
    assert.equal(normalized.templateId, tpl.templateId);
    assert.equal(normalized.icon, tpl.icon);
    assert.equal(normalized.routine?.enabled, true);
  }
});

test('custom icon system normalizes legacy values and renders inline SVG tiles', () => {
  assert.equal(normalizeChoreIcon('sorting-hat'), 'sorting-hat');
  assert.equal(normalizeChoreIcon('🪄'), 'sorting-hat');
  assert.equal(normalizeChoreIcon('🧹'), 'sweep');
  assert.equal(normalizeChoreIcon('unknown-icon'), 'sparkles');

  const tile = renderChoreIconTile('sorting-hat');
  assert.ok(tile.includes('<svg') && tile.includes('tone-indigo'));

  const uiSvg = renderUiIcon('flask', 14);
  assert.ok(uiSvg.includes('<svg') && uiSvg.includes('width="14"'));
  assert.ok(renderUiIcon('mic', 13).includes('<svg'));
  assert.ok(renderUiIcon('mic-stop', 13).includes('<svg'));
  assert.ok(renderUiIcon('image', 13).includes('<svg'));
});

test('parseAttachmentImageData validates allowed image data URLs and rejects unsafe schemes', () => {
  const valid = parseAttachmentImageData({
    dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
    mimeType: 'image/png',
  });
  assert.deepEqual(valid, { mimeType: 'image/png', data: 'iVBORw0KGgo=' });

  assert.equal(parseAttachmentImageData({ dataUrl: 'data:image/svg+xml;base64,PHN2Zz4=' }), null);
  assert.equal(parseAttachmentImageData({ dataUrl: 'javascript:alert(1)' }), null);
  assert.equal(parseAttachmentImageData({ dataUrl: 'data:text/plain;base64,aGk=' }), null);

  assert.equal(formatBytesCompact(512), '512 B');
  assert.equal(formatBytesCompact(14_336), '14 KB');
  assert.equal(formatBytesCompact(2_621_440), '2.5 MB');
});

test('choreAlarmName and parseChoreAlarmName round-trip cleanly', () => {
  const name = choreAlarmName('sorting-hat');
  assert.equal(name, 'chore:sorting-hat');
  assert.equal(parseChoreAlarmName(name), 'sorting-hat');
  assert.equal(parseChoreAlarmName('prompt-in-a-box-tick'), null);
});

test('computeNextRunAt handles manual, interval, daily, and weekly schedules', () => {
  // Base local time: Wednesday, 2026-06-10 14:00:00 local
  const wed1400 = new Date(2026, 5, 10, 14, 0, 0, 0).getTime();

  assert.equal(computeNextRunAt({ kind: 'manual' }, wed1400), null);

  assert.equal(
    computeNextRunAt({ kind: 'interval', intervalMinutes: 20 }, wed1400),
    wed1400 + 20 * 60_000,
  );

  // Daily at 18:30 -> same day
  const dailySameDay = computeNextRunAt({ kind: 'daily', timeOfDay: '18:30' }, wed1400);
  assert.equal(dailySameDay, new Date(2026, 5, 10, 18, 30, 0, 0).getTime());

  // Daily at 10:00 -> next day (Thursday)
  const dailyNextDay = computeNextRunAt({ kind: 'daily', timeOfDay: '10:00' }, wed1400);
  assert.equal(dailyNextDay, new Date(2026, 5, 11, 10, 0, 0, 0).getTime());

  // Weekly on Friday (5) at 17:00 -> 2026-06-12 17:00
  const weeklyFri = computeNextRunAt(
    { kind: 'weekly', daysOfWeek: [5], timeOfDay: '17:00' },
    wed1400,
  );
  assert.equal(weeklyFri, new Date(2026, 5, 12, 17, 0, 0, 0).getTime());

  // Weekly on Monday (1) at 09:00 -> wraps to next week 2026-06-15 09:00
  const weeklyMon = computeNextRunAt(
    { kind: 'weekly', daysOfWeek: [1], timeOfDay: '09:00' },
    wed1400,
  );
  assert.equal(weeklyMon, new Date(2026, 5, 15, 9, 0, 0, 0).getTime());
});

test('formatScheduleSummary produces concise human-readable summaries', () => {
  assert.equal(formatScheduleSummary({ kind: 'manual' }), 'Manual only');
  assert.equal(
    formatScheduleSummary({ kind: 'interval', intervalMinutes: 15, waitForIdle: true }),
    'Every 15m · when idle',
  );
  assert.equal(
    formatScheduleSummary({ kind: 'daily', timeOfDay: '18:30' }),
    'Daily at 18:30',
  );
  assert.equal(
    formatScheduleSummary({ kind: 'weekly', daysOfWeek: [1, 2, 3, 4, 5], timeOfDay: '17:00' }),
    'Weekdays at 17:00',
  );
  assert.equal(
    formatScheduleSummary({ kind: 'manual' }, ['downloads.onChanged']),
    'on downloads.onChanged',
  );
});

test('shouldSkipChoreIntervalAlarm guards against premature jitter', () => {
  const now = 1_000_000_000;
  const sched = { kind: 'interval' as const, intervalMinutes: 20 };

  const tooSoon = shouldSkipChoreIntervalAlarm({
    schedule: sched,
    lastScheduledRunAt: now - 5 * 60_000,
    now,
  });
  assert.equal(tooSoon.skip, true);

  const onTime = shouldSkipChoreIntervalAlarm({
    schedule: sched,
    lastScheduledRunAt: now - 19 * 60_000,
    now,
  });
  assert.equal(onTime.skip, false);
});

test('extractJsonObject parses raw, fenced, and prose-wrapped JSON', () => {
  assert.deepEqual(extractJsonObject('{"a":1}'), { a: 1 });
  assert.deepEqual(extractJsonObject('```json\n{"name":"Test"}\n```'), { name: 'Test' });
  assert.deepEqual(extractJsonObject('Here is the result:\n{"ok":true}\nDone!'), { ok: true });
});

test('buildToolSet strictly scopes permissions per chore and simulates mutations in dryRun', async () => {
  let tabRemoveCalled = false;
  const prevChrome = (globalThis as any).chrome;

  (globalThis as any).chrome = {
    permissions: {
      getAll: (cb: (p: { permissions: string[] }) => void) =>
        cb({ permissions: ['storage', 'alarms', 'idle', 'notifications', 'tabs', 'bookmarks', 'history'] }),
    },
    runtime: {
      getURL: (p: string) => `chrome-extension://test/${p}`,
    },
    tabs: {
      query: async () => [],
      remove: async () => {
        tabRemoveCalled = true;
      },
    },
    bookmarks: {
      getTree: async () => [],
    },
    history: {
      search: async () => [],
    },
    notifications: {
      create: async () => 'n1',
    },
    idle: {
      queryState: (_s: number, cb: (st: string) => void) => cb('idle'),
    },
  };

  try {
    // Chore only declares `tabs`, NOT `bookmarks` or `history`
    const scopedTools = await buildToolSet('Organize tabs', {
      scope: 'full',
      allowedPermissions: ['tabs'],
      dryRun: true,
    });

    assert.ok(scopedTools.tab_list, 'tab_list must be allowed when chore declares tabs');
    assert.ok(scopedTools.tab_close, 'tab_close must be allowed when chore declares tabs');
    assert.ok(scopedTools.chore_save_routine, 'chore_save_routine must be available to promote repeatable scripts');
    assert.equal(
      scopedTools.bookmark_list,
      undefined,
      'bookmark_list must NOT leak into a chore that did not declare bookmarks',
    );
    assert.equal(
      scopedTools.history_search,
      undefined,
      'history_search must NOT leak into a chore that did not declare history',
    );

    // Dry-run mutating tool must NOT invoke chrome.tabs.remove
    const res = (await scopedTools.tab_close.execute({ tabId: 42 }, { toolCallId: 't1' })) as Record<
      string,
      unknown
    >;
    assert.equal(res.ok, true);
    assert.equal(res.dryRun, true);
    assert.equal(res.simulated, true);
    assert.equal(tabRemoveCalled, false, 'dryRun must never call chrome.tabs.remove');
  } finally {
    (globalThis as any).chrome = prevChrome;
  }
});

test('tab_group batch mode handles groupId:-1 safely, groups all clusters, and reports partialFailures', async () => {
  const prevChrome = (globalThis as any).chrome;
  const createdGroups: Array<{ groupId: number; tabIds: number[]; title?: string }> = [];
  let nextGroupId = 100;

  const mockTabs = [
    { id: 1, windowId: 10, index: 0, groupId: -1, pinned: false, url: 'https://github.com/a', title: 'PR 1' },
    { id: 2, windowId: 10, index: 1, groupId: -1, pinned: false, url: 'https://github.com/b', title: 'PR 2' },
    { id: 3, windowId: 10, index: 2, groupId: -1, pinned: false, url: 'https://docs.google.com/1', title: 'Doc 1' },
    { id: 4, windowId: 10, index: 3, groupId: -1, pinned: false, url: 'https://docs.google.com/2', title: 'Doc 2' },
    { id: 5, windowId: 20, index: 0, groupId: -1, pinned: false, url: 'https://figma.com/1', title: 'Mock' },
  ];

  (globalThis as any).chrome = {
    storage: {
      local: {
        get: async () => ({}),
        set: async () => {},
      },
    },
    action: {
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
      setTitle: async () => {},
    },
    runtime: {
      sendMessage: async () => {},
    },
    windows: {
      WINDOW_ID_CURRENT: -2,
    },
    tabs: {
      query: async () => mockTabs,
      group: async (opts: { tabIds: number[]; groupId?: number }) => {
        const gid = opts.groupId ?? nextGroupId++;
        createdGroups.push({ groupId: gid, tabIds: [...opts.tabIds] });
        return gid;
      },
    },
    tabGroups: {
      query: async () => [],
      update: async (gid: number, props: { title?: string; color?: string; collapsed?: boolean }) => {
        const rec = createdGroups.find((g) => g.groupId === gid);
        if (rec) rec.title = props.title;
        return { id: gid, windowId: 10, ...props };
      },
    },
  };

  try {
    const res = (await tabGroup.execute({
      groups: [
        // Passing sentinel groupId: -1 and string tab IDs must still create group 1 cleanly
        { groupId: -1, title: 'GitHub PRs', color: 'blue', tabIds: ['1', '2'] },
        // Second valid group must ALSO be created
        { title: 'Project Docs', color: 'green', tabIds: [3, 4] },
        // Mismatched windowId without allowCrossWindow must surface as partialFailure, not silent tabCount: 0
        { title: 'Wrong Window', windowId: 10, tabIds: [5] },
      ],
    })) as Record<string, any>;

    assert.equal(res.ok, true);
    assert.equal(res.groups.length, 2, 'both valid groups must be created in one batch');
    assert.equal(res.totalTabsGrouped, 4);
    assert.equal(res.partialFailures, 1, 'mismatched-window group must be reported in partialFailures');
    assert.equal(createdGroups.length, 2);
    assert.equal(createdGroups[0].title, 'GitHub PRs');
    assert.equal(createdGroups[1].title, 'Project Docs');
  } finally {
    (globalThis as any).chrome = prevChrome;
  }
});
