/**
 * Curated Chore Gallery
 *
 * Ready-to-use browser chores adapted from prompt-in-a-box examples.
 * Every template ships with a verified zero-token local `code_mode` script
 * (either pure 0-token execution or hybrid 0-token fast-path + LLM fallback
 * for genuinely semantic decisions) so chores run in milliseconds with
 * minimal or zero token spend.
 */

import type { ChoreCategory, ChoreRoutine, ChoreSchedule } from './chores';
import type { ChoreIconId } from './icons';

export interface ChoreTemplate {
  templateId: string;
  templateVersion?: number;
  name: string;
  icon: ChoreIconId;
  category: ChoreCategory;
  description: string;
  featured?: boolean;
  permissions: string[];
  hostPermissions?: string[];
  schedule: ChoreSchedule;
  eventTriggers?: string[];
  routine?: ChoreRoutine;
  settings?: Record<string, unknown>;
  prompt: string;
}

export const CHORE_GALLERY: ChoreTemplate[] = [
  {
    templateId: 'sorting-hat',
    templateVersion: 2,
    name: 'Sorting Hat',
    icon: 'sorting-hat',
    category: 'tabs',
    featured: true,
    description:
      'Hybrid 0-token + AI tab organizer: handles duplicates, learned preferences, and loose tab tidying locally at 0 tokens, and invokes AI only when new ungrouped tabs need semantic grouping.',
    permissions: ['tabs', 'tabGroups', 'idle', 'history'],
    schedule: {
      kind: 'interval',
      intervalMinutes: 15,
      waitForIdle: true,
      idleSeconds: 60,
    },
    settings: {
      looseTabPlacement: 'end',
      multiWindowMode: 'consolidate_related',
      dedupeAcrossWindows: true,
      preferExistingGroups: true,
      sortMode: 'ungrouped_only',
    },
    routine: {
      enabled: true,
      fallbackToAgent: true,
      runOnBoot: false,
      source: 'gallery',
      description:
        'Fast 0-token pre-pass: learns from manual ungroups/renames, closes exact duplicates, places tabs matching learned preferences into existing groups, tidies wedged loose tabs, and only wakes AI when new ungrouped tabs need semantic grouping.',
      code: `const tabsRaw = await tools.tab_list({});
const groupsRaw = await tools.tab_group_list({});
const tabs = Array.isArray(tabsRaw) ? tabsRaw : [];
const groups = Array.isArray(groupsRaw) ? groupsRaw : [];

const memRaw = await tools.storage_get({ key: 'chore_sorting_hat_memory' });
const memory = (memRaw && typeof memRaw === 'object') ? memRaw : {};
const prevSnapshot = JSON.stringify(memory);
const excludedTabIds = new Set(Array.isArray(memory.excludedTabIds) ? memory.excludedTabIds : []);
const excludedDomains = new Set(Array.isArray(memory.excludedDomains) ? memory.excludedDomains : []);
const lastGroupedTabs = (memory.lastGroupedTabs && typeof memory.lastGroupedTabs === 'object') ? { ...memory.lastGroupedTabs } : {};
const domainPrefs = (memory.domainPreferences && typeof memory.domainPreferences === 'object') ? { ...memory.domainPreferences } : {};
const ungroupCounts = (memory.ungroupCounts && typeof memory.ungroupCounts === 'object') ? { ...memory.ungroupCounts } : {};
const evaluatedLooseTabs = (memory.evaluatedLooseTabs && typeof memory.evaluatedLooseTabs === 'object') ? { ...memory.evaluatedLooseTabs } : {};

const liveTabIds = new Set(tabs.map((t) => t.id));
const groupById = new Map(groups.map((g) => [g.id, g]));

// 1. Learn from user edits since last run
for (const tab of tabs) {
  if (tab.incognito) continue;
  const tidKey = String(tab.id);
  const prevGroup = lastGroupedTabs[tidKey];
  if (prevGroup && (tab.groupId === -1 || tab.groupId === undefined)) {
    excludedTabIds.add(tab.id);
    delete lastGroupedTabs[tidKey];
    if (tab.domain) {
      ungroupCounts[tab.domain] = (ungroupCounts[tab.domain] || 0) + 1;
      if (ungroupCounts[tab.domain] >= 2) excludedDomains.add(tab.domain);
    }
  } else if (tab.groupId > 0) {
    delete evaluatedLooseTabs[tidKey];
    if (tab.domain) {
      const g = groupById.get(tab.groupId);
      if (g?.title) {
        domainPrefs[tab.domain] = g.title;
        excludedDomains.delete(tab.domain);
      }
    }
  } else if (evaluatedLooseTabs[tidKey] && evaluatedLooseTabs[tidKey] !== (tab.url || '')) {
    // Tab navigated to a new URL — allow re-evaluation
    delete evaluatedLooseTabs[tidKey];
  }
}

// Prune closed tabs from memory
for (const id of Array.from(excludedTabIds)) {
  if (!liveTabIds.has(id)) excludedTabIds.delete(id);
}
for (const key of Object.keys(lastGroupedTabs)) {
  if (!liveTabIds.has(Number(key))) delete lastGroupedTabs[key];
}
for (const key of Object.keys(evaluatedLooseTabs)) {
  if (!liveTabIds.has(Number(key))) delete evaluatedLooseTabs[key];
}

// 2. Deduplicate exact duplicate http(s) URLs across normal windows
const byUrl = new Map();
for (const t of tabs) {
  if (!t || t.incognito || !t.url || !/^https?:\\/\\//i.test(t.url)) continue;
  const list = byUrl.get(t.url) || [];
  list.push(t);
  byUrl.set(t.url, list);
}
const scoreTab = (t) =>
  (t.active ? 1000 : 0) +
  (t.pinned ? 500 : 0) +
  (t.audible ? 300 : 0) +
  (t.groupId > 0 ? 100 : 0) +
  ((t.lastAccessed || 0) / 1e13);

const closedIds = new Set();
for (const [, dupes] of byUrl.entries()) {
  if (dupes.length < 2) continue;
  dupes.sort((a, b) => scoreTab(b) - scoreTab(a));
  for (const loser of dupes.slice(1)) {
    if (loser.active || loser.pinned || loser.audible || excludedTabIds.has(loser.id)) continue;
    await tools.tab_close({ tabIds: [loser.id], expectedHost: loser.domain || undefined });
    closedIds.add(loser.id);
    delete evaluatedLooseTabs[String(loser.id)];
  }
}

// 3. Match ungrouped tabs into existing groups via learned domain preferences
const groupByTitle = new Map();
for (const g of groups) {
  if (g.title) groupByTitle.set(g.title.toLowerCase(), g);
}

const isTransient = (t) => {
  const u = (t.url || '').toLowerCase();
  if (!u || u === 'about:blank' || u.startsWith('chrome://newtab') || u.startsWith('edge://newtab')) {
    return true;
  }
  return /\\/(login|signin|sign-in|oauth|sso|auth|2fa|checkout|cart)\\b/.test(u);
};

const groupedByTarget = new Map();
const remainingAmbiguous = [];
const unseenAmbiguous = [];

for (const t of tabs) {
  if (closedIds.has(t.id) || t.incognito || t.pinned || t.audible) continue;
  if (t.groupId > 0) {
    lastGroupedTabs[String(t.id)] = t.groupId;
    continue;
  }
  if (excludedTabIds.has(t.id) || (t.domain && excludedDomains.has(t.domain)) || isTransient(t)) {
    continue;
  }
  if (input?.trigger === 'alarm' && t.active) continue;

  const prefTitle = t.domain ? domainPrefs[t.domain] : null;
  const existingGroup = prefTitle ? groupByTitle.get(prefTitle.toLowerCase()) : null;
  if (existingGroup) {
    const entry = groupedByTarget.get(existingGroup.id) || {
      groupId: existingGroup.id,
      windowId: existingGroup.windowId,
      allowCrossWindow: true,
      tabIds: [],
    };
    entry.tabIds.push(t.id);
    groupedByTarget.set(existingGroup.id, entry);
  } else {
    remainingAmbiguous.push(t);
    if (evaluatedLooseTabs[String(t.id)] !== (t.url || '')) {
      unseenAmbiguous.push(t);
    }
  }
}

let placedCount = 0;
if (groupedByTarget.size > 0) {
  const batch = Array.from(groupedByTarget.values());
  placedCount = batch.reduce((sum, b) => sum + b.tabIds.length, 0);
  await tools.tab_group({
    groups: batch,
    toastMessage: \`Sorted \${placedCount} tab\${placedCount === 1 ? '' : 's'} into existing groups\${closedIds.size ? \`, closed \${closedIds.size} duplicate\${closedIds.size === 1 ? '' : 's'}\` : ''}\`,
  });
  for (const b of batch) {
    for (const tid of b.tabIds) {
      lastGroupedTabs[String(tid)] = b.groupId;
      delete evaluatedLooseTabs[String(tid)];
    }
  }
} else if (closedIds.size > 0) {
  await tools.action_toast({
    message: \`Closed \${closedIds.size} duplicate tab\${closedIds.size === 1 ? '' : 's'}\`,
    undoLabel: 'Undo',
  });
}

// 4. Tidy wedged loose tabs (ungrouped tabs sitting to the left of tab groups) at 0 tokens
let movedCount = 0;
const maxGroupedIndexByWin = new Map();
for (const t of tabs) {
  if (closedIds.has(t.id) || t.incognito) continue;
  const nowGrouped = t.groupId > 0 || Boolean(lastGroupedTabs[String(t.id)]);
  if (nowGrouped) {
    const prevMax = maxGroupedIndexByWin.get(t.windowId) ?? -1;
    if (typeof t.index === 'number' && t.index > prevMax) {
      maxGroupedIndexByWin.set(t.windowId, t.index);
    }
  }
}

const isManual = input?.trigger === 'manual';
const needsAi = isManual
  ? remainingAmbiguous.length >= 2 || (remainingAmbiguous.length >= 1 && groups.length > 0)
  : unseenAmbiguous.length >= 2 || (unseenAmbiguous.length >= 1 && groups.length > 0);

if (!needsAi) {
  const wedgedByWin = new Map();
  for (const t of remainingAmbiguous) {
    if (input?.trigger === 'alarm' && t.active) continue;
    const maxGrpIdx = maxGroupedIndexByWin.get(t.windowId);
    if (maxGrpIdx !== undefined && typeof t.index === 'number' && t.index < maxGrpIdx) {
      const arr = wedgedByWin.get(t.windowId) || [];
      arr.push(t.id);
      wedgedByWin.set(t.windowId, arr);
    }
  }
  for (const [windowId, tabIds] of wedgedByWin.entries()) {
    if (tabIds.length > 0) {
      await tools.tab_move({ tabIds, windowId, index: -1 });
      movedCount += tabIds.length;
    }
  }
}

const nextMemory = {
  excludedTabIds: Array.from(excludedTabIds),
  excludedDomains: Array.from(excludedDomains),
  lastGroupedTabs,
  domainPreferences: domainPrefs,
  ungroupCounts,
  evaluatedLooseTabs,
};
if (JSON.stringify(nextMemory) !== prevSnapshot) {
  await tools.storage_set({
    key: 'chore_sorting_hat_memory',
    value: nextMemory,
  });
}

// 5. Wake AI only when genuinely new (or manually requested) ungrouped tabs need semantic grouping
if (needsAi) {
  const targetList = isManual ? remainingAmbiguous : unseenAmbiguous;
  return {
    handled: false,
    reason: \`\${remainingAmbiguous.length} ungrouped tab\${remainingAmbiguous.length === 1 ? '' : 's'} (\${unseenAmbiguous.length} newly opened) need semantic grouping across \${groups.length} existing group\${groups.length === 1 ? '' : 's'}.\`,
    placedCount,
    closedCount: closedIds.size,
    candidateTabIds: targetList.map((t) => t.id),
  };
}

const notes = [];
if (placedCount > 0) notes.push(\`placed \${placedCount} tab\${placedCount === 1 ? '' : 's'}\`);
if (closedIds.size > 0) notes.push(\`closed \${closedIds.size} duplicate\${closedIds.size === 1 ? '' : 's'}\`);
if (movedCount > 0) notes.push(\`tidied \${movedCount} loose tab\${movedCount === 1 ? '' : 's'} to the end\`);
if (remainingAmbiguous.length > 0) {
  notes.push(\`\${remainingAmbiguous.length} previously reviewed standalone tab\${remainingAmbiguous.length === 1 ? '' : 's'} left ungrouped\`);
}
return {
  handled: true,
  summary: notes.length > 0
    ? \`Sorting Hat (0-token): \${notes.join('; ')}.\`
    : 'Sorting Hat (0-token): Tabs are already organized.',
};`,
    },
    prompt: `# Sorting Hat — Task-Based Tab Organizer

Organize **ALL** qualifying ungrouped browser tabs around what the user is actually doing, without interrupting active work or breaking spatial memory.

## Rules
1. **Complete the Entire Sort in ONE Pass (Never Stop After One Group)**:
   - Inspect **EVERY** ungrouped, non-pinned, non-audible, non-excluded tab in \`open_tabs_and_groups\` across ALL normal windows.
   - Partition ALL related tabs into groups and apply **every group together in ONE batch \`tab_group({ groups: [...] })\` call**. Do NOT stop after creating a single group when more clusters remain.
   - If an ungrouped tab clearly belongs to an **existing** group, add it to that existing positive numeric \`groupId\` (with matching \`windowId\` and \`allowCrossWindow: true\` if consolidating across windows).
   - For **new** groups, omit \`groupId\` (NEVER pass \`groupId: -1\`) and set a concise 2–4 word \`title\` + distinct \`color\` (\`blue\`, \`cyan\`, \`green\`, \`purple\`, \`orange\`, \`pink\`, \`yellow\`, \`red\`).
2. **Practical Grouping vs. Singletons**:
   - Group 2+ tabs that belong to the same project/workflow across domains (e.g. \`Chores Extension Dev\` for Chrome Extensions + AI Studio + GitHub repo).
   - You MAY also group 2+ tabs that share a clear shared activity or context (e.g. \`Inbox & Comms\` for Gmail + X Notifications + Fleet Inbox, or \`Tech Reading\` for 2+ articles) — avoid only meaningless catch-all names like "Misc", "Other", "General", or "Tabs".
   - Leave genuine lone singletons (only 1 tab on a topic that fits no existing group), new-tab pages, and login/OAuth/2FA/checkout pages ungrouped.
   - Preserve collapsed state on existing groups.
3. **Protected Tabs**:
   - Never group, move, or close **pinned** tabs, **audible** tabs, incognito tabs, or tabs in \`excludedTabIds\` / \`excludedDomains\` from \`chore_sorting_hat_memory\`.
   - On scheduled runs, avoid moving the currently \`active\` tab. On manual runs, sort all qualifying ungrouped tabs immediately.
4. **Minimize Turns — Act, Tidy & Remember Together**:
   - \`open_tabs_and_groups\` and \`chore_sorting_hat_memory\` are already provided in the user message — do NOT spend an extra turn calling \`storage_get\`, \`tab_list\`, or \`tab_group_list\` unless something is missing.
   - In the SAME turn: call \`tab_group\` (batch), call \`tab_move\` (\`index: -1\`) for any remaining loose tabs wedged before/between groups, and call \`storage_set\` on \`chore_sorting_hat_memory\` preserving existing fields while updating \`lastGroupedTabs\`, \`domainPreferences\`, and \`evaluatedLooseTabs\` (a map of \`{ "<tabId>": "<url>" }\` for every tab you intentionally left ungrouped so scheduled runs won't re-wake AI for the same singletons).
5. **Clear Report**:
   - In your final response, list: (a) every group created or updated, and (b) every remaining ungrouped tab with a brief 1-line reason why it stayed ungrouped.`,
  },

  {
    templateId: 'dedupe-tabs',
    name: 'Duplicate Tab Sweeper',
    icon: 'sweep',
    category: 'tabs',
    featured: true,
    description:
      'Closes exact duplicate tab URLs across windows while keeping your active, pinned, audible, or most recently used tab. Runs locally at 0 LLM tokens.',
    permissions: ['tabs', 'idle'],
    schedule: {
      kind: 'interval',
      intervalMinutes: 30,
      waitForIdle: true,
      idleSeconds: 60,
    },
    routine: {
      enabled: true,
      fallbackToAgent: false,
      runOnBoot: false,
      source: 'gallery',
      description: 'Deterministic zero-token script that finds and closes exact duplicate tabs safely.',
      code: `const raw = await tools.tab_list({});
const tabs = Array.isArray(raw) ? raw : [];

const byUrl = new Map();
for (const tab of tabs) {
  if (!tab?.url || tab.incognito) continue;
  if (!/^https?:\\/\\//i.test(tab.url)) continue;
  const list = byUrl.get(tab.url) || [];
  list.push(tab);
  byUrl.set(tab.url, list);
}

const scoreTab = (t) =>
  (t.active ? 1000 : 0) +
  (t.pinned ? 500 : 0) +
  (t.audible ? 300 : 0) +
  (t.groupId && t.groupId > 0 ? 100 : 0) +
  ((t.lastAccessed || 0) / 1e13);

const closed = [];
for (const [url, group] of byUrl.entries()) {
  if (group.length < 2) continue;
  group.sort((a, b) => scoreTab(b) - scoreTab(a));
  for (const dup of group.slice(1)) {
    if (dup.active || dup.pinned || dup.audible) continue;
    await tools.tab_close({
      tabIds: [dup.id],
      expectedHost: dup.domain || undefined,
    });
    closed.push({ id: dup.id, title: dup.title, url });
  }
}

if (closed.length > 0) {
  await tools.action_toast({
    message: \`Closed \${closed.length} duplicate tab\${closed.length === 1 ? '' : 's'}\`,
    undoLabel: 'Undo',
  });
}

return {
  handled: true,
  summary: closed.length > 0
    ? \`Closed \${closed.length} duplicate tab\${closed.length === 1 ? '' : 's'}.\`
    : 'No duplicate tabs found.',
  closedCount: closed.length,
};`,
    },
    prompt: `# Duplicate Tab Sweeper

Inspect open tabs across all normal windows for exact duplicate \`http://\` / \`https://\` URLs. Keep the best instance and close older inactive duplicates via \`tab_close\` with \`expectedHost\`. Call \`action_toast\` for 1-click undo.`,
  },

  {
    templateId: 'auto-group-by-domain',
    name: 'Domain Auto-Grouper',
    icon: 'tab-groups',
    category: 'tabs',
    description:
      'Groups 2+ ungrouped tabs from the same website into clean, color-coded tab groups per window. Runs locally at 0 LLM tokens.',
    permissions: ['tabs', 'tabGroups', 'idle'],
    schedule: {
      kind: 'interval',
      intervalMinutes: 30,
      waitForIdle: true,
      idleSeconds: 60,
    },
    routine: {
      enabled: true,
      fallbackToAgent: false,
      runOnBoot: false,
      source: 'gallery',
      description: 'Deterministic zero-token script grouping ungrouped tabs by hostname per window.',
      code: `const raw = await tools.tab_list({});
const tabs = Array.isArray(raw) ? raw : [];
const colors = ['blue', 'cyan', 'green', 'purple', 'orange', 'pink', 'yellow', 'red'];

const buckets = new Map();
for (const tab of tabs) {
  if (!tab || tab.incognito || tab.pinned || tab.groupId > 0) continue;
  if (!tab.url || !/^https?:\\/\\//i.test(tab.url)) continue;
  const host = (tab.domain || '').replace(/^www\\./i, '');
  if (!host) continue;
  const key = \`\${tab.windowId}::\${host}\`;
  const list = buckets.get(key) || { windowId: tab.windowId, host, tabIds: [] };
  list.tabIds.push(tab.id);
  buckets.set(key, list);
}

const groups = [];
let colorIdx = 0;
for (const bucket of buckets.values()) {
  if (bucket.tabIds.length < 2) continue;
  const label = bucket.host.split('.')[0];
  const title = label.charAt(0).toUpperCase() + label.slice(1);
  groups.push({
    tabIds: bucket.tabIds,
    windowId: bucket.windowId,
    title,
    color: colors[colorIdx % colors.length],
  });
  colorIdx++;
}

if (groups.length === 0) {
  return { handled: true, summary: 'No ungrouped multi-tab domains to group.' };
}

await tools.tab_group({
  groups,
  toastMessage: \`Grouped tabs into \${groups.length} domain group\${groups.length === 1 ? '' : 's'}\`,
});

return {
  handled: true,
  summary: \`Grouped tabs into \${groups.length} domain group\${groups.length === 1 ? '' : 's'}.\`,
  groupsCreated: groups.length,
};`,
    },
    prompt: `# Domain Auto-Grouper

Group 2 or more ungrouped, non-pinned tabs sharing the same domain within the same window into cleanly named, color-coded tab groups. Never touch pinned tabs, incognito windows, or tabs already in a group.`,
  },

  {
    templateId: 'stale-tab-closer',
    name: 'Stale Tab Closer',
    icon: 'hourglass',
    category: 'tabs',
    description:
      'Closes tabs left untouched for 24+ hours while strictly protecting pinned, active, and audible tabs. Runs locally at 0 LLM tokens.',
    permissions: ['tabs', 'idle'],
    schedule: {
      kind: 'interval',
      intervalMinutes: 60,
      waitForIdle: true,
      idleSeconds: 120,
    },
    routine: {
      enabled: true,
      fallbackToAgent: false,
      runOnBoot: false,
      source: 'gallery',
      description: 'Deterministic zero-token sweep closing tabs untouched for 24+ hours.',
      code: `const STALE_MS = 24 * 60 * 60 * 1000;
const now = Date.now();
const raw = await tools.tab_list({});
const tabs = Array.isArray(raw) ? raw : [];

const stale = tabs.filter(
  (t) =>
    t &&
    !t.incognito &&
    !t.active &&
    !t.pinned &&
    !t.audible &&
    t.lastAccessed &&
    now - t.lastAccessed >= STALE_MS &&
    t.url &&
    /^https?:\\/\\//i.test(t.url),
);

if (stale.length === 0) {
  return {
    handled: true,
    summary: 'All open tabs are fresh (none untouched for 24h+).',
    closedCount: 0,
  };
}

for (const tab of stale) {
  await tools.tab_close({
    tabIds: [tab.id],
    expectedHost: tab.domain || undefined,
  });
}

await tools.action_toast({
  message: \`Closed \${stale.length} stale tab\${stale.length === 1 ? '' : 's'} (24h+ idle)\`,
  undoLabel: 'Undo',
});

return {
  handled: true,
  summary: \`Closed \${stale.length} stale tab\${stale.length === 1 ? '' : 's'} untouched for 24+ hours.\`,
  closedCount: stale.length,
};`,
    },
    prompt: `# Stale Tab Closer

Find non-pinned, inactive, non-audible tabs whose \`lastAccessed\` timestamp is older than 24 hours and close them safely with \`tab_close\`. Call \`action_toast\` for 1-click undo.`,
  },

  {
    templateId: 'bookmark-auto-categorize',
    name: 'Bookmark Tidier',
    icon: 'bookmark',
    category: 'bookmarks',
    featured: true,
    description:
      'Hybrid 0-token + AI bookmark organizer: files clear domain/topic matches locally at 0 tokens and uses AI only for ambiguous loose bookmarks. Never deletes anything.',
    permissions: ['bookmarks', 'notifications'],
    schedule: {
      kind: 'weekly',
      daysOfWeek: [0],
      timeOfDay: '18:00',
      waitForIdle: true,
    },
    routine: {
      enabled: true,
      fallbackToAgent: true,
      runOnBoot: false,
      source: 'gallery',
      description:
        'Fast 0-token categorizer for common domains/topics in Other Bookmarks; falls back to AI only if 3+ ambiguous bookmarks remain.',
      code: `const roots = await tools.bookmark_list({});
const otherFolder = (Array.isArray(roots) ? roots : []).find((r) => r.id === '2' || /other/i.test(r.title || ''));
if (!otherFolder) {
  return { handled: true, summary: 'No Other Bookmarks folder found to tidy.' };
}

const children = await tools.bookmark_list({ parentId: otherFolder.id });
const items = Array.isArray(children) ? children : [];
const existingFolders = new Map();
const looseBookmarks = [];
for (const item of items) {
  if (item.isFolder) {
    existingFolders.set((item.title || '').toLowerCase(), item.id);
  } else if (item.url && /^https?:\\/\\//i.test(item.url)) {
    looseBookmarks.push(item);
  }
}

if (looseBookmarks.length === 0) {
  return { handled: true, summary: 'Other Bookmarks is already tidy (no loose bookmarks).' };
}

const rules = [
  { folder: 'Engineering', re: /(github\\.com|gitlab\\.com|stackoverflow\\.com|developer\\.mozilla\\.org|npmjs\\.com|docs\\.|web\\.dev|rust-lang|python\\.org)/i },
  { folder: 'Design', re: /(figma\\.com|dribbble\\.com|behance\\.net|unsplash\\.com|fonts\\.google\\.com)/i },
  { folder: 'Reading', re: /(substack\\.com|medium\\.com|dev\\.to|arxiv\\.org|wikipedia\\.org|nytimes\\.com|theverge\\.com|arstechnica\\.com)/i },
  { folder: 'Video & Media', re: /(youtube\\.com|youtu\\.be|vimeo\\.com|spotify\\.com|soundcloud\\.com|twitch\\.tv)/i },
  { folder: 'Shopping', re: /(amazon\\.|ebay\\.|etsy\\.com|shopify\\.com|wirecutter)/i },
  { folder: 'Travel', re: /(airbnb\\.com|booking\\.com|expedia\\.com|maps\\.google|flights)/i },
];

const buckets = new Map();
const ambiguous = [];
for (const bm of looseBookmarks) {
  const haystack = \`\${bm.url} \${bm.title || ''}\`;
  const hit = rules.find((r) => r.re.test(haystack));
  if (hit) {
    const arr = buckets.get(hit.folder) || [];
    arr.push(bm);
    buckets.set(hit.folder, arr);
  } else {
    ambiguous.push(bm);
  }
}

let moved = 0;
for (const [folderName, list] of buckets.entries()) {
  if (list.length < 2 && !existingFolders.has(folderName.toLowerCase())) {
    ambiguous.push(...list);
    continue;
  }
  let folderId = existingFolders.get(folderName.toLowerCase());
  if (!folderId) {
    const created = await tools.chrome_call({
      api: 'bookmarks.create',
      args: [{ parentId: otherFolder.id, title: folderName }],
    });
    folderId = created?.result?.id || created?.id;
    if (folderId) existingFolders.set(folderName.toLowerCase(), folderId);
  }
  if (!folderId) continue;
  for (const bm of list) {
    await tools.chrome_call({
      api: 'bookmarks.move',
      args: [bm.id, { parentId: folderId }],
    });
    moved++;
  }
}

if (ambiguous.length >= 3) {
  return {
    handled: false,
    reason: \`Moved \${moved} bookmarks locally; \${ambiguous.length} ambiguous bookmarks need AI categorization.\`,
  };
}

if (moved > 0) {
  await tools.notification_show({
    title: 'Bookmark Tidier',
    message: \`Organized \${moved} loose bookmark\${moved === 1 ? '' : 's'} into topic folders.\`,
  });
}

return {
  handled: true,
  summary: moved > 0
    ? \`Organized \${moved} bookmark\${moved === 1 ? '' : 's'} into topic folders (0 tokens).\`
    : 'No loose bookmarks matched grouping rules.',
};`,
    },
    prompt: `# Bookmark Tidier

Review loose bookmarks sitting directly in Other Bookmarks using \`bookmark_list\`.
- Group clearly related loose bookmarks (2+ per topic) into clean topic folders using \`code_mode\` + \`chrome_call\` (\`bookmarks.create\` / \`bookmarks.move\`).
- **Never delete** any bookmarks.
- Send a brief summary via \`notification_show\`.`,
  },

  {
    templateId: 'bookmark-dedupe',
    name: 'Bookmark Duplicate Audit',
    icon: 'bookmark-audit',
    category: 'bookmarks',
    description:
      'Scans all bookmark folders for duplicate normalized URLs and saves a clean Markdown review report as an Artifact without deleting anything. Runs locally at 0 LLM tokens.',
    permissions: ['bookmarks', 'notifications'],
    schedule: {
      kind: 'weekly',
      daysOfWeek: [0],
      timeOfDay: '19:00',
      waitForIdle: false,
    },
    routine: {
      enabled: true,
      fallbackToAgent: false,
      runOnBoot: false,
      source: 'gallery',
      description: 'Zero-token recursive bookmark scanner that writes a Markdown duplicate audit artifact.',
      code: `const normalizeUrl = (raw) => {
  try {
    const u = new URL(raw);
    for (const k of Array.from(u.searchParams.keys())) {
      if (/^(utm_|fbclid|gclid|ref|mc_cid|mc_eid)/i.test(k)) u.searchParams.delete(k);
    }
    u.hash = '';
    const path = u.pathname.replace(/\\/+$/, '') || '/';
    return \`\${u.protocol}//\${u.hostname.toLowerCase().replace(/^www\\./, '')}\${path}\${u.search}\`;
  } catch {
    return raw.trim().toLowerCase();
  }
};

const byUrl = new Map();
let totalBookmarks = 0;

const walk = async (parentId, folderPath) => {
  const children = await tools.bookmark_list({ parentId });
  for (const node of (Array.isArray(children) ? children : [])) {
    if (node.isFolder) {
      const nextPath = folderPath ? \`\${folderPath} / \${node.title || 'Folder'}\` : (node.title || 'Root');
      await walk(node.id, nextPath);
    } else if (node.url && /^https?:\\/\\//i.test(node.url)) {
      totalBookmarks++;
      const norm = normalizeUrl(node.url);
      const list = byUrl.get(norm) || [];
      list.push({ title: node.title || node.url, url: node.url, folder: folderPath || 'Root' });
      byUrl.set(norm, list);
    }
  }
};

await walk('0', '');

const dupGroups = Array.from(byUrl.entries())
  .filter(([, list]) => list.length > 1)
  .sort((a, b) => b[1].length - a[1].length);

if (dupGroups.length === 0) {
  return {
    handled: true,
    summary: \`Scanned \${totalBookmarks} bookmarks — no duplicate URLs found.\`,
  };
}

const today = new Date().toISOString().slice(0, 10);
const lines = [
  \`# Bookmark Duplicate Audit (\${today})\`,
  '',
  \`Scanned **\${totalBookmarks}** bookmarks and found **\${dupGroups.length}** duplicate URL group\${dupGroups.length === 1 ? '' : 's'} (no bookmarks were deleted).\`,
  '',
];

for (const [normUrl, copies] of dupGroups.slice(0, 60)) {
  lines.push(\`## \${copies[0].title} (\${copies.length} copies)\`);
  lines.push(\`- Normalized URL: \${normUrl}\`);
  for (const c of copies) {
    lines.push(\`  - Folder: **\${c.folder}** — \${c.url}\`);
  }
  lines.push('');
}

await tools.artifact_create({
  kind: 'markdown',
  title: \`Bookmark Duplicate Audit — \${today}\`,
  content: lines.join('\\n'),
  tags: ['bookmarks', 'audit'],
});

await tools.notification_show({
  title: 'Bookmark Duplicate Audit',
  message: \`Found \${dupGroups.length} duplicate bookmark URL\${dupGroups.length === 1 ? '' : 's'} across \${totalBookmarks} bookmarks. Report saved to Artifacts.\`,
});

return {
  handled: true,
  summary: \`Found \${dupGroups.length} duplicate URL group\${dupGroups.length === 1 ? '' : 's'} across \${totalBookmarks} bookmarks. Saved report to Artifacts.\`,
};`,
    },
    prompt: `# Bookmark Duplicate Audit

Scan the user's bookmarks using \`code_mode\` + \`bookmark_list\`, detect normalized URL duplicates without deleting anything, and save a Markdown report via \`artifact_create\`.`,
  },

  {
    templateId: 'auto-reading-list',
    name: 'Auto Reading List',
    icon: 'reading-list',
    category: 'bookmarks',
    description:
      'Caches open article tabs on boot/events and automatically saves closed unfinished articles to Chrome Reading List at 0 LLM tokens.',
    permissions: ['tabs', 'readingList'],
    schedule: {
      kind: 'manual',
      waitForIdle: false,
      runOnStartup: true,
    },
    eventTriggers: ['tabs.onUpdated', 'tabs.onRemoved'],
    routine: {
      enabled: true,
      fallbackToAgent: false,
      runOnBoot: true,
      source: 'gallery',
      description:
        'Zero-token event routine: indexes open article-like tabs on boot/update and saves them to Chrome Reading List when closed.',
      code: `const isArticleUrl = (url, title) => {
  if (!url || !/^https?:\\/\\//i.test(url)) return false;
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    const path = u.pathname.toLowerCase();
    // Skip search, inboxes, feeds, chat, dashboards, localhost
    if (/^(localhost|127\\.0\\.0\\.1)$/.test(host)) return false;
    if (/(mail\\.google|calendar\\.google|docs\\.google|meet\\.google|slack\\.com|discord\\.com|x\\.com|twitter\\.com|youtube\\.com|reddit\\.com)$/i.test(host)) {
      return false;
    }
    if (path === '/' || path.length < 8) return false;
    if (/(substack\\.com|medium\\.com|dev\\.to|hashnode\\.dev|arxiv\\.org|wikipedia\\.org|smashingmagazine\\.com|css-tricks\\.com|web\\.dev|martinfowler\\.com)/i.test(host)) {
      return true;
    }
    return /\\/(blog|post|posts|article|articles|essay|essays|guide|guides|docs|news|stories|202\\d)\\//i.test(path) && (title || '').length >= 15;
  } catch {
    return false;
  }
};

const cacheRaw = await tools.storage_get({ key: 'chore_reading_list_tab_cache' });
const cache = (cacheRaw && typeof cacheRaw === 'object') ? { ...cacheRaw } : {};
const ev = input?.event;

if (ev?.source === 'tabs.onRemoved') {
  const removedId = String(ev?.payload?.tabId ?? '');
  const info = cache[removedId];
  delete cache[removedId];
  await tools.storage_set({ key: 'chore_reading_list_tab_cache', value: cache });

  if (!info || !isArticleUrl(info.url, info.title)) {
    return { handled: true, summary: 'Closed tab was not an article — skipped.' };
  }

  const existing = await tools.reading_list_query({ url: info.url });
  if (Array.isArray(existing) && existing.length > 0) {
    return { handled: true, summary: \`Already in Reading List: "\${info.title}"\` };
  }

  await tools.reading_list_add({
    title: info.title || info.url,
    url: info.url,
    hasBeenRead: false,
  });
  return {
    handled: true,
    summary: \`Saved closed article to Reading List: "\${info.title}"\`,
  };
}

// On boot, tabs.onUpdated, or manual run: refresh article tab cache
const tabsRaw = await tools.tab_list({});
const tabs = Array.isArray(tabsRaw) ? tabsRaw : [];
const nextCache = {};
let tracked = 0;
for (const t of tabs) {
  if (t && !t.incognito && isArticleUrl(t.url, t.title)) {
    nextCache[String(t.id)] = { title: t.title || t.url, url: t.url };
    tracked++;
  }
}
await tools.storage_set({ key: 'chore_reading_list_tab_cache', value: nextCache });

return {
  handled: true,
  summary: \`Tracking \${tracked} open article tab\${tracked === 1 ? '' : 's'} for Auto Reading List.\`,
};`,
    },
    prompt: `# Auto Reading List

Track open long-form article tabs and save unfinished articles to Chrome Reading List via \`reading_list_add\` when closed.`,
  },

  {
    templateId: 'daily-summary',
    name: 'Daily Browsing Digest',
    icon: 'sunrise',
    category: 'digests',
    featured: true,
    description:
      'Writes a structured end-of-day Markdown digest of your top domains, pages visited today, and Reading List items as an Artifact. Runs locally at 0 LLM tokens.',
    permissions: ['history', 'readingList', 'notifications'],
    schedule: {
      kind: 'daily',
      timeOfDay: '18:30',
      waitForIdle: false,
    },
    routine: {
      enabled: true,
      fallbackToAgent: false,
      runOnBoot: false,
      source: 'gallery',
      description: 'Zero-token daily browsing & reading list digest generator saved to Artifacts.',
      code: `const now = new Date();
const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0).getTime();
const today = \`\${now.getFullYear()}-\${String(now.getMonth() + 1).padStart(2, '0')}-\${String(now.getDate()).padStart(2, '0')}\`;

const historyRaw = await tools.history_search({ text: '', startTime: startOfDay, maxResults: 100 });
const history = (Array.isArray(historyRaw) ? historyRaw : []).filter((h) => {
  if (!h?.url || !/^https?:\\/\\//i.test(h.url)) return false;
  return !/\\/(login|signin|oauth|sso|auth|redirect)/i.test(h.url);
});

const rlRaw = await tools.reading_list_query({});
const unread = (Array.isArray(rlRaw) ? rlRaw : []).filter((r) => !r.hasBeenRead).slice(0, 10);

const byDomain = new Map();
for (const item of history) {
  let host = 'other';
  try { host = new URL(item.url).hostname.replace(/^www\\./i, ''); } catch {}
  const bucket = byDomain.get(host) || { host, visits: 0, items: [] };
  bucket.visits += item.visitCount || 1;
  if (bucket.items.length < 5) bucket.items.push(item);
  byDomain.set(host, bucket);
}

const topDomains = Array.from(byDomain.values()).sort((a, b) => b.visits - a.visits).slice(0, 10);
const lines = [
  \`# Daily Browsing Digest — \${today}\`,
  '',
  \`Captured **\${history.length}** pages across **\${byDomain.size}** sites today.\`,
  '',
  '## Top Sites & Activity',
];

if (topDomains.length === 0) {
  lines.push('_No web history recorded today._');
} else {
  for (const d of topDomains) {
    lines.push(\`### \${d.host} (\${d.items.length} page\${d.items.length === 1 ? '' : 's'})\`);
    for (const p of d.items) {
      lines.push(\`- [\${p.title || p.url}](\${p.url})\`);
    }
    lines.push('');
  }
}

if (unread.length > 0) {
  lines.push('## Unread Reading List');
  for (const r of unread) {
    lines.push(\`- [\${r.title || r.url}](\${r.url})\`);
  }
  lines.push('');
}

await tools.artifact_create({
  kind: 'markdown',
  title: \`Daily Digest — \${today}\`,
  content: lines.join('\\n'),
  tags: ['digest', 'daily'],
});

await tools.notification_show({
  title: 'Daily Browsing Digest Ready',
  message: \`Summarized \${history.length} pages across \${byDomain.size} sites for \${today}.\`,
});

return {
  handled: true,
  summary: \`Saved Daily Digest for \${today} (\${history.length} pages across \${byDomain.size} sites).\`,
};`,
    },
    prompt: `# Daily Browsing Digest

Query today's browsing history via \`history_search\` and recent items via \`reading_list_query\`, synthesize key themes into a Markdown artifact via \`artifact_create\`, and notify the user via \`notification_show\`.`,
  },

  {
    templateId: 'download-organizer',
    name: 'Download Tracker & Summary',
    icon: 'download',
    category: 'downloads',
    description:
      'Logs completed downloads with inferred category & source domain in real time and saves a tidy daily Markdown summary. Runs locally at 0 LLM tokens.',
    permissions: ['downloads', 'notifications'],
    schedule: {
      kind: 'daily',
      timeOfDay: '19:00',
      waitForIdle: false,
    },
    eventTriggers: ['downloads.onChanged'],
    routine: {
      enabled: true,
      fallbackToAgent: false,
      runOnBoot: false,
      source: 'gallery',
      description: 'Zero-token download categorizer and daily summary report writer.',
      code: `const categorize = (filename, mime) => {
  const f = (filename || '').toLowerCase();
  const m = (mime || '').toLowerCase();
  if (/invoice|receipt|statement|tax|billing/.test(f)) return 'Invoices & Receipts';
  if (/\\.(pdf|docx?|xlsx?|pptx?|csv|txt|md|pages|numbers|key)$/.test(f) || m.includes('pdf') || m.includes('document')) return 'Documents';
  if (/\\.(png|jpe?g|gif|webp|svg|heic|mp4|mov|mp3|wav)$/.test(f) || m.startsWith('image/') || m.startsWith('video/') || m.startsWith('audio/')) return 'Images & Media';
  if (/\\.(zip|tar|gz|tgz|7z|rar|json|js|ts|py|html|css|sql|patch)$/.test(f)) return 'Code & Archives';
  if (/\\.(dmg|pkg|exe|msi|deb|rpm|appimage)$/.test(f)) return 'Installers';
  return 'Other';
};

// Ignore non-complete download state transitions on event triggers
const ev = input?.event;
if (ev?.source === 'downloads.onChanged' && ev?.payload?.state?.current && ev.payload.state.current !== 'complete') {
  return { handled: true, summary: 'Download still in progress — skipped.' };
}

const raw = await tools.download_list({ state: 'complete', limit: 50 });
const downloads = Array.isArray(raw) ? raw : [];
const today = new Date().toISOString().slice(0, 10);

const todayItems = downloads.filter((d) => (d.startTime || '').startsWith(today));
const itemsToReport = todayItems.length > 0 ? todayItems : downloads.slice(0, 20);

const grouped = new Map();
for (const d of itemsToReport) {
  const baseName = (d.filename || '').split(/[\\\\/]/).pop() || d.url || 'file';
  const cat = categorize(baseName, d.mime);
  let source = '';
  try { source = new URL(d.finalUrl || d.url).hostname.replace(/^www\\./i, ''); } catch {}
  const list = grouped.get(cat) || [];
  list.push({ name: baseName, source, bytes: d.totalBytes || d.bytesReceived || 0, at: d.startTime });
  grouped.set(cat, list);
}

await tools.storage_set({
  key: 'chore_download_log',
  value: { updatedAt: Date.now(), date: today, count: itemsToReport.length, categories: Object.fromEntries(grouped) },
});

if (ev?.source === 'downloads.onChanged') {
  const newest = itemsToReport[0];
  const baseName = (newest?.filename || '').split(/[\\\\/]/).pop() || 'download';
  return {
    handled: true,
    summary: \`Logged completed download: \${baseName} (\${categorize(baseName, newest?.mime)}).\`,
  };
}

if (itemsToReport.length === 0) {
  return { handled: true, summary: 'No completed downloads to summarize.' };
}

const lines = [
  \`# Download Summary — \${today}\`,
  '',
  \`Logged **\${itemsToReport.length}** completed download\${itemsToReport.length === 1 ? '' : 's'}.\`,
  '',
];
for (const [cat, list] of grouped.entries()) {
  lines.push(\`## \${cat} (\${list.length})\`);
  for (const item of list) {
    const kb = item.bytes > 0 ? \` · \${Math.max(1, Math.round(item.bytes / 1024))} KB\` : '';
    const src = item.source ? \` (\${item.source})\` : '';
    lines.push(\`- **\${item.name}**\${src}\${kb}\`);
  }
  lines.push('');
}

await tools.artifact_create({
  kind: 'markdown',
  title: \`Download Summary — \${today}\`,
  content: lines.join('\\n'),
  tags: ['downloads', 'summary'],
});

await tools.notification_show({
  title: 'Download Summary Ready',
  message: \`Categorized \${itemsToReport.length} download\${itemsToReport.length === 1 ? '' : 's'} into \${grouped.size} group\${grouped.size === 1 ? '' : 's'}.\`,
});

return {
  handled: true,
  summary: \`Categorized \${itemsToReport.length} download\${itemsToReport.length === 1 ? '' : 's'} into \${grouped.size} categories.\`,
};`,
    },
    prompt: `# Download Tracker & Summary

Inspect completed downloads using \`download_list\`, categorize them, persist a running log in \`chore_download_log\`, and write a clean Markdown summary via \`artifact_create\`.`,
  },

  {
    templateId: 'weekly-review-prompt',
    name: 'Friday Weekly Review',
    icon: 'calendar',
    category: 'workflow',
    description:
      'Every Friday afternoon, compiles your week’s top sites, newly saved bookmarks, and lingering open tabs into a structured Weekly Review note. Runs locally at 0 LLM tokens.',
    permissions: ['tabs', 'history', 'bookmarks', 'notifications'],
    schedule: {
      kind: 'weekly',
      daysOfWeek: [5],
      timeOfDay: '17:00',
      waitForIdle: false,
    },
    routine: {
      enabled: true,
      fallbackToAgent: false,
      runOnBoot: false,
      source: 'gallery',
      description: 'Zero-token weekly review compiler across 7-day history, new bookmarks, and open tabs.',
      code: `const now = Date.now();
const weekAgo = now - 7 * 24 * 60 * 60 * 1000;
const today = new Date().toISOString().slice(0, 10);

const [historyRaw, tabsRaw, barRaw, otherRaw] = await Promise.all([
  tools.history_search({ text: '', startTime: weekAgo, maxResults: 100 }),
  tools.tab_list({}),
  tools.bookmark_list({ parentId: '1' }),
  tools.bookmark_list({ parentId: '2' }),
]);

const history = Array.isArray(historyRaw) ? historyRaw : [];
const tabs = (Array.isArray(tabsRaw) ? tabsRaw : []).filter((t) => t && !t.incognito && !t.pinned && /^https?:\\/\\//i.test(t.url || ''));
const recentBookmarks = [...(Array.isArray(barRaw) ? barRaw : []), ...(Array.isArray(otherRaw) ? otherRaw : [])]
  .filter((b) => !b.isFolder && b.url && b.dateAdded && b.dateAdded >= weekAgo)
  .slice(0, 15);

const byDomain = new Map();
for (const h of history) {
  if (!h?.url || !/^https?:\\/\\//i.test(h.url)) continue;
  let host = 'other';
  try { host = new URL(h.url).hostname.replace(/^www\\./i, ''); } catch {}
  const entry = byDomain.get(host) || { host, visits: 0, sample: h };
  entry.visits += h.visitCount || 1;
  byDomain.set(host, entry);
}
const topSites = Array.from(byDomain.values()).sort((a, b) => b.visits - a.visits).slice(0, 8);

const lines = [
  \`# Weekly Review — \${today}\`,
  '',
  '## 1. Top Focus Areas & Sites This Week',
  ...(topSites.length > 0
    ? topSites.map((s) => \`- **\${s.host}** (\${s.visits} visits) — [\${s.sample.title || s.host}](\${s.sample.url})\`)
    : ['_No history entries found in the last 7 days._']),
  '',
  '## 2. Newly Saved Bookmarks',
  ...(recentBookmarks.length > 0
    ? recentBookmarks.map((b) => \`- [\${b.title || b.url}](\${b.url})\`)
    : ['_No new bookmarks added this week._']),
  '',
  \`## 3. Open Loose Ends (\${tabs.length} unpinned tabs)\`,
  ...(tabs.slice(0, 15).map((t) => \`- [\${t.title || t.url}](\${t.url})\`)),
  '',
  '## 4. Reflection Prompts for Next Week',
  '- Which single open thread above deserves dedicated focus on Monday morning?',
  '- Which open tabs can be closed or moved to Reading List right now?',
  '- What repetitive browser workflow from this week could become a 0-token Chore?',
  '',
];

await tools.artifact_create({
  kind: 'markdown',
  title: \`Weekly Review — \${today}\`,
  content: lines.join('\\n'),
  tags: ['weekly-review', 'workflow'],
});

await tools.notification_show({
  title: 'Friday Weekly Review Ready',
  message: \`Compiled \${topSites.length} top sites, \${recentBookmarks.length} new bookmarks, and \${tabs.length} open tabs.\`,
});

return {
  handled: true,
  summary: \`Saved Weekly Review for \${today} (\${topSites.length} top sites, \${tabs.length} open tabs).\`,
};`,
    },
    prompt: `# Friday Weekly Review

Compile a concise Weekly Review artifact from the past 7 days of history, recent bookmarks, and open tabs, then save via \`artifact_create\` and notify via \`notification_show\`.`,
  },
];

export function getGalleryTemplate(templateId: string): ChoreTemplate | undefined {
  return CHORE_GALLERY.find((t) => t.templateId === templateId);
}
