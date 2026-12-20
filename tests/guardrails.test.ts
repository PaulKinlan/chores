import test from 'node:test';
import assert from 'node:assert/strict';

import {
  GUARDRAILS_STORAGE_KEY,
  DEFAULT_GUARDRAILS,
  normalizeGuardrails,
  loadGuardrails,
  saveGuardrails,
  checkDailyBudget,
  checkPerChoreEventRateLimit,
  resetPerChoreEventRateLimits,
  shouldDedupeQueuedRun,
  evaluateConsecutiveFailure,
} from '../src/chore-guardrails';
import {
  CHORES_STORAGE_KEY,
  normalizeChore,
  saveChore,
  getChore,
  setChoreEnabled,
  recordChoreRunResult,
  updateChoreRoutine,
  rollbackChoreRoutine,
} from '../src/chores';
import {
  choreSaveRoutine,
  setActiveChoreIdForRoutineTool,
  setRoutineSandboxValidator,
} from '../src/tools/chore-save-routine';
import {
  MUTATING_TOOL_NAMES,
  buildToolSet,
  type DryRunActionEvent,
} from '../src/tools';
import { writeAudit, getAuditIndex } from '../src/audit';

function createMockChromeStorage() {
  const store: Record<string, unknown> = {};
  return {
    store,
    storage: {
      local: {
        get: async (keys?: string | string[] | null) => {
          if (keys === undefined || keys === null) return { ...store };
          if (typeof keys === 'string') {
            return keys in store ? { [keys]: store[keys] } : {};
          }
          const out: Record<string, unknown> = {};
          for (const k of keys) {
            if (k in store) out[k] = store[k];
          }
          return out;
        },
        set: async (items: Record<string, unknown>) => {
          Object.assign(store, items);
        },
        remove: async (keys: string | string[]) => {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) delete store[k];
        },
      },
    },
  };
}

test('normalizeGuardrails, loadGuardrails, and saveGuardrails enforce defaults and persist cleanly', async () => {
  assert.deepEqual(normalizeGuardrails(undefined), DEFAULT_GUARDRAILS);
  assert.deepEqual(
    normalizeGuardrails({
      dailyBudgetUsd: -5,
      maxAutoCloseTabs: 9999,
      maxConsecutiveErrors: 100,
    }),
    {
      dailyBudgetUsd: 0,
      maxAutoCloseTabs: 500,
      maxConsecutiveErrors: 50,
      pauseRemindersEnabled: true,
    },
  );

  const prevChrome = (globalThis as any).chrome;
  const mock = createMockChromeStorage();
  (globalThis as any).chrome = { storage: mock.storage };

  try {
    const initial = await loadGuardrails();
    assert.deepEqual(initial, DEFAULT_GUARDRAILS);

    const saved = await saveGuardrails({ dailyBudgetUsd: 2.5, maxAutoCloseTabs: 8 });
    assert.deepEqual(saved, {
      dailyBudgetUsd: 2.5,
      maxAutoCloseTabs: 8,
      maxConsecutiveErrors: DEFAULT_GUARDRAILS.maxConsecutiveErrors,
      pauseRemindersEnabled: DEFAULT_GUARDRAILS.pauseRemindersEnabled,
    });
    assert.deepEqual(mock.store[GUARDRAILS_STORAGE_KEY], saved);

    const reloaded = await loadGuardrails();
    assert.deepEqual(reloaded, saved);
  } finally {
    (globalThis as any).chrome = prevChrome;
  }
});

