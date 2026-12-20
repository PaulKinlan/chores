/**
 * Chores Data Model & Persistent Store
 *
 * Manages user-defined recurring and event-driven browser chores in
 * `chrome.storage.local` with mutex-serialized writes, validation,
 * import/export, and permission status checks.
 */

import { withKeyLock } from './storage/mutex';
import type { ChoreTemplate } from './chore-gallery';
import { normalizeChoreIcon, type ChoreIconId } from './icons';

export type ChoreCategory =
  | 'tabs'
  | 'bookmarks'
  | 'digests'
  | 'downloads'
  | 'workflow'
  | 'custom';

export type ChoreScheduleKind = 'manual' | 'interval' | 'daily' | 'weekly';

export type ChoreShortcutSlot = 'run-chore-1' | 'run-chore-2' | 'run-chore-3';

export interface ChoreSchedule {
  kind: ChoreScheduleKind;
  /** Interval in minutes (used when kind === 'interval'). Minimum 1. */
  intervalMinutes?: number;
  /** 24-hour local time "HH:MM" (used when kind === 'daily' or 'weekly'). */
  timeOfDay?: string;
  /** Local weekdays 0=Sun..6=Sat (used when kind === 'weekly'). */
  daysOfWeek?: number[];
  /** Skip scheduled alarm runs while the user is actively interacting with Chrome. */
  waitForIdle?: boolean;
  /** Seconds of inactivity before Chrome considers the user idle (default 60). */
  idleSeconds?: number;
  /** Also run shortly after browser startup. */
  runOnStartup?: boolean;
}

export interface ChoreRoutine {
  /** When true, runs the local sandboxed JS script directly (0 LLM tokens). */
  enabled: boolean;
  /** Async JS body executed inside the MV3 sandbox with `tools` and `input`. */
  code: string;
  /** Human-readable description of what the local script does. */
  description?: string;
  /** If the script returns `{ handled: false }` or throws, fall back to the LLM agent. */
  fallbackToAgent?: boolean;
  /** Re-run/re-register this script automatically when Chrome boots (onStartup / install). */
  runOnBoot?: boolean;
  /** Who authored the routine (`gallery`, `user`, `ai-compiled`, or `agent-self`). */
  source?: 'gallery' | 'user' | 'ai-compiled' | 'agent-self';
  updatedAt?: number;
}

export interface ChoreAdviceEntry {
  id: string;
  text: string;
  source: 'voice' | 'typed' | 'observed';
  createdAt: number;
  appliedToRoutine?: boolean;
}

export interface PendingLearningSuggestion {
  id: string;
  text: string;
  reason: string;
  evidence?: string;
  createdAt: number;
}

export interface Chore {
  id: string;
  name: string;
  icon: ChoreIconId;
  category: ChoreCategory;
  description: string;
  prompt: string;
  enabled: boolean;
  /** Chrome API permissions this chore is allowed to use (strictly scoped at runtime). */
  permissions: string[];
  /** Optional host permissions required by this chore (e.g. ['<all_urls>']). */
  hostPermissions: string[];
  schedule: ChoreSchedule;
  /** Chrome event IDs that trigger this chore (e.g. 'downloads.onChanged', 'tabs.onRemoved'). */
  eventTriggers: string[];
  /** Optional manifest keyboard shortcut slot bound to this chore. */
  shortcutSlot?: ChoreShortcutSlot | null;
  /** Optional zero-token local sandboxed code_mode routine. */
  routine?: ChoreRoutine;
  /** Prior routine snapshot kept for one-click rollback after agent/user updates. */
  previousRoutine?: ChoreRoutine;
  /** Per-chore key-value preferences injected into the prompt context. */
  settings?: Record<string, unknown>;
  /** Gallery template ID if installed from the curated gallery. */
  templateId?: string;
  /** Version of the gallery template currently synced onto this chore. */
  templateVersion?: number;
  createdAt: number;
  updatedAt: number;
  lastRunAt?: number;
  lastRunId?: string;
  lastStatus?: 'ok' | 'error' | 'skipped' | 'stopped';
  lastSummary?: string;
  runCount: number;
  /** Count of consecutive automatic run errors (reset on success or re-enable). */
  consecutiveErrors?: number;
  /** Human-readable reason set when guardrails auto-pause a failing chore. */
  autoPausedReason?: string;
  /** Timestamp when a previously enabled chore was paused (cleared on re-enable). */
  pausedAt?: number;
  /** Optional wall-clock timestamp when a snoozed chore will automatically re-enable. */
  resumeAt?: number;
  /** Timestamp when a proactive "schedule paused" reminder notification was sent. */
  pauseReminderSentAt?: number;
  /** Timestamp when the user dismissed the paused-schedule reminder for this pause session. */
  pauseReminderDismissedAt?: number;
  /** Living follow-on advice accumulated via voice, typing, or approved learnings. */
  adviceLog?: ChoreAdviceEntry[];
  /** Proposed self-learned rules awaiting 1-click user approval. */
  pendingLearnings?: PendingLearningSuggestion[];
}

