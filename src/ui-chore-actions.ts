/**
 * Lightweight shared UI helpers used by both `popup.ts` and `manager.ts`.
 *
 * Strictly avoids importing heavy modules (`chore-gallery`, `pi-schema`, `chore-ai`)
 * so `popup.js` stays compact.
 */

import { parseChoreAlarmName } from './chore-scheduler';
import {
  computeTomorrowMorningMs,
  escapeHtml,
  formatResumeLabel,
  relativeTime,
} from './ui-format';

export { escapeHtml, relativeTime, computeTomorrowMorningMs, formatResumeLabel };

export type SnoozePresetMode = '1h' | '4h' | 'tomorrow';

/**
 * Computes the wall-clock auto-resume timestamp (ms) for a snooze preset chip.
 */
export function computeSnoozeResumeAt(
  mode: SnoozePresetMode | string | undefined,
  nowMs: number = Date.now(),
): number {
  if (mode === '1h') return nowMs + 60 * 60_000;
  if (mode === '4h') return nowMs + 4 * 60 * 60_000;
  return computeTomorrowMorningMs(nowMs);
}

/**
 * Copies text to the clipboard with a legacy textarea fallback for extension pages.
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

export interface LiveRunBannerPayload {
  active?: boolean;
  statusText?: string;
  step?: number;
  contextSummary?: { actionLabel?: string };
}

/**
 * Updates a live running status banner element in Popup or Workspace.
 */
export function applyLiveRunStatusToBanner(
  bannerEl: HTMLElement,
  textEl: HTMLElement,
  status?: LiveRunBannerPayload,
  choreName?: string,
  queueLength = 0,
): void {
  if (status?.active) {
    const name = choreName || status.contextSummary?.actionLabel || '';
    const detail = status.statusText || 'Running chore...';
    const prefix = name && !detail.includes(name) ? `${name}: ` : '';
    const queueSuffix = queueLength > 0 ? ` (+${queueLength} queued)` : '';
    textEl.textContent = `${prefix}${detail}${queueSuffix}`;
    bannerEl.classList.remove('hidden');
  } else {
    bannerEl.classList.add('hidden');
  }
}

/**
 * Reads upcoming `chore:*` alarm timestamps from `chrome.alarms.getAll()`.
 */
export async function collectChoreAlarmTimes(): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  try {
    if (typeof chrome !== 'undefined' && chrome.alarms?.getAll) {
      const alarms = await chrome.alarms.getAll();
      for (const alarm of alarms) {
        const choreId = parseChoreAlarmName(alarm.name);
        if (choreId && typeof alarm.scheduledTime === 'number') {
          map.set(choreId, alarm.scheduledTime);
        }
      }
    }
  } catch {
    // ignore
  }
  return map;
}
