/**
 * Browser Interaction Observer & Habit-Based Chore Discovery Engine
 *
 * Records lightweight, privacy-safe local behavioral signals (e.g., undo friction,
 * manual tab ungroups, repeated group renames) and analyzes open tabs, groups,
 * history, downloads, bookmarks, and reading list entries at **0 LLM tokens** to:
 *   1. Surface concrete browser habit insights
 *   2. Propose personalized new chores / workflows
 *   3. Suggest self-learning follow-on advice rules for existing chores
 *
 * Contains zero emojis and keeps all signal records bounded locally in
 * `chrome.storage.local` under a protected `__chores_*` key.
 */

import type { Chore, ChoreDraft } from './chores';
import type { ChoreIconId } from './icons';
import { withKeyLock } from './storage/mutex';

export const INTERACTION_SIGNALS_KEY = '__chores_interaction_signals';
const INTERACTION_SIGNALS_LOCK = 'chores_interaction_signals';
const MAX_SIGNALS = 200;

export type InteractionSignalKind =
  | 'chore-undo'
  | 'manual-group'
  | 'manual-ungroup'
  | 'manual-close';

export interface InteractionSignal {
  id: string;
  kind: InteractionSignalKind;
  at: number;
  choreId?: string;
  choreName?: string;
  toolName?: string;
  label?: string;
  groupTitle?: string;
  domains?: string[];
}

export interface BrowserInsight {
  id: string;
  label: string;
  value: string;
  detail?: string;
  tone: 'neutral' | 'accent' | 'warn' | 'success';
}

export interface DiscoveredChoreSuggestion {
  id: string;
  source: 'pattern' | 'ai';
  title: string;
  reason: string;
  evidence: string;
  icon: ChoreIconId;
  templateId?: string;
  draft: ChoreDraft;
}

export interface DiscoveredAdviceSuggestion {
  id: string;
  source: 'pattern' | 'ai';
  choreId: string;
  choreName: string;
  text: string;
  reason: string;
  evidence?: string;
}

export interface BrowserDiscoverySnapshot {
  tabs?: Array<{
    id?: number;
    url?: string;
    title?: string;
    domain?: string;
    groupId?: number;
    pinned?: boolean;
    active?: boolean;
    audible?: boolean;
    incognito?: boolean;
    lastAccessed?: number;
  }>;
  groups?: Array<{
    id?: number;
    title?: string;
    color?: string;
    tabCount?: number;
  }>;
  history?: Array<{
    url?: string;
    title?: string;
    visitCount?: number;
    lastVisitTime?: number;
  }>;
  downloads?: Array<{
    filename?: string;
    mime?: string;
    startTime?: string;
    totalBytes?: number;
  }>;
  bookmarksCount?: number;
  unreadReadingListCount?: number;
  signals?: InteractionSignal[];
  existingChores: Chore[];
  choreMemoryById?: Record<string, unknown>;
  nowMs?: number;
}

export interface BrowserDiscoveryReport {
  analyzedAt: number;
  insights: BrowserInsight[];
  choreSuggestions: DiscoveredChoreSuggestion[];
  adviceSuggestions: DiscoveredAdviceSuggestion[];
  /** Distilled, privacy-safe summary suitable for optional AI workflow enrichment. */
  distilledSummary: {
    openTabs: number;
    ungroupedTabs: number;
    duplicateUrls: number;
    staleTabsOver24h: number;
    topDomains: Array<{ domain: string; openTabs: number; recentVisits: number }>;
    groupTitles: string[];
    recentDownloadsCount: number;
    unreadReadingListCount: number;
    undoFriction: Array<{ choreName: string; count: number; domains: string[] }>;
    existingChoreNames: string[];
  };
}

function extractDomain(url?: string): string {
  if (!url || !/^https?:\/\//i.test(url)) return '';
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./i, '');
  } catch {
    return '';
  }
}

const ARTICLE_DOMAIN_RE =
  /\b(substack\.com|medium\.com|dev\.to|arxiv\.org|wikipedia\.org|smashingmagazine\.com|css-tricks\.com|paulgraham\.com|news\.ycombinator\.com|theverge\.com|arstechnica\.com|wired\.com|bbc\.co\.uk|nytimes\.com|theguardian\.com)\b/i;