export interface ChoreDraft {
  name: string;
  icon?: ChoreIconId | string;
  category?: ChoreCategory;
  description: string;
  prompt: string;
  enabled?: boolean;
  permissions?: string[];
  hostPermissions?: string[];
  schedule?: Partial<ChoreSchedule>;
  eventTriggers?: string[];
  shortcutSlot?: ChoreShortcutSlot | null;
  routine?: ChoreRoutine;
  settings?: Record<string, unknown>;
  templateId?: string;
  templateVersion?: number;
  adviceLog?: ChoreAdviceEntry[];
  pendingLearnings?: PendingLearningSuggestion[];
}

export interface ChorePermissionStatus {
  grantedPermissions: string[];
  missingPermissions: string[];
  grantedOrigins: string[];
  missingOrigins: string[];
  ready: boolean;
}

export const CHORES_STORAGE_KEY = '__chores_list';
export const CHORES_SEEDED_KEY = '__chores_seeded_v1';
export const PENDING_PERM_ACTION_KEY = '__chores_pending_perm_action';
export const CHORES_LOCK = 'chores_store';

export type PendingPermissionActionInput =
  | {
      kind: 'enable-chore';
      choreId: string;
    }
  | {
      kind: 'save-and-enable-chore';
      chore: Omit<Partial<Chore>, 'schedule' | 'icon'> & {
        name: string;
        icon?: string;
        schedule?: Partial<ChoreSchedule>;
      };
    };

export type PendingPermissionAction = PendingPermissionActionInput & {
  createdAt: number;
};

export const BASE_MANIFEST_PERMISSIONS = new Set([
  'storage',
  'alarms',
  'offscreen',
  'sidePanel',
  'idle',
  'notifications',
]);

export const OPTIONAL_CHORE_PERMISSIONS = new Set([
  'tabs',
  'tabGroups',
  'bookmarks',
  'history',
  'downloads',
  'readingList',
  'scripting',
  'sessions',
  'topSites',
  'webNavigation',
  'contextMenus',
  'clipboardWrite',
  'clipboardRead',
  'cookies',
  'browsingData',
  'pageCapture',
  'search',
  'tts',
  'power',
  'system.cpu',
  'system.memory',
  'system.storage',
  'system.display',
]);

export const SUPPORTED_EVENT_TRIGGERS: Array<{
  id: string;
  label: string;
  permission: string;
  hint: string;
}> = [
  { id: 'tabs.onCreated', label: 'Tab opened', permission: 'tabs', hint: 'Runs when a new browser tab opens' },
  { id: 'tabs.onUpdated', label: 'Page finished loading', permission: 'tabs', hint: 'Runs when an http/https tab finishes navigating' },
  { id: 'tabs.onRemoved', label: 'Tab closed', permission: 'tabs', hint: 'Runs when a tab is closed' },
  { id: 'tabGroups.onUpdated', label: 'Tab group updated', permission: 'tabGroups', hint: 'Runs when a tab group is renamed, recolored, or collapsed' },
  { id: 'bookmarks.onCreated', label: 'Bookmark saved', permission: 'bookmarks', hint: 'Runs when a bookmark is added' },
  { id: 'downloads.onCreated', label: 'Download started', permission: 'downloads', hint: 'Runs when a file download starts' },
  { id: 'downloads.onChanged', label: 'Download completed/changed', permission: 'downloads', hint: 'Runs when a download finishes or changes state' },
  { id: 'readingList.onEntryAdded', label: 'Reading List item added', permission: 'readingList', hint: 'Runs when a page is added to Chrome Reading List' },
  { id: 'idle.onStateChanged', label: 'Browser became idle/active', permission: 'idle', hint: 'Runs when browser idle state transitions' },
];

const VALID_CATEGORIES = new Set<ChoreCategory>([
  'tabs',
  'bookmarks',
  'digests',
  'downloads',
  'workflow',
  'custom',
]);

const VALID_SCHEDULE_KINDS = new Set<ChoreScheduleKind>([
  'manual',
  'interval',
  'daily',
  'weekly',
]);

const VALID_SHORTCUTS = new Set<ChoreShortcutSlot>([
  'run-chore-1',
  'run-chore-2',
  'run-chore-3',
]);

export function slugifyChoreId(name: string): string {
  const base = (name || 'chore')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36);
  const suffix = Math.random().toString(36).slice(2, 6);
  return `${base || 'chore'}-${suffix}`;
}

export function sanitizeTimeOfDay(raw?: string): string {
  if (typeof raw !== 'string') return '18:00';
  const match = raw.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return '18:00';
  const hours = Math.min(23, Math.max(0, Number(match[1])));
  const minutes = Math.min(59, Math.max(0, Number(match[2])));
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}

