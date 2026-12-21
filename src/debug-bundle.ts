/**
 * Chores Debug Bundle & Safe Log Redaction
 *
 * Collects a complete, shareable diagnostic snapshot for troubleshooting chore
 * behavior — full untruncated OPFS run traces (prompts/responses/tool calls),
 * live stream logs, reversible action history, chore state memory
 * (`state:chore_*`), active alarms, and granted permissions — while strictly
 * redacting API keys and secret tokens.
 */

import type { Config } from './config';
import type { GuardrailSettings } from './chore-guardrails';
import type { Chore } from './chores';
import type { AuditEntry, AuditIndexEntry } from './audit';
import type { ActionHistoryEntry } from './action-history';
import type { AgentLogEvent, RunLiveStatus } from './logger';

const SECRET_KEY_RE =
  /^(?:api[-_]?key|keys|authorization|auth[-_]?token|access[-_]?token|refresh[-_]?token|secret|password|passwd|cookie|set-cookie)$/i;

const SECRET_VALUE_PATTERNS: RegExp[] = [
  /AIza[0-9A-Za-z_-]{20,}/g,
  /sk-ant-[0-9A-Za-z_-]{16,}/g,
  /sk-(?:proj-|live-|test-)?[0-9A-Za-z_-]{20,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/gi,
];

/**
 * Scrubs any known API key / bearer token patterns from a string.
 */
export function redactSecretString(text: string): string {
  let out = text;
  for (const re of SECRET_VALUE_PATTERNS) {
    out = out.replace(re, '[REDACTED_KEY]');
  }
  return out;
}

/**
 * Recursively redacts secret-bearing keys and token-shaped string values from
 * arbitrary JSON-serializable debug data.
 */
export function redactSensitiveData<T>(value: T, depth = 0): T {
  if (depth > 10 || value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'string') {
    return redactSecretString(value) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveData(item, depth + 1)) as unknown as T;
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_RE.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactSensitiveData(v, depth + 1);
      }
    }
    return out as T;
  }
  return value;
}

export interface RedactedDebugConfig {
  provider: Config['provider'];
  model: string;
  onboarded: boolean;
  disabledProviderTools: string[];
  chromeAiSelected: boolean;
  configuredKeys: {
    anthropic: boolean;
    google: boolean;
    openai: boolean;
  };
}

export function redactConfigForDebug(cfg: Config): RedactedDebugConfig {
  return {
    provider: cfg.provider,
    model: cfg.model,
    onboarded: Boolean(cfg.onboarded),
    disabledProviderTools: Array.isArray(cfg.disabledProviderTools)
      ? [...cfg.disabledProviderTools]
      : [],
    chromeAiSelected: cfg.provider === 'chrome-ai',
    configuredKeys: {
      anthropic: Boolean(cfg.keys?.anthropic?.trim()),
      google: Boolean(cfg.keys?.google?.trim()),
      openai: Boolean(cfg.keys?.openai?.trim()),
    },
  };
}

export interface DebugChoreSummary {
  id: string;
  name: string;
  templateId?: string;
  templateVersion?: number;
  enabled: boolean;
  schedule: Chore['schedule'];
  eventTriggers: string[];
  permissions: string[];
  hostPermissions: string[];
  routineEnabled: boolean;
  routineSource?: string;
  routineFallbackToAgent?: boolean;
  runCount: number;
  lastRunAt?: number;
  lastStatus?: Chore['lastStatus'];
  lastSummary?: string;
  consecutiveErrors?: number;
  autoPausedReason?: string;
}

export interface ChoresDebugBundle {
  format: 'chores-debug-bundle-v1';
  exportedAt: string;
  extension: {
    name: string;
    version: string;
    manifestVersion: number;
  };
  config: RedactedDebugConfig;
  guardrails: GuardrailSettings;
  permissions: {
    permissions: string[];
    origins: string[];
  };
  alarms: Array<{
    name: string;
    choreId?: string | null;
    scheduledTime?: number;
    periodInMinutes?: number;
  }>;
  chores: DebugChoreSummary[];
  choreMemory: Record<string, unknown>;
  runs: Array<AuditEntry | AuditIndexEntry>;
  liveStatus?: RunLiveStatus;
  liveLogs: AgentLogEvent[];
  actionHistory: ActionHistoryEntry[];
}

