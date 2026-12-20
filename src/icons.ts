/**
 * Custom Geometric SVG Icon System for Chores
 *
 * All icons are hand-crafted 24x24 vector SVGs using clean 1.8px rounded strokes
 * (zero emojis anywhere in the extension UI).
 *
 * Includes:
 *   - 16 named Chore Badge Icons (`CHORE_ICONS`) with subtle accent tint palettes
 *   - 13 monochrome UI Action Icons (`UI_ICONS`) using `currentColor`
 *   - Safe migration helper (`normalizeChoreIcon`) mapping legacy/unknown values
 */

export const CHORE_ICON_IDS = [
  'sorting-hat',
  'sweep',
  'tab-groups',
  'hourglass',
  'bookmark',
  'bookmark-audit',
  'reading-list',
  'sunrise',
  'download',
  'calendar',
  'sparkles',
  'bolt',
  'tabs',
  'shield',
  'search',
  'workflow',
] as const;

export type ChoreIconId = (typeof CHORE_ICON_IDS)[number];

export interface ChoreIconDef {
  id: ChoreIconId;
  label: string;
  /** Subtle tint palette key applied to the icon badge container. */
  tone: 'indigo' | 'emerald' | 'amber' | 'sky' | 'rose' | 'violet' | 'slate';
  /** Inner SVG markup rendered inside a 24x24 viewBox. */
  body: string;
}