export function normalizeSchedule(raw?: Partial<ChoreSchedule>): ChoreSchedule {
  const kind: ChoreScheduleKind =
    raw?.kind && VALID_SCHEDULE_KINDS.has(raw.kind) ? raw.kind : 'manual';

  const intervalMinutes =
    typeof raw?.intervalMinutes === 'number' && Number.isFinite(raw.intervalMinutes)
      ? Math.max(1, Math.min(10_080, Math.round(raw.intervalMinutes)))
      : 30;

  const days = Array.isArray(raw?.daysOfWeek)
    ? Array.from(
        new Set(
          raw.daysOfWeek
            .map((d) => Number(d))
            .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6),
        ),
      ).sort((a, b) => a - b)
    : [1, 2, 3, 4, 5];

  const idleSeconds =
    typeof raw?.idleSeconds === 'number' && Number.isFinite(raw.idleSeconds)
      ? Math.max(15, Math.min(3600, Math.round(raw.idleSeconds)))
      : 60;

  return {
    kind,
    ...(kind === 'interval' ? { intervalMinutes } : {}),
    ...(kind === 'daily' || kind === 'weekly'
      ? { timeOfDay: sanitizeTimeOfDay(raw?.timeOfDay) }
      : {}),
    ...(kind === 'weekly' ? { daysOfWeek: days.length > 0 ? days : [5] } : {}),
    waitForIdle: Boolean(raw?.waitForIdle),
    idleSeconds,
    runOnStartup: Boolean(raw?.runOnStartup),
  };
}

export function normalizePermissions(raw?: string[]): string[] {
  if (!Array.isArray(raw)) return [];
  const valid = new Set<string>();
  for (const perm of raw) {
    if (typeof perm !== 'string') continue;
    const p = perm.trim();
    if (BASE_MANIFEST_PERMISSIONS.has(p) || OPTIONAL_CHORE_PERMISSIONS.has(p)) {
      valid.add(p);
    }
  }
  return Array.from(valid);
}

export function normalizeHostPermissions(raw?: string[]): string[] {
  if (!Array.isArray(raw)) return [];
  const valid = new Set<string>();
  for (const origin of raw) {
    if (typeof origin !== 'string') continue;
    const o = origin.trim();
    if (o === '<all_urls>' || /^https?:\/\/[^/]+\/\*$/i.test(o)) {
      valid.add(o);
    }
  }
  return Array.from(valid);
}

