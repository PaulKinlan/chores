import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  PROVIDER_DEFAULTS,
  PROVIDER_MODELS,
  activeKey,
  isLocalProvider,
  isProviderReady,
  type Config,
} from '../src/config';
import {
  chromeAiProvider,
  formatTranscriptForChromeAi,
  parseChromeAiToolCalls,
} from '../src/chrome-ai-provider';
import { createExtensionModels, resolveExtensionModel, runPiAgentLoop } from '../src/pi-runtime';
import { formatProviderBadgeLabel } from '../src/ui-format';
import { computeSnoozeResumeAt, escapeHtml, formatResumeLabel } from '../src/ui-chore-actions';

test('default model catalog puts reliable GA models first and supports zero-key chrome-ai', () => {
  assert.equal(PROVIDER_DEFAULTS.google.model, 'gemini-2.5-flash');
  assert.equal(PROVIDER_MODELS.google[0], 'gemini-2.5-flash');
  assert.equal(PROVIDER_DEFAULTS.anthropic.model, 'claude-sonnet-4-6');
  assert.equal(PROVIDER_DEFAULTS['chrome-ai'].model, 'gemini-nano');

  assert.equal(isLocalProvider('chrome-ai'), true);
  assert.equal(isLocalProvider('google'), false);

  const localCfg: Config = {
    provider: 'chrome-ai',
    model: 'gemini-nano',
    alarmMinutes: 30,
    keys: { google: '', anthropic: '', openai: '', 'chrome-ai': '' },
    onboarded: true,
    disabledProviderTools: [],
    ui: {} as Config['ui'],
  };
  assert.equal(isProviderReady(localCfg), true);
  assert.ok(activeKey(localCfg).length > 0, 'chrome-ai returns non-empty sentinel key');
  assert.equal(formatProviderBadgeLabel('chrome-ai', false), 'Chrome AI');
});

test('formatTranscriptForChromeAi and parseChromeAiToolCalls handle prose and tool calls cleanly', () => {
  const formatted = formatTranscriptForChromeAi({
    messages: [
      {
        role: 'system',
        content: 'Organize browser tabs.',
        toolsAdded: [
          { name: 'tab_list', description: 'List open tabs', parameters: {} as any },
        ],
        timestamp: 0,
      },
      { role: 'user', content: 'Sort my tabs', timestamp: 1 },
      {
        role: 'toolResult',
        toolCallId: 'c1',
        toolName: 'tab_list',
        content: [{ type: 'text', text: '[{"id":1}]' }],
        isError: false,
        timestamp: 2,
      },
    ],
  });

  assert.ok(formatted.systemPrompt.includes('Organize browser tabs.'));
  assert.ok(formatted.systemPrompt.includes('tab_list'));
  assert.ok(formatted.prompt.includes('Sort my tabs'));
  assert.ok(formatted.prompt.includes('Tool Result (tab_list)'));

  const allowed = new Set(['tab_list', 'tab_group']);
  const fenced = parseChromeAiToolCalls(
    '```json\n{"tool_calls":[{"name":"tab_group","arguments":{"title":"Dev","tabIds":[1,2]}},{"name":"evil_tool","arguments":{}}]}\n```',
    allowed,
  );
  assert.equal(fenced.length, 1, 'unknown tools must be filtered out');
  assert.equal(fenced[0].name, 'tab_group');
  assert.deepEqual(fenced[0].arguments, { title: 'Dev', tabIds: [1, 2] });

  assert.deepEqual(parseChromeAiToolCalls('All tabs look organized already.', allowed), []);
});

test('chromeAiProvider executes multi-turn tool call loop at $0.00 cost via runPiAgentLoop', async () => {
  let turn = 0;
  const models = createExtensionModels({
    chromeAiInvoke: async () => {
      turn += 1;
      if (turn === 1) {
        return {
          ok: true,
          result: JSON.stringify({
            tool_calls: [{ name: 'echo_tool', arguments: { msg: 'hello' } }],
          }),
        };
      }
      return { ok: true, result: 'Done locally with Gemini Nano.' };
    },
  });

  const model = resolveExtensionModel(models, 'chrome-ai', 'gemini-nano');
  assert.equal(model.provider, 'chrome-ai');
  assert.equal(model.cost.input, 0);

  let toolCalled = false;
  const res = await runPiAgentLoop({
    models,
    model,
    apiKey: 'chrome-ai-local',
    systemPrompt: 'Test local Chrome AI',
    userMessage: 'Run echo_tool',
    tools: [
      {
        name: 'echo_tool',
        label: 'echo_tool',
        description: 'Echoes a message',
        parameters: { type: 'object', properties: { msg: { type: 'string' } } } as any,
        execute: async () => {
          toolCalled = true;
          return { content: [{ type: 'text', text: 'echoed:hello' }], details: { ok: true } };
        },
      },
    ],
  });

  assert.equal(toolCalled, true);
  assert.equal(res.text, 'Done locally with Gemini Nano.');
  assert.equal(res.usage.totalCost, 0);
  assert.equal(turn, 2);
});

test('chromeAiProvider direct completeSimple returns plain text cleanly', async () => {
  const provider = chromeAiProvider({
    invokePrompt: async () => ({ ok: true, result: 'OK' }),
  });
  const model = provider.getModels()[0];
  const stream = provider.streamSimple(model, {
    messages: [{ role: 'user', content: 'Reply with OK.', timestamp: 1 }],
  });
  const finalMsg = await stream.result();
  assert.equal(finalMsg.stopReason, 'stop');
  assert.equal((finalMsg.content[0] as { text: string }).text, 'OK');
});

test('ui-chore-actions helpers compute snooze times, labels, and escape HTML safely', () => {
  const base = new Date(2026, 6, 10, 14, 0, 0, 0).getTime();
  assert.equal(computeSnoozeResumeAt('1h', base), base + 3_600_000);
  assert.equal(computeSnoozeResumeAt('4h', base), base + 4 * 3_600_000);
  assert.equal(
    computeSnoozeResumeAt('tomorrow', base),
    new Date(2026, 6, 11, 9, 0, 0, 0).getTime(),
  );
  assert.equal(formatResumeLabel(base + 30 * 60_000, base), 'Resumes in 30m');
  assert.equal(escapeHtml('<script>"x"</script>'), '&lt;script&gt;&quot;x&quot;&lt;/script&gt;');
});

test('new and updated source files contain zero emojis', () => {
  const emojiRe = /\p{Extended_Pictographic}/u;
  for (const rel of [
    'src/chrome-ai-provider.ts',
    'src/ui-chore-actions.ts',
    'src/config.ts',
    'src/options.ts',
    'src/popup.ts',
    'src/manager.ts',
  ]) {
    const content = readFileSync(join(process.cwd(), rel), 'utf8');
    const match = content.match(emojiRe);
    assert.equal(match, null, `Unexpected emoji ${match?.[0]} found in ${rel}`);
  }
});
