/**
 * Shared UI helpers used by Options and Artifacts Browser pages.
 *
 * Legacy prompt-in-a-box single-agent helpers (`renderAgentSettingsCard`,
 * `bindUndoToastBanner`, `renderPermissionRequestBanner`) were pruned to keep
 * UI bundles lean.
 */

/**
 * Escapes HTML special characters consistently (`&`, `<`, `>`, `"`, `'`).
 */
export function escapeHtml(s: string): string {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c] as string));
}

export interface DiagnosticLogBundleOptions {
  view?: string;
  liveStatus?: unknown;
  logs?: unknown[];
  actionHistory?: unknown[];
  auditIndex?: unknown[];
  filenameTag?: string;
}

export interface DiagnosticLogBundle {
  exportedAt: string;
  manifest: chrome.runtime.Manifest | null;
  view?: string;
  liveStatus: unknown;
  logs: unknown[];
  actionHistory: unknown[];
  auditIndex: unknown[];
}

/**
 * Builds a diagnostic log export bundle for Options.
 */
export async function buildDiagnosticLogBundle(
  opts: DiagnosticLogBundleOptions = {},
): Promise<DiagnosticLogBundle> {
  let liveStatus = opts.liveStatus;
  let logs = opts.logs;
  let actionHistory = opts.actionHistory;
  let auditIndex = opts.auditIndex;

  if (liveStatus === undefined || logs === undefined) {
    try {
      const liveRes = (await chrome.runtime.sendMessage({ type: 'get-live-logs' })) || {};
      if (liveStatus === undefined) liveStatus = liveRes.status;
      if (logs === undefined) logs = liveRes.logs || [];
    } catch {
      if (logs === undefined) logs = [];
    }
  }

  if (auditIndex === undefined) {
    try {
      const rawAudit = await chrome.runtime.sendMessage({ type: 'get-audit-index' });
      auditIndex = Array.isArray(rawAudit) ? rawAudit : [];
    } catch {
      auditIndex = [];
    }
  }

  if (actionHistory === undefined) {
    try {
      const historyRes = (await chrome.runtime.sendMessage({ type: 'get-action-history', limit: 50 })) || {};
      actionHistory = historyRes.history || [];
    } catch {
      actionHistory = [];
    }
  }

  const manifest =
    typeof chrome !== 'undefined' && chrome.runtime?.getManifest
      ? chrome.runtime.getManifest()
      : null;

  return {
    exportedAt: new Date().toISOString(),
    manifest,
    ...(opts.view ? { view: opts.view } : {}),
    liveStatus,
    logs: logs || [],
    actionHistory: actionHistory || [],
    auditIndex: auditIndex || [],
  };
}

/**
 * Triggers a JSON file download for a diagnostic log bundle.
 */
export function downloadDiagnosticLogBundle(
  bundle: DiagnosticLogBundle,
  filenameTag = 'logs',
): void {
  const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const extName = (bundle.manifest?.name || 'agent').toLowerCase().replace(/[^a-z0-9]+/g, '-');
  a.href = url;
  a.download = `${extName}-${filenameTag}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