test('checkDailyBudget sums only today local-date costs and treats <=0 as unlimited', () => {
  const now = new Date(2026, 6, 15, 14, 30, 0, 0).getTime();
  const earlierToday = new Date(2026, 6, 15, 9, 0, 0, 0).getTime();
  const yesterday = new Date(2026, 6, 14, 23, 59, 0, 0).getTime();
  const tomorrow = new Date(2026, 6, 16, 0, 1, 0, 0).getTime();

  const auditIndex = [
    { startedAt: earlierToday, estimatedCost: 0.45 },
    { startedAt: now - 10_000, estimatedCost: 0.35 },
    { startedAt: yesterday, estimatedCost: 5.0 },
    { startedAt: tomorrow, estimatedCost: 5.0 },
  ];

  const under = checkDailyBudget({ auditIndex, dailyBudgetUsd: 1.0, now });
  assert.equal(under.allowed, true);
  assert.equal(under.spentTodayUsd, 0.8);
  assert.equal(under.budgetUsd, 1.0);

  const over = checkDailyBudget({ auditIndex, dailyBudgetUsd: 0.8, now });
  assert.equal(over.allowed, false);
  assert.equal(over.spentTodayUsd, 0.8);

  const unlimited = checkDailyBudget({ auditIndex, dailyBudgetUsd: 0, now });
  assert.equal(unlimited.allowed, true);
  assert.equal(unlimited.budgetUsd, 0);
});

test('checkPerChoreEventRateLimit isolates noisy chores and resets after sliding window', () => {
  resetPerChoreEventRateLimits();
  const t0 = 1_700_000_000_000;

  for (let i = 0; i < 8; i++) {
    const res = checkPerChoreEventRateLimit('noisy-chore', {
      maxRuns: 8,
      windowMs: 5 * 60_000,
      now: t0 + i * 1000,
    });
    assert.equal(res.allowed, true);
    assert.equal(res.recentCount, i + 1);
  }

  // 9th run for noisy-chore is blocked
  const blocked = checkPerChoreEventRateLimit('noisy-chore', {
    maxRuns: 8,
    windowMs: 5 * 60_000,
    now: t0 + 9_000,
  });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.recentCount, 8);
  assert.ok(blocked.retryAfterMs > 0);

  // Another chore must NOT be starved by noisy-chore
  const other = checkPerChoreEventRateLimit('quiet-chore', {
    maxRuns: 8,
    windowMs: 5 * 60_000,
    now: t0 + 9_000,
  });
  assert.equal(other.allowed, true);
  assert.equal(other.recentCount, 1);

  // After window elapses, noisy-chore is allowed again
  const recovered = checkPerChoreEventRateLimit('noisy-chore', {
    maxRuns: 8,
    windowMs: 5 * 60_000,
    now: t0 + 5 * 60_000 + 1,
  });
  assert.equal(recovered.allowed, true);

  resetPerChoreEventRateLimits();
});

test('shouldDedupeQueuedRun deduplicates pending alarm/event runs per chore while always allowing manual runs', () => {
  const queue = [
    { choreId: 'chore-a', trigger: 'alarm' as const },
    { choreId: 'chore-b', trigger: 'event' as const },
    { choreId: 'chore-c', trigger: 'manual' as const },
  ];

  assert.equal(shouldDedupeQueuedRun(queue, { choreId: 'chore-a', trigger: 'alarm' }), true);
  assert.equal(shouldDedupeQueuedRun(queue, { choreId: 'chore-b', trigger: 'event' }), true);
  assert.equal(shouldDedupeQueuedRun(queue, { choreId: 'chore-a', trigger: 'event' }), false);
  assert.equal(shouldDedupeQueuedRun(queue, { choreId: 'chore-d', trigger: 'alarm' }), false);
  assert.equal(shouldDedupeQueuedRun(queue, { choreId: 'chore-a', trigger: 'manual' }), false);
  assert.equal(shouldDedupeQueuedRun(queue, { choreId: 'chore-c', trigger: 'manual' }), false);
});