export const CHORE_ICONS: Record<ChoreIconId, ChoreIconDef> = {
  'sorting-hat': {
    id: 'sorting-hat',
    label: 'Sorting Hat',
    tone: 'indigo',
    body: `
      <path d="M4 18.5c4.5 1.3 11.5 1.3 16 0" />
      <path d="M6.5 18.2 10.2 7.4c.5-1.5 2.4-2 3.5-.9l1.3 1.3c.6.6 1.5.5 2-.1l.6-.7" />
      <path d="M17.5 18.2 14.3 9.2" />
      <path d="M9 14.2c1.8.6 4.2.6 6 0" />
      <path d="M18.5 5v2.4M17.3 6.2h2.4" />
    `,
  },
  sweep: {
    id: 'sweep',
    label: 'Sweep',
    tone: 'emerald',
    body: `
      <path d="M19 4 11.5 11.5" />
      <path d="M9.5 10.5 13.5 14.5" />
      <path d="M9.8 11.2 4.5 16.5c-.6.6-.4 1.6.3 2l3.8 1.8c.7.3 1.5.2 2-.4l3.6-4.4" />
      <path d="M6.8 18.8 9 16.5" />
      <path d="M15.5 18.5h4.5M17 15.5h3" />
    `,
  },
  'tab-groups': {
    id: 'tab-groups',
    label: 'Tab Groups',
    tone: 'sky',
    body: `
      <rect x="3" y="5" width="18" height="14" rx="2.5" />
      <path d="M3 10h18" />
      <path d="M9 5v5" />
      <path d="M15 5v5" />
      <path d="M7 14h4M13.5 14h3.5" />
    `,
  },
  hourglass: {
    id: 'hourglass',
    label: 'Timer',
    tone: 'amber',
    body: `
      <path d="M6.5 3.5h11M6.5 20.5h11" />
      <path d="M8 3.5v3.2c0 1.4.7 2.7 1.9 3.5L12 11.6l2.1-1.4c1.2-.8 1.9-2.1 1.9-3.5V3.5" />
      <path d="M8 20.5v-3.2c0-1.4.7-2.7 1.9-3.5L12 12.4l2.1 1.4c1.2.8 1.9 2.1 1.9 3.5v3.2" />
      <path d="M10 18.2h4" />
    `,
  },
  bookmark: {
    id: 'bookmark',
    label: 'Bookmark',
    tone: 'violet',
    body: `
      <path d="M6.5 4.5A1.5 1.5 0 0 1 8 3h8a1.5 1.5 0 0 1 1.5 1.5V20l-5.5-3.6L6.5 20V4.5Z" />
      <path d="M9.7 9.5 11.3 11l3-3" />
    `,
  },
  'bookmark-audit': {
    id: 'bookmark-audit',
    label: 'Duplicate Audit',
    tone: 'rose',
    body: `
      <rect x="4" y="4" width="11" height="13" rx="2" />
      <path d="M9 20h9a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3" />
      <path d="M7.5 8.5h4M7.5 12h4" />
    `,
  },
  'reading-list': {
    id: 'reading-list',
    label: 'Reading List',
    tone: 'sky',
    body: `
      <path d="M3.5 6.5A2.5 2.5 0 0 1 6 4h4.5A2.5 2.5 0 0 1 13 6.5V19a2 2 0 0 0-2-2H3.5V6.5Z" />
      <path d="M20.5 6.5A2.5 2.5 0 0 0 18 4h-2.5A2.5 2.5 0 0 0 13 6.5V19a2 2 0 0 1 2-2h5.5V6.5Z" />
      <path d="M6.5 8.5h3M6.5 12h3" />
    `,
  },
  sunrise: {
    id: 'sunrise',
    label: 'Daily Digest',
    tone: 'amber',
    body: `
      <path d="M3.5 17.5h17" />
      <path d="M7 17.5a5 5 0 0 1 10 0" />
      <path d="M12 5.5v3" />
      <path d="M6.2 8.2 8.3 10.3" />
      <path d="M17.8 8.2 15.7 10.3" />
      <path d="M6.5 20.5h11" />
    `,
  },
  download: {
    id: 'download',
    label: 'Downloads',
    tone: 'emerald',
    body: `
      <path d="M12 4v10.5" />
      <path d="M8.2 10.8 12 14.6l3.8-3.8" />
      <path d="M4.5 15.5v2.5A2 2 0 0 0 6.5 20h11a2 2 0 0 0 2-2v-2.5" />
    `,
  },
  calendar: {
    id: 'calendar',
    label: 'Weekly Review',
    tone: 'indigo',
    body: `
      <rect x="3.5" y="5" width="17" height="15.5" rx="2.5" />
      <path d="M3.5 10h17" />
      <path d="M8 3v3.5M16 3v3.5" />
      <path d="M9.2 15.2 11 17l3.8-3.8" />
    `,
  },
  sparkles: {
    id: 'sparkles',
    label: 'Spark',
    tone: 'indigo',
    body: `
      <path d="M12 3.5 13.9 9.1 19.5 11 13.9 12.9 12 18.5 10.1 12.9 4.5 11 10.1 9.1 12 3.5Z" />
      <path d="M18.5 4v3M17 5.5h3" />
      <path d="M6 16.5v2.4M4.8 17.7h2.4" />
    `,
  },
  bolt: {
    id: 'bolt',
    label: 'Fast Script',
    tone: 'emerald',
    body: `
      <path d="M13 3 5.5 13.2h6L10.8 21 18.5 10.8h-6L13 3Z" />
    `,
  },
  tabs: {
    id: 'tabs',
    label: 'Tabs',
    tone: 'slate',
    body: `
      <rect x="3.5" y="5.5" width="17" height="13" rx="2.5" />
      <path d="M3.5 10h17" />
      <path d="M10.5 5.5V10" />
    `,
  },
  shield: {
    id: 'shield',
    label: 'Guard',
    tone: 'emerald',
    body: `
      <path d="M12 3.5 5 6.3v5.4c0 4.5 3 7.6 7 8.8 4-1.2 7-4.3 7-8.8V6.3L12 3.5Z" />
      <path d="M9.2 12.2 11.1 14.1 15 10.2" />
    `,
  },
  search: {
    id: 'search',
    label: 'Inspect',
    tone: 'sky',
    body: `
      <circle cx="10.8" cy="10.8" r="6.3" />
      <path d="M15.6 15.6 20 20" />
      <path d="M10.8 8.3v5M8.3 10.8h5" />
    `,
  },
  workflow: {
    id: 'workflow',
    label: 'Workflow',
    tone: 'violet',
    body: `
      <circle cx="6" cy="6.5" r="2.5" />
      <circle cx="18" cy="6.5" r="2.5" />
      <circle cx="12" cy="17.5" r="2.5" />
      <path d="M8.5 6.5h7" />
      <path d="M7.3 8.7 10.7 15.3" />
      <path d="M16.7 8.7 13.3 15.3" />
    `,
  },
};

