/**
 * AI Chore Creator & Zero-Token Routine Compiler
 *
 * Uses the user's configured Pi AI provider (Google Gemini, Anthropic Claude,
 * or OpenAI GPT) to:
 *   1. Draft a complete recurring/event-driven Chore from a 1-sentence plain-English
 *      description — including clean instructions, schedule, idle gate, event triggers,
 *      minimal permissions (cross-checked deterministically), and an optional 0-token script.
 *   2. Compile an existing Chore into a deterministic sandboxed `code_mode` script
 *      so future runs execute locally in ~30ms with 0 LLM tokens.
 */

import type {
  AssistantMessage,
  ImageContent,
  Message,
  TextContent,
} from '@earendil-works/pi-ai';
import {
  arr,
  bool,
  compile,
  num,
  obj,
  oneOf,
  opt,
  str,
  type Schema,
  type Static,
} from '@earendil-works/pi-schema';
import { createExtensionModels, resolveExtensionModel } from './pi-runtime';
import { inferPermissionsFromPrompt } from './capabilities';
import { activeKey, type Config } from './config';
import {
  normalizeHostPermissions,
  normalizePermissions,
  normalizeSchedule,
  OPTIONAL_CHORE_PERMISSIONS,
  SUPPORTED_EVENT_TRIGGERS,
  type Chore,
  type ChoreCategory,
  type ChoreDraft,
  type ChoreRoutine,
} from './chores';
import { CHORE_ICON_IDS, normalizeChoreIcon } from './icons';
import {
  MAX_CHORE_IMAGES,
  parseAttachmentImageData,
  type ChoreImageAttachment,
} from './chore-input';

const ALLOWED_PERM_LIST = Array.from(OPTIONAL_CHORE_PERMISSIONS).join(', ');
const ALLOWED_EVENT_LIST = SUPPORTED_EVENT_TRIGGERS.map((e) => e.id).join(', ');
const ALLOWED_ICON_LIST = CHORE_ICON_IDS.join(', ');

const ChoreDraftResponseSchema = obj({
  name: str(),
  icon: oneOf(CHORE_ICON_IDS),
  category: oneOf(['tabs', 'bookmarks', 'digests', 'downloads', 'workflow', 'custom'] as const),
  description: str(),
  prompt: str(),
  permissions: arr(str()),
  hostPermissions: opt(arr(str())),
  schedule: obj({
    kind: oneOf(['manual', 'interval', 'daily', 'weekly'] as const),
    intervalMinutes: opt(num()),
    timeOfDay: opt(str()),
    daysOfWeek: opt(arr(num())),
    waitForIdle: opt(bool()),
    idleSeconds: opt(num()),
    runOnStartup: opt(bool()),
  }),
  eventTriggers: opt(arr(str())),
  canBeLocalScript: opt(bool()),
  routineCode: opt(str()),
  routineDescription: opt(str()),
  routineFallbackToAgent: opt(bool()),
  routineRunOnBoot: opt(bool()),
});

const CompiledRoutineSchema = obj({
  code: str(),
  description: str(),
  fallbackToAgent: opt(bool()),
  runOnBoot: opt(bool()),
  notes: opt(str()),
});

function extractAssistantText(res: AssistantMessage): string {
  if (res.stopReason === 'error' || res.stopReason === 'aborted') {
    throw new Error(res.errorMessage || 'AI request failed');
  }
  return res.content
    .filter((block): block is TextContent => block.type === 'text')
    .map((block) => block.text)
    .join('');
}

export function extractJsonObject(raw: string): unknown {
  let cleaned = raw.trim();
  const fenced = cleaned.match(/^```(?:json)?\s*\r?\n?([\s\S]*?)\r?\n?```$/i);
  if (fenced) {
    cleaned = fenced[1].trim();
  }
  try {
    return JSON.parse(cleaned);
  } catch (firstErr) {
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
    }
    throw firstErr;
  }
}

