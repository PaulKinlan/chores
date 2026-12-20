/**
 * Tool registry keyed by Chrome permission.
 *
 * Each permission the manifest declares (or the user grants optionally at
 * runtime) unlocks a set of tools. The agent loop is given only those the
 * manifest actually grants — a permission declaration is a capability
 * declaration, full stop. That's the contract the browser already enforces;
 * we just pass it through to the prompt.
 */

import { obj } from '@earendil-works/pi-schema';
import {
  defineTool,
  toPiAgentTools,
  type ToolDefinition,
  type ToolRegistry,
} from './define';
import { getStaticConfig } from '../config';
import { tabList } from './tab-list';
import { tabClose } from './tab-close';
import { tabOpen } from './tab-open';
import { tabFocus } from './tab-focus';
import { tabNavigate } from './tab-navigate';
import { tabDuplicate } from './tab-duplicate';
import { tabMove } from './tab-move';
import { tabMute } from './tab-mute';
import { tabPin } from './tab-pin';
import { tabGroup } from './tab-group';
import { tabGroupList } from './tab-group-list';
import { tabUngroup } from './tab-ungroup';
import { tabRead, capturePage } from './tab-read';
import {
  findElements,
  clickElement,
  typeText,
  selectOption,
  scrollPage,
  waitForPage,
  extractTables,
} from './page-action';
import { tabScreenshot } from './tab-screenshot';
import { actionToast, actionHistory, actionUndo } from './action-toast';
import { idleQuery } from './idle-query';
import { notificationShow } from './notification-show';
import { bookmarkSearch } from './bookmark-search';
import { bookmarkAdd } from './bookmark-add';
import { bookmarkList } from './bookmark-list';
import { bookmarkRemove } from './bookmark-remove';
import { historySearch } from './history-search';
import { storageGet } from './storage-get';
import { storageSet } from './storage-set';
import { opfsRead } from './opfs-read';
import { opfsWrite } from './opfs-write';
import { opfsList } from './opfs-list';
import { alarmSet } from './alarm-set';
import { alarmList } from './alarm-list';
import { alarmClear } from './alarm-clear';
import { windowList } from './window-list';
import { windowCreate } from './window-create';
import { windowClose } from './window-close';
import { windowFocus } from './window-focus';
import { windowResize } from './window-resize';
import { downloadFile } from './download-file';
import { downloadList } from './download-list';
import { contextMenuCreate } from './context-menu-create';
import { contextMenuUpdate } from './context-menu-update';
import { contextMenuRemove } from './context-menu-remove';
import { contextMenuList } from './context-menu-list';
import { readingListAdd } from './reading-list-add';
import { readingListQuery } from './reading-list-query';
import { clipboardWrite } from './clipboard-write';
import { artifactCreate } from './artifact-create';
import { uiUpdate } from './ui-update';
import {
  sessionsRecent,
  sessionsRestore,
  topSitesGet,
  cookiesGet,
  cookiesSet,
  cookiesRemove,
  browsingDataRemove,
  pageCaptureMhtml,
  browserSearch,
  ttsSpeak,
  ttsStop,
  powerKeepAwake,
  extensionsList,
  webNavigationFrames,
  systemCpuInfo,
  systemMemoryInfo,
  systemStorageInfo,
  systemDisplayInfo,
} from './browser-extra';
import { codeMode, codeScripts } from './code-mode';
import { choreSaveRoutine } from './chore-save-routine';
import { choreRecordLearning } from './chore-record-learning';
import { chromeDiscover, chromeCall, permissionRequestPrompt } from './chrome-api';
import { discoverChromeApis, invokeChromeApi } from '../chrome-bridge';

/**
 * Map Chrome permission → tools it unlocks.
 */