const GENERIC_SKIP_DOMAINS = new Set([
  'google.com',
  'localhost',
  '127.0.0.1',
  'newtab',
]);

/**
 * Extracts hostnames/domains referenced inside freeform labels or detail strings
 * (e.g. `"Grouped 2 tabs from jetski.app"`).
 */
export function extractDomainsFromText(text?: string): string[] {
  if (!text) return [];
  const matches = text.match(/\b([a-z0-9-]+(?:\.[a-z0-9-]+)+)\b/gi) ?? [];
  const out = new Set<string>();
  for (const m of matches) {
    const clean = m.toLowerCase().replace(/^www\./, '');
    if (!/\.(json|js|ts|html|css|png|jpg|md|txt|pdf|zip)$/i.test(clean)) {
      out.add(clean);
    }
  }
  return Array.from(out).slice(0, 6);
}

/**
 * Pure deterministic analyzer turning a browser snapshot + interaction signals
 * into actionable insights, new chore suggestions, and self-learning advice rules.
 */
export function analyzeBrowserPatterns(
  snapshot: BrowserDiscoverySnapshot,
): BrowserDiscoveryReport {
  const now = snapshot.nowMs ?? Date.now();
  const tabs = (snapshot.tabs ?? []).filter((t) => t && !t.incognito);
  const groups = snapshot.groups ?? [];
  const history = snapshot.history ?? [];
  const downloads = snapshot.downloads ?? [];
  const signals = snapshot.signals ?? [];
  const existingChores = snapshot.existingChores ?? [];
  const choreMemoryById = snapshot.choreMemoryById ?? {};

  const installedTemplates = new Set(
    existingChores.map((c) => c.templateId).filter((id): id is string => Boolean(id)),
  );
  const activeTemplates = new Set(
    existingChores
      .filter((c) => c.enabled && c.templateId)
      .map((c) => c.templateId as string),
  );

  // 1. Tab metrics
  const urlCounts = new Map<string, number>();
  const openDomainCounts = new Map<string, number>();
  let ungroupedCount = 0;
  let staleCount = 0;
  let articleTabCount = 0;
  const oneDayAgo = now - 24 * 60 * 60_000;

  for (const t of tabs) {
    const domain = t.domain || extractDomain(t.url);
    if (domain) {
      openDomainCounts.set(domain, (openDomainCounts.get(domain) ?? 0) + 1);
    }
    if (t.url && /^https?:\/\//i.test(t.url)) {
      urlCounts.set(t.url, (urlCounts.get(t.url) ?? 0) + 1);
    }
    if (!t.pinned && (t.groupId === -1 || t.groupId === undefined)) {
      ungroupedCount++;
      if (!t.active && !t.audible && typeof t.lastAccessed === 'number' && t.lastAccessed < oneDayAgo) {
        staleCount++;
      }
      if (domain && ARTICLE_DOMAIN_RE.test(domain)) {
        articleTabCount++;
      }
    }
  }

  let duplicateCount = 0;
  for (const count of urlCounts.values()) {
    if (count > 1) duplicateCount += count - 1;
  }

  // 2. History domain frequency
  const historyDomainVisits = new Map<string, number>();
  for (const h of history) {
    const d = extractDomain(h.url);
    if (!d) continue;
    historyDomainVisits.set(d, (historyDomainVisits.get(d) ?? 0) + (h.visitCount || 1));
  }

  const allDomains = new Set<string>([
    ...openDomainCounts.keys(),
    ...historyDomainVisits.keys(),
  ]);
  const topDomains = Array.from(allDomains)
    .map((domain) => ({
      domain,
      openTabs: openDomainCounts.get(domain) ?? 0,
      recentVisits: historyDomainVisits.get(domain) ?? 0,
    }))
    .sort((a, b) => b.openTabs * 5 + b.recentVisits - (a.openTabs * 5 + a.recentVisits))
    .slice(0, 10);

  // 3. Undo friction & manual ungroup signals
  const undoByChore = new Map<
    string,
    { choreId: string; choreName: string; count: number; domains: Map<string, number>; labels: string[] }
  >();
  let recentManualUngroups = 0;

  for (const sig of signals) {
    if (now - sig.at > 14 * 24 * 60 * 60_000) continue; // Only last 14 days
    if (sig.kind === 'manual-ungroup') {
      recentManualUngroups++;
    }
    if (sig.kind === 'chore-undo' && sig.choreId) {
      const chore = existingChores.find((c) => c.id === sig.choreId);
      const entry = undoByChore.get(sig.choreId) ?? {
        choreId: sig.choreId,
        choreName: sig.choreName || chore?.name || sig.choreId,
        count: 0,
        domains: new Map<string, number>(),
        labels: [] as string[],
      };
      entry.count++;
      if (sig.label) entry.labels.push(sig.label);
      for (const d of sig.domains ?? []) {
        entry.domains.set(d, (entry.domains.get(d) ?? 0) + 1);
      }
      undoByChore.set(sig.choreId, entry);
    }
  }

  // 4. Insights summary chips
  const insights: BrowserInsight[] = [
    {
      id: 'open-tabs',
      label: 'Open Tabs',
      value: `${tabs.length}`,
      detail: `${ungroupedCount} ungrouped across ${groups.length} group${groups.length === 1 ? '' : 's'}`,
      tone: tabs.length >= 25 ? 'warn' : 'neutral',
    },
  ];
  if (duplicateCount > 0) {
    insights.push({
      id: 'duplicates',
      label: 'Duplicate URLs',
      value: `${duplicateCount}`,
      detail: 'Ready to clean up safely',
      tone: duplicateCount >= 2 ? 'warn' : 'neutral',
    });
  }
  if (staleCount > 0) {
    insights.push({
      id: 'stale-tabs',
      label: 'Stale (>24h)',
      value: `${staleCount}`,
      detail: 'Untouched ungrouped tabs',
      tone: staleCount >= 5 ? 'warn' : 'neutral',
    });
  }
  if (downloads.length > 0) {
    insights.push({
      id: 'downloads',
      label: 'Recent Downloads',
      value: `${downloads.length}`,
      detail: 'Tracked locally',
      tone: 'accent',
    });
  }
  if (undoByChore.size > 0 || recentManualUngroups > 0) {
    const totalUndos = Array.from(undoByChore.values()).reduce((s, u) => s + u.count, 0);
    insights.push({
      id: 'friction',
      label: 'Correction Signals',
      value: `${totalUndos + recentManualUngroups}`,
      detail: 'Used to refine your chores',
      tone: 'accent',
    });
  }
  if (topDomains.length > 0) {
    insights.push({
      id: 'top-site',
      label: 'Top Site',
      value: topDomains[0].domain,
      detail: `${topDomains[0].openTabs} open · ${topDomains[0].recentVisits} visits`,
      tone: 'success',
    });
  }

  // 5. Generate new chore suggestions
  const choreSuggestions: DiscoveredChoreSuggestion[] = [];

  if (duplicateCount >= 2 && !activeTemplates.has('dedupe-tabs')) {
    choreSuggestions.push({
      id: 'sug-dedupe-tabs',
      source: 'pattern',
      title: installedTemplates.has('dedupe-tabs')
        ? 'Enable Duplicate Tab Sweeper'
        : 'Duplicate Tab Sweeper',
      reason: `You currently have ${duplicateCount} duplicate open tab${duplicateCount === 1 ? '' : 's'}.`,
      evidence: `${duplicateCount} exact duplicate URLs open right now`,
      icon: 'sweep',
      templateId: 'dedupe-tabs',
      draft: {
        name: 'Duplicate Tab Sweeper',
        icon: 'sweep',
        category: 'tabs',
        description: 'Closes exact duplicate open tabs while protecting active, pinned, and audible tabs.',
        prompt: 'Close exact duplicate http/https tabs keeping the active, pinned, audible, or most recently accessed copy.',
        permissions: ['tabs', 'idle'],
        schedule: { kind: 'interval', intervalMinutes: 30, waitForIdle: true },
        templateId: 'dedupe-tabs',
      },
    });
  }

  if (staleCount >= 5 && !installedTemplates.has('stale-tab-archiver')) {
    choreSuggestions.push({
      id: 'sug-stale-archiver',
      source: 'pattern',
      title: 'Archive Stale Tabs (24h+)',
      reason: `${staleCount} ungrouped tabs have been sitting untouched for over 24 hours.`,
      evidence: `${staleCount} stale tabs detected`,
      icon: 'hourglass',
      templateId: 'stale-tab-archiver',
      draft: {
        name: 'Stale Tab Archiver',
        icon: 'hourglass',
        category: 'tabs',
        description: 'Saves untouched tabs older than 24h to Chrome Reading List or a daily artifact before closing.',
        prompt: 'Archive ungrouped tabs untouched for more than 24 hours into a Markdown report via artifact_create and notify the user.',
        permissions: ['tabs', 'readingList', 'notifications'],
        schedule: { kind: 'daily', timeOfDay: '18:00', waitForIdle: true },
        templateId: 'stale-tab-archiver',
      },
    });
  }

  if (articleTabCount >= 3 && !installedTemplates.has('reading-list-collector')) {
    choreSuggestions.push({
      id: 'sug-reading-list',
      source: 'pattern',
      title: 'Reading List Collector',
      reason: `You have ${articleTabCount} open long-form article tabs waiting to be read.`,
      evidence: `${articleTabCount} article tabs open`,
      icon: 'reading-list',
      templateId: 'reading-list-collector',
      draft: {
        name: 'Reading List Collector',
        icon: 'reading-list',
        category: 'bookmarks',
        description: 'Collects unfinished article tabs into Chrome Reading List so your tab strip stays calm.',
        prompt: 'Save unfinished article tabs to Chrome Reading List via reading_list_add.',
        permissions: ['tabs', 'readingList'],
        schedule: { kind: 'daily', timeOfDay: '17:30', waitForIdle: true },
        templateId: 'reading-list-collector',
      },
    });
  }

  if (downloads.length >= 5 && !installedTemplates.has('download-organizer')) {
    choreSuggestions.push({
      id: 'sug-download-tracker',
      source: 'pattern',
      title: 'Download Tracker & Summary',
      reason: `You have ${downloads.length} recent completed downloads that can be auto-categorized into a daily digest.`,
      evidence: `${downloads.length} completed downloads`,
      icon: 'download',
      templateId: 'download-organizer',
      draft: {
        name: 'Download Tracker & Summary',
        icon: 'download',
        category: 'downloads',
        description: 'Logs completed downloads by category and saves a daily Markdown summary artifact.',
        prompt: 'Track completed downloads and write a daily Markdown summary via artifact_create.',
        permissions: ['downloads', 'notifications'],
        schedule: { kind: 'daily', timeOfDay: '19:00', waitForIdle: false },
        eventTriggers: ['downloads.onChanged'],
        templateId: 'download-organizer',
      },
    });
  }

  // Domain-cluster custom chore suggestion when a non-generic site has 4+ open tabs
  const heavyDomain = topDomains.find(
    (d) => d.openTabs >= 4 && !GENERIC_SKIP_DOMAINS.has(d.domain),
  );
  if (heavyDomain) {
    const alreadyCoversDomain = existingChores.some((c) =>
      c.name.toLowerCase().includes(heavyDomain.domain) ||
      c.prompt.toLowerCase().includes(heavyDomain.domain),
    );
    if (!alreadyCoversDomain) {
      choreSuggestions.push({
        id: `sug-domain-${heavyDomain.domain.replace(/[^a-z0-9]/g, '-')}`,
        source: 'pattern',
        title: `Tidy ${heavyDomain.domain} Tabs`,
        reason: `You have ${heavyDomain.openTabs} tabs open on ${heavyDomain.domain}. A dedicated 0-token chore can keep them grouped together automatically.`,
        evidence: `${heavyDomain.openTabs} open tabs on ${heavyDomain.domain}`,
        icon: 'tab-groups',
        draft: {
          name: `Group ${heavyDomain.domain} Tabs`,
          icon: 'tab-groups',
          category: 'tabs',
          description: `Automatically groups all unpinned ${heavyDomain.domain} tabs into one tidy group (0 tokens).`,
          prompt: `Whenever 2+ ungrouped tabs on ${heavyDomain.domain} are open, group them into a single "${heavyDomain.domain}" tab group without disturbing pinned or active tabs.`,
          permissions: ['tabs', 'tabGroups', 'idle'],
          schedule: { kind: 'interval', intervalMinutes: 20, waitForIdle: true },
          routine: {
            enabled: true,
            fallbackToAgent: false,
            runOnBoot: false,
            source: 'user',
            description: `Groups all unpinned ${heavyDomain.domain} tabs together at 0 tokens.`,
            code: `const target = ${JSON.stringify(heavyDomain.domain)};
const tabsRaw = await tools.tab_list({});
const tabs = (Array.isArray(tabsRaw) ? tabsRaw : []).filter(
  (t) => t && !t.incognito && !t.pinned && t.groupId <= 0 && (t.domain || '').toLowerCase() === target
);
if (tabs.length < 2) {
  return { handled: true, summary: \`Only \${tabs.length} ungrouped \${target} tab(s) open.\` };
}
const byWin = new Map();
for (const t of tabs) {
  const arr = byWin.get(t.windowId) || [];
  arr.push(t.id);
  byWin.set(t.windowId, arr);
}
const groups = Array.from(byWin.entries()).map(([windowId, tabIds]) => ({
  windowId,
  tabIds,
  title: target,
  color: 'blue',
}));
await tools.tab_group({ groups, toastMessage: \`Grouped \${tabs.length} \${target} tabs\` });
return { handled: true, summary: \`Grouped \${tabs.length} \${target} tabs.\` };`,
          },
        },
      });
    }
  }

  // 6. Self-learning advice suggestions for existing chores
  const adviceSuggestions: DiscoveredAdviceSuggestion[] = [];
  const hasAdvice = (chore: Chore, text: string): boolean => {
    const lower = text.trim().toLowerCase();
    return (
      (chore.adviceLog ?? []).some((a) => a.text.trim().toLowerCase() === lower) ||
      (chore.pendingLearnings ?? []).some((p) => p.text.trim().toLowerCase() === lower)
    );
  };

  // From undo friction signals
  for (const friction of undoByChore.values()) {
    const chore = existingChores.find((c) => c.id === friction.choreId);
    if (!chore) continue;
    const topDomainEntry = Array.from(friction.domains.entries()).sort((a, b) => b[1] - a[1])[0];
    if (topDomainEntry) {
      const ruleText = `Never modify or group ${topDomainEntry[0]} tabs.`;
      if (!hasAdvice(chore, ruleText)) {
        adviceSuggestions.push({
          id: `adv-undo-${chore.id}-${topDomainEntry[0]}`,
          source: 'pattern',
          choreId: chore.id,
          choreName: chore.name,
          text: ruleText,
          reason: `You undid "${chore.name}" ${friction.count} time${friction.count === 1 ? '' : 's'} involving ${topDomainEntry[0]}.`,
          evidence: `${friction.count} undo event${friction.count === 1 ? '' : 's'}`,
        });
      }
    } else if (friction.count >= 2) {
      const ruleText = 'Be more conservative on automatic runs — ask via Dry Run or leave ambiguous tabs untouched.';
      if (!hasAdvice(chore, ruleText)) {
        adviceSuggestions.push({
          id: `adv-undo-gen-${chore.id}`,
          source: 'pattern',
          choreId: chore.id,
          choreName: chore.name,
          text: ruleText,
          reason: `You undid "${chore.name}" ${friction.count} times recently.`,
          evidence: `${friction.count} undo events in 14d`,
        });
      }
    }
  }

  // From Sorting Hat excludedDomains memory
  for (const chore of existingChores) {
    const mem = choreMemoryById[chore.id] as { excludedDomains?: unknown } | undefined;
    const excluded = Array.isArray(mem?.excludedDomains)
      ? mem!.excludedDomains.filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
      : [];
    for (const dom of excluded.slice(0, 3)) {
      const ruleText = `Never group or move ${dom} tabs.`;
      if (!hasAdvice(chore, ruleText)) {
        adviceSuggestions.push({
          id: `adv-mem-${chore.id}-${dom}`,
          source: 'pattern',
          choreId: chore.id,
          choreName: chore.name,
          text: ruleText,
          reason: `Sorting Hat observed you manually ungrouping ${dom} tabs repeatedly.`,
          evidence: `In excludedDomains memory`,
        });
      }
    }
  }

  return {
    analyzedAt: now,
    insights,
    choreSuggestions,
    adviceSuggestions,
    distilledSummary: {
      openTabs: tabs.length,
      ungroupedTabs: ungroupedCount,
      duplicateUrls: duplicateCount,
      staleTabsOver24h: staleCount,
      topDomains,
      groupTitles: groups.map((g) => g.title || '').filter(Boolean).slice(0, 12),
      recentDownloadsCount: downloads.length,
      unreadReadingListCount: snapshot.unreadReadingListCount ?? 0,
      undoFriction: Array.from(undoByChore.values()).map((u) => ({
        choreName: u.choreName,
        count: u.count,
        domains: Array.from(u.domains.keys()).slice(0, 5),
      })),
      existingChoreNames: existingChores.map((c) => c.name),
    },
  };
}

