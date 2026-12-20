/**
 * Runtime Guardrails & Reliability Helpers
 *
 * Pure, unit-testable safety controls for autonomous browser chores:
 *   - Persisted user guardrail settings (daily LLM budget, max auto-closed tabs, consecutive error cap)
 *   - Local-date daily LLM spend check
 *   - Per-chore sliding-window event rate limiter
 *   - Serialized run queue deduplication for pending alarm/event triggers
 *   - Automatic consecutive-failure auto-pause evaluator
 */

import type { AuditEntry, AuditIndexEntry } from './audit';

export const GUARDRAILS_STORAGE_KEY = '__chores_guardrails';

export interface GuardrailSettings {
  /** Maximum daily LLM spend in USD (`0` = unlimited). */
  dailyBudgetUsd: number;
  /** Maximum tabs an automatic non-manual chore run may close (`0` = unlimited). */
  maxAutoCloseTabs: number;
  /** Number of consecutive automatic failures before a chore is auto-paused (`0` = disabled). */
  maxConsecutiveErrors: number;
  /** Send a proactive reminder when a paused scheduled chore misses a run. */
  pauseRemindersEnabled: boolean;
}

export const DEFAULT_GUARDRAILS: GuardrailSettings = {
  dailyBudgetUsd: 1.0,
  maxAutoCloseTabs: 15,
  maxConsecutiveErrors: 4,
  pauseRemindersEnabled: true,
};

export function normalizeGuardrails(raw?: unknown): GuardrailSettings {
  const rec =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};

  const dailyBudgetUsd =
    typeof rec.dailyBudgetUsd === 'number' && Number.isFinite(rec.dailyBudgetUsd)
      ? Math.max(0, Math.min(1000, Math.round(rec.dailyBudgetUsd * 10_000) / 10_000))
      : DEFAULT_GUARDRAILS.dailyBudgetUsd;

  const maxAutoCloseTabs =
    typeof rec.maxAutoCloseTabs === 'number' && Number.isFinite(rec.maxAutoCloseTabs)
      ? Math.max(0, Math.min(500, Math.round(rec.maxAutoCloseTabs)))
      : DEFAULT_GUARDRAILS.maxAutoCloseTabs;

  const maxConsecutiveErrors =
    typeof rec.maxConsecutiveErrors === 'number' && Number.isFinite(rec.maxConsecutiveErrors)
      ? Math.max(0, Math.min(50, Math.round(rec.maxConsecutiveErrors)))
      : DEFAULT_GUARDRAILS.maxConsecutiveErrors;

  const pauseRemindersEnabled =
    typeof rec.pauseRemindersEnabled === 'boolean'
      ? rec.pauseRemindersEnabled
      : DEFAULT_GUARDRAILS.pauseRemindersEnabled;

  return {
    dailyBudgetUsd,
    maxAutoCloseTabs,
    maxConsecutiveErrors,
    pauseRemindersEnabled,
  };
}

export async function loadGuardrails(): Promise<GuardrailSettings> {
  try {
    if (typeof chrome !== 'undefined' && chrome.storage?.local?.get) {
      const stored = await chrome.storage.local.get(GUARDRAILS_STORAGE_KEY);
      return normalizeGuardrails(stored?.[GUARDRAILS_STORAGE_KEY]);
    }
  } catch {
    // Fall back to defaults when storage is unavailable
  }
  return { ...DEFAULT_GUARDRAILS };
}

export async function saveGuardrails(
  settings: Partial<GuardrailSettings>,
): Promise<GuardrailSettings> {
  const current = await loadGuardrails();
  const normalized = normalizeGuardrails({ ...current, ...settings });
  if (typeof chrome !== 'undefined' && chrome.storage?.local?.set) {
    await chrome.storage.local.set({ [GUARDRAILS_STORAGE_KEY]: normalized });
  }
  return normalized;
}

// ─── Daily LLM Spend Budget ────────────────────────────────────────

export interface DailyBudgetCheckInput {
  auditIndex: ReadonlyArray<Pick<AuditIndexEntry, 'startedAt' | 'estimatedCost'>>;
  dailyBudgetUsd: number;
  now?: number;
}

export interface DailyBudgetCheckResult {
  allowed: boolean;
  spentTodayUsd: number;
  budgetUsd: number;
}

/**
 * Sums `estimatedCost` across all audit entries from today's local calendar date
 * and checks whether spend remains under `dailyBudgetUsd` (`<= 0` means unlimited).
 */