const TOOLS_BY_PERMISSION: Record<string, ToolRegistry> = {
  __always__: {
    code_mode: codeMode,
    code_scripts: codeScripts,
    chore_save_routine: choreSaveRoutine,
    chore_record_learning: choreRecordLearning,
    chrome_discover: chromeDiscover,
    chrome_call: chromeCall,
    permission_request: permissionRequestPrompt,
    storage_get: storageGet,
    storage_set: storageSet,
    opfs_read: opfsRead,
    opfs_write: opfsWrite,
    opfs_list: opfsList,
    artifact_create: artifactCreate,
    ui_update: uiUpdate,
    action_history: actionHistory,
    action_undo: actionUndo,
    window_list: windowList,
    window_create: windowCreate,
    window_close: windowClose,
    window_focus: windowFocus,
    window_resize: windowResize,
  },
  tabs: {
    tab_list: tabList,
    tab_close: tabClose,
    tab_open: tabOpen,
    tab_focus: tabFocus,
    tab_navigate: tabNavigate,
    tab_duplicate: tabDuplicate,
    tab_move: tabMove,
    tab_mute: tabMute,
    tab_pin: tabPin,
    action_toast: actionToast,
  },
  tabGroups: {
    tab_group: tabGroup,
    tab_group_list: tabGroupList,
    tab_ungroup: tabUngroup,
  },
  scripting: {
    tab_read: tabRead,
    capture_page: capturePage,
    find_elements: findElements,
    click_element: clickElement,
    type_text: typeText,
    select_option: selectOption,
    scroll_page: scrollPage,
    wait_for: waitForPage,
    extract_tables: extractTables,
    tab_screenshot: tabScreenshot,
  },
  idle: {
    idle_query: idleQuery,
  },
  notifications: {
    notification_show: notificationShow,
  },
  bookmarks: {
    bookmark_search: bookmarkSearch,
    bookmark_add: bookmarkAdd,
    bookmark_list: bookmarkList,
    bookmark_remove: bookmarkRemove,
  },
  history: {
    history_search: historySearch,
  },
  alarms: {
    alarm_set: alarmSet,
    alarm_list: alarmList,
    alarm_clear: alarmClear,
  },
  downloads: {
    download_file: downloadFile,
    download_list: downloadList,
  },
  contextMenus: {
    context_menu_create: contextMenuCreate,
    context_menu_update: contextMenuUpdate,
    context_menu_remove: contextMenuRemove,
    context_menu_list: contextMenuList,
  },
  readingList: {
    reading_list_add: readingListAdd,
    reading_list_query: readingListQuery,
  },
  clipboardWrite: {
    clipboard_write: clipboardWrite,
  },
  sessions: {
    sessions_recent: sessionsRecent,
    sessions_restore: sessionsRestore,
  },
  topSites: {
    top_sites: topSitesGet,
  },
  cookies: {
    cookies_get: cookiesGet,
    cookies_set: cookiesSet,
    cookies_remove: cookiesRemove,
  },
  browsingData: {
    browsing_data_remove: browsingDataRemove,
  },
  pageCapture: {
    page_capture_mhtml: pageCaptureMhtml,
  },
  search: {
    browser_search: browserSearch,
  },
  tts: {
    tts_speak: ttsSpeak,
    tts_stop: ttsStop,
  },
  power: {
    power_keep_awake: powerKeepAwake,
  },
  management: {
    extensions_list: extensionsList,
  },
  webNavigation: {
    web_navigation_frames: webNavigationFrames,
  },
  'system.cpu': {
    system_cpu_info: systemCpuInfo,
  },
  'system.memory': {
    system_memory_info: systemMemoryInfo,
  },
  'system.storage': {
    system_storage_info: systemStorageInfo,
  },
  'system.display': {
    system_display_info: systemDisplayInfo,
  },
};

function isApiAvailable(perm: string): boolean {
  if (perm === '__always__') return true;
  if (perm === 'clipboardWrite') {
    return typeof chrome?.offscreen?.createDocument === 'function';
  }
  const parts = perm.split('.');
  let obj: any = chrome;
  for (const part of parts) {
    if (!obj || typeof obj !== 'object' || !(part in obj) || obj[part] === undefined) {
      return false;
    }
    obj = obj[part];
  }
  return true;
}

/**
 * Compact core tools always exposed in smart-scoped LLM runs.
 * All other granted Chrome APIs remain accessible via `chrome_discover`,
 * `chrome_call`, and `code_mode` (which always gets the full tool registry).
 */