async function completeStructured<S extends Schema>(opts: {
  config: Config;
  systemPrompt: string;
  userText: string;
  images?: ImageContent[];
  schema: S;
}): Promise<Static<S>> {
  const apiKey = activeKey(opts.config);
  if (!apiKey) {
    throw new Error(
      `No ${opts.config.provider} API key configured. Open Settings to add an API key first.`,
    );
  }

  const models = createExtensionModels();
  const model = resolveExtensionModel(models, opts.config.provider, opts.config.model);

  const schemaPrompt = [
    opts.systemPrompt,
    '',
    'Return ONLY a single valid JSON object (no markdown fences, no commentary) matching this JSON Schema:',
    JSON.stringify(opts.schema),
  ].join('\n');

  const userContent: string | (TextContent | ImageContent)[] =
    opts.images && opts.images.length > 0
      ? [{ type: 'text', text: opts.userText }, ...opts.images]
      : opts.userText;

  const messages: Message[] = [
    {
      role: 'user',
      content: userContent,
      timestamp: Date.now(),
    },
  ];

  const res = await models.completeSimple(
    model,
    { systemPrompt: schemaPrompt, messages },
    {
      apiKey,
      reasoning: 'low',
      onPayload: (payload, m) => {
        if (m.api === 'google-generative-ai' && payload && typeof payload === 'object') {
          const googlePayload = payload as Record<string, unknown>;
          const existingCfg =
            googlePayload.config && typeof googlePayload.config === 'object'
              ? (googlePayload.config as Record<string, unknown>)
              : {};
          googlePayload.config = {
            ...existingCfg,
            responseMimeType: 'application/json',
          };
        }
      },
    },
  );

  const rawText = extractAssistantText(res);
  const parsed = extractJsonObject(rawText);
  const validator = compile(opts.schema);
  if (!validator.check(parsed)) {
    throw new Error('AI response did not match the expected chore structure. Please try again.');
  }
  return parsed as Static<S>;
}

export interface DraftChoreResult {
  draft: ChoreDraft;
  permissionReasons: Record<string, string[]>;
}

/**
 * Turns a plain-English user request and/or attached reference image(s) (screenshots,
 * sketches, workflow diagrams, tab layouts) into a ready-to-save ChoreDraft.
 */
