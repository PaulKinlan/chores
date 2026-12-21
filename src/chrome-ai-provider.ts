/**
 * Local Chrome Built-in AI (`Prompt API` / Gemini Nano) Provider for Pi SDK.
 *
 * Enables running browser chores completely on-device with zero API key and
 * $0.00 token cost when Chrome's `LanguageModel` API is available.
 *
 * Routes calls through the MV3 offscreen document (`builtin-ai-invoke`), or
 * falls back to `globalThis.LanguageModel` when available directly in context.
 */

import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type JsonObject,
  type Model,
  type Provider as PiProvider,
  type TextContent,
  type Tool,
  type ToolCall,
  type TranscriptContext,
} from '@earendil-works/pi-ai';
import { sendToOffscreen } from './offscreen-client';

export const CHROME_AI_API = 'chrome-prompt-api' as Api;
export const CHROME_AI_MODEL_ID = 'gemini-nano';

export type ChromeAiAvailability =
  | 'readily'
  | 'available'
  | 'downloadable'
  | 'downloading'
  | 'after-download'
  | 'unavailable';

export type ChromeAiInvokeFn = (payload: {
  action: 'availability' | 'prompt';
  prompt?: string;
  options?: Record<string, unknown>;
}) => Promise<{ ok: boolean; result?: unknown; error?: string }>;

function normalizeAvailability(raw: unknown): ChromeAiAvailability {
  const val = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (val === 'readily') return 'readily';
  if (val === 'available') return 'available';
  if (val === 'downloadable') return 'downloadable';
  if (val === 'downloading') return 'downloading';
  if (val === 'after-download') return 'after-download';
  return 'unavailable';
}

export function isChromeAiUsable(availability: ChromeAiAvailability): boolean {
  return availability === 'readily' || availability === 'available';
}

async function defaultInvokeBuiltinAi(payload: {
  action: 'availability' | 'prompt';
  prompt?: string;
  options?: Record<string, unknown>;
}): Promise<{ ok: boolean; result?: unknown; error?: string }> {
  // Try offscreen document first (reliable from MV3 service workers)
  try {
    const res = await sendToOffscreen<{ ok: boolean; result?: unknown; error?: string }>({
      target: 'offscreen',
      kind: 'builtin-ai-invoke',
      feature: 'languageModel',
      action: payload.action,
      args:
        payload.action === 'availability'
          ? []
          : [
              {
                action: 'prompt',
                prompt: payload.prompt ?? '',
                ...(payload.options ? { options: payload.options } : {}),
              },
            ],
    });
    if (res && typeof res === 'object') {
      return res;
    }
  } catch {
    // Fall back to direct global LanguageModel if present
  }

  const g = globalThis as Record<string, unknown>;
  const aiNs = g.ai as Record<string, unknown> | undefined;
  const lm = (g.LanguageModel ?? aiNs?.languageModel) as
    | {
        availability?: () => Promise<string>;
        capabilities?: () => Promise<{ available?: string }>;
        create?: (opts?: Record<string, unknown>) => Promise<{
          prompt: (text: string) => Promise<string>;
          destroy?: () => void;
        }>;
      }
    | undefined;

  if (!lm) {
    return {
      ok: false,
      error: 'Chrome Built-in AI (LanguageModel) is not available in this browser.',
    };
  }

  if (payload.action === 'availability') {
    if (typeof lm.availability === 'function') {
      const result = await lm.availability();
      return { ok: true, result };
    }
    if (typeof lm.capabilities === 'function') {
      const caps = await lm.capabilities();
      return { ok: true, result: caps?.available ?? 'unavailable' };
    }
    return { ok: true, result: 'unavailable' };
  }

  if (typeof lm.create !== 'function') {
    return {
      ok: false,
      error: 'Chrome Built-in AI session creator is unavailable.',
    };
  }

  const session = await lm.create(payload.options);
  try {
    const result = await session.prompt(payload.prompt ?? '');
    return { ok: true, result };
  } finally {
    try {
      session.destroy?.();
    } catch {
      // ignore cleanup errors
    }
  }
}

export async function checkChromeAiAvailability(
  invokeBuiltinAi: ChromeAiInvokeFn = defaultInvokeBuiltinAi,
): Promise<ChromeAiAvailability> {
  try {
    const res = await invokeBuiltinAi({ action: 'availability' });
    if (!res?.ok) return 'unavailable';
    return normalizeAvailability(res.result);
  } catch {
    return 'unavailable';
  }
}

function extractContentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (!part || typeof part !== 'object') return '';
      const rec = part as Record<string, unknown>;
      if (rec.type === 'text' && typeof rec.text === 'string') return rec.text;
      if (rec.type === 'toolCall' && typeof rec.name === 'string') {
        return `[Called tool ${rec.name} with ${JSON.stringify(rec.arguments ?? {})}]`;
      }
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

/**
 * Replays Pi `TranscriptContext` messages (including `role: 'system'` messages
 * carrying instructions and `toolsAdded`/`toolsRemoved`) into `{ systemPrompt, prompt, activeTools }`
 * suitable for Chrome's on-device `LanguageModel` Prompt API.
 */
export function formatTranscriptForChromeAi(context: TranscriptContext): {
  systemPrompt: string;
  prompt: string;
  activeTools: Tool[];
} {
  const sysParts: string[] = [];
  const toolMap = new Map<string, Tool>();
  const msgLines: string[] = [];

  for (const msg of context.messages ?? []) {
    if (!msg || typeof msg !== 'object') continue;
    const role = (msg as { role?: string }).role;
    if (role === 'system') {
      const sys = msg as {
        content?: unknown;
        sections?: Record<string, string | null>;
        toolsAdded?: Tool[];
        toolsRemoved?: Array<{ name?: string }>;
      };
      const text = extractContentText(sys.content);
      if (text) sysParts.push(text);
      if (sys.sections && typeof sys.sections === 'object') {
        for (const sectionText of Object.values(sys.sections)) {
          if (typeof sectionText === 'string' && sectionText.trim()) {
            sysParts.push(sectionText.trim());
          }
        }
      }
      if (Array.isArray(sys.toolsAdded)) {
        for (const t of sys.toolsAdded) {
          if (t?.name) toolMap.set(t.name, t);
        }
      }
      if (Array.isArray(sys.toolsRemoved)) {
        for (const ref of sys.toolsRemoved) {
          if (ref?.name) toolMap.delete(ref.name);
        }
      }
    } else if (role === 'user') {
      const text = extractContentText((msg as { content?: unknown }).content);
      if (text) msgLines.push(`User:\n${text}`);
    } else if (role === 'assistant') {
      const text = extractContentText((msg as { content?: unknown }).content);
      if (text) msgLines.push(`Assistant:\n${text}`);
    } else if (role === 'toolResult') {
      const toolName = (msg as { toolName?: string }).toolName || 'tool';
      const text = extractContentText((msg as { content?: unknown }).content);
      if (text) msgLines.push(`Tool Result (${toolName}):\n${text.slice(0, 3500)}`);
    }
  }

  const activeTools = Array.from(toolMap.values());
  if (activeTools.length > 0) {
    const toolLines = activeTools.map((t) => {
      const desc = typeof t.description === 'string' ? t.description.slice(0, 140) : '';
      return `- ${t.name}: ${desc}`;
    });
    sysParts.push(
      [
        'You have access to these tools:',
        ...toolLines,
        'To call tool(s), respond ONLY with valid JSON: {"tool_calls":[{"name":"<tool_name>","arguments":{...}}]}.',
        'When no more tool calls are needed, respond with a concise plain-text summary.',
      ].join('\n'),
    );
  }

  return {
    systemPrompt: sysParts.join('\n\n').trim() || 'You are a helpful browser chore assistant.',
    prompt: msgLines.join('\n\n').trim() || 'Proceed.',
    activeTools,
  };
}

/**
 * Extracts validated tool calls from a JSON tool-call envelope returned by the
 * on-device Gemini Nano model. Returns an empty array for normal prose responses
 * or unknown tool names.
 */