export type UiIconId =
  | 'play'
  | 'flask'
  | 'undo'
  | 'sparkles'
  | 'bolt'
  | 'cpu'
  | 'keyboard'
  | 'document'
  | 'settings'
  | 'close'
  | 'panel'
  | 'plus'
  | 'check'
  | 'mic'
  | 'mic-stop'
  | 'image'
  | 'copy'
  | 'download'
  | 'terminal'
  | 'refresh'
  | 'more'
  | 'compass';

const UI_ICON_BODIES: Record<UiIconId, string> = {
  play: `<path d="M7.5 5.5 18 12 7.5 18.5V5.5Z" fill="currentColor" stroke="none" />`,
  flask: `
    <path d="M9.5 3.5h5" />
    <path d="M10.5 3.5v5.2L5.6 17.5A2 2 0 0 0 7.3 20.5h9.4a2 2 0 0 0 1.7-3L13.5 8.7V3.5" />
    <path d="M8.2 15h7.6" />
  `,
  undo: `
    <path d="M9 7 4.5 11.5 9 16" />
    <path d="M5 11.5h9.5a4.5 4.5 0 1 1 0 9H12" />
  `,
  sparkles: `
    <path d="M12 3.5 13.9 9.1 19.5 11 13.9 12.9 12 18.5 10.1 12.9 4.5 11 10.1 9.1 12 3.5Z" />
    <path d="M18.5 4v3M17 5.5h3" />
  `,
  bolt: `<path d="M13 3 5.5 13.2h6L10.8 21 18.5 10.8h-6L13 3Z" />`,
  cpu: `
    <rect x="6.5" y="6.5" width="11" height="11" rx="2" />
    <rect x="10" y="10" width="4" height="4" rx="0.5" />
    <path d="M9.5 3.5v3M14.5 3.5v3M9.5 17.5v3M14.5 17.5v3M3.5 9.5h3M3.5 14.5h3M17.5 9.5h3M17.5 14.5h3" />
  `,
  keyboard: `
    <rect x="3" y="6" width="18" height="12" rx="2.5" />
    <path d="M7 10h.01M10.5 10h.01M14 10h.01M17.5 10h.01M8 14h8" />
  `,
  document: `
    <path d="M6.5 3.5h7.5l4.5 4.5v12.5a1.5 1.5 0 0 1-1.5 1.5h-10.5A1.5 1.5 0 0 1 5 20.5V5a1.5 1.5 0 0 1 1.5-1.5Z" />
    <path d="M14 3.5V8h4.5" />
    <path d="M8.5 12.5h7M8.5 16h5" />
  `,
  settings: `
    <circle cx="12" cy="12" r="3" />
    <path d="M12 3.5v2M12 18.5v2M4.9 7.9l1.7 1M17.4 15.1l1.7 1M4.9 16.1l1.7-1M17.4 8.9l1.7-1" />
    <circle cx="12" cy="12" r="7" stroke-dasharray="3.5 2" />
  `,
  close: `<path d="M6.5 6.5 17.5 17.5M17.5 6.5 6.5 17.5" />`,
  panel: `
    <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
    <path d="M14 4.5v15" />
  `,
  plus: `<path d="M12 5.5v13M5.5 12h13" />`,
  check: `<path d="M5.5 12.5 10 17l8.5-9.5" />`,
  mic: `
    <rect x="9" y="3.5" width="6" height="10.5" rx="3" />
    <path d="M6 11.5a6 6 0 0 0 12 0" />
    <path d="M12 17.5v3M8.5 20.5h7" />
  `,
  'mic-stop': `
    <circle cx="12" cy="12" r="8.5" />
    <rect x="9" y="9" width="6" height="6" rx="1" fill="currentColor" stroke="none" />
  `,
  image: `
    <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
    <circle cx="9" cy="9.5" r="1.5" />
    <path d="M20.5 15.5 15.8 11 7 19.5" />
  `,
  copy: `
    <rect x="9" y="9" width="11" height="11" rx="2" />
    <path d="M5 15H4.5A1.5 1.5 0 0 1 3 13.5v-9A1.5 1.5 0 0 1 4.5 3h9A1.5 1.5 0 0 1 15 4.5V5" />
  `,
  download: `
    <path d="M12 4v11" />
    <path d="M8 11l4 4 4-4" />
    <path d="M4.5 16.5v2A1.5 1.5 0 0 0 6 20h12a1.5 1.5 0 0 0 1.5-1.5v-2" />
  `,
  terminal: `
    <rect x="3" y="4.5" width="18" height="15" rx="2.5" />
    <path d="M7.5 10l3 2.5-3 2.5" />
    <path d="M12.5 15h4" />
  `,
  refresh: `
    <path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3" />
    <path d="M19.5 4.5v3.8h-3.8" />
  `,
  more: `<circle cx="6" cy="12" r="1.5" fill="currentColor" stroke="none" /><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none" /><circle cx="18" cy="12" r="1.5" fill="currentColor" stroke="none" />`,
  compass: `<circle cx="12" cy="12" r="8.5" /><path d="M15.5 8.5 13.5 13.5 8.5 15.5 10.5 10.5 15.5 8.5Z" />`,
};