/**
 * Persists a lightweight interaction signal locally (bounded ring buffer).
 */
export async function recordInteractionSignal(
  signal: Omit<InteractionSignal, 'id' | 'at'> & { at?: number },
): Promise<InteractionSignal> {
  const entry: InteractionSignal = {
    id: `sig-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    at: signal.at ?? Date.now(),
    kind: signal.kind,
    ...(signal.choreId ? { choreId: signal.choreId } : {}),
    ...(signal.choreName ? { choreName: signal.choreName } : {}),
    ...(signal.toolName ? { toolName: signal.toolName } : {}),
    ...(signal.label ? { label: signal.label.slice(0, 160) } : {}),
    ...(signal.groupTitle ? { groupTitle: signal.groupTitle.slice(0, 80) } : {}),
    ...(Array.isArray(signal.domains) && signal.domains.length > 0
      ? { domains: signal.domains.slice(0, 6) }
      : {}),
  };

  try {
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      await withKeyLock(INTERACTION_SIGNALS_LOCK, async () => {
        const stored = await chrome.storage.local.get(INTERACTION_SIGNALS_KEY);
        const list = Array.isArray(stored[INTERACTION_SIGNALS_KEY])
          ? (stored[INTERACTION_SIGNALS_KEY] as InteractionSignal[])
          : [];
        list.push(entry);
        if (list.length > MAX_SIGNALS) {
          list.splice(0, list.length - MAX_SIGNALS);
        }
        await chrome.storage.local.set({ [INTERACTION_SIGNALS_KEY]: list });
      });
    }
  } catch {
    // Ignore storage failures for passive telemetry
  }

  return entry;
}

export async function listInteractionSignals(): Promise<InteractionSignal[]> {
  try {
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      const stored = await chrome.storage.local.get(INTERACTION_SIGNALS_KEY);
      return Array.isArray(stored[INTERACTION_SIGNALS_KEY])
        ? (stored[INTERACTION_SIGNALS_KEY] as InteractionSignal[])
        : [];
    }
  } catch {
    // ignore
  }
  return [];
}

/**
 * Given an undone chore action and historical signals, decides whether to
 * propose a self-learning rule right onto that chore.
 */
export function deriveUndoLearningSuggestion(
  undoneAction: { choreId?: string; choreName?: string; label?: string; detail?: string },
  priorSignals: InteractionSignal[],
): { text: string; reason: string; evidence: string } | null {
  if (!undoneAction.choreId) return null;
  const domains = extractDomainsFromText(`${undoneAction.label || ''} ${undoneAction.detail || ''}`);
  if (domains.length > 0) {
    const dom = domains[0];
    return {
      text: `Never modify or group ${dom} tabs.`,
      reason: `You undid "${undoneAction.choreName || 'this chore'}" on ${dom}.`,
      evidence: undoneAction.label || `Undid action on ${dom}`,
    };
  }
  const sameChoreUndos = priorSignals.filter(
    (s) => s.kind === 'chore-undo' && s.choreId === undoneAction.choreId,
  ).length;
  if (sameChoreUndos >= 1) {
    return {
      text: 'Leave ambiguous or borderline tabs untouched on automatic runs.',
      reason: `You undid "${undoneAction.choreName || 'this chore'}" ${sameChoreUndos + 1} times recently.`,
      evidence: undoneAction.label || 'Repeated undo',
    };
  }
  return null;
}
