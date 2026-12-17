import { bool, int, obj, opt, str } from '@earendil-works/pi-schema';
import { defineTool } from './define';
import {
  getCurrentRunId,
  listActionHistory,
  undoActionById,
  undoLastRun,
} from '../action-history';

export const ACTIVE_UNDO_TOASTS_KEY = 'activeUndoToasts';
export const MAX_UNDO_TOASTS = 5;

export interface TabSnapshotItem {
  id: number;
  groupId: number;
  index: number;
  windowId: number;
  title?: string;
  url?: string;
}

export type TabGroupColor = 'grey' | 'blue' | 'red' | 'yellow' | 'green' | 'pink' | 'purple' | 'cyan' | 'orange';

export interface GroupSnapshotItem {
  id: number;
  title?: string;
  color?: TabGroupColor;
  collapsed?: boolean;
}

export interface SortSnapshot {
  timestamp: number;
  runId?: string;
  tabs: TabSnapshotItem[];
  groups: GroupSnapshotItem[];
}

export interface ActiveUndoToast {
  id: string;
  createdAt: number;
  expiresAt: number;
  message: string;
  undoLabel: string;
  choreId?: string;
  choreName?: string;
  runId?: string;
  snapshot?: SortSnapshot;
}

/**
 * Pure helper: prepends a new undo toast to an existing stack, deduplicating
 * by `id` and capping total entries to `maxItems` (default 5) without mutating
 * the input array.
 */
export function pushUndoToast(
  existingList: ActiveUndoToast[] | null | undefined,
  nextToast: ActiveUndoToast,
  maxItems = MAX_UNDO_TOASTS,
): ActiveUndoToast[] {
  const cap = Number.isFinite(maxItems) ? Math.max(0, Math.floor(maxItems)) : MAX_UNDO_TOASTS;
  if (cap === 0) return [];
  const current = Array.isArray(existingList) ? existingList : [];
  const deduped = current.filter((item) => item && item.id !== nextToast.id);
  return [nextToast, ...deduped].slice(0, cap);
}

/**
 * Pure helper: removes a toast matching `toastId` from the stack without
 * mutating the input array.
 */
export function dismissUndoToastById(
  list: ActiveUndoToast[] | null | undefined,
  toastId: string,
): ActiveUndoToast[] {
  if (!Array.isArray(list)) return [];
  return list.filter((item) => item && item.id !== toastId);
}

/**
 * Automatically take a snapshot of tabs and groups before mutating them if not recently taken
 * for the current run.
 */
export async function recordSortSnapshotIfNeeded(): Promise<SortSnapshot | null> {
  try {
    const runId = getCurrentRunId();
    const existing = await chrome.storage.local.get('lastSortSnapshot');
    const prev = existing.lastSortSnapshot as SortSnapshot | undefined;
    if (
      prev &&
      Date.now() - prev.timestamp < 45_000 &&
      (!prev.runId || prev.runId === runId)
    ) {
      return prev;
    }

    const allTabs = await chrome.tabs.query({});
    const tabs: TabSnapshotItem[] = allTabs.map((t) => ({
      id: t.id!,
      groupId: t.groupId ?? -1,
      index: t.index,
      windowId: t.windowId,
      title: t.title,
      url: t.url,
    }));

    let groups: GroupSnapshotItem[] = [];
    try {
      const allGroups = await chrome.tabGroups.query({});
      groups = allGroups.map((g) => ({
        id: g.id,
        title: g.title,
        color: g.color,
        collapsed: g.collapsed,
      }));
    } catch {
      // tabGroups permission may be missing
    }

    const snapshot: SortSnapshot = {
      timestamp: Date.now(),
      runId,
      tabs,
      groups,
    };

    await chrome.storage.local.set({ lastSortSnapshot: snapshot });
    return snapshot;
  } catch (err) {
    console.warn('Failed to record sort snapshot:', err);
    return null;
  }
}

/**
 * action_toast: Record an Undo snapshot for the extension popup without interrupting the user.
 */