export function normalizeChore(
  input: Omit<Partial<Chore>, 'schedule' | 'icon'> & {
    id?: string;
    name?: string;
    icon?: string;
    schedule?: Partial<ChoreSchedule>;
  },
): Chore {
  const now = Date.now();
  const id =
    typeof input.id === 'string' && input.id.trim()
      ? input.id.trim().replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 64)
      : slugifyChoreId(input.name || 'chore');

  const category: ChoreCategory =
    input.category && VALID_CATEGORIES.has(input.category) ? input.category : 'custom';

  const eventTriggers = Array.isArray(input.eventTriggers)
    ? Array.from(
        new Set(
          input.eventTriggers
            .filter((e): e is string => typeof e === 'string' && e.trim().length > 0)
            .map((e) => e.trim()),
        ),
      )
    : [];

  // Ensure permissions cover any chosen event triggers
  const perms = new Set(normalizePermissions(input.permissions));
  for (const evId of eventTriggers) {
    const match = SUPPORTED_EVENT_TRIGGERS.find((t) => t.id === evId);
    if (match) {
      perms.add(match.permission);
    }
  }
  const schedule = normalizeSchedule(input.schedule);
  if (schedule.waitForIdle) {
    perms.add('idle');
  }

  const hostPermissions = normalizeHostPermissions(input.hostPermissions);
  // If scripting is requested and no host permission was given, keep hostPermissions explicit
  const shortcutSlot =
    input.shortcutSlot && VALID_SHORTCUTS.has(input.shortcutSlot)
      ? input.shortcutSlot
      : null;

  const normalizeRoutineValue = (raw?: ChoreRoutine): ChoreRoutine | undefined =>
    raw && typeof raw.code === 'string'
      ? {
          enabled: Boolean(raw.enabled && raw.code.trim().length > 0),
          code: raw.code,
          description:
            typeof raw.description === 'string' ? raw.description.trim() : undefined,
          fallbackToAgent: raw.fallbackToAgent !== false,
          runOnBoot: Boolean(raw.runOnBoot),
          ...(raw.source ? { source: raw.source } : {}),
          updatedAt: raw.updatedAt || now,
        }
      : undefined;

  const routine = normalizeRoutineValue(input.routine);
  const previousRoutine = normalizeRoutineValue(input.previousRoutine);
  const consecutiveErrors =
    typeof input.consecutiveErrors === 'number' &&
    Number.isFinite(input.consecutiveErrors) &&
    input.consecutiveErrors >= 0
      ? Math.floor(input.consecutiveErrors)
      : undefined;
  const autoPausedReason =
    typeof input.autoPausedReason === 'string' && input.autoPausedReason.trim().length > 0
      ? input.autoPausedReason.trim().slice(0, 280)
      : undefined;

  return {
    id,
    name: (input.name || 'Untitled Chore').trim().slice(0, 80),
    icon: normalizeChoreIcon(input.icon),
    category,
    description: (input.description || '').trim().slice(0, 280),
    prompt: typeof input.prompt === 'string' ? input.prompt.trim() : '',
    enabled: Boolean(input.enabled),
    permissions: Array.from(perms),
    hostPermissions,
    schedule,
    eventTriggers,
    shortcutSlot,
    ...(routine ? { routine } : {}),
    ...(previousRoutine ? { previousRoutine } : {}),
    ...(input.settings && typeof input.settings === 'object' ? { settings: input.settings } : {}),
    ...(input.templateId ? { templateId: input.templateId } : {}),
    ...(typeof input.templateVersion === 'number' && Number.isFinite(input.templateVersion)
      ? { templateVersion: Math.floor(input.templateVersion) }
      : {}),
    createdAt: typeof input.createdAt === 'number' ? input.createdAt : now,
    updatedAt: typeof input.updatedAt === 'number' ? input.updatedAt : now,
    ...(typeof input.lastRunAt === 'number' ? { lastRunAt: input.lastRunAt } : {}),
    ...(input.lastRunId ? { lastRunId: input.lastRunId } : {}),
    ...(input.lastStatus ? { lastStatus: input.lastStatus } : {}),
    ...(input.lastSummary ? { lastSummary: input.lastSummary } : {}),
    runCount: typeof input.runCount === 'number' && input.runCount >= 0 ? input.runCount : 0,
    ...(consecutiveErrors !== undefined ? { consecutiveErrors } : {}),
    ...(autoPausedReason ? { autoPausedReason } : {}),
    ...(typeof input.pausedAt === 'number' && Number.isFinite(input.pausedAt) && !input.enabled
      ? { pausedAt: input.pausedAt }
      : {}),
    ...(typeof input.resumeAt === 'number' && Number.isFinite(input.resumeAt) && !input.enabled
      ? { resumeAt: input.resumeAt }
      : {}),
    ...(typeof input.pauseReminderSentAt === 'number' &&
    Number.isFinite(input.pauseReminderSentAt) &&
    !input.enabled
      ? { pauseReminderSentAt: input.pauseReminderSentAt }
      : {}),
    ...(typeof input.pauseReminderDismissedAt === 'number' &&
    Number.isFinite(input.pauseReminderDismissedAt) &&
    !input.enabled
      ? { pauseReminderDismissedAt: input.pauseReminderDismissedAt }
      : {}),
    ...(Array.isArray(input.adviceLog) && input.adviceLog.length > 0
      ? {
          adviceLog: input.adviceLog
            .filter((a) => a && typeof a.text === 'string' && a.text.trim().length > 0)
            .slice(-50)
            .map((a) => ({
              id: typeof a.id === 'string' && a.id.trim() ? a.id.trim() : `adv-${now}-${Math.random().toString(36).slice(2, 6)}`,
              text: a.text.trim().slice(0, 400),
              source:
                a.source === 'voice' || a.source === 'observed' ? a.source : 'typed',
              createdAt: typeof a.createdAt === 'number' && Number.isFinite(a.createdAt) ? a.createdAt : now,
              ...(a.appliedToRoutine ? { appliedToRoutine: true } : {}),
            })),
        }
      : {}),
    ...(Array.isArray(input.pendingLearnings) && input.pendingLearnings.length > 0
      ? {
          pendingLearnings: input.pendingLearnings
            .filter((p) => p && typeof p.text === 'string' && p.text.trim().length > 0)
            .slice(-15)
            .map((p) => ({
              id: typeof p.id === 'string' && p.id.trim() ? p.id.trim() : `lrn-${now}-${Math.random().toString(36).slice(2, 6)}`,
              text: p.text.trim().slice(0, 320),
              reason: typeof p.reason === 'string' ? p.reason.trim().slice(0, 320) : '',
              ...(typeof p.evidence === 'string' && p.evidence.trim()
                ? { evidence: p.evidence.trim().slice(0, 240) }
                : {}),
              createdAt: typeof p.createdAt === 'number' && Number.isFinite(p.createdAt) ? p.createdAt : now,
            })),
        }
      : {}),
  };
}

export function createChoreFromTemplate(template: ChoreTemplate, enabled = false): Chore {
  return normalizeChore({
    id: slugifyChoreId(template.templateId),
    templateId: template.templateId,
    ...(typeof template.templateVersion === 'number'
      ? { templateVersion: template.templateVersion }
      : {}),
    name: template.name,
    icon: template.icon,
    category: template.category,
    description: template.description,
    prompt: template.prompt,
    enabled,
    permissions: [...template.permissions],
    hostPermissions: [...(template.hostPermissions ?? [])],
    schedule: { ...template.schedule },
    eventTriggers: [...(template.eventTriggers ?? [])],
    routine: template.routine ? { ...template.routine } : undefined,
    settings: template.settings ? { ...template.settings } : undefined,
  });
}

export function createChoreFromDraft(draft: ChoreDraft): Chore {
  return normalizeChore({
    ...draft,
    id: slugifyChoreId(draft.name),
    enabled: draft.enabled ?? false,
  });
}

/**
 * Computes which optional Chrome permissions & origins a chore needs that are not yet granted.
 */
