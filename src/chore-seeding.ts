/**
 * Starter Chore Seeding & Non-Destructive Gallery Routine Upgrades
 *
 * Kept separate from `src/chores.ts` so lightweight UI pages (`popup.ts`)
 * do not pull the full `src/chore-gallery.ts` script catalog into their bundle.
 */

import { withKeyLock } from './storage/mutex';
import { CHORE_GALLERY } from './chore-gallery';
import {
  CHORES_LOCK,
  CHORES_SEEDED_KEY,
  CHORES_STORAGE_KEY,
  createChoreFromTemplate,
  listChores,
  normalizeChore,
  type Chore,
} from './chores';

/**
 * Non-destructively attaches newly added gallery 0-token routines onto existing
 * installed gallery chores that do not yet have a routine configured.
 */
export async function upgradeGalleryChoresWithoutRoutines(): Promise<number> {
  return await withKeyLock(CHORES_LOCK, async () => {
    const existing = await listChores();
    let upgraded = 0;
    const next = existing.map((chore) => {
      if (!chore.templateId || chore.routine?.code?.trim()) {
        return chore;
      }
      const tpl = CHORE_GALLERY.find((t) => t.templateId === chore.templateId);
      if (!tpl?.routine?.code?.trim()) {
        return chore;
      }
      upgraded++;
      return normalizeChore({
        ...chore,
        routine: { ...tpl.routine, updatedAt: Date.now() },
      });
    });
    if (upgraded > 0) {
      await chrome.storage.local.set({ [CHORES_STORAGE_KEY]: next });
    }
    return upgraded;
  });
}

/**
 * Seeds starter chores (Sorting Hat, Duplicate Tab Sweeper & Daily Digest) on very first install.
 * They start paused (`enabled: false`) so Chrome never asks for permissions or
 * mutates tabs until the user chooses to turn them on.
 */
export async function ensureDefaultChoresSeeded(): Promise<Chore[]> {
  return await withKeyLock(CHORES_LOCK, async () => {
    const stored = await chrome.storage.local.get([CHORES_STORAGE_KEY, CHORES_SEEDED_KEY]);
    const current = Array.isArray(stored[CHORES_STORAGE_KEY])
      ? (stored[CHORES_STORAGE_KEY] as Chore[])
      : [];

    if (stored[CHORES_SEEDED_KEY] || current.length > 0) {
      return current.map((c) => normalizeChore(c));
    }

    const starterTemplates = CHORE_GALLERY.filter((t) =>
      ['sorting-hat', 'dedupe-tabs', 'daily-summary'].includes(t.templateId),
    );
    const seeded = starterTemplates.map((tpl) => {
      const chore = createChoreFromTemplate(tpl, false);
      chore.id = tpl.templateId;
      return chore;
    });

    await chrome.storage.local.set({
      [CHORES_STORAGE_KEY]: seeded,
      [CHORES_SEEDED_KEY]: true,
    });
    return seeded;
  });
}
