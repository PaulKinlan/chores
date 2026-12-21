import test from 'node:test';
import assert from 'node:assert/strict';

import { CHORE_GALLERY } from '../src/chore-gallery';
import { CHORES_STORAGE_KEY, normalizeChore } from '../src/chores';
import { upgradeGalleryChoresWithoutRoutines } from '../src/chore-seeding';
import {
  assembleDebugBundle,
  formatDebugBundleMarkdown,
  redactSecretString,
  redactSensitiveData,
} from '../src/debug-bundle';
import { DEFAULT_GUARDRAILS } from '../src/chore-guardrails';
import type { Config } from '../src/config';

const sortingHatTemplate = CHORE_GALLERY.find((t) => t.templateId === 'sorting-hat')!;

async function runSortingHatRoutine(opts: {
  tabs: any[];
  groups: any[];
  memory?: Record<string, unknown> | null;
  trigger?: string;
}) {
  const calls: Array<{ tool: string; args: any }> = [];
  const tools = {
    tab_list: async () => opts.tabs,
    tab_group_list: async () => opts.groups,
    storage_get: async () => opts.memory ?? null,
    storage_set: async (args: any) => {
      calls.push({ tool: 'storage_set', args });
      return { ok: true };
    },
    tab_group: async (args: any) => {
      calls.push({ tool: 'tab_group', args });
      return { ok: true, batch: true, groups: [] };
    },
    tab_move: async (args: any) => {
      calls.push({ tool: 'tab_move', args });
      return [];
    },
    tab_close: async (args: any) => {
      calls.push({ tool: 'tab_close', args });
      return [];
    },
    action_toast: async (args: any) => {
      calls.push({ tool: 'action_toast', args });
      return { ok: true };
    },
  };

  const fn = new Function(
    'tools',
    'input',
    `return (async () => {\n${sortingHatTemplate.routine!.code}\n})();`,
  );
  const result = await fn(tools, {
    choreId: 'sorting-hat',
    choreName: 'Sorting Hat',
    trigger: opts.trigger ?? 'alarm',
    dryRun: false,
    settings: sortingHatTemplate.settings ?? {},
  });
  return { result, calls };
}

test('Sorting Hat 0-token pre-pass skips repeated LLM wakeups on already-evaluated loose tabs and tidies wedged tabs at 0 tokens', async () => {
  const tabs = [
    { id: 1, windowId: 10, index: 0, groupId: 100, domain: 'gro.gov.uk', url: 'https://www.gro.gov.uk/a', title: 'GRO' },
    { id: 2, windowId: 10, index: 1, groupId: -1, domain: 'x.com', url: 'https://x.com/notifications', title: 'X Notifications' },
    { id: 3, windowId: 10, index: 2, groupId: -1, domain: 'kulikowski.me', url: 'https://kulikowski.me/post', title: 'Article' },
    { id: 4, windowId: 10, index: 3, groupId: -1, domain: 'mail.google.com', url: 'https://mail.google.com/mail', title: 'Gmail' },
    { id: 5, windowId: 10, index: 4, groupId: 200, domain: 'github.com', url: 'https://github.com/PaulKinlan/chores', title: 'Chores' },
  ];
  const groups = [
    { id: 100, windowId: 10, title: 'Genealogy & Certificates', color: 'blue', collapsed: false },
    { id: 200, windowId: 10, title: 'Chores Extension Dev', color: 'green', collapsed: false },
  ];
  const memory = {
    excludedTabIds: [],
    excludedDomains: [],
    lastGroupedTabs: { '1': 100, '5': 200 },
    domainPreferences: { 'gro.gov.uk': 'Genealogy & Certificates', 'github.com': 'Chores Extension Dev' },
    ungroupCounts: {},
    evaluatedLooseTabs: {
      '2': 'https://x.com/notifications',
      '3': 'https://kulikowski.me/post',
      '4': 'https://mail.google.com/mail',
    },
  };

  const { result, calls } = await runSortingHatRoutine({
    tabs,
    groups,
    memory,
    trigger: 'alarm',
  });

  assert.equal(result.handled, true, 'should NOT wake LLM again for already-evaluated loose singletons');
  const moveCalls = calls.filter((c) => c.tool === 'tab_move');
  assert.equal(moveCalls.length, 1, 'should tidy wedged loose tabs to the right end at 0 tokens');
  assert.deepEqual(moveCalls[0].args, { tabIds: [2, 3, 4], windowId: 10, index: -1 });
  assert.equal(
    calls.filter((c) => c.tool === 'storage_set').length,
    0,
    'should skip no-op storage_set when memory did not change',
  );
});