export interface AssembleDebugBundleInput {
  manifest?: { name?: string; version?: string; manifest_version?: number } | null;
  config: Config;
  guardrails: GuardrailSettings;
  permissions?: { permissions?: string[]; origins?: string[] } | null;
  alarms?: Array<{
    name: string;
    choreId?: string | null;
    scheduledTime?: number;
    periodInMinutes?: number;
  }>;
  chores: Chore[];
  choreMemory: Record<string, unknown>;
  runs: Array<AuditEntry | AuditIndexEntry>;
  liveStatus?: RunLiveStatus;
  liveLogs: AgentLogEvent[];
  actionHistory: ActionHistoryEntry[];
  exportedAt?: string;
}

export function assembleDebugBundle(input: AssembleDebugBundleInput): ChoresDebugBundle {
  const choreSummaries: DebugChoreSummary[] = input.chores.map((c) => ({
    id: c.id,
    name: c.name,
    ...(c.templateId ? { templateId: c.templateId } : {}),
    ...(c.templateVersion !== undefined ? { templateVersion: c.templateVersion } : {}),
    enabled: c.enabled,
    schedule: c.schedule,
    eventTriggers: c.eventTriggers,
    permissions: c.permissions,
    hostPermissions: c.hostPermissions,
    routineEnabled: Boolean(c.routine?.enabled && c.routine.code?.trim()),
    ...(c.routine?.source ? { routineSource: c.routine.source } : {}),
    ...(c.routine ? { routineFallbackToAgent: c.routine.fallbackToAgent !== false } : {}),
    runCount: c.runCount,
    ...(c.lastRunAt !== undefined ? { lastRunAt: c.lastRunAt } : {}),
    ...(c.lastStatus ? { lastStatus: c.lastStatus } : {}),
    ...(c.lastSummary ? { lastSummary: redactSecretString(c.lastSummary) } : {}),
    ...(c.consecutiveErrors !== undefined ? { consecutiveErrors: c.consecutiveErrors } : {}),
    ...(c.autoPausedReason ? { autoPausedReason: redactSecretString(c.autoPausedReason) } : {}),
  }));

  return {
    format: 'chores-debug-bundle-v1',
    exportedAt: input.exportedAt ?? new Date().toISOString(),
    extension: {
      name: input.manifest?.name || 'Chores',
      version: input.manifest?.version || '0.0.0',
      manifestVersion: input.manifest?.manifest_version ?? 3,
    },
    config: redactConfigForDebug(input.config),
    guardrails: { ...input.guardrails },
    permissions: {
      permissions: [...(input.permissions?.permissions ?? [])],
      origins: [...(input.permissions?.origins ?? [])],
    },
    alarms: (input.alarms ?? []).map((a) => ({ ...a })),
    chores: choreSummaries,
    choreMemory: redactSensitiveData(input.choreMemory),
    runs: redactSensitiveData(input.runs),
    ...(input.liveStatus ? { liveStatus: redactSensitiveData(input.liveStatus) } : {}),
    liveLogs: redactSensitiveData(input.liveLogs),
    actionHistory: redactSensitiveData(input.actionHistory),
  };
}

function isFullAuditEntry(entry: AuditEntry | AuditIndexEntry): entry is AuditEntry {
  return Array.isArray((entry as AuditEntry).toolCalls);
}

/**
 * Formats a ChoresDebugBundle into a concise, readable Markdown report suitable
 * for pasting directly into chat or a bug report.
 */