export function computeChorePermissionStatus(
  chore: Pick<Chore, 'permissions' | 'hostPermissions'>,
  grantedPermissions: string[],
  grantedOrigins: string[],
): ChorePermissionStatus {
  const grantedPermSet = new Set([...BASE_MANIFEST_PERMISSIONS, ...grantedPermissions]);
  const grantedOriginSet = new Set(grantedOrigins);
  const hasAllUrls = grantedOriginSet.has('<all_urls>') || grantedOriginSet.has('*://*/*');

  const reqPerms = chore.permissions.filter((p) => !BASE_MANIFEST_PERMISSIONS.has(p));
  const missingPermissions = reqPerms.filter((p) => !grantedPermSet.has(p));
  const grantedChorePerms = reqPerms.filter((p) => grantedPermSet.has(p));

  const reqOrigins = chore.hostPermissions ?? [];
  const missingOrigins = reqOrigins.filter(
    (o) => !hasAllUrls && !grantedOriginSet.has(o),
  );
  const grantedChoreOrigins = reqOrigins.filter(
    (o) => hasAllUrls || grantedOriginSet.has(o),
  );

  return {
    grantedPermissions: grantedChorePerms,
    missingPermissions,
    grantedOrigins: grantedChoreOrigins,
    missingOrigins,
    ready: missingPermissions.length === 0 && missingOrigins.length === 0,
  };
}

export async function getChorePermissionStatus(
  chore: Pick<Chore, 'permissions' | 'hostPermissions'>,
): Promise<ChorePermissionStatus> {
  if (typeof chrome === 'undefined' || !chrome.permissions?.getAll) {
    return computeChorePermissionStatus(chore, [], []);
  }
  const all = await chrome.permissions.getAll();
  return computeChorePermissionStatus(
    chore,
    all.permissions ?? [],
    all.origins ?? [],
  );
}

export function isPendingPermissionActionValid(
  action: unknown,
  now = Date.now(),
  ttlMs = 120_000,
): action is PendingPermissionAction {
  if (!action || typeof action !== 'object') return false;
  const rec = action as Record<string, unknown>;
  if (typeof rec.createdAt !== 'number' || now - rec.createdAt > ttlMs || now - rec.createdAt < -5_000) {
    return false;
  }
  if (rec.kind === 'enable-chore') {
    return typeof rec.choreId === 'string' && rec.choreId.trim().length > 0;
  }
  if (rec.kind === 'save-and-enable-chore') {
    return Boolean(rec.chore && typeof rec.chore === 'object');
  }
  return false;
}

export function stagePendingPermissionAction(action: PendingPermissionAction): void {
  try {
    void chrome.storage.local.set({ [PENDING_PERM_ACTION_KEY]: action });
  } catch {
    // ignore
  }
}

export async function clearPendingPermissionAction(): Promise<void> {
  try {
    await chrome.storage.local.remove(PENDING_PERM_ACTION_KEY);
  } catch {
    // ignore
  }
}

export async function getPendingPermissionAction(): Promise<PendingPermissionAction | null> {
  try {
    const stored = await chrome.storage.local.get(PENDING_PERM_ACTION_KEY);
    const raw = stored[PENDING_PERM_ACTION_KEY];
    if (!isPendingPermissionActionValid(raw)) {
      if (raw) await clearPendingPermissionAction();
      return null;
    }
    return raw;
  } catch {
    return null;
  }
}

/**
 * Requests only the missing optional permissions & origins needed for a specific chore.
 * MUST be called directly from a user gesture (click/change handler) in an extension UI page.
 *
 * Accepts an optional `precomputedStatus` so `chrome.permissions.request()` can fire
 * synchronously inside the user gesture, and an optional `pendingAction` persisted before
 * the prompt opens so the background worker automatically finishes enabling the chore even
 * when Chrome closes the popup to show the native permission dialog.
 */
export async function requestChorePermissions(
  chore: Pick<Chore, 'permissions' | 'hostPermissions'>,
  options?: {
    precomputedStatus?: ChorePermissionStatus;
    pendingAction?: PendingPermissionActionInput;
  },
): Promise<{ granted: boolean; status: ChorePermissionStatus }> {
  const status = options?.precomputedStatus ?? (await getChorePermissionStatus(chore));
  if (status.ready) {
    return { granted: true, status };
  }
  const req: chrome.permissions.Permissions = {};
  if (status.missingPermissions.length > 0) {
    req.permissions = status.missingPermissions as chrome.runtime.ManifestPermission[];
  }
  if (status.missingOrigins.length > 0) {
    req.origins = status.missingOrigins;
  }

  // Stage pending intent BEFORE invoking chrome.permissions.request() because
  // Chrome immediately destroys extension popups when showing its native permission dialog.
  if (options?.pendingAction) {
    stagePendingPermissionAction({
      ...options.pendingAction,
      createdAt: Date.now(),
    } as PendingPermissionAction);
  }

  let granted = false;
  try {
    granted = Boolean(await chrome.permissions.request(req));
  } catch {
    granted = false;
  }

  const updated = await getChorePermissionStatus(chore);
  const ready = granted && updated.ready;

  // If this UI page stayed alive (e.g. Side Panel) and the user denied, clear the staged intent.
  if (!ready && options?.pendingAction) {
    await clearPendingPermissionAction();
  }

  return { granted: ready, status: updated };
}

