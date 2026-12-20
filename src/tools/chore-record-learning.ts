/**
 * chore_record_learning tool
 *
 * Allows an executing AI chore that observes a recurring user preference or
 * friction pattern to propose a PendingLearningSuggestion on itself for 1-click
 * user approval (never mutating its own prompt or code silently).
 */

import { obj, opt, str } from '@earendil-works/pi-schema';
import { defineTool } from './define';

export interface RecordLearningInput {
  choreId: string;
  text: string;
  reason: string;
  evidence?: string;
}

export type RecordLearningHandler = (
  input: RecordLearningInput,
) => Promise<{ ok: boolean; error?: string; suggestionId?: string }>;

let activeChoreId: string | null = null;
let learningHandler: RecordLearningHandler | null = null;

export function setActiveChoreIdForLearningTool(choreId: string | null): void {
  activeChoreId = choreId;
}

export function setRecordLearningHandler(handler: RecordLearningHandler | null): void {
  learningHandler = handler;
}

export const choreRecordLearning = defineTool({
  description:
    'Propose a concise standing rule or user preference learned from observed browser patterns for the user to approve with 1 click. Does NOT silently modify the chore.',
  parameters: obj({
    text: str({
      minLength: 4,
      description: 'Short, actionable rule to propose (e.g. "Never group jetski.app tabs").',
    }),
    reason: str({
      minLength: 4,
      description: 'Brief explanation of why this rule helps based on observed patterns.',
    }),
    evidence: opt(
      str({
        description: 'Optional concise evidence (e.g. "User ungrouped jetski.app twice").',
      }),
    ),
  }),
  execute: async ({ text, reason, evidence }) => {
    if (!activeChoreId || !learningHandler) {
      return {
        ok: false,
        error: 'chore_record_learning is only available during an active chore run.',
      };
    }
    return await learningHandler({
      choreId: activeChoreId,
      text: text.trim(),
      reason: reason.trim(),
      evidence: evidence?.trim() || undefined,
    });
  },
});