const CORE_ALWAYS_TOOLS = new Set<string>([
  'code_mode',
  'chore_save_routine',
  'chore_record_learning',
  'chrome_discover',
  'chrome_call',
  'storage_get',
  'storage_set',
]);

const ALWAYS_TOOL_SCOPE_PATTERNS: Record<string, RegExp> = {
  code_scripts: /\b(?:code_scripts|saved\s+scripts?|saved\s+routines?|reusable\s+scripts?)\b/i,
  permission_request: /\b(?:permission_request|request\s+(?:optional\s+)?permissions?|missing\s+permission)\b/i,
  opfs_read: /\b(?:opfs|local\s+file|read\s+file)\b|opfs_/i,
  opfs_write: /\b(?:opfs|write\s+file|save\s+file)\b|opfs_/i,
  opfs_list: /\b(?:opfs|list\s+files?)\b|opfs_/i,
  artifact_create: /\b(?:artifacts?|digest|report|summary|markdown|weekly\s+review|daily\s+review|save\s+note)\b|artifact_create/i,
  ui_update: /\b(?:ui_update|dashboard|widget|dynamic\s+ui)\b/i,
  action_history: /\b(?:action_history|action\s+history|undo\s+log)\b/i,
  action_undo: /\b(?:action_undo|undo\s+(?:last|action))\b/i,
};

const TAB_LIST_SCOPE_RE =
  /\b(?:tabs?|pages?|urls?|windows?|tab\s*groups?|browsers?|domains?|articles?|browsing)\b|tab_/i;

const TAB_READ_SCOPE_RE =
  /\b(?:tabs?|pages?|urls?|articles?|scrape|summariz\w*|summaris\w*|extract|sentiment|reading\s+time|page\s+content|selected\s+text|selection|browsing)\b|tab_read|read_page/i;

const TAB_MANAGEMENT_GENERAL_RE =
  /\b(?:tab\s*(?:manager|organizer|hygiene|cleanup|triage|sorter|sorting)|manage\s*tabs?|organize\s*tabs?|sorting\s*hat|workspace\s*tabs?)\b/i;

const TAB_TOOL_KEYWORDS: Record<string, RegExp> = {
  tab_close:
    /\b(?:close\s+(?:the\s+|all\s+|non-pinned\s+|stale\s+|duplicate\s+|distract\w*\s+|idle\s+)?tabs?|closing\s+tabs?|dedupe\s+tabs?|stale\s+tabs?|distraction\s+domain|prune\s+tabs?)\b|tab_close/i,
  tab_open:
    /\b(?:open\s+(?:a\s+|the\s+)?(?:new\s+)?tab|new\s+tab|create\s+(?:a\s+)?tab|reopen\s+tab|launch\s+tab)\b|tab_open/i,
  tab_focus:
    /\b(?:focus\s+(?:a\s+|the\s+)?tab|switch\s+(?:to\s+)?(?:a\s+|the\s+)?tab|activate\s+(?:a\s+|the\s+)?tab|bring\s+tab\s+to\s+front)\b|tab_focus/i,
  tab_navigate:
    /\b(?:navigate\s+(?:a\s+|the\s+)?tab|redirect\s+(?:a\s+|the\s+)?tab|load\s+url\s+in\s+tab)\b|tab_navigate/i,
  tab_duplicate: /\b(?:duplicate\s+(?:a\s+|the\s+)?tab|clone\s+tab)\b|tab_duplicate/i,
  tab_move:
    /\b(?:move\s+(?:a\s+|the\s+)?tabs?|reorder\s+tabs?|rearrange\s+tabs?|sort\s+tabs?)\b|tab_move/i,
  tab_mute: /\b(?:mute|unmute)\s+(?:a\s+|the\s+)?tabs?\b|tab_mute/i,
  tab_pin:
    /\b(?:auto[- ]?pin|pin(?:ned|ning)?\s+(?:a\s+|the\s+|favorite\s+|favourite\s+)?tabs?|unpin\s+tabs?|automatically\s+pinned|manage\s+pins)\b|tab_pin/i,
};