export async function draftChoreFromDescription(
  description: string,
  config: Config,
  attachments?: Array<Pick<ChoreImageAttachment, 'name' | 'mimeType' | 'dataUrl'>>,
): Promise<DraftChoreResult> {
  const trimmed = (description || '').trim();
  const imageParts: ImageContent[] = [];
  const imageNames: string[] = [];

  if (Array.isArray(attachments)) {
    for (const att of attachments.slice(0, MAX_CHORE_IMAGES)) {
      const parsed = parseAttachmentImageData(att);
      if (parsed) {
        imageParts.push({
          type: 'image',
          data: parsed.data,
          mimeType: parsed.mimeType,
        });
        imageNames.push(att.name || `image-${imageParts.length}`);
      }
    }
  }

  if (!trimmed && imageParts.length === 0) {
    throw new Error('Describe the chore, speak into your microphone, or attach an image first.');
  }

  const systemPrompt = `You are the Chores Architect for a Chrome MV3 browser automation extension called "Chores".
Your job is to turn a user's plain-English request (and/or any attached screenshots, sketches, tab layouts, or workflow diagrams) into a safe, concise, well-scoped recurring or event-driven browser chore.

Available optional Chrome permissions (pick ONLY the minimal ones strictly needed):
${ALLOWED_PERM_LIST}
(Base permissions already always available: storage, alarms, idle, notifications.)

Available Chrome event triggers (use only if the chore should react to events immediately):
${ALLOWED_EVENT_LIST}

Available built-in custom SVG icon IDs (pick the single best match — NEVER use emojis):
${ALLOWED_ICON_LIST}

Available built-in agent tools (automatically unlocked by the chosen permissions):
- tabs: tab_list, tab_close, tab_open, tab_focus, tab_navigate, tab_duplicate, tab_move, tab_pin, tab_mute, action_toast
- tabGroups: tab_group, tab_group_list, tab_ungroup
- bookmarks: bookmark_list, bookmark_search, bookmark_add, bookmark_remove
- history: history_search
- downloads: download_list, download_file
- readingList: reading_list_query, reading_list_add
- scripting (+ hostPermissions ["<all_urls>"]): tab_read, capture_page, tab_screenshot
- always: storage_get, storage_set, artifact_create, notification_show, idle_query, code_mode

Safety, Speed & Token-Efficiency Rules you MUST follow:
1. Never close, move, or disturb pinned tabs, audible tabs, or incognito windows unless explicitly asked.
2. For scheduled tab-cleanup/organizing chores, set schedule.waitForIdle = true so the user isn't interrupted while actively working.
3. Prefer batching mutations cleanly and calling action_toast after modifying tabs/bookmarks so the user gets 1-click Undo.
4. For digests/reports/summaries, save output as a Markdown artifact using artifact_create({ kind: 'markdown', title, content, tags }) and send a short notification_show.
5. Keep the prompt concise, clear, and actionable (around 10-25 lines of Markdown), and remind the agent to use code_mode for batching and chore_save_routine for repeatable scripts.
6. If the user attached image(s) (e.g., a screenshot of messy tabs, a desired tab-group structure, a sketch, or a web page workflow), carefully read all visible text, domains, labels, and layout cues in the image(s) and translate them directly into concrete chore rules.
7. **STRONGLY PREFER 0-TOKEN LOCAL SCRIPTS (\`code_mode\`)**:
   - Whenever the chore can execute deterministically (URL/domain/title/age/count/extension rules, structured history/download/bookmark digests, duplicate cleanup, tab muting/pinning/grouping by host, event logging), set \`canBeLocalScript = true\`, \`routineFallbackToAgent = false\`, and write a complete, verified async JS body in \`routineCode\`.
   - Even for partially semantic chores (like smart grouping or categorization), prefer a **hybrid 0-token fast-path** (\`canBeLocalScript = true\`, \`routineFallbackToAgent = true\`) that handles clear/learned cases locally at 0 tokens and returns \`{ handled: false, reason: "..." }\` ONLY when genuinely ambiguous semantic judgment is needed!
   - Set \`routineRunOnBoot = true\` if the script needs to initialize state, index open tabs, or re-register rules when Chrome boots.
   - Exact \`tools.*\` signatures for \`routineCode\` (async body receiving \`tools\` and \`input\`):
     - \`await tools.tab_list({})\` -> returns ARRAY of tabs \`[{ id, windowId, title, url, domain, active, pinned, audible, groupId, lastAccessed, incognito }]\`
     - \`await tools.tab_group_list({})\` -> returns ARRAY of groups \`[{ id, title, color, collapsed, windowId }]\`
     - \`await tools.tab_group({ groups: [{ tabIds, windowId, title, color, groupId, allowCrossWindow }], toastMessage })\`
     - \`await tools.tab_close({ tabIds: [id], expectedHost })\` (NOTE: \`tabIds\` is an ARRAY!)
     - \`await tools.tab_move({ tabIds: [id], windowId, index })\`
     - \`await tools.bookmark_list({ parentId })\` -> returns ARRAY \`[{ id, title, url, isFolder, dateAdded }]\`
     - \`await tools.history_search({ text: '', startTime, maxResults: 100 })\` -> returns ARRAY \`[{ url, title, lastVisitTime, visitCount }]\`
     - \`await tools.download_list({ state: 'complete', limit: 50 })\` -> returns ARRAY
     - \`await tools.reading_list_query({})\` -> returns ARRAY; \`await tools.reading_list_add({ title, url, hasBeenRead: false })\`
     - \`await tools.storage_get({ key })\` / \`await tools.storage_set({ key, value })\`
     - \`await tools.artifact_create({ kind: 'markdown', title, content, tags })\`
     - \`await tools.action_toast({ message, undoLabel: 'Undo' })\` / \`await tools.notification_show({ title, message })\`
     - \`await tools.chrome_call({ api: 'bookmarks.move', args: [id, { parentId }] })\``;

  const userLines: string[] = [];
  if (trimmed) {
    userLines.push(`Create a browser chore for this request:\n\n${trimmed}`);
  } else {
    userLines.push(
      'Create a browser chore based on the attached reference image(s). Infer the exact goal, rules, grouping/cleanup criteria, and best schedule from what is shown.',
    );
  }
  if (imageNames.length > 0) {
    userLines.push(
      `Attached reference image(s) (${imageNames.length}): ${imageNames.join(', ')}`,
    );
  }

  const ai = await completeStructured({
    config,
    systemPrompt,
    userText: userLines.join('\n\n'),
    images: imageParts,
    schema: ChoreDraftResponseSchema,
  });

  // Cross-check AI permissions with deterministic prompt permission inference
  const inferred = inferPermissionsFromPrompt({
    prompt: ai.prompt,
    description: ai.description,
    currentPermissions: ai.permissions,
    currentHostPermissions: ai.hostPermissions ?? [],
  });

  const mergedPerms = normalizePermissions([
    ...ai.permissions,
    ...inferred.permissions,
  ]);
  const mergedHosts = normalizeHostPermissions([
    ...(ai.hostPermissions ?? []),
    ...inferred.hostPermissions,
  ]);

  const validEventIds = new Set(SUPPORTED_EVENT_TRIGGERS.map((e) => e.id));
  const eventTriggers = (ai.eventTriggers ?? []).filter((e) => validEventIds.has(e));

  const schedule = normalizeSchedule(ai.schedule);
  const routine: ChoreRoutine | undefined =
    ai.canBeLocalScript && ai.routineCode && ai.routineCode.trim().length > 10
      ? {
          enabled: true,
          code: ai.routineCode.trim(),
          description: ai.routineDescription?.trim() || 'Zero-token local script',
          fallbackToAgent: ai.routineFallbackToAgent !== false,
          runOnBoot: Boolean(ai.routineRunOnBoot),
          source: 'ai-compiled',
          updatedAt: Date.now(),
        }
      : undefined;

  const draft: ChoreDraft = {
    name: ai.name.trim().slice(0, 64) || 'Custom Chore',
    icon: normalizeChoreIcon(ai.icon),
    category: ai.category as ChoreCategory,
    description: ai.description.trim().slice(0, 240),
    prompt: ai.prompt.trim(),
    enabled: false,
    permissions: mergedPerms,
    hostPermissions: mergedHosts,
    schedule,
    eventTriggers,
    ...(routine ? { routine } : {}),
  };

  return {
    draft,
    permissionReasons: inferred.reasons,
  };
}

