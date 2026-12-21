import test from 'node:test';
import assert from 'node:assert/strict';

import {
  listActionHistory,
  recordAction,
  setCurrentChoreContext,
  setCurrentRunId,
  undoActionById,
  undoLastRun,
} from '../src/action-history';

function createMockChrome() {
  const storage = new Map<string, unknown>();
  const tabs = new Map<number, { id: number; url: string; windowId: number; index: number; groupId: number; pinned?: boolean; mutedInfo?: { muted: boolean } }>();
  const groups = new Map<number, { id: number; windowId: number; title?: string; color?: string; collapsed?: boolean }>();
  const bookmarks = new Map<string, { id: string; parentId?: string; index?: number; title: string; url?: string }>();
  let nextGroupId = 500;
  let nextTabId = 200;
  let nextBookmarkId = 900;
  const calls: string[] = [];

  const mockChrome = {
    storage: {
      local: {
        get: async (key: string | string[]) => {
          if (typeof key === 'string') return { [key]: storage.get(key) };
          const out: Record<string, unknown> = {};
          for (const k of key) out[k] = storage.get(k);
          return out;
        },
        set: async (patch: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(patch)) storage.set(k, structuredClone(v));
        },
        remove: async (key: string | string[]) => {
          for (const k of Array.isArray(key) ? key : [key]) storage.delete(k);
        },
      },
    },
    tabs: {
      get: async (id: number) => {
        const t = tabs.get(id);
        if (!t) throw new Error(`No tab with id: ${id}`);
        return { ...t };
      },
      ungroup: async (tabIds: number | number[]) => {
        calls.push(`ungroup:${JSON.stringify(tabIds)}`);
        for (const id of Array.isArray(tabIds) ? tabIds : [tabIds]) {
          const t = tabs.get(id);
          if (t) t.groupId = -1;
        }
      },
      group: async (opts: { tabIds: number[]; groupId?: number; createProperties?: { windowId?: number } }) => {
        calls.push(`group:${JSON.stringify(opts)}`);
        if (opts.groupId !== undefined && !groups.has(opts.groupId)) {
          throw new Error(`No group with id: ${opts.groupId}`);
        }
        const gid = opts.groupId ?? nextGroupId++;
        if (!groups.has(gid)) {
          groups.set(gid, { id: gid, windowId: opts.createProperties?.windowId ?? 1 });
        }
        for (const id of opts.tabIds) {
          const t = tabs.get(id);
          if (t) {
            t.groupId = gid;
            if (opts.createProperties?.windowId !== undefined) {
              t.windowId = opts.createProperties.windowId;
            }
          }
        }
        return gid;
      },
      move: async (tabId: number, props: { index: number; windowId?: number }) => {
        calls.push(`move:${tabId}:${props.windowId ?? ''}:${props.index}`);
        const t = tabs.get(tabId);
        if (t) {
          t.index = props.index;
          if (props.windowId !== undefined) t.windowId = props.windowId;
        }
        return t ? { ...t } : undefined;
      },
      update: async (tabId: number, props: { pinned?: boolean; muted?: boolean; url?: string }) => {
        calls.push(`update:${tabId}:${JSON.stringify(props)}`);
        const t = tabs.get(tabId);
        if (!t) throw new Error(`No tab with id: ${tabId}`);
        if (props.pinned !== undefined) t.pinned = props.pinned;
        if (props.muted !== undefined) t.mutedInfo = { muted: props.muted };
        if (props.url !== undefined) t.url = props.url;
        return { ...t };
      },
      create: async (props: { url: string; windowId?: number; index?: number; pinned?: boolean }) => {
        calls.push(`create:${props.url}`);
        const id = nextTabId++;
        const tab = {
          id,
          url: props.url,
          windowId: props.windowId ?? 1,
          index: props.index ?? 0,
          groupId: -1,
          pinned: props.pinned ?? false,
        };
        tabs.set(id, tab);
        return tab;
      },
      remove: async (tabId: number) => {
        calls.push(`remove:${tabId}`);
        tabs.delete(tabId);
      },
    },
    tabGroups: {
      update: async (gid: number, props: { title?: string; color?: string; collapsed?: boolean }) => {
        calls.push(`groupUpdate:${gid}:${JSON.stringify(props)}`);
        const g = groups.get(gid) ?? { id: gid, windowId: 1 };
        Object.assign(g, props);
        groups.set(gid, g);
        return { ...g };
      },
    },
    bookmarks: {
      remove: async (id: string) => {
        calls.push(`bmRemove:${id}`);
        bookmarks.delete(id);
      },
      create: async (node: { parentId?: string; index?: number; title: string; url?: string }) => {
        calls.push(`bmCreate:${node.title}`);
        const id = String(nextBookmarkId++);
        const bm = { id, ...node };
        bookmarks.set(id, bm);
        return bm;
      },
    },
    runtime: {
      sendMessage: () => Promise.resolve(),
    },
  };

  return { mockChrome, storage, tabs, groups, bookmarks, calls };
}