test('evaluateConsecutiveFailure only auto-pauses automatic triggers once threshold is reached', () => {
  assert.deepEqual(
    evaluateConsecutiveFailure({ consecutiveErrors: 2, maxConsecutiveErrors: 4, trigger: 'alarm' }),
    { shouldAutoPause: false, nextCount: 3 },
  );
  assert.deepEqual(
    evaluateConsecutiveFailure({ consecutiveErrors: 3, maxConsecutiveErrors: 4, trigger: 'alarm' }),
    { shouldAutoPause: true, nextCount: 4 },
  );
  assert.deepEqual(
    evaluateConsecutiveFailure({ consecutiveErrors: 3, maxConsecutiveErrors: 4, trigger: 'event' }),
    { shouldAutoPause: true, nextCount: 4 },
  );
  assert.deepEqual(
    evaluateConsecutiveFailure({ consecutiveErrors: 3, maxConsecutiveErrors: 4, trigger: 'startup' }),
    { shouldAutoPause: true, nextCount: 4 },
  );
  // Manual failures never trigger auto-pause
  assert.deepEqual(
    evaluateConsecutiveFailure({ consecutiveErrors: 5, maxConsecutiveErrors: 4, trigger: 'manual' }),
    { shouldAutoPause: false, nextCount: 5 },
  );
  // Threshold <= 0 disables auto-pause
  assert.deepEqual(
    evaluateConsecutiveFailure({ consecutiveErrors: 10, maxConsecutiveErrors: 0, trigger: 'alarm' }),
    { shouldAutoPause: false, nextCount: 11 },
  );
});

test('artifact_create is blocked in dryRun and emits structured dryRunActions via onDryRunAction', async () => {
  assert.ok(MUTATING_TOOL_NAMES.has('artifact_create'), 'artifact_create must be marked mutating');

  const prevChrome = (globalThis as any).chrome;
  const captured: DryRunActionEvent[] = [];

  (globalThis as any).chrome = {
    permissions: {
      getAll: (cb: (p: { permissions: string[] }) => void) =>
        cb({ permissions: ['storage', 'alarms', 'idle', 'notifications', 'tabs'] }),
    },
    runtime: {
      getURL: (p: string) => `chrome-extension://test/${p}`,
    },
    tabs: {
      query: async () => [],
      remove: async () => {
        throw new Error('should never execute chrome.tabs.remove in dryRun');
      },
    },
  };

  try {
    const tools = await buildToolSet('Daily digest', {
      scope: 'full',
      allowedPermissions: ['tabs'],
      dryRun: true,
      onDryRunAction: (ev) => captured.push(ev),
    });

    const artifactRes = (await tools.artifact_create.execute(
      { title: 'Evening Digest', kind: 'markdown', content: '# Hello' },
      { toolCallId: 'a1' },
    )) as Record<string, unknown>;
    assert.equal(artifactRes.ok, true);
    assert.equal(artifactRes.dryRun, true);
    assert.equal(artifactRes.simulated, true);

    const closeRes = (await tools.tab_close.execute(
      { tabIds: [10, 11] },
      { toolCallId: 't1' },
    )) as Record<string, unknown>;
    assert.equal(closeRes.ok, true);
    assert.equal(closeRes.dryRun, true);

    assert.equal(captured.length, 2);
    assert.equal(captured[0].tool, 'artifact_create');
    assert.ok(captured[0].summary.includes('Evening Digest'));
    assert.equal(captured[1].tool, 'tab_close');
    assert.ok(captured[1].summary.includes('2 tabs'));
  } finally {
    (globalThis as any).chrome = prevChrome;
  }
});

