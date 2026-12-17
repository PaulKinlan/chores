/**
 * Pure Undo Toast & Tab Snapshot Types + Stack Helpers
 *
 * Kept dependency-free (no `@earendil-works/pi-schema` or tool registry imports)
 * so extension UI pages (`popup.ts`, `manager.ts`) stay tiny.
 */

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

export type TabGroupColor =
  | 'grey'
  | 'blue'
  | 'red'
  | 'yellow'
  | 'green'
  | 'pink'
  | 'purple'
  | 'cyan'
  | 'orange';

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