/**
 * Compiles an existing chore into a fast, zero-token sandboxed `code_mode` JS routine.
 */
export async function compileChoreToRoutine(
  chore: Chore,
  config: Config,
): Promise<{ routine: ChoreRoutine; notes?: string }> {
  const systemPrompt = `You write concise, rock-solid async JavaScript routines for the Chores Chrome extension sandbox (code_mode).

Runtime environment inside the sandbox:
- The script runs as the body of an \`async (tools, input) => { ... }\` function.
- You do NOT have direct \`chrome.*\` globals; instead call tools via \`await tools.<tool_name>(args)\`.
- Available tools depend on the chore's granted permissions: ${chore.permissions.join(', ') || 'storage, notifications, idle'}.
  Common exact signatures:
  - \`await tools.tab_list({})\` -> ARRAY \`[{ id, windowId, title, url, domain, active, pinned, audible, groupId, lastAccessed, incognito }]\`
  - \`await tools.tab_group_list({})\` -> ARRAY \`[{ id, title, color, collapsed, windowId }]\`
  - \`await tools.tab_group({ groups: [{ tabIds, windowId, title, color, groupId, allowCrossWindow }], toastMessage })\`
  - \`await tools.tab_close({ tabIds: [id], expectedHost })\` (NOTE: \`tabIds\` MUST be an array!)
  - \`await tools.tab_move({ tabIds, windowId, index })\`
  - \`await tools.tab_pin({ tabId, pinned })\`
  - \`await tools.tab_mute({ tabId, muted })\`
  - \`await tools.bookmark_list({ parentId })\` -> ARRAY \`[{ id, title, url, isFolder, dateAdded }]\`
  - \`await tools.bookmark_search({ query })\`
  - \`await tools.history_search({ text: '', startTime, maxResults: 100 })\` -> ARRAY
  - \`await tools.download_list({ state: 'complete', limit: 50 })\` -> ARRAY
  - \`await tools.reading_list_query({})\` -> ARRAY / \`await tools.reading_list_add({ title, url, hasBeenRead: false })\`
  - \`await tools.storage_get({ key })\` / \`await tools.storage_set({ key, value })\`
  - \`await tools.action_toast({ message, undoLabel: 'Undo' })\`
  - \`await tools.notification_show({ title, message })\`
  - \`await tools.artifact_create({ kind: 'markdown', title, content, tags })\`
  - \`await tools.chrome_call({ api: '...', args: [...] })\`
- \`input\` contains \`{ choreId, choreName, trigger, dryRun, settings, event, now }\`.
- Always protect pinned, active, audible, and incognito tabs unless the chore explicitly targets them.
- Set \`runOnBoot: true\` if the script should also re-run/re-register state when Chrome boots.
- Return \`{ handled: true, summary: "<concise 1-line outcome>" }\` when completed, OR \`{ handled: false, reason: "..." }\` if semantic AI reasoning is needed so the runtime can fall back to the LLM agent.`;

  const ai = await completeStructured({
    config,
    systemPrompt,
    userText: [
      `Compile this chore into a deterministic local code_mode script:`,
      `Name: ${chore.name}`,
      `Description: ${chore.description}`,
      `Permissions: ${chore.permissions.join(', ')}`,
      `Instructions:\n${chore.prompt}`,
    ].join('\n\n'),
    schema: CompiledRoutineSchema,
  });

  return {
    routine: {
      enabled: true,
      code: ai.code.trim(),
      description: ai.description.trim() || `Local script for ${chore.name}`,
      fallbackToAgent: ai.fallbackToAgent !== false,
      runOnBoot: Boolean(ai.runOnBoot),
      source: 'ai-compiled',
      updatedAt: Date.now(),
    },
    notes: ai.notes?.trim() || undefined,
  };
}