const CAPTURE_PAGE_RE =
  /\b(?:full\s+page\s+html|raw\s+html|page\s+html\s+snapshot|chrome\.scripting)\b|capture_page/i;

const TAB_SCREENSHOT_RE =
  /\b(?:screenshots?|screen\s*shots?|photo\s+album|captureVisibleTab)\b|tab_screenshot/i;

const PAGE_ACTION_DOM_TOOLS = new Set<string>([
  'find_elements',
  'click_element',
  'type_text',
  'select_option',
  'scroll_page',
  'wait_for',
  'extract_tables',
]);

const PAGE_ACTION_DOM_RE =
  /\b(?:click\s+(?:the|a|on)|fill\s+(?:in|out)|type\s+(?:text|into)|select\s+option|scroll\s+(?:the\s+)?page|css\s+selector|queryselector|dom\s+elements?|extract\s+tables?|web\s+form|submit\s+(?:the\s+)?form|page\s+elements?|interact\s+with\s+(?:the\s+)?page)\b|find_elements|click_element|type_text|select_option|scroll_page|wait_for|extract_tables/i;

const WINDOW_TOOLS_RE =
  /\b(?:new\s+window|close\s+window|resize\s+window|focus\s+window|popup\s+window|list\s+windows)\b|window_(?:list|create|close|focus|resize)/i;

const BUCKET_SCOPE_PATTERNS: Record<string, RegExp> = {
  tabGroups:
    /\b(?:tab\s*groups?|tabgroups?|ungroup|group\s+(?:open\s+|related\s+)?tabs?|group\s+tabs?\s+by|tab\s+clusters?|sorting\s*hat)\b|tab_group/i,
  idle: /\b(?:user\s+is\s+idle|idle\s+for|idle\s+state|idle\.onStateChanged|chrome\.idle|inactivity|afk)\b|idle_query|`idle`/i,
  notifications:
    /\b(?:notif\w*|desktop\s+alert|show\s+an?\s+alert|remind\s+the\s+user)\b|notification_show|`notifications`/i,
  bookmarks: /\b(?:bookmarks?|bookmarked|bookmarking|bookmarks\s+bar)\b|bookmark_|`bookmarks`/i,
  history:
    /\b(?:browsing\s+history|browser\s+history|visit(?:ed)?\s+history|recently\s+visited|daily\s+summary|chrome\.history)\b|history_search|`history`/i,
  alarms:
    /\b(?:set\s+an?\s+alarm|create\s+an?\s+alarm|clear\s+(?:an?\s+)?alarm|one-shot\s+alarm|chrome\.alarms|snooze|timers?)\b|alarm_(?:set|list|clear)/i,
  downloads: /\b(?:downloads?|downloaded|downloading|downloads\.onCreated)\b|download_|`downloads`/i,
  contextMenus:
    /\b(?:context\s*menus?|contextmenus?|right[- ]click|menu\s*item|contextMenus\.onClicked)\b|context_menu_|`contextMenus`/i,
  readingList:
    /\b(?:reading\s*list|readinglist|read\s*(?:it\s*)?later)\b|reading_list_|`readingList`/i,
  clipboardWrite: /\b(?:clipboard|copy\s+(?:to|the|it)|copied\s+to\s+clipboard|paste)\b|clipboard_write|`clipboardWrite`/i,
  sessions:
    /\b(?:recently\s+closed|restore\s+(?:tab|session|from)|reopen\s+(?:closed|tab)|chrome\.sessions)\b|sessions_|`sessions`/i,
  topSites: /\b(?:top\s*sites?|topsites|most\s*visited|frequently\s*visited)\b|top_sites|`topSites`/i,
  cookies: /\b(?:cookies?|auth\s*cookie|session\s*cookie|chrome\.cookies)\b|cookies_|`cookies`/i,
  browsingData:
    /\b(?:browsing\s*data|browsingdata|clear\s*cache|clear\s*history|clear\s*cookies|wipe\s+browsing)\b|browsing_data_|`browsingData`/i,
  pageCapture:
    /\b(?:mhtml|page\s*capture|pagecapture|archive\s*page|save\s*page\s*as)\b|page_capture_|`pageCapture`/i,
  search: /\b(?:browser\s*search|default\s*search|search\s*engine|chrome\.search)\b|browser_search|`search`/i,
  tts: /\b(?:tts|text[- ]to[- ]speech|speak\s+aloud|read\s*aloud|chrome\.tts)\b|tts_|`tts`/i,
  power: /\b(?:keep\s*awake|prevent\s*sleep|display\s*awake|chrome\.power)\b|power_keep_awake|`power`/i,
  management:
    /\b(?:extensions?\s*list|installed\s*extensions?|chrome\.management)\b|extensions_list|`management`/i,
  webNavigation:
    /\b(?:webnavigation|web\s*navigation|subframes?|iframes?|chrome\.webNavigation)\b|web_navigation_|`webNavigation`/i,
  'system.cpu': /\b(?:system\.cpu|cpu\s+usage|cpu\s+info|processor\s+info)\b|system_cpu_info|`system\.cpu`/i,
  'system.memory': /\b(?:system\.memory|ram\s+usage|available\s+memory|system\s+memory)\b|system_memory_info|`system\.memory`/i,
  'system.storage':
    /\b(?:system\.storage|storage\s+devices?|attached\s+drives?|disk\s+space)\b|system_storage_info|`system\.storage`/i,
  'system.display':
    /\b(?:system\.display|monitor\s+layout|display\s+info|screen\s+resolution)\b|system_display_info|`system\.display`/i,
};