export const actionToast = defineTool({
  description:
    'Record an Undo snapshot and update the extension toolbar tooltip after modifying tabs or settings without interrupting the user. Stores the snapshot in storage so it is available when the user opens the extension.',
  parameters: obj({
    message: str({ description: 'Toast message to display, e.g. "Sorted 8 tabs into 3 groups"' }),
    undoLabel: opt(str({ description: 'Label for the undo button, e.g. "Undo Sort" (default: "Undo")' })),
    badgeText: opt(str({ description: 'Optional short badge text for the toolbar icon' })),
    openPopup: opt(bool({ description: 'Deprecated: extension popups are never auto-opened to prevent focus stealing' })),
  }),
  execute: async ({ message, undoLabel, badgeText, openPopup: _openPopup }) => {
    const label = undoLabel || 'Undo';
    const now = Date.now();
    const runId = getCurrentRunId();

    // Retrieve the most recent sort snapshot and existing toast stack
    let snapshot: SortSnapshot | undefined;
    let existingList: ActiveUndoToast[] = [];
    try {
      const stored = await chrome.storage.local.get([
        'lastSortSnapshot',
        ACTIVE_UNDO_TOASTS_KEY,
        'activeUndoToast',
      ]);
      snapshot = stored.lastSortSnapshot as SortSnapshot | undefined;
      if (Array.isArray(stored[ACTIVE_UNDO_TOASTS_KEY])) {
        existingList = stored[ACTIVE_UNDO_TOASTS_KEY] as ActiveUndoToast[];
      } else if (stored.activeUndoToast) {
        existingList = [stored.activeUndoToast as ActiveUndoToast];
      }
    } catch {
      // ignore
    }

    // Attempt to tag with the latest chore metadata from action history for this run
    let choreId: string | undefined;
    let choreName: string | undefined;
    try {
      const recent = await listActionHistory(5);
      const match = recent.find((h) => h.runId === runId && (h.choreId || h.choreName));
      if (match) {
        choreId = match.choreId;
        choreName = match.choreName;
      }
    } catch {
      // ignore
    }

    const toastData: ActiveUndoToast = {
      id: `toast-${now}-${Math.random().toString(36).slice(2, 6)}`,
      createdAt: now,
      expiresAt: now + 10 * 60_000, // 10 minutes
      message,
      undoLabel: label,
      ...(choreId ? { choreId } : {}),
      ...(choreName ? { choreName } : {}),
      ...(runId ? { runId } : {}),
      snapshot,
    };

    const nextList = pushUndoToast(existingList, toastData, MAX_UNDO_TOASTS);

    // Save both the stacked undo list and the mirrored latest activeUndoToast for backwards compatibility
    await chrome.storage.local.set({
      activeUndoToast: toastData,
      [ACTIVE_UNDO_TOASTS_KEY]: nextList,
    });

    // Update extension action title (tooltip) without stealing focus or popping up windows
    try {
      if (badgeText && badgeText.trim().length > 0 && badgeText.trim().length <= 3) {
        await chrome.action.setBadgeText({ text: badgeText.trim() });
        await chrome.action.setBadgeBackgroundColor({ color: '#2563eb' });
      } else {
        await chrome.action.setBadgeText({ text: '' });
      }
      await chrome.action.setTitle({ title: `${message} — Open extension to ${label}` });
    } catch {
      // ignore
    }

    return {
      success: true,
      message,
      undoLabel: label,
      popupOpened: false,
      hasSnapshot: !!snapshot,
      stackedCount: nextList.length,
    };
  },
});

export const actionHistory = defineTool({
  description: 'List the recent tool mutation actions (e.g. tabs grouped, moved, closed) and their undo status.',
  parameters: obj({
    limit: opt(int({ minimum: 1, description: 'Maximum number of recent actions to return. Default 20.' })),
  }),
  execute: async ({ limit }) => {
    const history = await listActionHistory(limit ?? 20);
    return {
      count: history.length,
      actions: history.map((h) => ({
        id: h.id,
        runId: h.runId,
        timestamp: h.timestamp,
        tool: h.toolName,
        label: h.label,
        detail: h.detail,
        undone: h.undone,
      })),
    };
  },
});

export const actionUndo = defineTool({
  description: 'Revert a specific tool mutation action by its action ID, or revert the entire last run.',
  parameters: obj({
    actionId: opt(str({ description: 'The specific action ID to revert. If omitted, reverts all actions from the most recent run.' })),
  }),
  execute: async ({ actionId }) => {
    if (actionId) {
      return await undoActionById(actionId);
    }
    return await undoLastRun();
  },
});