test('undoActionById restores tab_group assignments, metadata, collapsed state, and recreates deleted groups', async () => {
  const prevChrome = (globalThis as any).chrome;
  const { mockChrome, tabs, groups, calls } = createMockChrome();
  (globalThis as any).chrome = mockChrome;

  try {
    // Tab 1 was ungrouped in window 1; Tab 2 came from a collapsed group 77 ("Old Docs") in window 2
    tabs.set(1, { id: 1, url: 'https://a.test', windowId: 1, index: 0, groupId: 99 });
    tabs.set(2, { id: 2, url: 'https://b.test', windowId: 1, index: 1, groupId: 99 });
    groups.set(99, { id: 99, windowId: 1, title: 'New Group', color: 'blue', collapsed: false });
    // Group 77 intentionally absent to exercise recreation fallback

    setCurrentRunId('run-group-1');
    setCurrentChoreContext({ choreId: 'sorting-hat', choreName: 'Sorting Hat', choreIcon: 'sorting-hat' });

    const entry = await recordAction({
      toolName: 'tab_group',
      label: 'Grouped 2 tabs into "New Group"',
      undo: {
        kind: 'tab_group',
        createdNewGroup: true,
        groupId: 99,
        previousTabs: [
          { tabId: 1, groupId: -1, index: 0, windowId: 1 } as any,
          {
            tabId: 2,
            groupId: 77,
            index: 3,
            windowId: 2,
            groupTitle: 'Old Docs',
            groupColor: 'green',
            groupCollapsed: true,
          } as any,
        ],
      },
    });

    const undoRes = await undoActionById(entry.id);
    assert.equal(undoRes.ok, true);
    assert.equal(tabs.get(1)?.groupId, -1, 'previously ungrouped tab must be ungrouped');
    assert.equal(tabs.get(2)?.windowId, 2, 'cross-window tab must return to window 2');
    assert.ok(tabs.get(2)!.groupId > 0, 'tab 2 must be placed in recreated group');
    const recreated = groups.get(tabs.get(2)!.groupId);
    assert.equal(recreated?.title, 'Old Docs');
    assert.equal(recreated?.color, 'green');
    assert.equal(recreated?.collapsed, true, 'collapsed state must be preserved after move');

    // Calling undo a second time must be a safe idempotent no-op
    const callsBefore = calls.length;
    const secondUndo = await undoActionById(entry.id);
    assert.equal(secondUndo.ok, true);
    assert.equal(secondUndo.message, 'Action was already undone');
    assert.equal(calls.length, callsBefore, 'second undo must not re-invoke chrome APIs');
  } finally {
    setCurrentChoreContext(null);
    (globalThis as any).chrome = prevChrome;
  }
});