// ─── Storage Operations ────────────────────────────────────────────

export async function listChores(): Promise<Chore[]> {
  const stored = await chrome.storage.local.get(CHORES_STORAGE_KEY);
  const raw = stored[CHORES_STORAGE_KEY];
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => normalizeChore(item as Partial<Chore>));
}

export async function getChore(choreId: string): Promise<Chore | null> {
  const chores = await listChores();
  return chores.find((c) => c.id === choreId) ?? null;
}

export async function saveChore(choreInput: Partial<Chore> & { name: string }): Promise<Chore> {
  return await withKeyLock(CHORES_LOCK, async () => {
    const existing = await listChores();
    const now = Date.now();
    const normalized = normalizeChore({
      ...choreInput,
      updatedAt: now,
    });

    // If this chore claims a keyboard shortcut slot, clear it from any other chore
    const updatedList = existing.map((c) => {
      if (normalized.shortcutSlot && c.id !== normalized.id && c.shortcutSlot === normalized.shortcutSlot) {
        return { ...c, shortcutSlot: null, updatedAt: now };
      }
      return c;
    });

    const idx = updatedList.findIndex((c) => c.id === normalized.id);
    if (idx >= 0) {
      const prev = updatedList[idx];
      const reEnabled = !prev.enabled && normalized.enabled;
      const justPaused = prev.enabled && !normalized.enabled;
      const merged: Chore = {
        ...prev,
        ...normalized,
        createdAt: prev.createdAt,
        runCount: prev.runCount,
      };
      if (reEnabled) {
        merged.consecutiveErrors = 0;
        delete merged.autoPausedReason;
        delete merged.pausedAt;
        delete merged.resumeAt;
        delete merged.pauseReminderSentAt;
        delete merged.pauseReminderDismissedAt;
      } else if (justPaused && !merged.pausedAt) {
        merged.pausedAt = now;
        delete merged.pauseReminderSentAt;
        delete merged.pauseReminderDismissedAt;
      }
      updatedList[idx] = merged;
    } else {
      updatedList.unshift(normalized);
    }

    await chrome.storage.local.set({ [CHORES_STORAGE_KEY]: updatedList });
    return idx >= 0 ? updatedList[idx] : normalized;
  });
}

export async function deleteChore(choreId: string): Promise<boolean> {
  return await withKeyLock(CHORES_LOCK, async () => {
    const existing = await listChores();
    const filtered = existing.filter((c) => c.id !== choreId);
    if (filtered.length === existing.length) return false;
    await chrome.storage.local.set({ [CHORES_STORAGE_KEY]: filtered });
    return true;
  });
}

export async function setChoreEnabled(
  choreId: string,
  enabled: boolean,
  options?: { resumeAt?: number | null },
): Promise<Chore | null> {
  return await withKeyLock(CHORES_LOCK, async () => {
    const existing = await listChores();
    const idx = existing.findIndex((c) => c.id === choreId);
    if (idx < 0) return null;
    const prev = existing[idx];
    const now = Date.now();
    const next: Chore = {
      ...prev,
      enabled,
      updatedAt: now,
    };
    if (enabled) {
      next.consecutiveErrors = 0;
      delete next.autoPausedReason;
      delete next.pausedAt;
      delete next.resumeAt;
      delete next.pauseReminderSentAt;
      delete next.pauseReminderDismissedAt;
    } else {
      next.pausedAt = prev.enabled ? now : (prev.pausedAt ?? now);
      if (
        typeof options?.resumeAt === 'number' &&
        Number.isFinite(options.resumeAt) &&
        options.resumeAt > now
      ) {
        next.resumeAt = Math.round(options.resumeAt);
      } else if (options?.resumeAt === null) {
        delete next.resumeAt;
      }
      if (prev.enabled) {
        delete next.pauseReminderSentAt;
        delete next.pauseReminderDismissedAt;
      }
    }
    existing[idx] = next;
    await chrome.storage.local.set({ [CHORES_STORAGE_KEY]: existing });
    return existing[idx];
  });
}

export async function markChorePauseReminderState(
  choreId: string,
  patch: { sentAt?: number; dismissedAt?: number },
): Promise<Chore | null> {
  return await withKeyLock(CHORES_LOCK, async () => {
    const existing = await listChores();
    const idx = existing.findIndex((c) => c.id === choreId);
    if (idx < 0) return null;
    const prev = existing[idx];
    if (prev.enabled) return prev;
    const next: Chore = {
      ...prev,
      ...(typeof patch.sentAt === 'number' ? { pauseReminderSentAt: patch.sentAt } : {}),
      ...(typeof patch.dismissedAt === 'number' ? { pauseReminderDismissedAt: patch.dismissedAt } : {}),
    };
    existing[idx] = next;
    await chrome.storage.local.set({ [CHORES_STORAGE_KEY]: existing });
    return existing[idx];
  });
}

