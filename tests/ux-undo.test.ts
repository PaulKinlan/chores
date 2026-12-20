import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  pushUndoToast,
  dismissUndoToastById,
  type ActiveUndoToast,
  type SortSnapshot,
} from '../src/tools/action-toast';
import {
  formatNextRunLabel,
  formatProviderBadgeLabel,
  normalizeDryRunActions,
  resolveActiveUndoToasts,
  resolveOnboardingPromptKind,
} from '../src/ui-format';

function makeSnapshot(tabId: number, ts: number): SortSnapshot {
  return {
    timestamp: ts,
    tabs: [{ id: tabId, groupId: -1, index: 0, windowId: 1, title: `Tab ${tabId}` }],
    groups: [],
  };
}

function makeToast(idx: number, choreId?: string): ActiveUndoToast {
  const base = 1_700_000_000_000 + idx * 1000;
  return {
    id: `toast-${idx}`,
    createdAt: base,
    expiresAt: base + 600_000,
    message: `Chore ${idx} applied changes`,
    undoLabel: `Undo #${idx}`,
    choreId: choreId ?? `chore-${idx}`,
    choreName: `Chore ${idx}`,
    runId: `run-${idx}`,
    snapshot: makeSnapshot(100 + idx, base),
  };
}

test('pushUndoToast preserves previous chore snapshots and caps list at 5 by default', () => {
  let stack: ActiveUndoToast[] = [];
  for (let i = 1; i <= 7; i++) {
    const prev = stack;
    stack = pushUndoToast(stack, makeToast(i));
    assert.notEqual(stack, prev, 'pushUndoToast must not mutate or return input array reference');
  }

  assert.equal(stack.length, 5, 'stack should cap at 5 entries by default');
  assert.deepEqual(
    stack.map((t) => t.id),
    ['toast-7', 'toast-6', 'toast-5', 'toast-4', 'toast-3'],
  );

  // Verify each retained toast kept its own independent snapshot & chore metadata
  assert.equal(stack[0].choreId, 'chore-7');
  assert.equal(stack[0].snapshot?.tabs[0]?.id, 107);
  assert.equal(stack[1].choreId, 'chore-6');
  assert.equal(stack[1].snapshot?.tabs[0]?.id, 106);
  assert.equal(stack[4].choreId, 'chore-3');
  assert.equal(stack[4].snapshot?.tabs[0]?.id, 103);
});

test('pushUndoToast deduplicates by id and respects custom maxItems', () => {
  const t1 = makeToast(1);
  const t2 = makeToast(2);
  const t1Updated: ActiveUndoToast = { ...t1, message: 'Updated Chore 1' };

  const initial = pushUndoToast(pushUndoToast([], t1), t2);
  const deduped = pushUndoToast(initial, t1Updated);

  assert.equal(deduped.length, 2);
  assert.equal(deduped[0].id, 'toast-1');
  assert.equal(deduped[0].message, 'Updated Chore 1');
  assert.equal(deduped[1].id, 'toast-2');

  const capped = pushUndoToast(deduped, makeToast(3), 2);
  assert.equal(capped.length, 2);
  assert.deepEqual(
    capped.map((t) => t.id),
    ['toast-3', 'toast-1'],
  );
});

test('dismissUndoToastById removes matching toast without mutating input or losing other snapshots', () => {
  const t1 = makeToast(1);
  const t2 = makeToast(2);
  const t3 = makeToast(3);
  const stack = [t3, t2, t1];

  const afterDismissTop = dismissUndoToastById(stack, 'toast-3');
  assert.equal(stack.length, 3, 'original stack must remain unchanged');
  assert.deepEqual(
    afterDismissTop.map((t) => t.id),
    ['toast-2', 'toast-1'],
  );
  assert.equal(afterDismissTop[0].snapshot?.tabs[0]?.id, 102);
  assert.equal(afterDismissTop[1].snapshot?.tabs[0]?.id, 101);

  const afterUnknown = dismissUndoToastById(afterDismissTop, 'non-existent');
  assert.equal(afterUnknown.length, 2);
});

test('resolveActiveUndoToasts prefers activeUndoToasts, falls back to activeUndoToast, and drops expired entries', () => {
  const now = 1_700_000_100_000;
  const fresh = { ...makeToast(1), expiresAt: now + 60_000 };
  const expired = { ...makeToast(2), expiresAt: now - 1000 };

  const fromStack = resolveActiveUndoToasts(
    { activeUndoToasts: [fresh, expired], activeUndoToast: expired },
    now,
  );
  assert.equal(fromStack.length, 1);
  assert.equal(fromStack[0].id, 'toast-1');

  const fallback = resolveActiveUndoToasts({ activeUndoToast: fresh }, now);
  assert.equal(fallback.length, 1);
  assert.equal(fallback[0].id, 'toast-1');
});

