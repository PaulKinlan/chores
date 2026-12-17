/**
 * Tool: `chore_save_routine`
 *
 * Lets a running AI chore promote a repeatable, deterministic `code_mode` JS
 * script directly onto the active chore so future runs execute locally in ~30ms
 * with 0 LLM tokens (and optionally re-register/re-run on Chrome boot).
 */

import { bool, obj, opt, str } from '@earendil-works/pi-schema';
import { defineTool } from './define';
import { updateChoreRoutine } from '../chores';

export type RoutineSandboxValidator = (params: {
  choreId: string;
  code: string;
}) => Promise<{ ok: boolean; error?: string }>;

let activeChoreIdForRoutineTool: string | null = null;
let routineSandboxValidator: RoutineSandboxValidator | null = null;

export function setActiveChoreIdForRoutineTool(choreId: string | null): void {
  activeChoreIdForRoutineTool = choreId;
}

export function setRoutineSandboxValidator(fn: RoutineSandboxValidator | null): void {
  routineSandboxValidator = fn;
}

export const choreSaveRoutine = defineTool({
  description:
    'Save a repeatable zero-token sandboxed JavaScript routine directly onto the current chore so future scheduled, manual, or event-triggered runs execute locally in ~30ms with 0 LLM tokens. The script runs as the body of `async (tools, input) => { ... }` and should return `{ handled: true, summary: "..." }` when done, or `{ handled: false, reason: "..." }` to fall back to the LLM.',
  parameters: obj({
    code: str({
      description:
        'Async JS body using `await tools.<name>(args)` and `input`. Must return `{ handled: true, summary }` or `{ handled: false, reason }`.',
    }),
    description: opt(
      str({
        description: 'Short 1-line summary of what this repeatable local script does.',
      }),
    ),
    fallbackToAgent: opt(
      bool({
        description:
          'When true (default), if the script returns `{ handled: false }` or throws, the runtime falls back to the LLM agent.',
      }),
    ),
    runOnBoot: opt(
      bool({
        description:
          'When true, automatically re-run/re-register this repeatable script when Chrome boots.',
      }),
    ),
  }),
  async execute(args) {
    if (!activeChoreIdForRoutineTool) {
      return {
        ok: false,
        error: 'No active chore context is set; cannot attach routine.',
      };
    }
    const code = (args.code || '').trim();
    if (code.length < 10) {
      return {
        ok: false,
        error: 'Routine code is too short. Provide a complete async JS script body.',
      };
    }

    if (routineSandboxValidator) {
      let validation: { ok: boolean; error?: string };
      try {
        validation = await routineSandboxValidator({
          choreId: activeChoreIdForRoutineTool,
          code,
        });
      } catch (err: unknown) {
        validation = {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
      if (!validation.ok) {
        return {
          ok: false,
          error: `Routine validation failed in dry-run sandbox (existing chore routine unchanged): ${validation.error || 'Unknown error'}`,
        };
      }
    }

    const updated = await updateChoreRoutine(activeChoreIdForRoutineTool, {
      enabled: true,
      code,
      description: args.description?.trim() || 'Self-built repeatable local script',
      fallbackToAgent: args.fallbackToAgent !== false,
      runOnBoot: Boolean(args.runOnBoot),
      source: 'agent-self',
      updatedAt: Date.now(),
    });

    if (!updated) {
      return {
        ok: false,
        error: `Could not find chore '${activeChoreIdForRoutineTool}' to save routine.`,
      };
    }

    return {
      ok: true,
      choreId: updated.id,
      choreName: updated.name,
      runOnBoot: Boolean(updated.routine?.runOnBoot),
      fallbackToAgent: updated.routine?.fallbackToAgent !== false,
      message: `Saved repeatable 0-token local script onto "${updated.name}". Future runs will execute locally in code_mode.`,
    };
  },
});
