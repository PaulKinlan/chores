import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CHORES_STORAGE_KEY,
  addChoreAdvice,
  addChorePendingLearning,
  approveChorePendingLearning,
  dismissChorePendingLearning,
  normalizeChore,
  removeChoreAdvice,
} from '../src/chores';
import {
  analyzeBrowserPatterns,
  deriveUndoLearningSuggestion,
  extractDomainsFromText,
} from '../src/chore-discovery';

test('adviceLog and pendingLearnings lifecycle supports add, dedupe, approve, dismiss, and remove', async () => {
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
    const afterAdd = await addChoreAdvice('sorting-hat', {
      text: 'Never group jetski tabs ever.',
      source: 'voice',
    });
    assert.equal(afterAdd?.adviceLog?.length, 1);
    assert.equal(afterAdd?.adviceLog?.[0].source, 'voice');

    // Duplicate advice text (case-insensitive) is deduped
    const afterDup = await addChoreAdvice('sorting-hat', {
      text: 'never group jetski tabs ever.',
      source: 'typed',
    });
    assert.equal(afterDup?.adviceLog?.length, 1);

    // Pending learning suggestion that duplicates existing advice is skipped
    const skippedLearn = await addChorePendingLearning('sorting-hat', {
      text: 'Never group jetski tabs ever.',
      reason: 'Duplicate test',
    });
    assert.equal(skippedLearn.added, false);

    // New learning suggestion gets added and approved into adviceLog
    const addedLearn = await addChorePendingLearning('sorting-hat', {
      text: 'Keep Gmail ungrouped.',
      reason: 'You undid grouping on mail.google.com',
      evidence: '1 undo event',
    });
    assert.equal(addedLearn.added, true);
    assert.ok(addedLearn.suggestionId);

    const afterApprove = await approveChorePendingLearning('sorting-hat', addedLearn.suggestionId!);
    assert.equal(afterApprove?.pendingLearnings, undefined);
    assert.equal(afterApprove?.adviceLog?.length, 2);
    assert.equal(afterApprove?.adviceLog?.[1].source, 'observed');

    // Dismissing a learning removes it cleanly without adding advice
    const learn2 = await addChorePendingLearning('sorting-hat', {
      text: 'Ignore docs.google.com.',
      reason: 'Test dismiss',
    });
    const afterDismiss = await dismissChorePendingLearning('sorting-hat', learn2.suggestionId!);
    assert.equal(afterDismiss?.pendingLearnings, undefined);
    assert.equal(afterDismiss?.adviceLog?.length, 2);

    // Removing an advice entry works cleanly
    const removedId = afterApprove!.adviceLog![0].id;
    const afterRemove = await removeChoreAdvice('sorting-hat', removedId);
    assert.equal(afterRemove?.adviceLog?.length, 1);
  } finally {
    (globalThis as any).chrome = prevChrome;
  }
});

test('analyzeBrowserPatterns detects duplicates, stale tabs, domain clusters, downloads, and undo friction', () => {
  const now = 1_750_000_000_000;
  const twoDaysAgo = now - 48 * 60 * 60_000;

  const sortingHat = normalizeChore({
    id: 'sorting-hat',
    templateId: 'sorting-hat',
    name: 'Sorting Hat',
    icon: 'sorting-hat',
    category: 'tabs',
    description: 'Tab organizer',
    prompt: 'Sort tabs',
    enabled: true,
    permissions: ['tabs', 'tabGroups'],
  });

  const report = analyzeBrowserPatterns({
    nowMs: now,
    tabs: [
      { id: 1, url: 'https://example.com/a', domain: 'example.com', groupId: -1, lastAccessed: twoDaysAgo },
      { id: 2, url: 'https://example.com/a', domain: 'example.com', groupId: -1, lastAccessed: twoDaysAgo },
      { id: 3, url: 'https://example.com/a', domain: 'example.com', groupId: -1, lastAccessed: twoDaysAgo },
      { id: 4, url: 'https://github.com/org/1', domain: 'github.com', groupId: -1, lastAccessed: twoDaysAgo },
      { id: 5, url: 'https://github.com/org/2', domain: 'github.com', groupId: -1, lastAccessed: twoDaysAgo },
      { id: 6, url: 'https://github.com/org/3', domain: 'github.com', groupId: -1, lastAccessed: now },
      { id: 7, url: 'https://github.com/org/4', domain: 'github.com', groupId: -1, lastAccessed: now },
    ],
    groups: [{ id: 10, title: 'Work', color: 'blue' }],
    history: [{ url: 'https://github.com/org/1', visitCount: 15 }],
    downloads: [
      { filename: 'a.pdf', startTime: '2026-12-19T10:00:00Z' },
      { filename: 'b.pdf', startTime: '2026-12-19T11:00:00Z' },
      { filename: 'c.pdf', startTime: '2026-12-19T12:00:00Z' },
      { filename: 'd.pdf', startTime: '2026-12-19T13:00:00Z' },
      { filename: 'e.pdf', startTime: '2026-12-19T14:00:00Z' },
    ],
    signals: [
      {
        id: 's1',
        kind: 'chore-undo',
        at: now - 60_000,
        choreId: 'sorting-hat',
        choreName: 'Sorting Hat',
        domains: ['jetski.app'],
        label: 'Grouped 2 tabs from jetski.app',
      },
    ],
    existingChores: [sortingHat],
    choreMemoryById: {
      'sorting-hat': { excludedDomains: ['bank.example.com'] },
    },
  });

  const sugIds = new Set(report.choreSuggestions.map((s) => s.templateId || s.id));
  assert.ok(sugIds.has('dedupe-tabs'), 'should suggest duplicate tab sweeper');
  assert.ok(sugIds.has('stale-tab-archiver'), 'should suggest stale tab archiver');
  assert.ok(sugIds.has('download-organizer'), 'should suggest download tracker');
  assert.ok(
    report.choreSuggestions.some((s) => s.title.includes('github.com')),
    'should suggest dedicated domain chore for 4+ open github.com tabs',
  );

  assert.ok(
    report.adviceSuggestions.some((a) => a.text.includes('jetski.app')),
    'should suggest advice rule from undo friction on jetski.app',
  );
  assert.ok(
    report.adviceSuggestions.some((a) => a.text.includes('bank.example.com')),
    'should suggest advice rule from Sorting Hat excludedDomains memory',
  );
});

test('deriveUndoLearningSuggestion and extractDomainsFromText surface domain friction cleanly', () => {
  assert.deepEqual(extractDomainsFromText('Grouped tabs on jetski.app and mail.google.com (report.pdf)'), [
    'jetski.app',
    'mail.google.com',
  ]);

  const sug = deriveUndoLearningSuggestion(
    {
      choreId: 'sorting-hat',
      choreName: 'Sorting Hat',
      label: 'Grouped 2 tabs on jetski.app',
    },
    [],
  );
  assert.ok(sug);
  assert.ok(sug.text.includes('jetski.app'));
});
