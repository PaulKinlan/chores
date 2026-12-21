/**
 * Pure formatting and UI state helpers for Chores popup & side panel.
 *
 * Kept free of Chrome runtime dependencies so they can be unit-tested directly
 * under Node.
 */

import type { ActiveUndoToast } from './undo-toast';

const WEEKDAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatTime24(date: Date): string {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function startOfLocalDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/**
 * Formats an upcoming Chrome alarm timestamp (`scheduledTimeMs`) relative to `nowMs`.
 *
 * Examples:
 *   - `< 60s`: `"Next in 45s"`
 *   - `< 60m`: `"Next in 12m"`
 *   - Later today: `"Next at 18:30"`
 *   - Tomorrow: `"Next tomorrow 09:00"`
 *   - Further out: `"Next Fri 17:00"`
 *   - Invalid or past timestamp: `null`
 */
export function formatNextRunLabel(
  scheduledTimeMs: number | null | undefined,
  nowMs: number = Date.now(),
): string | null {
  if (
    typeof scheduledTimeMs !== 'number' ||
    !Number.isFinite(scheduledTimeMs) ||
    scheduledTimeMs <= 0
  ) {
    return null;
  }
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) {
    return null;
  }

  const diffMs = scheduledTimeMs - nowMs;
  if (diffMs <= 0) {
    return null;
  }

  if (diffMs < 60_000) {
    const secs = Math.max(1, Math.round(diffMs / 1000));
    return `Next in ${secs}s`;
  }

  const diffMins = Math.round(diffMs / 60_000);
  if (diffMins < 60) {
    return `Next in ${diffMins}m`;
  }

  const nowDate = new Date(nowMs);
  const targetDate = new Date(scheduledTimeMs);
  const timeStr = formatTime24(targetDate);

  const dayDiff = Math.round(
    (startOfLocalDay(targetDate) - startOfLocalDay(nowDate)) / 86_400_000,
  );

  if (dayDiff === 0) {
    return `Next at ${timeStr}`;
  }
  if (dayDiff === 1) {
    return `Next tomorrow ${timeStr}`;
  }

  const weekday = WEEKDAY_SHORT[targetDate.getDay()] ?? '';
  return `Next ${weekday} ${timeStr}`.trim();
}

export interface DryRunActionItem {
  tool: string;
  summary: string;
}

/**
 * Normalizes optional `dryRunActions` emitted by dry-run audit entries.
 */
export function normalizeDryRunActions(raw: unknown): DryRunActionItem[] {
  if (!Array.isArray(raw)) return [];
  const out: DryRunActionItem[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as { tool?: unknown; summary?: unknown };
    const tool = typeof rec.tool === 'string' ? rec.tool.trim() : '';
    const summary = typeof rec.summary === 'string' ? rec.summary.trim() : '';
    if (!tool && !summary) continue;
    out.push({
      tool: tool || 'action',
      summary: summary || tool,
    });
  }
  return out;
}

/**
 * Resolves the active non-expired undo toast stack from storage, preferring
 * `activeUndoToasts` and falling back to legacy single `activeUndoToast`.
 */
export function resolveActiveUndoToasts(
  stored: { activeUndoToasts?: unknown; activeUndoToast?: unknown },
  nowMs: number = Date.now(),
): ActiveUndoToast[] {
  const rawList: ActiveUndoToast[] = [];
  if (Array.isArray(stored.activeUndoToasts) && stored.activeUndoToasts.length > 0) {
    for (const item of stored.activeUndoToasts) {
      if (item && typeof item === 'object' && typeof (item as ActiveUndoToast).message === 'string') {
        rawList.push(item as ActiveUndoToast);
      }
    }
  } else if (
    stored.activeUndoToast &&
    typeof stored.activeUndoToast === 'object' &&
    typeof (stored.activeUndoToast as ActiveUndoToast).message === 'string'
  ) {
    rawList.push(stored.activeUndoToast as ActiveUndoToast);
  }

  return rawList.filter((t) => typeof t.expiresAt !== 'number' || t.expiresAt > nowMs);
}

/**
 * Escapes HTML special characters safely for template rendering.
 */
export function escapeHtml(text: string): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Formats a past timestamp as a concise relative string.
 */
export function relativeTime(ts?: number, nowMs: number = Date.now()): string {
  if (!ts) return 'Never run';
  const diffSec = Math.max(0, Math.round((nowMs - ts) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return `${Math.round(diffHr / 24)}d ago`;
}

/**
 * Returns local tomorrow at 09:00:00 as epoch ms.
 */
export function computeTomorrowMorningMs(now = Date.now()): number {
  const d = new Date(now);
  d.setDate(d.getDate() + 1);
  d.setHours(9, 0, 0, 0);
  return d.getTime();
}

/**
 * Formats an optional snooze `resumeAt` timestamp as `"Resumes ..."`.
 */
export function formatResumeLabel(resumeAt?: number, nowMs: number = Date.now()): string | null {
  if (!resumeAt || resumeAt <= nowMs) return null;
  const label = formatNextRunLabel(resumeAt, nowMs);
  return label ? label.replace(/^Next\s+/i, 'Resumes ') : null;
}

export const ONBOARDING_STATE_KEY = '__chores_onboarding_state';

export interface OnboardingState {
  aiDiscoverCompletedAt?: number;
  aiDiscoverDismissed?: boolean;
  welcomeDismissed?: boolean;
}

export type OnboardingPromptKind = 'ai-discover' | 'setup-key' | 'none';

/**
 * Determines which first-run prompt (if any) to show based on API key status
 * and persisted onboarding state.
 */
export function resolveOnboardingPromptKind(
  hasApiKey: boolean,
  state?: OnboardingState | null,
): OnboardingPromptKind {
  if (hasApiKey) {
    return !state?.aiDiscoverCompletedAt && !state?.aiDiscoverDismissed
      ? 'ai-discover'
      : 'none';
  }
  return !state?.welcomeDismissed ? 'setup-key' : 'none';
}

/**
 * Returns a concise provider badge label suitable for narrow popup/side-panel headers.
 */
export function formatProviderBadgeLabel(provider: string | undefined, hasKey: boolean): string {
  const norm = (provider ?? '').trim().toLowerCase();
  if (norm === 'chrome-ai') return 'Chrome AI';
  if (!hasKey) return 'API Key';
  if (norm === 'google') return 'Gemini';
  if (norm === 'anthropic') return 'Claude';
  if (norm === 'openai') return 'OpenAI';
  return norm || 'Ready';
}