export function formatDebugBundleMarkdown(
  bundle: ChoresDebugBundle,
  options?: { maxRuns?: number; maxLiveLogs?: number },
): string {
  const maxRuns = options?.maxRuns ?? 10;
  const maxLiveLogs = options?.maxLiveLogs ?? 30;
  const lines: string[] = [];

  lines.push(`# ${bundle.extension.name} Debug Report`);
  lines.push(
    `- Exported: ${bundle.exportedAt} | Version: v${bundle.extension.version} | Provider: ${bundle.config.provider} / ${bundle.config.model}`,
  );
  lines.push(
    `- Permissions: ${bundle.permissions.permissions.join(', ') || 'none'}${bundle.permissions.origins.length ? ` | Origins: ${bundle.permissions.origins.join(', ')}` : ''}`,
  );
  lines.push(
    `- Guardrails: budget=$${bundle.guardrails.dailyBudgetUsd}/day, maxAutoCloseTabs=${bundle.guardrails.maxAutoCloseTabs}, maxConsecutiveErrors=${bundle.guardrails.maxConsecutiveErrors}`,
  );
  lines.push('');

  lines.push(`## Chores (${bundle.chores.length})`);
  for (const c of bundle.chores) {
    const mode = c.routineEnabled
      ? c.routineFallbackToAgent
        ? 'hybrid 0-token+AI'
        : '0-token'
      : 'AI-only';
    lines.push(
      `- **${c.name}** (\`${c.id}\`${c.templateId ? `, tpl=${c.templateId}@v${c.templateVersion ?? 1}` : ''}) — ${c.enabled ? 'enabled' : 'paused'}, ${mode}, runs=${c.runCount}${c.lastStatus ? `, last=${c.lastStatus}` : ''}${c.autoPausedReason ? ` [AUTO-PAUSED: ${c.autoPausedReason}]` : ''}`,
    );
  }
  lines.push('');

  const memKeys = Object.keys(bundle.choreMemory);
  if (memKeys.length > 0) {
    lines.push(`## Chore Memory (${memKeys.length} key${memKeys.length === 1 ? '' : 's'})`);
    for (const k of memKeys) {
      const raw = JSON.stringify(bundle.choreMemory[k]);
      const clipped = raw && raw.length > 1500 ? `${raw.slice(0, 1500)}... [truncated]` : raw;
      lines.push(`### \`${k}\``);
      lines.push('```json');
      lines.push(clipped || 'null');
      lines.push('```');
    }
    lines.push('');
  }

  const runs = bundle.runs.slice(0, maxRuns);
  lines.push(`## Recent Runs (${runs.length} of ${bundle.runs.length})`);
  for (const run of runs) {
    const ts = new Date(run.startedAt).toISOString();
    const totalTok = isFullAuditEntry(run)
      ? (run.tokens?.input ?? 0) + (run.tokens?.output ?? 0)
      : run.totalTokens ?? 0;
    const cost = isFullAuditEntry(run) ? run.tokens?.estimatedCost ?? 0 : run.estimatedCost ?? 0;
    lines.push(
      `### ${run.choreName || 'Chore Run'} — ${run.status} (${run.executionMode || run.provider}, ${run.trigger || 'manual'}, ${totalTok} tokens, $${cost.toFixed(4)})`,
    );
    lines.push(`- Run ID: \`${run.runId}\` | Started: ${ts}${isFullAuditEntry(run) && run.steps ? ` | Steps: ${run.steps}` : ''}`);
    if (isFullAuditEntry(run) && run.error) {
      lines.push(`- Error: \`${run.error.slice(0, 800)}\``);
    }
    const text = isFullAuditEntry(run) && run.finalText ? run.finalText : run.summary;
    if (text) {
      lines.push(`- Response:\n${text.slice(0, 2000)}`);
    }
    if (isFullAuditEntry(run) && run.toolCalls.length > 0) {
      lines.push(`- Tool Calls (${run.toolCalls.length}):`);
      for (const tc of run.toolCalls) {
        const argStr = JSON.stringify(tc.args ?? {});
        const resStr = JSON.stringify(tc.result ?? tc.error ?? null);
        lines.push(
          `  - \`${tc.name}\` (${tc.durationMs ?? 0}ms) args=${(argStr || '{}').slice(0, 400)} => ${(resStr || 'null').slice(0, 500)}`,
        );
      }
    }
    lines.push('');
  }

  if (bundle.liveLogs.length > 0) {
    const tail = bundle.liveLogs.slice(-maxLiveLogs);
    lines.push(`## Live Execution Logs (last ${tail.length})`);
    for (const ev of tail) {
      const t = new Date(ev.timestamp).toISOString().slice(11, 23);
      const step = ev.step !== undefined ? ` [step ${ev.step + 1}]` : '';
      lines.push(`- \`${t}\` [${ev.channel}]${step} ${ev.title}`);
    }
  }

  return lines.join('\n');
}