test('Sorting Hat 0-token pre-pass wakes LLM when new ungrouped tabs (including chrome://extensions) appear or on manual run', async () => {
  const tabs = [
    { id: 10, windowId: 1, index: 0, groupId: -1, domain: 'extensions', url: 'chrome://extensions/?id=abc', title: 'Extensions - Chores' },
    { id: 11, windowId: 1, index: 1, groupId: -1, domain: 'aistudio.google.com', url: 'https://aistudio.google.com/apikey', title: 'API keys' },
    { id: 12, windowId: 1, index: 2, groupId: -1, domain: 'chrome', url: 'chrome://newtab/', title: 'New Tab' },
  ];

  const { result } = await runSortingHatRoutine({
    tabs,
    groups: [],
    memory: {},
    trigger: 'alarm',
  });

  assert.equal(result.handled, false, 'should hand off 2 new ungrouped tabs to AI');
  assert.deepEqual(result.candidateTabIds, [10, 11], 'should include chrome://extensions and exclude chrome://newtab');

  // Even if tabs were previously evaluated, manual run still allows a fresh AI pass
  const manualRun = await runSortingHatRoutine({
    tabs,
    groups: [],
    memory: {
      evaluatedLooseTabs: {
        '10': 'chrome://extensions/?id=abc',
        '11': 'https://aistudio.google.com/apikey',
      },
    },
    trigger: 'manual',
  });
  assert.equal(manualRun.result.handled, false, 'manual Run Now should still allow AI re-evaluation');
});