test('maxAutoCloseTabs tracks closed tabs across calls and refuses once safety cap would be exceeded', async () => {
  const prevChrome = (globalThis as any).chrome;
  const mockStorage = createMockChromeStorage();
  const removedTabIds: number[] = [];

  (globalThis as any).chrome = {
    storage: mockStorage.storage,
    permissions: {
      getAll: (cb: (p: { permissions: string[] }) => void) =>
        cb({ permissions: ['storage', 'alarms', 'idle', 'notifications', 'tabs'] }),
    },
    runtime: {
      getURL: (p: string) => `chrome-extension://test/${p}`,
      sendMessage: async () => {},
    },
    tabs: {
      get: async (id: number) => ({
        id,
        url: `https://example.com/${id}`,
        title: `Tab ${id}`,
        windowId: 1,
        index: id,
        pinned: false,
      }),
      remove: async (id: number) => {
        removedTabIds.push(id);
      },
    },
  };

  try {
    const tools = await buildToolSet('Close duplicate tabs', {
      scope: 'full',
      allowedPermissions: ['tabs'],
      dryRun: false,
      maxAutoCloseTabs: 3,
    });

    // First batch of 2 tabs succeeds
    const first = await tools.tab_close.execute({ tabIds: [1, 2] }, { toolCallId: 'c1' });
    assert.ok(Array.isArray(first));
    assert.deepEqual(removedTabIds, [1, 2]);

    // Second batch of 2 tabs would exceed cap (2 + 2 > 3) -> refused before touching tabs
    const blocked = (await tools.tab_close.execute(
      { tabIds: [3, 4] },
      { toolCallId: 'c2' },
    )) as Record<string, unknown>;
    assert.equal(blocked.ok, false);
    assert.ok(String(blocked.error).startsWith('Safety cap reached:'));
    assert.deepEqual(removedTabIds, [1, 2]);

    // Single remaining tab (2 + 1 <= 3) still succeeds
    const third = await tools.tab_close.execute({ tabIds: [3] }, { toolCallId: 'c3' });
    assert.ok(Array.isArray(third));
    assert.deepEqual(removedTabIds, [1, 2, 3]);

    // Now at 3/3, any further close is refused
    const fourth = (await tools.tab_close.execute(
      { tabIds: [4] },
      { toolCallId: 'c4' },
    )) as Record<string, unknown>;
    assert.equal(fourth.ok, false);
    assert.ok(String(fourth.error).startsWith('Safety cap reached:'));
  } finally {
    (globalThis as any).chrome = prevChrome;
  }
});