function shouldIncludeToolInScopedSet(
  perm: string,
  toolName: string,
  promptLower: string,
): boolean {
  if (CORE_ALWAYS_TOOLS.has(toolName)) return true;
  if (toolName === 'action_toast') return true;
  if (promptLower.includes(toolName.toLowerCase())) return true;
  if (perm !== '__always__' && promptLower.includes(`chrome.${perm.toLowerCase()}`)) return true;

  if (perm === '__always__') {
    const scopedRe = ALWAYS_TOOL_SCOPE_PATTERNS[toolName];
    if (scopedRe) {
      return scopedRe.test(promptLower);
    }
    // Remaining __always__ tools are window_* tools
    return WINDOW_TOOLS_RE.test(promptLower);
  }

  if (perm === 'tabs') {
    if (toolName === 'tab_list') {
      return TAB_LIST_SCOPE_RE.test(promptLower);
    }
    if (TAB_MANAGEMENT_GENERAL_RE.test(promptLower)) {
      return true;
    }
    const kwRe = TAB_TOOL_KEYWORDS[toolName];
    return Boolean(kwRe && kwRe.test(promptLower));
  }

  if (perm === 'scripting') {
    if (toolName === 'tab_read') {
      return TAB_READ_SCOPE_RE.test(promptLower);
    }
    if (toolName === 'capture_page') {
      return CAPTURE_PAGE_RE.test(promptLower);
    }
    if (toolName === 'tab_screenshot') {
      return TAB_SCREENSHOT_RE.test(promptLower);
    }
    if (PAGE_ACTION_DOM_TOOLS.has(toolName)) {
      return PAGE_ACTION_DOM_RE.test(promptLower);
    }
  }

  const bucketRe = BUCKET_SCOPE_PATTERNS[perm];
  return Boolean(bucketRe && bucketRe.test(promptLower));
}

export const MUTATING_TOOL_NAMES = new Set([
  'tab_close',
  'tab_open',
  'tab_focus',
  'tab_navigate',
  'tab_duplicate',
  'tab_move',
  'tab_mute',
  'tab_pin',
  'tab_group',
  'tab_ungroup',
  'window_create',
  'window_close',
  'window_focus',
  'window_resize',
  'bookmark_add',
  'bookmark_remove',
  'reading_list_add',
  'download_file',
  'context_menu_create',
  'context_menu_update',
  'context_menu_remove',
  'clipboard_write',
  'cookies_set',
  'cookies_remove',
  'browsing_data_remove',
  'click_element',
  'type_text',
  'select_option',
  'scroll_page',
  'storage_set',
  'opfs_write',
  'artifact_create',
  'alarm_set',
  'alarm_clear',
  'action_toast',
  'notification_show',
  'chore_save_routine',
]);