export function parseChromeAiToolCalls(
  rawText: string,
  allowedToolNames: ReadonlySet<string>,
): ToolCall[] {
  if (!rawText || allowedToolNames.size === 0) return [];
  let candidate = rawText.trim();
  const fenced = candidate.match(/^```(?:json)?\s*\r?\n?([\s\S]*?)\r?\n?```$/i);
  if (fenced) {
    candidate = fenced[1].trim();
  }
  if (!candidate.startsWith('{') && !candidate.includes('"tool_calls"')) {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start === -1 || end <= start) return [];
    try {
      parsed = JSON.parse(candidate.slice(start, end + 1));
    } catch {
      return [];
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
  const rawCalls = (parsed as { tool_calls?: unknown }).tool_calls;
  if (!Array.isArray(rawCalls)) return [];

  const calls: ToolCall[] = [];
  for (let i = 0; i < rawCalls.length; i++) {
    const item = rawCalls[i];
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const name = typeof rec.name === 'string' ? rec.name.trim() : '';
    if (!name || !allowedToolNames.has(name)) continue;
    const args: JsonObject =
      rec.arguments && typeof rec.arguments === 'object' && !Array.isArray(rec.arguments)
        ? (rec.arguments as JsonObject)
        : {};
    calls.push({
      type: 'toolCall',
      id: `chrome_ai_${Date.now()}_${i}`,
      name,
      arguments: args,
    });
  }
  return calls;
}

function emptyUsage() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

export function buildChromeAiModel(): Model<Api> {
  return {
    id: CHROME_AI_MODEL_ID,
    name: 'Gemini Nano (Chrome Built-in AI)',
    api: CHROME_AI_API,
    provider: 'chrome-ai',
    baseUrl: 'chrome://on-device',
    reasoning: false,
    input: ['text'],
    contextWindow: 16_000,
    maxTokens: 4_096,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
}

export interface ChromeAiProviderOptions {
  invokePrompt?: ChromeAiInvokeFn;
}

export function chromeAiProvider(options?: ChromeAiProviderOptions): PiProvider<Api> {
  const invoke = options?.invokePrompt ?? defaultInvokeBuiltinAi;
  const models: readonly Model<Api>[] = [buildChromeAiModel()];

  const runStream = (
    model: Model<Api>,
    context: TranscriptContext,
  ): AssistantMessageEventStream => {
    const stream = createAssistantMessageEventStream();

    void (async () => {
      const partial: AssistantMessage = {
        role: 'assistant',
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: emptyUsage(),
        stopReason: 'stop',
        timestamp: Date.now(),
      };

      try {
        stream.push({ type: 'start', partial });

        const { systemPrompt, prompt, activeTools } = formatTranscriptForChromeAi(context);
        const res = await invoke({
          action: 'prompt',
          prompt,
          options: {
            initialPrompts: [{ role: 'system', content: systemPrompt }],
          },
        });

        if (!res?.ok) {
          throw new Error(
            res?.error ||
              'Chrome Built-in AI is unavailable. Use Chrome 138+ with Prompt API enabled or switch to a cloud provider.',
          );
        }

        const rawText = typeof res.result === 'string' ? res.result : String(res.result ?? '');
        const allowedToolNames = new Set(activeTools.map((t) => t.name));
        const toolCalls = parseChromeAiToolCalls(rawText, allowedToolNames);

        if (toolCalls.length > 0) {
          partial.content = toolCalls;
          partial.stopReason = 'toolUse';
          for (let i = 0; i < toolCalls.length; i++) {
            const tc = toolCalls[i];
            stream.push({ type: 'toolcall_start', contentIndex: i, partial });
            stream.push({
              type: 'toolcall_delta',
              contentIndex: i,
              delta: JSON.stringify(tc.arguments),
              partial,
            });
            stream.push({ type: 'toolcall_end', contentIndex: i, toolCall: tc, partial });
          }
          stream.push({ type: 'done', reason: 'toolUse', message: partial });
        } else {
          const textBlock: TextContent = { type: 'text', text: rawText };
          partial.content = [textBlock];
          partial.stopReason = 'stop';
          stream.push({ type: 'text_start', contentIndex: 0, partial });
          stream.push({ type: 'text_delta', contentIndex: 0, delta: rawText, partial });
          stream.push({ type: 'text_end', contentIndex: 0, content: rawText, partial });
          stream.push({ type: 'done', reason: 'stop', message: partial });
        }
      } catch (err) {
        partial.stopReason = 'error';
        partial.errorMessage = err instanceof Error ? err.message : String(err);
        stream.push({ type: 'error', reason: 'error', error: partial });
      } finally {
        stream.end();
      }
    })();

    return stream;
  };

  return {
    id: 'chrome-ai',
    name: 'Chrome Built-in AI (Local)',
    baseUrl: 'chrome://on-device',
    auth: {
      apiKey: {
        name: 'On-device (No API key)',
        resolve: async () => ({
          auth: { apiKey: 'chrome-ai-local' },
          source: 'on-device',
        }),
      },
    },
    getModels: () => models,
    stream: (model, context) => runStream(model, context),
    streamSimple: (model, context) => runStream(model, context),
  };
}