test('chore_save_routine validates scripts via sandbox validator, preserves previousRoutine, and supports rollbackChoreRoutine', async () => {
  const prevChrome = (globalThis as any).chrome;
  const mockStorage = createMockChromeStorage();
  (globalThis as any).chrome = { storage: mockStorage.storage };

  try {
    const chore = await saveChore(
      normalizeChore({
        id: 'test-chore',
        name: 'Test Chore',
        description: 'Test',
        prompt: 'Do test work',
        enabled: true,
        routine: {
          enabled: true,
          code: 'return { handled: true, summary: "v1" };',
          description: 'Original v1 script',
          source: 'user',
        },
      }),
    );

    setActiveChoreIdForRoutineTool(chore.id);

    // 1. Failing sandbox validator must reject without overwriting v1
    setRoutineSandboxValidator(async () => ({
      ok: false,
      error: 'ReferenceError: badVar is not defined',
    }));

    const rejected = (await choreSaveRoutine.execute({
      code: 'return { handled: true, summary: badVar };',
      description: 'Broken v2',
    })) as Record<string, unknown>;

    assert.equal(rejected.ok, false);
    assert.ok(String(rejected.error).includes('badVar'));

    const afterReject = await getChore(chore.id);
    assert.equal(afterReject?.routine?.code, 'return { handled: true, summary: "v1" };');
    assert.equal(afterReject?.previousRoutine, undefined);

    // 2. Passing sandbox validator saves v2 and preserves v1 in previousRoutine
    setRoutineSandboxValidator(async () => ({ ok: true }));

    const accepted = (await choreSaveRoutine.execute({
      code: 'return { handled: true, summary: "v2" };',
      description: 'Valid v2',
    })) as Record<string, unknown>;

    assert.equal(accepted.ok, true);

    const afterSave = await getChore(chore.id);
    assert.equal(afterSave?.routine?.code, 'return { handled: true, summary: "v2" };');
    assert.equal(afterSave?.previousRoutine?.code, 'return { handled: true, summary: "v1" };');

    // 3. rollbackChoreRoutine restores v1 and clears previousRoutine
    const rolledBack = await rollbackChoreRoutine(chore.id);
    assert.ok(rolledBack);
    assert.equal(rolledBack.routine?.code, 'return { handled: true, summary: "v1" };');
    assert.equal(rolledBack.previousRoutine, undefined);

    // Rolling back again with no previousRoutine returns null
    const secondRollback = await rollbackChoreRoutine(chore.id);
    assert.equal(secondRollback, null);

    // 4. Consecutive error / autoPausedReason persistence & reset on ok or re-enable
    await setChoreEnabled(chore.id, false);
    await recordChoreRunResult(chore.id, {
      runId: 'r1',
      at: Date.now(),
      status: 'error',
      summary: 'Boom',
      consecutiveErrors: 4,
      autoPausedReason: 'Auto-paused after 4 errors',
    });
    const paused = await getChore(chore.id);
    assert.equal(paused?.consecutiveErrors, 4);
    assert.equal(paused?.autoPausedReason, 'Auto-paused after 4 errors');

    const reEnabled = await setChoreEnabled(chore.id, true);
    assert.equal(reEnabled?.enabled, true);
    assert.equal(reEnabled?.consecutiveErrors, 0);
    assert.equal(reEnabled?.autoPausedReason, undefined);

    // Also verify recordChoreRunResult with status: 'ok' resets error state
    await recordChoreRunResult(chore.id, {
      runId: 'r2',
      at: Date.now(),
      status: 'error',
      summary: 'Flaky',
      consecutiveErrors: 2,
      autoPausedReason: 'Manual note',
    });
    await recordChoreRunResult(chore.id, {
      runId: 'r3',
      at: Date.now(),
      status: 'ok',
      summary: 'Recovered',
    });
    const recovered = await getChore(chore.id);
    assert.equal(recovered?.consecutiveErrors, 0);
    assert.equal(recovered?.autoPausedReason, undefined);

    // Confirm storage key populated
    assert.ok(Array.isArray(mockStorage.store[CHORES_STORAGE_KEY]));

    // Ensure updateChoreRoutine preserves previousRoutine directly too
    await updateChoreRoutine(chore.id, {
      enabled: true,
      code: 'return { handled: true, summary: "v3" };',
      source: 'user',
    });
    const withV3 = await getChore(chore.id);
    assert.equal(withV3?.routine?.code, 'return { handled: true, summary: "v3" };');
    assert.equal(withV3?.previousRoutine?.code, 'return { handled: true, summary: "v1" };');
  } finally {
    setRoutineSandboxValidator(null);
    setActiveChoreIdForRoutineTool(null);
    (globalThis as any).chrome = prevChrome;
  }
});

test('writeAudit propagates dryRunActions onto AuditIndexEntry', async () => {
  const prevChrome = (globalThis as any).chrome;
  const mockStorage = createMockChromeStorage();
  (globalThis as any).chrome = { storage: mockStorage.storage };

  try {
    await writeAudit({
      runId: 'dry-run-1',
      startedAt: Date.now() - 250,
      finishedAt: Date.now(),
      trigger: 'manual',
      status: 'ok',
      provider: 'local-routine',
      model: 'code_mode',
      summary: '[DRY-RUN] Preview complete',
      toolCalls: [],
      tokens: { input: 0, output: 0, estimatedCost: 0 },
      choreId: 'test-chore',
      dryRun: true,
      dryRunActions: [
        { tool: 'tab_close', summary: 'Close 2 tabs (ids: 1, 2)', args: { tabIds: [1, 2] } },
        { tool: 'artifact_create', summary: 'Create artifact "Digest"', args: { title: 'Digest' } },
      ],
    });

    const idx = await getAuditIndex();
    assert.equal(idx.length, 1);
    assert.deepEqual(idx[0].dryRunActions, [
      { tool: 'tab_close', summary: 'Close 2 tabs (ids: 1, 2)' },
      { tool: 'artifact_create', summary: 'Create artifact "Digest"' },
    ]);
  } finally {
    (globalThis as any).chrome = prevChrome;
  }
});