export interface DryRunActionEvent {
  tool: string;
  summary: string;
  args?: unknown;
}

export interface BuildToolSetOptions {
  scope?: 'auto' | 'full';
  /**
   * Optional per-chore permission allowlist. When provided, only permissions
   * present in BOTH Chrome's granted permissions AND `allowedPermissions`
   * (plus `__always__` and core base permissions) are unlocked for this run.
   */
  allowedPermissions?: string[];
  /** When true, mutating tools return simulated dry-run responses without changing browser state. */
  dryRun?: boolean;
  /** Callback notified for every simulated mutating tool call during a dry run. */
  onDryRunAction?: (action: DryRunActionEvent) => void;
  /** Optional safety cap on total tabs closed via `tab_close` in this toolset invocation. */
  maxAutoCloseTabs?: number;
}

export function formatDryRunActionSummary(toolName: string, args: unknown): string {
  const rec =
    args && typeof args === 'object' && !Array.isArray(args)
      ? (args as Record<string, unknown>)
      : {};

  switch (toolName) {
    case 'tab_close': {
      if (Array.isArray(rec.tabIds)) {
        const count = rec.tabIds.length;
        const preview = rec.tabIds.slice(0, 4).join(', ');
        const suffix = count > 4 ? ', ...' : '';
        return `Close ${count} tab${count === 1 ? '' : 's'} (ids: ${preview}${suffix})`;
      }
      if (rec.tabId !== undefined) {
        return `Close 1 tab (id: ${String(rec.tabId)})`;
      }
      return 'Close tabs';
    }
    case 'tab_group': {
      if (Array.isArray(rec.groups)) {
        const names = rec.groups
          .map((g) => (g && typeof g === 'object' ? String((g as Record<string, unknown>).title || '') : ''))
          .filter(Boolean)
          .slice(0, 3);
        const detail = names.length > 0 ? `: ${names.join(', ')}` : '';
        return `Create/update ${rec.groups.length} tab group${rec.groups.length === 1 ? '' : 's'}${detail}`;
      }
      const tabCount = Array.isArray(rec.tabIds) ? rec.tabIds.length : 0;
      const title = typeof rec.title === 'string' && rec.title.trim() ? ` "${rec.title.trim()}"` : '';
      return tabCount > 0
        ? `Group ${tabCount} tab${tabCount === 1 ? '' : 's'} into${title || ' tab group'}`
        : `Group tabs${title}`;
    }
    case 'tab_ungroup': {
      const count = Array.isArray(rec.tabIds) ? rec.tabIds.length : 0;
      return count > 0 ? `Ungroup ${count} tab${count === 1 ? '' : 's'}` : 'Ungroup tabs';
    }
    case 'tab_open':
      return typeof rec.url === 'string' ? `Open tab ${rec.url.slice(0, 80)}` : 'Open new tab';
    case 'tab_navigate':
      return typeof rec.url === 'string'
        ? `Navigate tab ${rec.tabId ?? 'active'} to ${rec.url.slice(0, 80)}`
        : 'Navigate tab';
    case 'tab_pin':
      return `${rec.pinned === false ? 'Unpin' : 'Pin'} tab ${rec.tabId ?? ''}`.trim();
    case 'tab_mute':
      return `${rec.muted === false ? 'Unmute' : 'Mute'} tab ${rec.tabId ?? ''}`.trim();
    case 'bookmark_add':
      return `Add bookmark "${String(rec.title || rec.url || 'Untitled').slice(0, 60)}"`;
    case 'bookmark_remove':
      return `Remove bookmark ${String(rec.id || '').slice(0, 40)}`.trim();
    case 'reading_list_add':
      return `Add to Reading List "${String(rec.title || rec.url || 'Untitled').slice(0, 60)}"`;
    case 'artifact_create':
      return `Create artifact "${String(rec.title || 'Untitled').slice(0, 60)}"`;
    case 'notification_show':
      return `Show notification "${String(rec.title || rec.message || '').slice(0, 60)}"`;
    case 'action_toast':
      return `Show undo banner "${String(rec.message || '').slice(0, 60)}"`;
    case 'storage_set': {
      const key = typeof rec.key === 'string' ? rec.key : '';
      return key ? `Write storage key "${key}"` : 'Write extension storage';
    }
    case 'opfs_write':
      return typeof rec.path === 'string' ? `Write OPFS file "${rec.path}"` : 'Write OPFS file';
    case 'download_file':
      return `Download ${String(rec.filename || rec.url || 'file').slice(0, 60)}`;
    case 'chore_save_routine':
      return 'Save repeatable 0-token local routine';
    default:
      return `Execute ${toolName}`;
  }
}