export async function recordChoreRunResult(
  choreId: string,
  result: {
    runId: string;
    at: number;
    status: 'ok' | 'error' | 'skipped' | 'stopped';
    summary: string;
    incrementCount?: boolean;
    consecutiveErrors?: number;
    autoPausedReason?: string;
  },
): Promise<void> {
  await withKeyLock(CHORES_LOCK, async () => {
    const existing = await listChores();
    const idx = existing.findIndex((c) => c.id === choreId);
    if (idx < 0) return;
    const prev = existing[idx];
    const next: Chore = {
      ...prev,
      lastRunAt: result.at,
      lastRunId: result.runId,
      lastStatus: result.status,
      lastSummary: result.summary.slice(0, 240),
      runCount:
        result.incrementCount !== false && result.status === 'ok'
          ? (prev.runCount || 0) + 1
          : prev.runCount || 0,
    };
    if (result.status === 'ok') {
      next.consecutiveErrors = 0;
      delete next.autoPausedReason;
    }
    if (
      typeof result.consecutiveErrors === 'number' &&
      Number.isFinite(result.consecutiveErrors)
    ) {
      next.consecutiveErrors = Math.max(0, Math.floor(result.consecutiveErrors));
    }
    if (result.autoPausedReason !== undefined) {
      if (result.autoPausedReason.trim()) {
        next.autoPausedReason = result.autoPausedReason.trim().slice(0, 280);
      } else {
        delete next.autoPausedReason;
      }
    }
    existing[idx] = next;
    await chrome.storage.local.set({ [CHORES_STORAGE_KEY]: existing });
  });
}

export async function updateChoreRoutine(
  choreId: string,
  routine: ChoreRoutine,
): Promise<Chore | null> {
  return await withKeyLock(CHORES_LOCK, async () => {
    const existing = await listChores();
    const idx = existing.findIndex((c) => c.id === choreId);
    if (idx < 0) return null;
    const prev = existing[idx];
    const previousRoutine = prev.routine?.code?.trim()
      ? { ...prev.routine }
      : prev.previousRoutine;
    existing[idx] = normalizeChore({
      ...prev,
      ...(previousRoutine ? { previousRoutine } : {}),
      routine: {
        ...routine,
        updatedAt: Date.now(),
      },
      updatedAt: Date.now(),
    });
    await chrome.storage.local.set({ [CHORES_STORAGE_KEY]: existing });
    return existing[idx];
  });
}

export async function rollbackChoreRoutine(choreId: string): Promise<Chore | null> {
  return await withKeyLock(CHORES_LOCK, async () => {
    const existing = await listChores();
    const idx = existing.findIndex((c) => c.id === choreId);
    if (idx < 0) return null;
    const prev = existing[idx];
    if (!prev.previousRoutine || !prev.previousRoutine.code.trim()) {
      return null;
    }
    const restored: ChoreRoutine = {
      ...prev.previousRoutine,
      updatedAt: Date.now(),
    };
    const { previousRoutine: _removed, ...rest } = prev;
    existing[idx] = normalizeChore({
      ...rest,
      routine: restored,
      updatedAt: Date.now(),
    });
    await chrome.storage.local.set({ [CHORES_STORAGE_KEY]: existing });
    return existing[idx];
  });
}