test('undoActionById replays tab_move, tab_close, tab_pin, tab_mute, bookmarks, and storage_set', async () => {
  const prevChrome = (globalThis as any).chrome;
  const { mockChrome, storage, tabs, bookmarks } = createMockChrome();
  (globalThis as any).chrome = mockChrome;

  try {
    tabs.set(10, { id: 10, url: 'https://move.test', windowId: 2, index: 5, groupId: -1, pinned: true, mutedInfo: { muted: true } });
    bookmarks.set('bm-1', { id: 'bm-1', title: 'Added BM', url: 'https://added.test' });
    storage.set('state:existing_key', 'new-value');
    storage.set('state:created_key', 'temp-value');

    setCurrentRunId('run-replay-1');
    const aMove = await recordAction({
      toolName: 'tab_move',
      label: 'Move tab 10',
      undo: { kind: 'tab_move', previousPositions: [{ tabId: 10, windowId: 1, index: 2 }] },
    });
    const aClose = await recordAction({
      toolName: 'tab_close',
      label: 'Close tab',
      undo: { kind: 'tab_close', closedTabs: [{ url: 'https://closed.test', windowId: 1, index: 1, pinned: true }] },
    });
    const aPin = await recordAction({
      toolName: 'tab_pin',
      label: 'Pin tab 10',
      undo: { kind: 'tab_pin', tabId: 10, wasPinned: false },
    });
    const aMute = await recordAction({
      toolName: 'tab_mute',
      label: 'Mute tab 10',
      undo: { kind: 'tab_mute', tabId: 10, wasMuted: false },
    });
    const aBmAdd = await recordAction({
      toolName: 'bookmark_add',
      label: 'Add bookmark',
      undo: { kind: 'bookmark_add', createdBookmarkId: 'bm-1' },
    });
    const aBmRemove = await recordAction({
      toolName: 'bookmark_remove',
      label: 'Remove bookmark',
      undo: { kind: 'bookmark_remove', removedNodes: [{ parentId: '1', index: 0, title: 'Saved', url: 'https://saved.test' }] },
    });
    const aStoragePrev = await recordAction({
      toolName: 'storage_set',
      label: 'Update existing_key',
      undo: { kind: 'storage_set', fullKey: 'state:existing_key', hadPrevious: true, previousValue: 'old-value' },
    });
    const aStorageNew = await recordAction({
      toolName: 'storage_set',
      label: 'Create created_key',
      undo: { kind: 'storage_set', fullKey: 'state:created_key', hadPrevious: false },
    });

    for (const a of [aMove, aClose, aPin, aMute, aBmAdd, aBmRemove, aStoragePrev, aStorageNew]) {
      const res = await undoActionById(a.id);
      assert.equal(res.ok, true, `undo failed for ${a.toolName}`);
    }

    assert.equal(tabs.get(10)?.windowId, 1);
    assert.equal(tabs.get(10)?.index, 2);
    assert.equal(tabs.get(10)?.pinned, false);
    assert.equal(tabs.get(10)?.mutedInfo?.muted, false);
    assert.ok(Array.from(tabs.values()).some((t) => t.url === 'https://closed.test' && t.pinned === true));
    assert.equal(bookmarks.has('bm-1'), false);
    assert.ok(Array.from(bookmarks.values()).some((b) => b.title === 'Saved' && b.url === 'https://saved.test'));
    assert.equal(storage.get('state:existing_key'), 'old-value');
    assert.equal(storage.has('state:created_key'), false);
  } finally {
    (globalThis as any).chrome = prevChrome;
  }
});

test('undoLastRun isolates actions by choreId and leaves other chores untouched', async () => {
  const prevChrome = (globalThis as any).chrome;
  const { mockChrome, storage } = createMockChrome();
  (globalThis as any).chrome = mockChrome;

  try {
    storage.set('state:hat_v1', 'after-1');
    storage.set('state:hat_v2', 'after-2');
    storage.set('state:dedupe_k', 'after-dedupe');

    // Run 1: sorting-hat (2 actions)
    setCurrentRunId('run-hat-1');
    setCurrentChoreContext({ choreId: 'sorting-hat', choreName: 'Sorting Hat' });
    await recordAction({
      toolName: 'storage_set',
      label: 'Hat 1',
      undo: { kind: 'storage_set', fullKey: 'state:hat_v1', hadPrevious: true, previousValue: 'before-1' },
    });
    await recordAction({
      toolName: 'storage_set',
      label: 'Hat 2',
      undo: { kind: 'storage_set', fullKey: 'state:hat_v2', hadPrevious: true, previousValue: 'before-2' },
    });

    // Run 2: dedupe-tabs (more recent overall)
    setCurrentRunId('run-dedupe-1');
    setCurrentChoreContext({ choreId: 'dedupe-tabs', choreName: 'Dedupe Tabs' });
    await recordAction({
      toolName: 'storage_set',
      label: 'Dedupe 1',
      undo: { kind: 'storage_set', fullKey: 'state:dedupe_k', hadPrevious: true, previousValue: 'before-dedupe' },
    });

    const res = await undoLastRun('sorting-hat');
    assert.equal(res.ok, true);
    assert.equal(res.undoneCount, 2);
    assert.equal(storage.get('state:hat_v1'), 'before-1');
    assert.equal(storage.get('state:hat_v2'), 'before-2');
    assert.equal(storage.get('state:dedupe_k'), 'after-dedupe', 'unrelated chore action must stay intact');

    const history = await listActionHistory(10);
    assert.equal(history.find((h) => h.label === 'Dedupe 1')?.undone, false);
    assert.equal(history.find((h) => h.label === 'Hat 1')?.undone, true);
    assert.equal(history.find((h) => h.label === 'Hat 2')?.undone, true);
  } finally {
    setCurrentChoreContext(null);
    (globalThis as any).chrome = prevChrome;
  }
});