test('formatNextRunLabel formats seconds, minutes, same-day hours, tomorrow, and future weekdays', () => {
  // Use local calendar dates so expectations are timezone-independent
  const now = new Date(2026, 4, 10, 14, 0, 0, 0).getTime(); // Sun May 10, 2026 14:00:00 local

  // Seconds (< 60s)
  assert.equal(formatNextRunLabel(now + 45_000, now), 'Next in 45s');
  assert.equal(formatNextRunLabel(now + 400, now), 'Next in 1s');

  // Minutes (1..59m)
  assert.equal(formatNextRunLabel(now + 12 * 60_000, now), 'Next in 12m');
  assert.equal(formatNextRunLabel(now + 59 * 60_000, now), 'Next in 59m');

  // Later same day (>= 60m)
  const sameDay1830 = new Date(2026, 4, 10, 18, 30, 0, 0).getTime();
  assert.equal(formatNextRunLabel(sameDay1830, now), 'Next at 18:30');

  // Tomorrow
  const tomorrow0900 = new Date(2026, 4, 11, 9, 0, 0, 0).getTime();
  assert.equal(formatNextRunLabel(tomorrow0900, now), 'Next tomorrow 09:00');

  // Multi-day future (Wednesday May 13, 2026 08:15)
  const wed0815 = new Date(2026, 4, 13, 8, 15, 0, 0).getTime();
  assert.equal(formatNextRunLabel(wed0815, now), 'Next Wed 08:15');
});

test('formatNextRunLabel returns null for invalid or past timestamps', () => {
  const now = new Date(2026, 4, 10, 14, 0, 0, 0).getTime();

  assert.equal(formatNextRunLabel(null, now), null);
  assert.equal(formatNextRunLabel(undefined, now), null);
  assert.equal(formatNextRunLabel(Number.NaN, now), null);
  assert.equal(formatNextRunLabel(0, now), null);
  assert.equal(formatNextRunLabel(-5000, now), null);
  assert.equal(formatNextRunLabel(now, now), null);
  assert.equal(formatNextRunLabel(now - 60_000, now), null);
});

test('normalizeDryRunActions parses valid actions and drops malformed items', () => {
  const parsed = normalizeDryRunActions([
    { tool: 'tab_group', summary: 'Would group 4 tabs into "Work"' },
    { tool: 'tab_close', summary: 'Would close 2 duplicate tabs' },
    null,
    { tool: '', summary: '' },
  ]);

  assert.deepEqual(parsed, [
    { tool: 'tab_group', summary: 'Would group 4 tabs into "Work"' },
    { tool: 'tab_close', summary: 'Would close 2 duplicate tabs' },
  ]);
  assert.deepEqual(normalizeDryRunActions(undefined), []);
});

test('resolveOnboardingPromptKind and formatProviderBadgeLabel behave as expected', () => {
  assert.equal(resolveOnboardingPromptKind(false, {}), 'setup-key');
  assert.equal(resolveOnboardingPromptKind(false, { welcomeDismissed: true }), 'none');
  assert.equal(resolveOnboardingPromptKind(true, {}), 'ai-discover');
  assert.equal(resolveOnboardingPromptKind(true, { aiDiscoverDismissed: true }), 'none');
  assert.equal(resolveOnboardingPromptKind(true, { aiDiscoverCompletedAt: 123 }), 'none');

  assert.equal(formatProviderBadgeLabel('google', true), 'Gemini');
  assert.equal(formatProviderBadgeLabel('anthropic', true), 'Claude');
  assert.equal(formatProviderBadgeLabel('openai', true), 'OpenAI');
  assert.equal(formatProviderBadgeLabel('google', false), 'API Key');
  assert.equal(formatProviderBadgeLabel(undefined, true), 'Ready');
});

test('UX-owned Chores UI files contain zero emojis', () => {
  const emojiRe = /\p{Extended_Pictographic}/u;
  const files = [
    'src/options.html',
    'src/options.ts',
    'src/popup.html',
    'src/popup.ts',
    'src/sidepanel.html',
    'src/manager.ts',
    'src/chores-ui.css',
    'src/ui-format.ts',
    'src/tools/action-toast.ts',
  ];

  for (const rel of files) {
    const content = readFileSync(join(process.cwd(), rel), 'utf8');
    const match = content.match(emojiRe);
    assert.equal(
      match,
      null,
      `Unexpected emoji ${match ? JSON.stringify(match[0]) : ''} found in ${rel}`,
    );
  }
});