const LEGACY_EMOJI_MAP: Record<string, ChoreIconId> = {
  '🪄': 'sorting-hat',
  '🧹': 'sweep',
  '🗂️': 'tab-groups',
  '🗂': 'tab-groups',
  '🕰️': 'hourglass',
  '🕰': 'hourglass',
  '🔖': 'bookmark',
  '📑': 'bookmark-audit',
  '📚': 'reading-list',
  '🌅': 'sunrise',
  '📥': 'download',
  '🗓️': 'calendar',
  '🗓': 'calendar',
  '✨': 'sparkles',
  '⚡': 'bolt',
  '🛡️': 'shield',
  '🛡': 'shield',
  '🔍': 'search',
};

const CHORE_ICON_ID_SET = new Set<string>(CHORE_ICON_IDS);

export function normalizeChoreIcon(raw?: string): ChoreIconId {
  if (typeof raw !== 'string') return 'sparkles';
  const trimmed = raw.trim();
  if (CHORE_ICON_ID_SET.has(trimmed)) {
    return trimmed as ChoreIconId;
  }
  if (LEGACY_EMOJI_MAP[trimmed]) {
    return LEGACY_EMOJI_MAP[trimmed];
  }
  return 'sparkles';
}

export function getChoreIconDef(raw?: string): ChoreIconDef {
  return CHORE_ICONS[normalizeChoreIcon(raw)];
}

/**
 * Renders a standalone custom SVG icon for a chore.
 */
export function renderChoreIconSvg(iconId?: string, size = 18): string {
  const def = getChoreIconDef(iconId);
  return `<svg class="custom-icon" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${def.body}</svg>`;
}

/**
 * Renders a styled tinted tile containing the chore's custom SVG icon.
 */
export function renderChoreIconTile(iconId?: string, size = 18): string {
  const def = getChoreIconDef(iconId);
  return `<div class="chore-icon-tile tone-${def.tone}" aria-hidden="true">${renderChoreIconSvg(def.id, size)}</div>`;
}

/**
 * Renders an inline monochrome custom SVG icon for UI buttons, pills, and tabs.
 */
export function renderUiIcon(id: UiIconId, size = 14): string {
  const body = UI_ICON_BODIES[id] || UI_ICON_BODIES.sparkles;
  return `<svg class="ui-icon" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}
