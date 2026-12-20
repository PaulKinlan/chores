import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  discoverChromeApis,
  invokeChromeApi,
  isReservedStorageKey,
  setChromeBridgeAllowedPermissions,
} from '../src/chrome-bridge';
import { isReservedKey, writeStateValue } from '../src/storage/state-keys';
import { buildCodeModeToolSet, buildToolSet } from '../src/tools';

test('chrome-bridge enforces per-chore allowedPermissions even when Chrome grants permissions extension-wide', async () => {
  const prevChrome = (globalThis as any).chrome;
  (globalThis as any).chrome = {
    permissions: {
      contains: async () => true,
      getAll: (cb?: (p: { permissions: string[]; origins: string[] }) => void) => {
        const res = {
          permissions: ['storage', 'alarms', 'idle', 'notifications', 'tabs', 'history', 'bookmarks', 'cookies'],
          origins: [],
        };
        if (cb) cb(res);
        return Promise.resolve(res);
      },
    },
    history: {
      search: async () => [{ url: 'https://example.com', title: 'Example' }],
    },
    tabs: {
      query: async () => [{ id: 1, url: 'https://example.com' }],
    },
    runtime: {
      getManifest: () => ({ manifest_version: 3, permissions: ['storage', 'alarms', 'idle', 'notifications'] }),
      getURL: (p: string) => `chrome-extension://test/${p}`,
    },
  };

  try {
    setChromeBridgeAllowedPermissions(['tabs']);

    // Out-of-scope permission (`history`) must be rejected
    const blockedHistory = await invokeChromeApi('history.search', [{ text: '' }]);
    assert.equal(blockedHistory.ok, false);
    assert.ok(blockedHistory.error?.includes('outside this chore'));

    // In-scope permission (`tabs`) succeeds
    const allowedTabs = await invokeChromeApi('tabs.query', [{}]);
    assert.equal(allowedTabs.ok, true);

    // discoverChromeApis hides out-of-scope namespaces by default
    const discovered = await discoverChromeApis();
    const nsNames = new Set(discovered.namespaces.map((n) => n.namespace));
    assert.ok(nsNames.has('tabs'));
    assert.ok(!nsNames.has('history'));
    assert.ok(!nsNames.has('cookies'));
  } finally {
    setChromeBridgeAllowedPermissions(null);
    (globalThis as any).chrome = prevChrome;
  }
});

test('__chores_* internal keys and activeUndoToasts are strictly locked in state-keys and chrome-bridge', async () => {
  const lockedKeys = [
    '__chores_list',
    '__chores_guardrails',
    '__chores_pending_perm_action',
    '__chores_last_scheduled_map',
    '__chores_seeded_v1',
    '__chores_workspace_nav',
    '__chores_interaction_signals',
    '__chores_onboarding_state',
    '__chores_future_internal',
    'activeUndoToasts',
  ];

  for (const key of lockedKeys) {
    assert.equal(isReservedKey(key), true, `state-keys must reserve ${key}`);
    assert.equal(isReservedStorageKey(key), true, `chrome-bridge must reserve ${key}`);
  }

  await assert.rejects(
    () => writeStateValue('__chores_guardrails', { dailyBudgetUsd: 999 }),
    /Refused to write reserved/,
  );

  // Also ensure bridge rejects writes to __chores_guardrails
  const blocked = await invokeChromeApi('storage.local.set', [{ __chores_guardrails: { dailyBudgetUsd: 0 } }]);
  assert.equal(blocked.ok, false);
});

test('CORE_ALWAYS_TOOLS pruning keeps scoped tab-sorting toolsets lean while code_mode retains full tools', async () => {
  const prevChrome = (globalThis as any).chrome;
  (globalThis as any).chrome = {
    permissions: {
      getAll: (cb: (p: { permissions: string[] }) => void) =>
        cb({ permissions: ['storage', 'alarms', 'idle', 'notifications', 'tabs', 'tabGroups'] }),
    },
    tabs: { query: async () => [] },
    tabGroups: { query: async () => [] },
    notifications: { create: async () => 'n1' },
    idle: { queryState: (_s: number, cb: (st: string) => void) => cb('idle') },
    runtime: { getURL: (p: string) => `chrome-extension://test/${p}` },
  };

  try {
    const scoped = await buildToolSet('Organize open tabs into task groups.', {
      allowedPermissions: ['tabs', 'tabGroups'],
    });
    assert.ok(scoped.code_mode);
    assert.ok(scoped.chore_save_routine);
    assert.ok(scoped.chore_record_learning);
    assert.equal(scoped.opfs_write, undefined, 'unrelated opfs_write should be pruned from scoped tab chore');
    assert.equal(scoped.ui_update, undefined, 'unrelated ui_update should be pruned from scoped tab chore');
    assert.equal(scoped.artifact_create, undefined, 'unrelated artifact_create should be pruned from scoped tab chore');

    const fullCodeMode = await buildCodeModeToolSet('Organize open tabs into task groups.', {
      allowedPermissions: ['tabs', 'tabGroups'],
    });
    assert.ok(fullCodeMode.artifact_create, 'code_mode must still have access to artifact_create');
    assert.ok(fullCodeMode.opfs_write, 'code_mode must still have access to opfs_write');
  } finally {
    (globalThis as any).chrome = prevChrome;
  }
});

test('logger.ts and chore-discovery.ts contain zero emojis', () => {
  const emojiRe = /\p{Extended_Pictographic}/u;
  for (const rel of ['src/logger.ts', 'src/chore-discovery.ts', 'src/tools/chore-record-learning.ts']) {
    const content = readFileSync(join(process.cwd(), rel), 'utf8');
    const match = content.match(emojiRe);
    assert.equal(match, null, `Unexpected emoji ${match?.[0]} in ${rel}`);
  }
});