export async function addChoreAdvice(
  choreId: string,
  entry: { text: string; source?: 'voice' | 'typed' | 'observed' },
): Promise<Chore | null> {
  const cleanText = (entry.text || '').trim().slice(0, 400);
  if (!cleanText) return null;
  return await withKeyLock(CHORES_LOCK, async () => {
    const existing = await listChores();
    const idx = existing.findIndex((c) => c.id === choreId);
    if (idx < 0) return null;
    const prev = existing[idx];
    const currentLog = Array.isArray(prev.adviceLog) ? [...prev.adviceLog] : [];
    const lower = cleanText.toLowerCase();
    if (!currentLog.some((a) => a.text.trim().toLowerCase() === lower)) {
      currentLog.push({
        id: `adv-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        text: cleanText,
        source: entry.source ?? 'typed',
        createdAt: Date.now(),
      });
    }
    existing[idx] = normalizeChore({
      ...prev,
      adviceLog: currentLog.slice(-50),
      updatedAt: Date.now(),
    });
    await chrome.storage.local.set({ [CHORES_STORAGE_KEY]: existing });
    return existing[idx];
  });
}

export async function removeChoreAdvice(choreId: string, adviceId: string): Promise<Chore | null> {
  return await withKeyLock(CHORES_LOCK, async () => {
    const existing = await listChores();
    const idx = existing.findIndex((c) => c.id === choreId);
    if (idx < 0) return null;
    const prev = existing[idx];
    const nextLog = (prev.adviceLog ?? []).filter((a) => a.id !== adviceId);
    existing[idx] = normalizeChore({
      ...prev,
      adviceLog: nextLog,
      updatedAt: Date.now(),
    });
    await chrome.storage.local.set({ [CHORES_STORAGE_KEY]: existing });
    return existing[idx];
  });
}

export async function addChorePendingLearning(
  choreId: string,
  learning: { text: string; reason: string; evidence?: string },
): Promise<{ chore: Chore | null; added: boolean; suggestionId?: string }> {
  const cleanText = (learning.text || '').trim().slice(0, 320);
  if (!cleanText) return { chore: null, added: false };
  return await withKeyLock(CHORES_LOCK, async () => {
    const existing = await listChores();
    const idx = existing.findIndex((c) => c.id === choreId);
    if (idx < 0) return { chore: null, added: false };
    const prev = existing[idx];
    const lower = cleanText.toLowerCase();
    const alreadyInAdvice = (prev.adviceLog ?? []).some(
      (a) => a.text.trim().toLowerCase() === lower,
    );
    const currentPending = Array.isArray(prev.pendingLearnings) ? [...prev.pendingLearnings] : [];
    const alreadyPending = currentPending.find((p) => p.text.trim().toLowerCase() === lower);
    if (alreadyInAdvice || alreadyPending) {
      return { chore: prev, added: false, suggestionId: alreadyPending?.id };
    }
    const suggestionId = `lrn-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    currentPending.push({
      id: suggestionId,
      text: cleanText,
      reason: (learning.reason || 'Observed from your browser interactions.').trim().slice(0, 320),
      ...(learning.evidence ? { evidence: learning.evidence.trim().slice(0, 240) } : {}),
      createdAt: Date.now(),
    });
    existing[idx] = normalizeChore({
      ...prev,
      pendingLearnings: currentPending.slice(-15),
      updatedAt: Date.now(),
    });
    await chrome.storage.local.set({ [CHORES_STORAGE_KEY]: existing });
    return { chore: existing[idx], added: true, suggestionId };
  });
}

export async function approveChorePendingLearning(
  choreId: string,
  learningId: string,
): Promise<Chore | null> {
  return await withKeyLock(CHORES_LOCK, async () => {
    const existing = await listChores();
    const idx = existing.findIndex((c) => c.id === choreId);
    if (idx < 0) return null;
    const prev = existing[idx];
    const target = (prev.pendingLearnings ?? []).find((p) => p.id === learningId);
    const remainingPending = (prev.pendingLearnings ?? []).filter((p) => p.id !== learningId);
    const currentAdvice = Array.isArray(prev.adviceLog) ? [...prev.adviceLog] : [];
    if (target) {
      const lower = target.text.trim().toLowerCase();
      if (!currentAdvice.some((a) => a.text.trim().toLowerCase() === lower)) {
        currentAdvice.push({
          id: `adv-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          text: target.text,
          source: 'observed',
          createdAt: Date.now(),
        });
      }
    }
    existing[idx] = normalizeChore({
      ...prev,
      adviceLog: currentAdvice.slice(-50),
      pendingLearnings: remainingPending,
      updatedAt: Date.now(),
    });
    await chrome.storage.local.set({ [CHORES_STORAGE_KEY]: existing });
    return existing[idx];
  });
}

export async function dismissChorePendingLearning(
  choreId: string,
  learningId: string,
): Promise<Chore | null> {
  return await withKeyLock(CHORES_LOCK, async () => {
    const existing = await listChores();
    const idx = existing.findIndex((c) => c.id === choreId);
    if (idx < 0) return null;
    const prev = existing[idx];
    const remainingPending = (prev.pendingLearnings ?? []).filter((p) => p.id !== learningId);
    existing[idx] = normalizeChore({
      ...prev,
      pendingLearnings: remainingPending,
      updatedAt: Date.now(),
    });
    await chrome.storage.local.set({ [CHORES_STORAGE_KEY]: existing });
    return existing[idx];
  });
}

export function exportChoresJson(chores: Chore[]): string {
  return JSON.stringify(
    {
      format: 'chores-v1',
      exportedAt: new Date().toISOString(),
      chores: chores.map((c) => ({
        name: c.name,
        icon: c.icon,
        category: c.category,
        description: c.description,
        prompt: c.prompt,
        permissions: c.permissions,
        hostPermissions: c.hostPermissions,
        schedule: c.schedule,
        eventTriggers: c.eventTriggers,
        routine: c.routine,
        settings: c.settings,
        templateId: c.templateId,
        adviceLog: c.adviceLog,
      })),
    },
    null,
    2,
  );
}

export function parseImportedChoresJson(rawJson: string): Chore[] {
  const parsed = JSON.parse(rawJson);
  const items = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.chores)
      ? parsed.chores
      : null;

  if (!items) {
    throw new Error('Invalid chores file: expected a JSON array or `{ "chores": [...] }` object.');
  }

  return items.map((item: unknown) => {
    if (!item || typeof item !== 'object') {
      throw new Error('Invalid chore entry in import file.');
    }
    const rec = item as Partial<Chore>;
    return normalizeChore({
      ...rec,
      id: slugifyChoreId(rec.name || 'imported-chore'),
      enabled: false, // Always import paused so user reviews permissions first
    });
  });
}