export function checkDailyBudget(input: DailyBudgetCheckInput): DailyBudgetCheckResult {
  const nowMs = typeof input.now === 'number' && Number.isFinite(input.now) ? input.now : Date.now();
  const nowDate = new Date(nowMs);
  const targetYear = nowDate.getFullYear();
  const targetMonth = nowDate.getMonth();
  const targetDay = nowDate.getDate();

  let total = 0;
  for (const entry of input.auditIndex || []) {
    if (!entry || typeof entry.startedAt !== 'number' || !Number.isFinite(entry.startedAt)) {
      continue;
    }
    const cost = entry.estimatedCost;
    if (typeof cost !== 'number' || !Number.isFinite(cost) || cost <= 0) {
      continue;
    }
    const d = new Date(entry.startedAt);
    if (
      d.getFullYear() === targetYear &&
      d.getMonth() === targetMonth &&
      d.getDate() === targetDay
    ) {
      total += cost;
    }
  }

  const spentTodayUsd = Math.round(total * 1_000_000) / 1_000_000;
  const budgetUsd =
    typeof input.dailyBudgetUsd === 'number' &&
    Number.isFinite(input.dailyBudgetUsd) &&
    input.dailyBudgetUsd > 0
      ? input.dailyBudgetUsd
      : 0;

  return {
    allowed: budgetUsd <= 0 || spentTodayUsd < budgetUsd,
    spentTodayUsd,
    budgetUsd,
  };
}

// ─── Per-Chore Event Rate Limiter ──────────────────────────────────

export interface PerChoreEventRateLimitOptions {
  maxRuns?: number;
  windowMs?: number;
  now?: number;
}

export interface PerChoreEventRateLimitResult {
  allowed: boolean;
  recentCount: number;
  retryAfterMs: number;
}

const perChoreEventWindows = new Map<string, number[]>();

export function resetPerChoreEventRateLimits(): void {
  perChoreEventWindows.clear();
}

/**
 * Sliding-window event rate limiter scoped per chore ID so a single noisy
 * event-driven chore never starves other chores.
 */
export function checkPerChoreEventRateLimit(
  choreId: string,
  opts?: PerChoreEventRateLimitOptions,
): PerChoreEventRateLimitResult {
  const maxRuns = Math.max(1, Math.floor(opts?.maxRuns ?? 8));
  const windowMs = Math.max(1000, Math.floor(opts?.windowMs ?? 5 * 60_000));
  const now = typeof opts?.now === 'number' && Number.isFinite(opts.now) ? opts.now : Date.now();
  const cutoff = now - windowMs;

  const existing = perChoreEventWindows.get(choreId) ?? [];
  const recent = existing.filter((ts) => ts > cutoff).sort((a, b) => a - b);

  if (recent.length >= maxRuns) {
    perChoreEventWindows.set(choreId, recent);
    const retryAfterMs = Math.max(0, recent[0] + windowMs - now);
    return {
      allowed: false,
      recentCount: recent.length,
      retryAfterMs,
    };
  }

  const next = [...recent, now];
  perChoreEventWindows.set(choreId, next);
  return {
    allowed: true,
    recentCount: next.length,
    retryAfterMs: 0,
  };
}

// ─── Run Queue Deduplication ───────────────────────────────────────

export interface QueuedRunLike {
  choreId: string;
  trigger: AuditEntry['trigger'];
}

/**
 * Returns true when an incoming automatic `alarm` or `event` run duplicates a
 * pending queued run for the same `choreId`. Explicit `manual` runs are never deduped.
 */
export function shouldDedupeQueuedRun(
  queue: ReadonlyArray<QueuedRunLike>,
  incoming: QueuedRunLike,
): boolean {
  if (incoming.trigger !== 'alarm' && incoming.trigger !== 'event') {
    return false;
  }
  return queue.some(
    (item) => item.choreId === incoming.choreId && item.trigger === incoming.trigger,
  );
}

// ─── Consecutive Failure Auto-Pause Evaluator ──────────────────────

export interface ConsecutiveFailureInput {
  consecutiveErrors?: number;
  maxConsecutiveErrors: number;
  trigger: AuditEntry['trigger'];
}

export interface ConsecutiveFailureResult {
  shouldAutoPause: boolean;
  nextCount: number;
}

/**
 * Evaluates consecutive error counts after a failed run. Only automatic triggers
 * (`alarm`, `event`, `startup`) advance the auto-pause counter and trigger auto-pause
 * once `nextCount >= maxConsecutiveErrors`.
 */
export function evaluateConsecutiveFailure(
  input: ConsecutiveFailureInput,
): ConsecutiveFailureResult {
  const prev =
    typeof input.consecutiveErrors === 'number' &&
    Number.isFinite(input.consecutiveErrors) &&
    input.consecutiveErrors > 0
      ? Math.floor(input.consecutiveErrors)
      : 0;

  const isAutomatic =
    input.trigger === 'alarm' ||
    input.trigger === 'event' ||
    input.trigger === 'startup';

  if (!isAutomatic) {
    return {
      shouldAutoPause: false,
      nextCount: prev,
    };
  }

  const nextCount = prev + 1;
  const threshold =
    typeof input.maxConsecutiveErrors === 'number' &&
    Number.isFinite(input.maxConsecutiveErrors)
      ? Math.floor(input.maxConsecutiveErrors)
      : DEFAULT_GUARDRAILS.maxConsecutiveErrors;

  return {
    shouldAutoPause: threshold > 0 && nextCount >= threshold,
    nextCount,
  };
}