export { toPiAgentTools, type ToolDefinition, type ToolRegistry };

export async function buildToolSet(
  promptText?: string,
  options?: BuildToolSetOptions,
): Promise<ToolRegistry> {
  const granted = new Set(await listGrantedPermissions());
  const staticCfg = await getStaticConfig().catch(() => null);
  const blockedPerms = new Set(staticCfg?.permissions?.blocked || []);
  const configAllowedPerms = staticCfg?.permissions?.allowed
    ? new Set(staticCfg.permissions.allowed)
    : null;
  const choreAllowedPerms = Array.isArray(options?.allowedPermissions)
    ? new Set(['storage', 'alarms', 'idle', 'notifications', ...options.allowedPermissions])
    : null;
  const promptLower = (promptText || '').trim().toLowerCase();
  const useScopedTools = options?.scope !== 'full' && promptLower.length > 0;

  const tools: ToolRegistry = {};
  let closedTabsCount = 0;
  const maxAutoCloseTabs =
    !options?.dryRun &&
    typeof options?.maxAutoCloseTabs === 'number' &&
    Number.isFinite(options.maxAutoCloseTabs) &&
    options.maxAutoCloseTabs > 0
      ? Math.floor(options.maxAutoCloseTabs)
      : null;

  for (const [perm, bucket] of Object.entries(TOOLS_BY_PERMISSION)) {
    const isPolicyBlocked =
      blockedPerms.has(perm) ||
      (configAllowedPerms !== null && perm !== '__always__' && !configAllowedPerms.has(perm)) ||
      (choreAllowedPerms !== null && perm !== '__always__' && !choreAllowedPerms.has(perm));
    const isGranted = !isPolicyBlocked && (perm === '__always__' || granted.has(perm));
    const isAvailable = isApiAvailable(perm);

    for (const [toolName, toolObj] of Object.entries(bucket)) {
      if (isGranted && isAvailable) {
        if (useScopedTools && !shouldIncludeToolInScopedSet(perm, toolName, promptLower)) {
          continue;
        }
        tools[toolName] = {
          ...toolObj,
          execute: async (args, execOptions) => {
            if (options?.dryRun && MUTATING_TOOL_NAMES.has(toolName)) {
              const summary = formatDryRunActionSummary(toolName, args);
              try {
                options.onDryRunAction?.({ tool: toolName, summary, args });
              } catch {
                // ignore callback errors
              }
              return {
                ok: true,
                dryRun: true,
                simulated: true,
                tool: toolName,
                args,
                summary,
                message: `[DRY RUN] ${summary}`,
              };
            }
            if (toolName === 'tab_close' && maxAutoCloseTabs !== null) {
              const argRec =
                args && typeof args === 'object' && !Array.isArray(args)
                  ? (args as Record<string, unknown>)
                  : null;
              const requestedCount = Array.isArray(argRec?.tabIds)
                ? argRec.tabIds.length
                : typeof argRec?.tabId === 'number'
                  ? 1
                  : 0;
              if (closedTabsCount + requestedCount > maxAutoCloseTabs) {
                return {
                  ok: false,
                  error: `Safety cap reached: refusing to close ${requestedCount} tab${requestedCount === 1 ? '' : 's'} (already closed ${closedTabsCount}/${maxAutoCloseTabs} in this run).`,
                };
              }
              try {
                const res = await toolObj.execute(args, execOptions);
                if (Array.isArray(res)) {
                  const actuallyClosed = res.filter(
                    (item) =>
                      item &&
                      typeof item === 'object' &&
                      (item as Record<string, unknown>).closed === true,
                  ).length;
                  closedTabsCount += actuallyClosed;
                } else {
                  closedTabsCount += requestedCount;
                }
                return res;
              } catch (err: unknown) {
                return {
                  ok: false,
                  error: err instanceof Error ? err.message : String(err),
                };
              }
            }
            if (toolName === 'chrome_call' && Array.isArray(options?.allowedPermissions)) {
              const argRec =
                args && typeof args === 'object' && !Array.isArray(args)
                  ? (args as { api?: unknown; args?: unknown })
                  : {};
              try {
                const res = await invokeChromeApi(
                  String(argRec.api ?? ''),
                  Array.isArray(argRec.args) ? argRec.args : [],
                  {
                    dryRun: Boolean(options?.dryRun),
                    allowedPermissions: options.allowedPermissions,
                  },
                );
                if (!res.ok && res.missingPermission) {
                  return {
                    ok: false,
                    api: res.api,
                    error: res.error,
                    missingPermission: res.missingPermission,
                    tier: res.tier,
                    hint: 'You can call permission_request to present a one-click Grant button to the user.',
                  };
                }
                return res;
              } catch (err: unknown) {
                return {
                  ok: false,
                  error: err instanceof Error ? err.message : String(err),
                };
              }
            }
            if (toolName === 'chrome_discover' && Array.isArray(options?.allowedPermissions)) {
              const argRec =
                args && typeof args === 'object' && !Array.isArray(args)
                  ? (args as { namespace?: unknown; includeUngranted?: unknown })
                  : {};
              try {
                return await discoverChromeApis({
                  namespace: typeof argRec.namespace === 'string' ? argRec.namespace : undefined,
                  includeUngranted: Boolean(argRec.includeUngranted),
                  allowedPermissions: options.allowedPermissions,
                });
              } catch (err: unknown) {
                return {
                  ok: false,
                  error: err instanceof Error ? err.message : String(err),
                };
              }
            }
            try {
              return await toolObj.execute(args, execOptions);
            } catch (err: unknown) {
              return {
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              };
            }
          },
        };
      } else if (promptLower && (promptLower.includes(toolName.toLowerCase()) || promptLower.includes(perm.toLowerCase()))) {
        // Only include helpful ungranted fallback stubs if the prompt actually mentions this tool or permission
        const errorReason = isPolicyBlocked
          ? `The tool '${toolName}' is blocked by extension configuration policy (${perm}).`
          : !isAvailable
          ? `The tool '${toolName}' is not currently available because the Chrome API for '${perm}' is not present or supported in this browser environment.`
          : `The tool '${toolName}' requires the optional Chrome permission '${perm}' which is not currently granted. Please explain to the user why you need this permission and ask them to enable it in the extension settings (Options page).`;

        tools[toolName] = defineTool({
          description: toolObj.description,
          parameters: obj({}, { open: true }),
          execute: async () => ({
            ok: false,
            error: errorReason,
          }),
        });
      }
    }
  }
  return tools;
}

/**
 * Builds the full, unscoped set of granted tools for `code_mode` scripts and
 * saved `code_scripts` routines so `tools.<name>` always works regardless of
 * LLM-level tool schema scoping.
 */
export async function buildCodeModeToolSet(
  promptText?: string,
  options?: Pick<
    BuildToolSetOptions,
    'allowedPermissions' | 'dryRun' | 'onDryRunAction' | 'maxAutoCloseTabs'
  >,
): Promise<ToolRegistry> {
  return await buildToolSet(promptText, {
    scope: 'full',
    allowedPermissions: options?.allowedPermissions,
    dryRun: options?.dryRun,
    onDryRunAction: options?.onDryRunAction,
    maxAutoCloseTabs: options?.maxAutoCloseTabs,
  });
}

async function listGrantedPermissions(): Promise<string[]> {
  return await new Promise((resolve) => {
    chrome.permissions.getAll((p) => resolve(p.permissions ?? []));
  });
}