test('upgradeGalleryChoresWithoutRoutines upgrades unmodified gallery chores on templateVersion bump and preserves user routines', async () => {
  const store: Record<string, unknown> = {
    [CHORES_STORAGE_KEY]: [
      normalizeChore({
        id: 'sorting-hat',
        templateId: 'sorting-hat',
        templateVersion: 1,
        name: 'Sorting Hat',
        icon: 'sorting-hat',
        category: 'tabs',
        description: 'Old description',
        prompt: 'Old v1 prompt',
        enabled: true,
        permissions: ['tabs', 'tabGroups', 'idle'],
        routine: {
          enabled: true,
          code: 'return { handled: true, summary: "old v1 routine" };',
          source: 'gallery',
          fallbackToAgent: true,
        },
      }),
      normalizeChore({
        id: 'sorting-hat-custom',
        templateId: 'sorting-hat',
        templateVersion: 1,
        name: 'My Custom Hat',
        icon: 'sorting-hat',
        category: 'tabs',
        description: 'Custom',
        prompt: 'User custom prompt',
        enabled: true,
        permissions: ['tabs', 'tabGroups'],
        routine: {
          enabled: true,
          code: 'return { handled: true, summary: "user custom code" };',
          source: 'user',
          fallbackToAgent: false,
        },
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
        set: async (patch: Record<string, unknown>) => {
          Object.assign(store, patch);
        },
      },
    },
  };

  try {
    const upgradedCount = await upgradeGalleryChoresWithoutRoutines();
    assert.equal(upgradedCount, 1, 'should upgrade only the unmodified gallery chore');

    const updatedList = store[CHORES_STORAGE_KEY] as any[];
    const upgradedHat = updatedList.find((c) => c.id === 'sorting-hat');
    const customHat = updatedList.find((c) => c.id === 'sorting-hat-custom');

    assert.equal(upgradedHat.templateVersion, sortingHatTemplate.templateVersion);
    assert.equal(upgradedHat.prompt, sortingHatTemplate.prompt);
    assert.equal(upgradedHat.previousRoutine?.code, 'return { handled: true, summary: "old v1 routine" };');

    assert.equal(customHat.prompt, 'User custom prompt', 'user-customized routine must not be overwritten');
    assert.equal(customHat.routine.code, 'return { handled: true, summary: "user custom code" };');
  } finally {
    (globalThis as any).chrome = prevChrome;
  }
});

test('debug-bundle strictly redacts API keys and secrets from JSON and Markdown reports', () => {
  const fakeGoogleKey = 'AIzaSyD1234567890abcdefghijKLMNOPQRST';
  const fakeAnthropicKey = 'sk-ant-api03-1234567890abcdef1234567890';
  const fakeOpenAiKey = 'sk-proj-1234567890abcdefghijklmnop1234';

  assert.equal(
    redactSecretString(`Error calling with ${fakeGoogleKey} and Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456`),
    'Error calling with [REDACTED_KEY] and [REDACTED_KEY]',
  );

  const scrubbedObj = redactSensitiveData({
    apiKey: fakeGoogleKey,
    nested: { authorization: `Bearer ${fakeOpenAiKey}`, note: `Saw ${fakeAnthropicKey}` },
  });
  assert.equal(scrubbedObj.apiKey, '[REDACTED]');
  assert.equal(scrubbedObj.nested.authorization, '[REDACTED]');
  assert.equal(scrubbedObj.nested.note, 'Saw [REDACTED_KEY]');

  const cfg: Config = {
    provider: 'google',
    model: 'gemini-2.5-flash',
    alarmMinutes: 15,
    keys: {
      google: fakeGoogleKey,
      anthropic: fakeAnthropicKey,
      openai: fakeOpenAiKey,
      'chrome-ai': '',
    },
    onboarded: true,
    disabledProviderTools: [],
  };

  const bundle = assembleDebugBundle({
    manifest: { name: 'Chores', version: '0.1.0', manifest_version: 3 },
    config: cfg,
    guardrails: DEFAULT_GUARDRAILS,
    permissions: { permissions: ['tabs', 'tabGroups'], origins: [] },
    alarms: [{ name: 'chore:sorting-hat', choreId: 'sorting-hat', scheduledTime: 1_700_000_000_000 }],
    chores: [
      normalizeChore({
        id: 'sorting-hat',
        templateId: 'sorting-hat',
        templateVersion: 2,
        name: 'Sorting Hat',
        icon: 'sorting-hat',
        category: 'tabs',
        description: 'Tab organizer',
        prompt: 'Sort tabs',
        enabled: true,
        permissions: ['tabs', 'tabGroups'],
      }),
    ],
    choreMemory: {
      chore_sorting_hat_memory: {
        excludedTabIds: [99],
        leakedNote: `token=${fakeGoogleKey}`,
      },
    },
    runs: [
      {
        runId: 'run-test-1',
        startedAt: 1_700_000_000_000,
        finishedAt: 1_700_000_002_500,
        trigger: 'manual',
        status: 'ok',
        provider: 'google',
        model: 'gemini-2.5-flash',
        summary: 'Grouped 3 tabs into Chores Dev',
        finalText: 'Grouped 3 tabs into Chores Dev. Left kulikowski.me ungrouped (standalone article).',
        steps: 2,
        toolCalls: [
          {
            at: 1_700_000_001_000,
            name: 'tab_group',
            args: { groups: [{ title: 'Chores Dev', tabIds: [1, 2, 3] }] },
            durationMs: 42,
            result: { ok: true, totalTabsGrouped: 3 },
          },
        ],
        tokens: { input: 3200, output: 280, estimatedCost: 0.0012 },
        choreId: 'sorting-hat',
        choreName: 'Sorting Hat',
        executionMode: 'agent',
      },
    ],
    liveLogs: [
      {
        id: 'log-1',
        runId: 'run-test-1',
        timestamp: 1_700_000_000_100,
        channel: 'run-start',
        title: 'Sorting Hat (manual)',
      },
    ],
    actionHistory: [],
  });

  const jsonStr = JSON.stringify(bundle);
  assert.ok(!jsonStr.includes(fakeGoogleKey), 'Google API key must NEVER appear in debug JSON');
  assert.ok(!jsonStr.includes(fakeAnthropicKey), 'Anthropic API key must NEVER appear in debug JSON');
  assert.ok(!jsonStr.includes(fakeOpenAiKey), 'OpenAI API key must NEVER appear in debug JSON');
  assert.equal(bundle.config.configuredKeys.google, true);
  assert.equal((bundle.choreMemory.chore_sorting_hat_memory as any).leakedNote, 'token=[REDACTED_KEY]');

  const md = formatDebugBundleMarkdown(bundle);
  assert.ok(md.includes('Chores Debug Report'));
  assert.ok(md.includes('Left kulikowski.me ungrouped'));
  assert.ok(md.includes('chore_sorting_hat_memory'));
  assert.ok(!md.includes(fakeGoogleKey));
  assert.ok(!/\p{Extended_Pictographic}/u.test(md), 'debug markdown report must not contain emojis');
});
