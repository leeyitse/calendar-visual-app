import { APP_CONFIG, isGoogleClientConfigured } from './config.js';
import {
  MOCK_NOW,
  CALENDAR_SOURCES,
  RAW_MOCK_EVENTS,
} from './data.js';
import {
  CalendarAuthError,
  isCancelledTitle,
  getTaipeiParts,
  addDaysToDateStr,
  computeDefaultSelectedIds,
  preloadGoogleIdentityScript,
  requestReadOnlyAccessToken,
  revokeAccessToken,
  fetchCalendarList,
  fetchAllSelectedEvents,
} from './google-calendar.js';

const PREFS_KEY = 'neon_calendar_prefs_v1';
const CACHE_KEY = 'neon_calendar_cache_v1';

const WEEKDAY_NAMES = ['日', '一', '二', '三', '四', '五', '六'];
const COLOR_ORDER = ['msi', 'family', 'personal', 'holiday'];

const DEFAULT_PREFS = {
  theme: 'light', // 淺色柔軟風格（預設）
  listMode: 'card', // 預設區塊式，可切換條列式
  demoEnabledSources: {
    msi: true,
    family: true,
    personal: true,
    holiday: true,
  },
};

function loadPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return structuredClone(DEFAULT_PREFS);
    const parsed = JSON.parse(raw);
    return {
      theme: parsed.theme === 'dark' ? 'dark' : 'light',
      listMode: parsed.listMode === 'list' ? 'list' : 'card',
      demoEnabledSources: {
        ...DEFAULT_PREFS.demoEnabledSources,
        ...(parsed.demoEnabledSources || parsed.enabledSources || {}),
      },
    };
  } catch {
    return structuredClone(DEFAULT_PREFS);
  }
}

function savePrefs(prefs) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // 儲存空間受限時略過
  }
}

function loadGoogleCache() {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.calendars) || !Array.isArray(parsed.events)) {
      return null;
    }
    return {
      syncedAt: parsed.syncedAt || '',
      calendars: parsed.calendars,
      selectedCalendarIds: Array.isArray(parsed.selectedCalendarIds)
        ? parsed.selectedCalendarIds
        : computeDefaultSelectedIds(parsed.calendars),
      events: parsed.events,
    };
  } catch {
    return null;
  }
}

function saveGoogleCache(cacheObj) {
  try {
    const minimal = {
      syncedAt: cacheObj.syncedAt,
      calendars: cacheObj.calendars.map((c) => ({
        id: c.id,
        label: c.label,
        colorKey: c.colorKey,
        categoryOrder: c.categoryOrder,
        primary: Boolean(c.primary),
        isMsi: Boolean(c.isMsi),
        readOnlyLocked: Boolean(c.readOnlyLocked),
        defaultSelected: Boolean(c.defaultSelected),
        defaultReminders: c.defaultReminders || [],
        description: c.description || '',
      })),
      selectedCalendarIds: cacheObj.selectedCalendarIds,
      events: cacheObj.events.map((e) => ({
        id: e.id,
        date: e.date,
        start: e.start,
        end: e.end,
        allDay: Boolean(e.allDay),
        multiDayNote: e.multiDayNote || '',
        crossDayNote: e.crossDayNote || '',
        title: e.title,
        location: e.location || '',
        reminder: e.reminder,
        source: e.source,
        sourceLabel: e.sourceLabel,
        colorKey: e.colorKey,
        isMsi: Boolean(e.isMsi),
        readOnlyLocked: Boolean(e.readOnlyLocked),
        isRecurring: Boolean(e.isRecurring),
        notes: e.notes || '',
      })),
    };
    localStorage.setItem(CACHE_KEY, JSON.stringify(minimal));
  } catch {
    // 儲存空間受限時略過
  }
}

function clearGoogleCache() {
  try {
    localStorage.removeItem(CACHE_KEY);
  } catch {
    // 略過
  }
}

/* ==========================================================================
   記憶體狀態（Access Token 只放記憶體，絕不寫入本機儲存）
   ========================================================================== */

const initialCache = loadGoogleCache();
const initialConfigured = isGoogleClientConfigured(APP_CONFIG);

function getRuntimeNow(mode) {
  if (mode === 'google') {
    const parts = getTaipeiParts(new Date());
    return {
      date: parts.dateStr,
      time: parts.timeStr,
      minutesFromMidnight: parts.minutesFromMidnight,
      year: parts.year,
      month: parts.month,
      day: parts.day,
    };
  }
  const [y, m, d] = MOCK_NOW.date.split('-').map(Number);
  return {
    date: MOCK_NOW.date,
    time: MOCK_NOW.time,
    minutesFromMidnight: MOCK_NOW.minutesFromMidnight,
    year: y,
    month: m,
    day: d,
  };
}

const initialMode = initialCache ? 'google' : 'demo';
const initialNow = getRuntimeNow(initialMode);

const state = {
  prefs: loadPrefs(),
  dataMode: initialMode, // 'demo' | 'google'
  googleConfigured: initialConfigured,
  accessToken: null,
  tokenExpiresAt: 0,
  isSyncing: false,
  authExpired: Boolean(initialCache),
  needsExplicitConsent: false,
  isOffline: typeof navigator !== 'undefined' && navigator.onLine === false,
  googleSyncedAt: initialCache?.syncedAt || '',
  googleCalendars: initialCache?.calendars || [],
  googleSelectedIds: initialCache?.selectedCalendarIds || [],
  googleEvents: initialCache?.events || [],
  // 介面導覽與篩選狀態
  activeTab: 'today',
  selectedDate: initialNow.date,
  todayFocusDate: initialNow.date, // 桌機三欄左欄小月曆可切換預覽日期
  todaySourceFilter: 'all', // 桌機三欄左欄來源篩選膠囊
  calendarYear: initialNow.year,
  calendarMonth: initialNow.month - 1,
  searchQuery: '',
  searchSource: 'all',
  activeChartDate: null,
  activeDetailEventId: null,
  showPastSearch: false,
  swStatus: '檢查中',
  deferredInstallPrompt: null,
  isStandalone:
    typeof window !== 'undefined' &&
    (window.matchMedia?.('(display-mode: standalone)').matches || window.navigator?.standalone === true),
};

const dom = {
  main: document.getElementById('main-content'),
  navButtons: Array.from(document.querySelectorAll('.nav-btn')),
  detailBackdrop: document.getElementById('detail-backdrop'),
  detailSheet: document.getElementById('detail-sheet'),
  toast: document.getElementById('toast'),
  metaThemeColor: document.getElementById('meta-theme-color'),
  syncFab: document.getElementById('sync-fab'),
  syncFabLabel: document.getElementById('sync-fab-label'),
};

let toastTimer = null;
let pointerStart = null;
let lastRenderedTopSegIdx = 0;
let lastRenderedListIdx = state.prefs.listMode === 'list' ? 1 : 0;
let shouldRollStats = true;
let statRafIds = [];

/* ==========================================================================
   日期、空檔與格式化工具
   ========================================================================== */

function prefersReducedMotion() {
  return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
}

function toMinutes(hhmm) {
  if (hhmm === '24:00') return 24 * 60;
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

function parseDateParts(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return { y, m, d };
}

function getWeekdayName(dateStr) {
  const { y, m, d } = parseDateParts(dateStr);
  const dt = new Date(y, m - 1, d);
  return `星期${WEEKDAY_NAMES[dt.getDay()]}`;
}

function formatDateHeading(dateStr) {
  const { y, m, d } = parseDateParts(dateStr);
  const dt = new Date(y, m - 1, d);
  return `${m}月${d}日 星期${WEEKDAY_NAMES[dt.getDay()]}`;
}

function formatShortDate(dateStr) {
  const { y, m, d } = parseDateParts(dateStr);
  const dt = new Date(y, m - 1, d);
  return `${m}/${d}（${WEEKDAY_NAMES[dt.getDay()]}）`;
}

function formatSyncedTimestamp(isoStr) {
  if (!isoStr) return '尚未同步';
  const parts = getTaipeiParts(isoStr);
  return `${parts.month}/${parts.day} ${parts.timeStr}`;
}

function formatTimeRange(evt) {
  if (evt.allDay) return '全天';
  if (evt.crossDayNote) return `${evt.start}–24:00`;
  return `${evt.start}–${evt.end}`;
}

function formatStartDisplay(evt) {
  return evt.allDay ? '全天' : evt.start;
}

function formatDurationLabel(minutes) {
  if (minutes <= 0) return '';
  if (minutes < 60) return `${minutes} 分鐘`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? `${h} 小時` : `${h} 小時 ${m} 分鐘`;
}

function formatGapFriendly(minutes) {
  if (minutes < 60) return `${minutes} 分鐘`;
  const hours = minutes / 60;
  if (Number.isInteger(hours)) return `${hours} 小時`;
  if (minutes % 30 === 0) return `${hours.toFixed(1)} 小時`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${h} 小時 ${m} 分`;
}

function formatStatMaxGap(dayEvents, maxGap) {
  const timed = dayEvents.filter((e) => !e.allDay);
  if (timed.length === 0) {
    return { text: '全天有空', unit: '', numeric: null, decimals: 0 };
  }
  if (timed.length === 1) {
    const e = timed[0];
    const before = Math.max(0, e.startMin - 8 * 60);
    const after = Math.max(0, 22 * 60 - e.endMin);
    const best = Math.max(before, after);
    if (best >= 60) {
      const h = Math.round((best / 60) * 10) / 10;
      const isInt = Number.isInteger(h);
      return { text: isInt ? `${h}` : h.toFixed(1), unit: '小時', numeric: h, decimals: isInt ? 0 : 1 };
    }
    return best > 0
      ? { text: `${best}`, unit: '分', numeric: best, decimals: 0 }
      : { text: '其餘有空', unit: '', numeric: null, decimals: 0 };
  }
  if (maxGap <= 0) {
    return { text: '無空檔', unit: '', numeric: null, decimals: 0 };
  }
  if (maxGap >= 60 && maxGap % 30 === 0) {
    const h = maxGap / 60;
    const isInt = Number.isInteger(h);
    return { text: isInt ? `${h}` : h.toFixed(1), unit: '小時', numeric: h, decimals: isInt ? 0 : 1 };
  }
  return { text: `${maxGap}`, unit: '分', numeric: maxGap, decimals: 0 };
}

function getWeekDatesFor(baseDateStr) {
  const { y, m, d } = parseDateParts(baseDateStr);
  const dt = new Date(y, m - 1, d);
  const mondayOffset = (dt.getDay() + 6) % 7;
  const mondayStr = addDaysToDateStr(baseDateStr, -mondayOffset);
  return Array.from({ length: 7 }, (_, i) => addDaysToDateStr(mondayStr, i));
}

function diffDays(fromDateStr, toDateStr) {
  const a = parseDateParts(fromDateStr);
  const b = parseDateParts(toDateStr);
  const msA = Date.UTC(a.y, a.m - 1, a.d);
  const msB = Date.UTC(b.y, b.m - 1, b.d);
  return Math.round((msB - msA) / 86400000);
}

function cleanLocation(loc) {
  const trimmed = String(loc || '').trim();
  if (!trimmed || trimmed === '未填寫地點') return '';
  return trimmed;
}

function escapeHtml(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * 計算標題視覺字寬（中文字/全形=1、空白=0.35、半形英數=0.58），供長標題自動縮字級與防孤字使用
 */
function calcTitleDisplayLength(text) {
  const str = String(text || '').trim();
  let len = 0;
  for (const ch of str) {
    if (/[\u3000-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(ch)) {
      len += 1;
    } else if (/\s/.test(ch)) {
      len += 0.35;
    } else {
      len += 0.58;
    }
  }
  return len;
}

function getTitleSizeClass(text, mdThreshold, lgThreshold) {
  const w = calcTitleDisplayLength(text);
  if (lgThreshold && w > lgThreshold) return ' is-len-lg';
  if (mdThreshold && w > mdThreshold) return ' is-len-md';
  return '';
}

/**
 * 防止標題孤字換行（不截斷、不省略）：
 * 將尾端至少 minTailChars 個實際文字/數字（含相連斜線/開括號）包為不可拆尾段，
 * 搭配 CSS text-wrap: balance 確保多行時最後一行至少留 3 個字。
 */
function renderBalancedTitleHtml(text, minTailChars = 3) {
  const raw = String(text || '');
  const chars = Array.from(raw);
  const isWordChar = (ch) => /[\p{L}\p{N}]/u.test(ch);
  const totalWordChars = chars.filter(isWordChar).length;
  if (totalWordChars <= minTailChars + 2) {
    return escapeHtml(raw);
  }

  let idx = chars.length;
  let counted = 0;
  while (idx > 0 && counted < minTailChars) {
    idx -= 1;
    if (isWordChar(chars[idx])) counted += 1;
  }

  // 不從英數字單字中間拆開
  while (idx > 0 && /[A-Za-z0-9]/.test(chars[idx]) && /[A-Za-z0-9]/.test(chars[idx - 1])) {
    idx -= 1;
  }

  // 若切點前緊鄰斜線/連接符/開括號，一併併入尾段避免行尾留下孤立符號
  while (idx > 0 && /[\/／・·\-–—:：「（(\[【]/.test(chars[idx - 1])) {
    idx -= 1;
  }

  const head = chars.slice(0, idx).join('');
  const tail = chars.slice(idx).join('');
  if (!head.trim() || calcTitleDisplayLength(tail) > 6.5) {
    return escapeHtml(raw);
  }

  return `${escapeHtml(head)}<span class="no-orphan">${escapeHtml(tail)}</span>`;
}

function getCardGridCountAttr(count) {
  if (count <= 1) return '1';
  if (count === 2) return '2';
  return '3plus';
}

function getAccentVar(colorKey) {
  const map = {
    msi: 'var(--src-msi)',
    family: 'var(--src-family)',
    personal: 'var(--src-personal)',
    holiday: 'var(--src-holiday)',
  };
  return map[colorKey] || 'var(--src-personal)';
}

function getShortSourceLabel(src) {
  if (src.isMsi || src.colorKey === 'msi') return 'MSI';
  if (src.colorKey === 'family') return '家庭';
  if (src.colorKey === 'holiday') return '假日';
  if (src.primary || src.label === '主行事曆') return '個人';
  return src.label;
}

function isEventPast(evt, now) {
  if (evt.date < now.date) return true;
  if (evt.date > now.date) return false;
  if (evt.allDay) return false;
  return evt.endMin <= now.minutesFromMidnight;
}

/* ==========================================================================
   資料來源、取消過濾與跨行事曆去重合併
   ========================================================================== */

function getActiveSources() {
  if (state.dataMode === 'google') {
    return state.googleCalendars;
  }
  return CALENDAR_SOURCES.map((s) => ({
    id: s.id,
    label: s.label,
    colorKey: s.colorKey,
    categoryOrder: COLOR_ORDER.indexOf(s.colorKey),
    primary: s.id === 'personal',
    isMsi: s.id === 'msi',
    readOnlyLocked: s.readOnlyLocked,
    description: s.description,
  }));
}

function getDemoEventsNormalized() {
  const enabled = state.prefs.demoEnabledSources;
  const sourceLookup = Object.fromEntries(CALENDAR_SOURCES.map((s) => [s.id, s]));
  return RAW_MOCK_EVENTS.filter((item) => enabled[item.source]).map((item) => {
    const meta = sourceLookup[item.source];
    return {
      ...item,
      location: cleanLocation(item.location),
      sourceLabel: meta?.label || item.source,
      colorKey: meta?.colorKey || 'personal',
      isMsi: item.source === 'msi',
      readOnlyLocked: Boolean(meta?.readOnlyLocked),
      isRecurring: false,
      multiDayNote: '',
      crossDayNote: '',
    };
  });
}

function getRawVisibleEvents() {
  const rawList =
    state.dataMode === 'google'
      ? state.googleEvents.filter((evt) => state.googleSelectedIds.includes(evt.source))
      : getDemoEventsNormalized();

  return rawList.filter((evt) => !isCancelledTitle(evt.title));
}

function getMergedEvents() {
  const visibleRaw = getRawVisibleEvents();
  const map = new Map();

  for (const item of visibleRaw) {
    const normTitle = String(item.title || '').trim().replace(/\s+/g, ' ').toLowerCase();
    const timeKey = item.allDay ? 'ALLDAY' : `${item.start}-${item.end}`;
    const key = `${item.date}|${timeKey}|${normTitle}`;
    const loc = cleanLocation(item.location);

    const sourceBadgeObj = {
      id: item.source,
      label: item.sourceLabel || item.source,
      colorKey: item.colorKey || 'personal',
      isMsi: Boolean(item.isMsi),
      readOnlyLocked: Boolean(item.readOnlyLocked),
    };

    if (!map.has(key)) {
      map.set(key, {
        ...item,
        location: loc,
        sourceItems: [sourceBadgeObj],
        mergedIds: [item.id],
      });
    } else {
      const existing = map.get(key);
      if (!existing.sourceItems.some((s) => s.id === sourceBadgeObj.id)) {
        existing.sourceItems.push(sourceBadgeObj);
      }
      if (!existing.location && loc) existing.location = loc;
      if (!existing.notes && item.notes) existing.notes = item.notes;
      existing.isRecurring = existing.isRecurring || Boolean(item.isRecurring);
      existing.mergedIds.push(item.id);
    }
  }

  const merged = Array.from(map.values()).map((evt) => {
    evt.sourceItems.sort(
      (a, b) =>
        COLOR_ORDER.indexOf(a.colorKey) - COLOR_ORDER.indexOf(b.colorKey) ||
        a.label.localeCompare(b.label, 'zh-Hant')
    );
    const primaryItem = evt.sourceItems[0];
    const hasMsi = evt.sourceItems.some((s) => s.isMsi);
    const isLocked = evt.sourceItems.some((s) => s.readOnlyLocked);
    return {
      ...evt,
      primaryColorKey: primaryItem.colorKey,
      primarySourceLabel: primaryItem.label,
      sourceIds: evt.sourceItems.map((s) => s.id),
      isMerged: evt.sourceItems.length > 1,
      hasMsi,
      readOnlyLocked: isLocked,
      startMin: evt.allDay ? 0 : toMinutes(evt.start),
      endMin: evt.allDay ? 24 * 60 : toMinutes(evt.end),
      hasConflict: false,
      conflictWith: [],
    };
  });

  merged.sort((a, b) => {
    if (a.date !== b.date) return a.date.localeCompare(b.date);
    if (a.allDay !== b.allDay) return a.allDay ? -1 : 1;
    if (a.startMin !== b.startMin) return a.startMin - b.startMin;
    return a.endMin - b.endMin;
  });

  return merged;
}

function analyzeDaySchedule(allEvents, dateStr) {
  const dayEvents = allEvents
    .filter((e) => e.date === dateStr)
    .map((e) => ({ ...e, hasConflict: false, conflictWith: [] }));

  const timed = dayEvents.filter((e) => !e.allDay);
  const conflicts = [];

  for (let i = 0; i < timed.length; i++) {
    for (let j = i + 1; j < timed.length; j++) {
      const a = timed[i];
      const b = timed[j];
      if (a.startMin < b.endMin && b.startMin < a.endMin) {
        a.hasConflict = true;
        b.hasConflict = true;
        if (!a.conflictWith.includes(b.title)) a.conflictWith.push(b.title);
        if (!b.conflictWith.includes(a.title)) b.conflictWith.push(a.title);

        const overlapStart = Math.max(a.startMin, b.startMin);
        const overlapEnd = Math.min(a.endMin, b.endMin);
        const fmt = (mins) =>
          `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;

        conflicts.push({
          range: `${fmt(overlapStart)}–${fmt(overlapEnd)}`,
          titles: [a.title, b.title],
        });
      }
    }
  }

  const gapsAfterEventId = new Map();
  const gapsList = [];
  let maxGap = 0;

  if (timed.length >= 2) {
    let runningEnd = timed[0].endMin;
    let runningEndEventId = timed[0].id;
    let runningEndLabel = timed[0].end;

    for (let i = 1; i < timed.length; i++) {
      const curr = timed[i];
      if (curr.startMin > runningEnd) {
        const gapMin = curr.startMin - runningEnd;
        if (gapMin >= 15) {
          const gapObj = {
            minutes: gapMin,
            range: `${runningEndLabel}–${curr.start}`,
            isMax: false,
          };
          gapsAfterEventId.set(runningEndEventId, gapObj);
          gapsList.push(gapObj);
          if (gapMin > maxGap) maxGap = gapMin;
        }
      }
      if (curr.endMin >= runningEnd) {
        runningEnd = curr.endMin;
        runningEndEventId = curr.id;
        runningEndLabel = curr.end;
      }
    }

    for (const gap of gapsList) {
      if (gap.minutes === maxGap && maxGap > 0) gap.isMax = true;
    }
  }

  return {
    events: dayEvents,
    conflicts,
    gapsAfterEventId,
    gapsList,
    maxGap,
  };
}

function findNextUpcomingEvent(allEvents, now) {
  const todayEvents = allEvents.filter((e) => e.date === now.date);
  const todayTimed = todayEvents.filter((e) => !e.allDay);

  const todayUpcoming = todayTimed.find((e) => e.startMin >= now.minutesFromMidnight);
  if (todayUpcoming) return { event: todayUpcoming, isFutureDay: false };

  const todayOngoing = todayTimed.find(
    (e) => e.startMin <= now.minutesFromMidnight && now.minutesFromMidnight < e.endMin
  );
  if (todayOngoing) return { event: todayOngoing, isFutureDay: false };

  const todayAllDay = todayEvents.find((e) => e.allDay);
  if (todayAllDay) return { event: todayAllDay, isFutureDay: false };

  const futureEvent = allEvents.find((e) => e.date > now.date);
  if (futureEvent) return { event: futureEvent, isFutureDay: true };

  return { event: null, isFutureDay: false };
}

function formatRemainingCopy(evt, now, isFutureDay) {
  if (!evt) return '';
  if (isFutureDay) {
    const daysAway = diffDays(now.date, evt.date);
    if (daysAway === 1) return `明天 ${formatStartDisplay(evt)}`;
    return `${daysAway} 天後 · ${formatShortDate(evt.date)}`;
  }
  if (evt.allDay) return '今日全天';
  const diff = evt.startMin - now.minutesFromMidnight;
  if (diff > 0) {
    if (diff < 60) return `還有 ${diff} 分鐘`;
    const h = Math.floor(diff / 60);
    const m = diff % 60;
    return m === 0 ? `還有 ${h} 小時` : `還有 ${h} 小時 ${m} 分`;
  }
  if (now.minutesFromMidnight < evt.endMin) {
    return `進行中 · 至 ${evt.end}`;
  }
  return '已結束';
}

function getHeroHeadlineDark(evt, now, isFutureDay) {
  if (!evt) return { kicker: '下一場行程', primary: '近期無行程' };
  if (isFutureDay) {
    const daysAway = diffDays(now.date, evt.date);
    const tomorrowStr = addDaysToDateStr(now.date, 1);
    const dayPrefix = evt.date === tomorrowStr ? '明天' : formatShortDate(evt.date);
    return {
      kicker: daysAway === 1 ? '下一場 · 明天' : `下一場 · ${daysAway} 天後`,
      primary: `${dayPrefix} ${formatStartDisplay(evt)}`,
    };
  }
  if (evt.allDay) return { kicker: '下一場行程', primary: '今天全天' };
  const diff = evt.startMin - now.minutesFromMidnight;
  if (diff > 0) {
    if (diff < 60) return { kicker: '下一場行程', primary: `${diff} 分鐘後` };
    const h = Math.floor(diff / 60);
    const m = diff % 60;
    return { kicker: '下一場行程', primary: m === 0 ? `${h} 小時後` : `${h} 小時 ${m} 分後` };
  }
  if (now.minutesFromMidnight < evt.endMin) {
    return { kicker: '目前進行中', primary: `進行中 · 至 ${evt.end}` };
  }
  return { kicker: '今日行程', primary: '已結束' };
}

function computeWeeklyBusyness(allEvents, todayDateStr) {
  const weekDates = getWeekDatesFor(todayDateStr);
  return weekDates.map((dateStr) => {
    const dayEvents = allEvents.filter((e) => e.date === dateStr);
    const timed = dayEvents.filter((e) => !e.allDay);
    const totalMinutes = timed.reduce((sum, e) => sum + (e.endMin - e.startMin), 0);
    const hours = Math.round((totalMinutes / 60) * 10) / 10;
    const { y, m, d } = parseDateParts(dateStr);
    const dt = new Date(y, m - 1, d);
    const weekday = WEEKDAY_NAMES[dt.getDay()];

    let level = 'light';
    let levelLabel = '輕鬆';
    if (totalMinutes >= 360) {
      level = 'busy';
      levelLabel = '忙碌';
    } else if (timed.length >= 2 || totalMinutes >= 150) {
      level = 'normal';
      levelLabel = '適中';
    }

    const heightPct =
      totalMinutes === 0
        ? 10
        : Math.min(96, Math.max(22, Math.round((totalMinutes / 450) * 100)));

    return {
      date: dateStr,
      shortDate: `${m}/${d}`,
      weekday,
      count: dayEvents.length,
      timedCount: timed.length,
      hours,
      level,
      levelLabel,
      heightPct,
      isToday: dateStr === todayDateStr,
    };
  });
}

/* ==========================================================================
   Google 登入、不彈阻擋視窗續期、同步與登出（嚴格唯讀 calendar.readonly）
   ========================================================================== */

function hasValidToken() {
  return Boolean(state.accessToken && Date.now() < state.tokenExpiresAt);
}

async function syncGoogleCalendars({ keepExistingSelection = true } = {}) {
  if (!hasValidToken()) {
    state.authExpired = true;
    render();
    return false;
  }

  state.isSyncing = true;
  render();

  try {
    const calendars = await fetchCalendarList(state.accessToken);

    let selectedIds;
    if (keepExistingSelection && state.googleSelectedIds.length > 0) {
      const validIds = new Set(calendars.map((c) => c.id));
      selectedIds = state.googleSelectedIds.filter((id) => validIds.has(id));
      if (!selectedIds.length) selectedIds = computeDefaultSelectedIds(calendars);
    } else {
      selectedIds = computeDefaultSelectedIds(calendars);
    }

    const { events } = await fetchAllSelectedEvents(state.accessToken, calendars, selectedIds);
    const syncedAt = new Date().toISOString();

    state.dataMode = 'google';
    state.googleCalendars = calendars;
    state.googleSelectedIds = selectedIds;
    state.googleEvents = events;
    state.googleSyncedAt = syncedAt;
    state.authExpired = false;
    state.needsExplicitConsent = false;
    state.isOffline = false;
    state.searchSource = 'all';
    state.todaySourceFilter = 'all';

    const now = getRuntimeNow('google');
    state.selectedDate = now.date;
    state.todayFocusDate = now.date;
    state.calendarYear = now.year;
    state.calendarMonth = now.month - 1;

    saveGoogleCache({
      syncedAt,
      calendars,
      selectedCalendarIds: selectedIds,
      events,
    });

    shouldRollStats = true;
    return true;
  } catch (err) {
    if (err instanceof CalendarAuthError && err.code === 'AUTH_EXPIRED') {
      state.accessToken = null;
      state.tokenExpiresAt = 0;
      state.authExpired = true;
      showToast('登入已過期，請點「重新登入」');
      return false;
    }

    if (err instanceof CalendarAuthError && err.code === 'OFFLINE') {
      state.isOffline = true;
      showToast('目前離線，顯示上次快取資料');
    } else {
      showToast('暫時無法更新資料，請稍後再試');
    }
    return false;
  } finally {
    state.isSyncing = false;
    render();
  }
}

async function handleGoogleLogin({ preferSilent = false } = {}) {
  if (!state.googleConfigured) {
    showToast('尚未設定 Google 登入，請先於 config.js 填入設定值');
    return;
  }
  if (state.isOffline) {
    showToast('目前離線，請恢復連線後再同步');
    return;
  }

  state.isSyncing = true;
  render();

  try {
    const tokenRes = await requestReadOnlyAccessToken({
      prompt: 'consent',
      preferSilent: preferSilent && !state.needsExplicitConsent,
      config: APP_CONFIG,
    });
    state.accessToken = tokenRes.accessToken;
    state.tokenExpiresAt = tokenRes.expiresAt;
    state.authExpired = false;
    state.needsExplicitConsent = false;
    state.isOffline = false;
    await syncGoogleCalendars({
      keepExistingSelection: state.dataMode === 'google' && state.googleSelectedIds.length > 0,
    });
  } catch (err) {
    state.isSyncing = false;
    if (err instanceof CalendarAuthError && err.code === 'NEEDS_INTERACTION') {
      state.needsExplicitConsent = true;
      state.authExpired = true;
      showToast('請再點一次「重新登入」確認 Google 帳號');
    } else {
      const msg =
        err instanceof CalendarAuthError
          ? err.userMessage
          : '無法完成 Google 登入，請稍後再試。';
      showToast(msg);
    }
    render();
  }
}

function handleFabSyncClick() {
  if (state.isSyncing) return;
  if (!state.googleConfigured) {
    navigateToTab('settings');
    showToast('尚未設定 Google 登入');
    return;
  }
  if (state.isOffline) {
    showToast('目前離線，顯示上次快取資料');
    return;
  }
  if (state.dataMode === 'google' && hasValidToken()) {
    syncGoogleCalendars({ keepExistingSelection: true });
    return;
  }
  if (state.dataMode === 'google') {
    handleGoogleLogin({ preferSilent: true });
    return;
  }
  handleGoogleLogin({ preferSilent: false });
}

async function handleGoogleSignOut() {
  const tokenToRevoke = state.accessToken;
  state.accessToken = null;
  state.tokenExpiresAt = 0;
  state.authExpired = false;
  state.needsExplicitConsent = false;
  state.dataMode = 'demo';
  state.googleSyncedAt = '';
  state.googleCalendars = [];
  state.googleSelectedIds = [];
  state.googleEvents = [];
  state.searchSource = 'all';
  state.todaySourceFilter = 'all';
  state.activeChartDate = null;
  state.activeDetailEventId = null;

  clearGoogleCache();

  const demoNow = getRuntimeNow('demo');
  state.selectedDate = demoNow.date;
  state.todayFocusDate = demoNow.date;
  state.calendarYear = demoNow.year;
  state.calendarMonth = demoNow.month - 1;
  shouldRollStats = true;

  render();
  await revokeAccessToken(tokenToRevoke);
  showToast('已登出並清除本機快取');
}

async function handleToggleGoogleCalendar(calId) {
  const exists = state.googleSelectedIds.includes(calId);
  const nextIds = exists
    ? state.googleSelectedIds.filter((id) => id !== calId)
    : [...state.googleSelectedIds, calId];

  state.googleSelectedIds = nextIds;

  if (!exists && hasValidToken() && !state.isOffline) {
    state.isSyncing = true;
    render();
    try {
      const { events } = await fetchAllSelectedEvents(
        state.accessToken,
        state.googleCalendars,
        state.googleSelectedIds
      );
      state.googleEvents = events;
      state.googleSyncedAt = new Date().toISOString();
      state.authExpired = false;
      saveGoogleCache({
        syncedAt: state.googleSyncedAt,
        calendars: state.googleCalendars,
        selectedCalendarIds: state.googleSelectedIds,
        events: state.googleEvents,
      });
    } catch (err) {
      if (err instanceof CalendarAuthError && err.code === 'AUTH_EXPIRED') {
        state.accessToken = null;
        state.tokenExpiresAt = 0;
        state.authExpired = true;
      } else {
        showToast('暫時無法更新該行事曆，已保留目前快取');
      }
    } finally {
      state.isSyncing = false;
      render();
    }
    return;
  }

  saveGoogleCache({
    syncedAt: state.googleSyncedAt,
    calendars: state.googleCalendars,
    selectedCalendarIds: state.googleSelectedIds,
    events: state.googleEvents,
  });
  render();
}

/* ==========================================================================
   共用元件 HTML 生成
   ========================================================================== */

function renderSourceDotsInline(sourceItems) {
  return sourceItems
    .map(
      (src) => `
      <span class="src-inline-tag">
        <span class="source-dot src-${src.colorKey}" aria-hidden="true"></span>
        <span>${escapeHtml(src.label)}</span>
      </span>
    `
    )
    .join('');
}

function renderSourceBadges(sourceItems) {
  return sourceItems
    .map(
      (src) => `
      <span class="source-badge src-${src.colorKey}">
        <span class="source-dot src-${src.colorKey}" aria-hidden="true"></span>
        <span>${escapeHtml(src.label)}</span>
      </span>
    `
    )
    .join('');
}

function renderThemeQuickBtn() {
  const isDark = state.prefs.theme === 'dark';
  const label = isDark ? '淺色卡片' : '深色戰情';
  const icon = isDark
    ? `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"></circle><line x1="12" y1="2" x2="12" y2="4.5"></line><line x1="12" y1="19.5" x2="12" y2="22"></line><line x1="4.93" y1="4.93" x2="6.7" y2="6.7"></line><line x1="17.3" y1="17.3" x2="19.07" y2="19.07"></line><line x1="2" y1="12" x2="4.5" y2="12"></line><line x1="19.5" y1="12" x2="22" y2="12"></line><line x1="4.93" y1="19.07" x2="6.7" y2="17.3"></line><line x1="17.3" y1="6.7" x2="19.07" y2="4.93"></line></svg>`
    : `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"></path></svg>`;

  return `
    <button type="button" class="header-pill-btn" data-action="toggle-theme" aria-label="切換深淺色外觀">
      ${icon}
      <span>${label}</span>
    </button>
  `;
}

/**
 * 淺色版頂部滑塊列（照 taste-redesign-mockups.png：Week/Month 彈簧滑塊 + 圓形搜尋鈕 + 深色切換）
 */
function renderLightTopBar(activeMode) {
  const activeIdx = activeMode === 'calendar' ? 1 : 0;
  return `
    <div class="soft-topbar">
      <div
        class="soft-seg-switch"
        id="top-seg-switch"
        role="tablist"
        aria-label="檢視切換"
        data-active-idx="${activeIdx}"
      >
        <span class="soft-seg-thumb" aria-hidden="true"></span>
        <button
          type="button"
          class="soft-seg-btn"
          role="tab"
          aria-selected="${activeIdx === 0}"
          data-action="switch-tab"
          data-tab="today"
        >今日</button>
        <button
          type="button"
          class="soft-seg-btn"
          role="tab"
          aria-selected="${activeIdx === 1}"
          data-action="switch-tab"
          data-tab="calendar"
        >月曆</button>
      </div>

      <div class="soft-topbar-right">
        <button
          type="button"
          class="soft-circle-btn"
          data-action="switch-tab"
          data-tab="search"
          aria-label="搜尋行程"
        >
          <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="11" cy="11" r="7.5"></circle>
            <line x1="20" y1="20" x2="16.4" y2="16.4"></line>
          </svg>
        </button>
        ${renderThemeQuickBtn()}
      </div>
    </div>
  `;
}

/**
 * 精簡狀態列（不搶焦點；登入續期縮成一列＋重新登入按鈕）
 */
function renderCompactSyncStrip() {
  if (state.isSyncing) {
    return `
      <div class="sync-strip" role="status">
        <span class="sync-strip-left">
          <span class="sync-dot is-warn" aria-hidden="true"></span>
          <span>正在同步 Google 日曆…</span>
        </span>
      </div>
    `;
  }

  if (state.dataMode === 'google') {
    if (state.isOffline) {
      return `
        <div class="sync-strip" role="status">
          <span class="sync-strip-left">
            <span class="sync-dot is-warn" aria-hidden="true"></span>
            <span>離線快取 · ${escapeHtml(formatSyncedTimestamp(state.googleSyncedAt))}</span>
          </span>
        </div>
      `;
    }

    if (state.authExpired || !hasValidToken()) {
      return `
        <div class="sync-strip is-expired" role="status">
          <span class="sync-strip-left">
            <span class="sync-dot is-alert" aria-hidden="true"></span>
            <span>上次同步 ${escapeHtml(formatSyncedTimestamp(state.googleSyncedAt))} · 登入需續期</span>
          </span>
          <button type="button" class="sync-strip-btn" data-action="google-renew">重新登入</button>
        </div>
      `;
    }

    return `
      <div class="sync-strip is-quiet" role="status">
        <span class="sync-strip-left">
          <span class="sync-dot" aria-hidden="true"></span>
          <span>已同步 · ${escapeHtml(formatSyncedTimestamp(state.googleSyncedAt))}</span>
        </span>
        <button type="button" class="sync-strip-btn" data-action="google-sync">更新</button>
      </div>
    `;
  }

  if (!state.googleConfigured) {
    return `
      <div class="sync-strip" role="status">
        <span class="sync-strip-left">
          <span class="sync-dot is-neutral" aria-hidden="true"></span>
          <span>尚未設定 Google 登入 · 示意資料</span>
        </span>
        <button type="button" class="sync-strip-btn" data-action="go-settings">設定</button>
      </div>
    `;
  }

  return `
    <div class="sync-strip" role="status">
      <span class="sync-strip-left">
        <span class="sync-dot is-neutral" aria-hidden="true"></span>
        <span>示意資料模式</span>
      </span>
      <button type="button" class="sync-strip-btn is-primary" data-action="google-login">登入 Google</button>
    </div>
  `;
}

function renderViewToggle() {
  const mode = state.prefs.listMode;
  const activeIdx = mode === 'list' ? 1 : 0;
  return `
    <div class="view-toggle" role="group" aria-label="清單顯示方式" data-active-idx="${activeIdx}">
      <span class="view-toggle-thumb" aria-hidden="true"></span>
      <button
        type="button"
        class="view-toggle-btn"
        data-action="set-list-mode"
        data-mode="card"
        aria-pressed="${mode === 'card'}"
      >區塊式</button>
      <button
        type="button"
        class="view-toggle-btn"
        data-action="set-list-mode"
        data-mode="list"
        aria-pressed="${mode === 'list'}"
      >條列式</button>
    </div>
  `;
}

/**
 * 來源篩選膠囊列（共用：搜尋頁與桌機今日左欄）
 */
function renderSourceCapsules(activeValue, actionName) {
  const sources = getActiveSources();
  const pills = [
    { value: 'all', label: '全部', colorKey: 'all' },
    ...sources.map((s) => ({
      value: s.id,
      label: getShortSourceLabel(s),
      colorKey: s.colorKey,
    })),
  ];

  return `
    <div class="source-capsule-row" role="group" aria-label="來源篩選">
      ${pills
        .map((p) => {
          const isSelected = activeValue === p.value;
          const colorCls = p.colorKey === 'all' ? '' : ` time-color-${p.colorKey}`;
          return `
            <button
              type="button"
              class="source-capsule${isSelected ? ' is-active' : colorCls}"
              data-action="${actionName}"
              data-value="${escapeHtml(p.value)}"
              aria-pressed="${isSelected}"
            >${escapeHtml(p.label)}</button>
          `;
        })
        .join('')}
    </div>
  `;
}

/**
 * 淺色版下一場大卡（照 taste-redesign-mockups.png：左來源色條、來源小標、大字「時間 標題」、地點＋還有多久）
 */
function renderLightNextEventCard(nextEvent, now, isFutureDay) {
  if (!nextEvent) {
    return `
      <div class="next-focus-card is-free" style="--card-accent: var(--src-holiday);">
        <div class="next-focus-kicker">下一場行程</div>
        <div class="next-focus-headline">全天有空</div>
        <div class="next-focus-sub">目前勾選的行事曆沒有即將到來的行程</div>
      </div>
    `;
  }

  const ck = nextEvent.primaryColorKey;
  const loc = cleanLocation(nextEvent.location);
  const remain = formatRemainingCopy(nextEvent, now, isFutureDay);
  const subParts = [];
  if (loc) subParts.push(loc);
  if (remain) subParts.push(remain);
  if (nextEvent.hasMsi) subParts.push('唯讀');

  const headline = isFutureDay
    ? `${formatShortDate(nextEvent.date)} ${formatStartDisplay(nextEvent)} ${nextEvent.title}`
    : `${formatStartDisplay(nextEvent)} ${nextEvent.title}`;
  const headlineSizeCls = getTitleSizeClass(headline, 12, 18);

  return `
    <button
      type="button"
      class="next-focus-card"
      style="--card-accent: ${getAccentVar(ck)};"
      data-action="open-detail"
      data-event-id="${escapeHtml(nextEvent.id)}"
    >
      <div class="next-focus-top">
        <span class="next-focus-kicker time-color-${ck}">下一場 · ${escapeHtml(nextEvent.primarySourceLabel)}</span>
        ${nextEvent.isMerged ? `<span class="mini-tag">已合併 ${nextEvent.sourceItems.length} 來源</span>` : ''}
      </div>
      <h2 class="next-focus-headline${headlineSizeCls}">${renderBalancedTitleHtml(headline)}</h2>
      ${subParts.length ? `<div class="next-focus-sub">${escapeHtml(subParts.join(' · '))}</div>` : ''}
    </button>
  `;
}

/**
 * 淺色版統一今日時間軸卡片（照 taste-redesign-mockups.png：已結束 / 下一場 / 之後三種狀態 + 空檔直接寫在軸上）
 */
function renderLightTimelineCard(analysis, now, focusDateStr, nextEventId) {
  const { events, gapsAfterEventId } = analysis;

  if (!events.length) {
    return `
      <div class="soft-timeline-card is-empty">
        <p class="empty-title">${focusDateStr === now.date ? '今天沒有安排行程・全天有空' : '這一天沒有安排行程・全天有空'}</p>
      </div>
    `;
  }

  const rowsHtml = events
    .map((evt) => {
      const ck = evt.primaryColorKey;
      const past = isEventPast(evt, now);
      const isNext = !past && evt.id === nextEventId && focusDateStr === now.date;
      const loc = cleanLocation(evt.location);
      const gap = gapsAfterEventId.get(evt.id);

      const rowCls = ['tl-item'];
      if (past) rowCls.push('is-ended');
      if (isNext) rowCls.push('is-next');
      if (evt.hasConflict) rowCls.push('is-conflict');

      let stateBadge = '';
      if (past) {
        stateBadge = `<span class="tl-state is-ended">已結束</span>`;
      } else if (isNext) {
        stateBadge = `<span class="tl-state is-next">下一場</span>`;
      } else if (evt.hasConflict) {
        stateBadge = `<span class="tl-state is-conflict">撞期</span>`;
      }

      const gapHtml = gap
        ? `<div class="tl-inline-gap">空檔 ${escapeHtml(gap.range)} · ${escapeHtml(formatGapFriendly(gap.minutes))}</div>`
        : '';

      const titleSizeCls = getTitleSizeClass(evt.title, 10, 16);

      return `
        <div class="tl-entry">
          <button
            type="button"
            class="${rowCls.join(' ')}"
            data-action="open-detail"
            data-event-id="${escapeHtml(evt.id)}"
          >
            <span class="tl-time time-color-${ck}">${escapeHtml(formatStartDisplay(evt))}</span>
            <span class="source-dot src-${ck}" aria-hidden="true"></span>
            <span class="tl-main">
              <span class="tl-title${titleSizeCls}">${renderBalancedTitleHtml(evt.title)}</span>
              ${loc ? `<span class="tl-loc">${escapeHtml(loc)}</span>` : ''}
            </span>
            ${stateBadge}
          </button>
          ${gapHtml}
        </div>
      `;
    })
    .join('');

  return `<div class="soft-timeline-card">${rowsHtml}</div>`;
}

/**
 * 淺色版極簡行程卡（搜尋頁＆月曆下方使用：純白圓角＋左色條＋來源色時間＋黑粗標題＋淺灰地點，沒地點不顯示）
 */
function renderCleanEventCard(
  evt,
  { showDate = false, compactInline = false, isPast = false, hideMergedBadge = false } = {}
) {
  const ck = evt.primaryColorKey;
  const loc = cleanLocation(evt.location);
  const timeText = showDate
    ? `${formatShortDate(evt.date)} ${formatStartDisplay(evt)}`
    : formatStartDisplay(evt);

  if (compactInline) {
    const calTitleSizeCls = getTitleSizeClass(evt.title, 12, 18);
    return `
      <button
        type="button"
        class="cal-day-card${isPast ? ' is-past' : ''}${evt.hasConflict ? ' is-conflict' : ''}"
        style="--card-accent: ${getAccentVar(ck)};"
        data-action="open-detail"
        data-event-id="${escapeHtml(evt.id)}"
      >
        <div class="cal-day-line">
          <span class="cal-day-time time-color-${ck}">${escapeHtml(formatStartDisplay(evt))}</span>
          <span class="cal-day-title${calTitleSizeCls}">${renderBalancedTitleHtml(evt.title)}</span>
          ${loc ? `<span class="cal-day-loc">· ${escapeHtml(loc)}</span>` : ''}
        </div>
        ${(evt.isMerged && !hideMergedBadge) || evt.hasConflict ? `
          <div class="corner-tags">
            ${evt.hasConflict ? `<span class="mini-tag is-conflict">撞期</span>` : ''}
            ${evt.isMerged && !hideMergedBadge ? `<span class="mini-tag">已合併 ${evt.sourceItems.length} 來源</span>` : ''}
          </div>
        ` : ''}
      </button>
    `;
  }

  const cardTitleSizeCls = getTitleSizeClass(evt.title, 13, 20);
  return `
    <button
      type="button"
      class="clean-event-card${isPast ? ' is-past' : ''}${evt.hasConflict ? ' is-conflict' : ''}"
      style="--card-accent: ${getAccentVar(ck)};"
      data-action="open-detail"
      data-event-id="${escapeHtml(evt.id)}"
    >
      <div class="clean-card-top">
        <span class="clean-card-time time-color-${ck}">${escapeHtml(timeText)}</span>
        <div class="corner-tags">
          ${evt.hasConflict ? `<span class="mini-tag is-conflict">撞期</span>` : ''}
          ${evt.isMerged && !hideMergedBadge ? `<span class="mini-tag">已合併 ${evt.sourceItems.length} 來源</span>` : ''}
          ${evt.isRecurring ? `<span class="mini-tag">週期</span>` : ''}
        </div>
      </div>
      <h3 class="clean-card-title${cardTitleSizeCls}">${renderBalancedTitleHtml(evt.title)}</h3>
      ${loc ? `<div class="clean-card-loc">${escapeHtml(loc)}</div>` : ''}
    </button>
  `;
}

/**
 * 建立月曆格 HTML（共用：月曆頁大月曆 & 桌機三欄左欄小月曆）
 */
function buildMonthGridCells(allEvents, year, month, todayDateStr, activeDateStr, actionName) {
  const firstDay = new Date(year, month, 1);
  const startOffset = (firstDay.getDay() + 6) % 7;
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const prevMonthDays = new Date(year, month, 0).getDate();

  const eventsByDate = new Map();
  for (const evt of allEvents) {
    if (!eventsByDate.has(evt.date)) eventsByDate.set(evt.date, []);
    eventsByDate.get(evt.date).push(evt);
  }

  const cells = [];
  for (let i = 0; i < 42; i++) {
    let cellYear = year;
    let cellMonth = month;
    let dayNum;
    let isOutside = false;

    if (i < startOffset) {
      dayNum = prevMonthDays - startOffset + i + 1;
      cellMonth = month - 1;
      if (cellMonth < 0) {
        cellMonth = 11;
        cellYear -= 1;
      }
      isOutside = true;
    } else if (i >= startOffset + daysInMonth) {
      dayNum = i - startOffset - daysInMonth + 1;
      cellMonth = month + 1;
      if (cellMonth > 11) {
        cellMonth = 0;
        cellYear += 1;
      }
      isOutside = true;
    } else {
      dayNum = i - startOffset + 1;
    }

    const dateStr = `${cellYear}-${String(cellMonth + 1).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`;
    const dayEvents = eventsByDate.get(dateStr) || [];
    const uniqueColorKeys = [];
    for (const evt of dayEvents) {
      for (const s of evt.sourceItems) {
        if (!uniqueColorKeys.includes(s.colorKey)) uniqueColorKeys.push(s.colorKey);
      }
    }

    const timedCount = dayEvents.filter((e) => !e.allDay).length;
    let busyClass = '';
    if (timedCount >= 5) busyClass = 'busy-high';
    else if (timedCount >= 3) busyClass = 'busy-mid';
    else if (dayEvents.length >= 1) busyClass = 'busy-low';

    const classes = ['day-cell'];
    if (isOutside) classes.push('is-outside');
    if (dateStr === todayDateStr) classes.push('is-today');
    if (dateStr === activeDateStr) classes.push('is-selected');

    cells.push(`
      <button
        type="button"
        class="${classes.join(' ')}"
        data-action="${actionName}"
        data-date="${dateStr}"
        aria-pressed="${dateStr === activeDateStr}"
        aria-label="${formatDateHeading(dateStr)}，${dayEvents.length} 筆行程"
      >
        <span class="day-number">${dayNum}</span>
        <span class="day-dots" aria-hidden="true">
          ${uniqueColorKeys
            .slice(0, 3)
            .map((ck) => `<span class="day-dot" style="background-color: ${getAccentVar(ck)};"></span>`)
            .join('')}
        </span>
        <span class="day-busy-bar ${busyClass}" aria-hidden="true"></span>
      </button>
    `);
  }

  return cells.join('');
}

/* ==========================================================================
   深色戰情室專屬渲染元件（100% 保留原有深色戰情室視覺與功能不動）
   ========================================================================== */

function renderDarkEventCard(
  evt,
  { showDate = false, inTimeline = false, isPast = false, hideMergedBadge = false } = {}
) {
  const ck = evt.primaryColorKey;
  const classes = ['event-card', `tint-${ck}`];
  if (evt.hasConflict) classes.push('is-conflict');
  if (isPast) classes.push('is-past');

  const cornerTags = [];
  if (evt.hasConflict) cornerTags.push(`<span class="mini-tag is-conflict">撞期</span>`);
  if (evt.isMerged && !hideMergedBadge) cornerTags.push(`<span class="mini-tag">已合併 ${evt.sourceItems.length} 來源</span>`);
  if (evt.hasMsi) cornerTags.push(`<span class="mini-tag">唯讀鎖定</span>`);
  if (evt.isRecurring) cornerTags.push(`<span class="mini-tag">週期</span>`);

  const loc = cleanLocation(evt.location);

  return `
    <button
      type="button"
      class="${classes.join(' ')}"
      style="--event-accent: ${getAccentVar(ck)};"
      data-action="open-detail"
      data-event-id="${escapeHtml(evt.id)}"
    >
      <div class="event-card-top">
        <div class="event-time-col">
          ${
            !inTimeline
              ? `<span class="event-time time-color-${ck}">${escapeHtml(formatTimeRange(evt))}</span>`
              : `<span class="event-time-sub time-color-${ck}">${escapeHtml(formatTimeRange(evt))}</span>`
          }
          ${showDate ? `<span class="event-date-tag">${escapeHtml(formatShortDate(evt.date))}</span>` : ''}
        </div>
        ${cornerTags.length ? `<div class="corner-tags">${cornerTags.join('')}</div>` : ''}
      </div>
      <h3 class="event-title${getTitleSizeClass(evt.title, 13, 20)}">${renderBalancedTitleHtml(evt.title)}</h3>
      <div class="event-foot-row">
        ${loc ? `<span class="event-location">${escapeHtml(loc)}</span>` : '<span></span>'}
        <div class="src-inline-group">${renderSourceDotsInline(evt.sourceItems)}</div>
      </div>
    </button>
  `;
}

function renderDarkTimelineRow(evt, isPast = false) {
  const ck = evt.primaryColorKey;
  return `
    <div class="timeline-row${isPast ? ' is-past' : ''}">
      <div class="timeline-axis" aria-hidden="true">
        <span class="timeline-start time-color-${ck}">${escapeHtml(formatStartDisplay(evt))}</span>
        ${!evt.allDay ? `<span class="timeline-end">${escapeHtml(evt.end)}</span>` : ''}
        <span class="timeline-dot" style="background-color: ${getAccentVar(ck)};"></span>
        <span class="timeline-line"></span>
      </div>
      <div class="timeline-card-slot">
        ${renderDarkEventCard(evt, { inTimeline: true, isPast })}
      </div>
    </div>
  `;
}

function renderDarkTimelineGapRow(gap) {
  return `
    <div class="timeline-gap-row">
      <div class="timeline-gap-axis" aria-hidden="true">
        <span class="timeline-gap-pill">空檔</span>
      </div>
      <div class="gap-banner">
        <span class="gap-icon" aria-hidden="true">✓</span>
        <span>空檔 ${escapeHtml(formatGapFriendly(gap.minutes))}（${escapeHtml(gap.range)}）</span>
      </div>
    </div>
  `;
}

function renderCompactList(events, { showDate = false, now = null, hideMergedBadge = false } = {}) {
  return `
    <div class="compact-list">
      ${events
        .map((evt) => {
          const ck = evt.primaryColorKey;
          const loc = cleanLocation(evt.location);
          const past = now ? isEventPast(evt, now) : false;
          return `
          <button
            type="button"
            class="compact-row${past ? ' is-past' : ''}"
            data-action="open-detail"
            data-event-id="${escapeHtml(evt.id)}"
          >
            <div class="compact-time-col">
              <span class="compact-time time-color-${ck}">${escapeHtml(formatStartDisplay(evt))}</span>
              ${
                showDate
                  ? `<span class="compact-date">${escapeHtml(formatShortDate(evt.date))}</span>`
                  : `<span class="compact-date">${escapeHtml(evt.allDay ? '整日' : evt.end)}</span>`
              }
            </div>
            <div class="compact-body">
              <div class="compact-head">
                <span class="compact-title${getTitleSizeClass(evt.title, 11, 17)}">${renderBalancedTitleHtml(evt.title)}</span>
                <div class="corner-tags">
                  ${evt.hasConflict ? `<span class="mini-tag is-conflict">撞期</span>` : ''}
                  ${evt.isMerged && !hideMergedBadge ? `<span class="mini-tag">已合併 ${evt.sourceItems.length} 來源</span>` : ''}
                </div>
              </div>
              <div class="compact-sub">
                ${loc ? `<span class="compact-loc">${escapeHtml(loc)}</span>` : ''}
                ${renderSourceDotsInline(evt.sourceItems)}
              </div>
            </div>
          </button>
        `;
        })
        .join('')}
    </div>
  `;
}

function renderConflictBanners(conflicts) {
  if (!conflicts.length) return '';
  return conflicts
    .map(
      (c) => `
      <div class="conflict-banner" role="alert">
        <span class="conflict-icon" aria-hidden="true">!</span>
        <span>${escapeHtml(c.range)} 時段重疊：「${escapeHtml(c.titles[0])}」與「${escapeHtml(c.titles[1])}」</span>
      </div>
    `
    )
    .join('');
}

/* ==========================================================================
   四頁渲染函式
   ========================================================================== */

function renderTodayPage(allEvents, now) {
  const isDark = state.prefs.theme === 'dark';

  // 若為深色戰情室版：100% 維持既有深色戰情室雙欄／單欄設計不動
  if (isDark) {
    return renderDarkTodayPage(allEvents, now);
  }

  // ===== 淺色重新設計版：手機單欄（照附圖左） / 桌機三欄填滿寬度 =====
  const filteredEvents =
    state.todaySourceFilter === 'all'
      ? allEvents
      : allEvents.filter((e) => e.sourceIds.includes(state.todaySourceFilter));

  const focusDate = state.todayFocusDate || now.date;
  const { y, m, d } = parseDateParts(focusDate);
  const weekday = getWeekdayName(focusDate);
  const isFocusToday = focusDate === now.date;

  const analysis = analyzeDaySchedule(filteredEvents, focusDate);
  const { events, conflicts, gapsList, maxGap } = analysis;

  // 永遠從全域未篩選／篩選後事件計算「下一場行程」（若今日無行程則自動帶出明天或最近一筆）
  const { event: nextEvent, isFutureDay } = findNextUpcomingEvent(filteredEvents, now);
  const nextEventId = nextEvent && !isFutureDay ? nextEvent.id : null;

  const gapStat = formatStatMaxGap(events, maxGap);
  const gapNumericAttr =
    gapStat.numeric !== null
      ? `data-roll-target="${gapStat.numeric}" data-roll-decimals="${gapStat.decimals}"`
      : '';

  const statsHtml = `
    <div class="card-grid stat-grid-compact" data-count="3plus" aria-label="今日統計">
      <div class="stat-card">
        <div class="stat-value"><span class="stat-num" data-roll-target="${events.length}" data-roll-decimals="0">${events.length}</span></div>
        <div class="stat-label">${isFocusToday ? '今日行程' : '當日行程'}</div>
      </div>
      <div class="stat-card">
        <div class="stat-value ${conflicts.length > 0 ? 'is-conflict' : ''}"><span class="stat-num" data-roll-target="${conflicts.length}" data-roll-decimals="0">${conflicts.length}</span></div>
        <div class="stat-label">撞期提醒</div>
      </div>
      <div class="stat-card">
        <div class="stat-value is-gap${gapStat.text.length >= 3 ? ' is-text' : ''}"><span class="stat-num" ${gapNumericAttr}>${escapeHtml(gapStat.text)}</span>${gapStat.unit ? `<span class="stat-unit">${escapeHtml(gapStat.unit)}</span>` : ''}</div>
        <div class="stat-label">最大空檔</div>
      </div>
    </div>
  `;

  // 桌機右欄專用：今日空檔清單卡
  const freeSlotsCardHtml = `
    <section class="desktop-side-card" aria-label="今日空檔">
      <h3 class="side-card-title">${isFocusToday ? '今日空檔' : '當日空檔'}</h3>
      ${
        events.filter((e) => !e.allDay).length === 0
          ? `<div class="free-slot-line is-all-free">全天有空</div>`
          : gapsList.length
            ? `<div class="free-slot-list">${gapsList
                .map(
                  (g) =>
                    `<div class="free-slot-line"><span>${escapeHtml(g.range)}</span><strong>${escapeHtml(formatGapFriendly(g.minutes))}</strong></div>`
                )
                .join('')}</div>`
            : `<div class="free-slot-line">行程間無連續空檔</div>`
      }
    </section>
  `;

  // 桌機左欄專用：月曆小圖 + 來源篩選膠囊
  const miniCalCells = buildMonthGridCells(
    allEvents,
    state.calendarYear,
    state.calendarMonth,
    now.date,
    focusDate,
    'select-today-mini-date'
  );
  const desktopLeftColHtml = `
    <aside class="today-col-left" aria-label="月曆小圖與來源篩選">
      <div class="mini-cal-card">
        <div class="mini-cal-head">
          <strong class="mini-cal-title">${state.calendarYear} 年 ${state.calendarMonth + 1} 月</strong>
          <div class="mini-cal-nav">
            <button type="button" class="mini-icon-btn" data-action="prev-month" aria-label="上個月">‹</button>
            <button type="button" class="mini-icon-btn" data-action="next-month" aria-label="下個月">›</button>
          </div>
        </div>
        <div class="calendar-weekdays is-mini" aria-hidden="true">
          <span class="weekday-cell">一</span>
          <span class="weekday-cell">二</span>
          <span class="weekday-cell">三</span>
          <span class="weekday-cell">四</span>
          <span class="weekday-cell">五</span>
          <span class="weekday-cell is-weekend">六</span>
          <span class="weekday-cell is-weekend">日</span>
        </div>
        <div class="calendar-grid is-mini">${miniCalCells}</div>
        ${
          !isFocusToday
            ? `<button type="button" class="mini-back-today-btn" data-action="jump-today-focus">回到今天</button>`
            : ''
        }
      </div>

      <div class="desktop-side-card">
        <h3 class="side-card-title">來源篩選</h3>
        ${renderSourceCapsules(state.todaySourceFilter, 'select-today-source')}
      </div>
    </aside>
  `;

  return `
    ${renderLightTopBar('today')}

    <div class="today-tri-grid">
      ${desktopLeftColHtml}

      <div class="today-col-center">
        <header class="soft-date-hero">
          <div class="soft-big-day" aria-hidden="true">${d}</div>
          <div class="soft-date-meta">
            <h1 class="soft-weekday-title">${escapeHtml(weekday)}</h1>
            <div class="soft-year-month">${y} 年 ${m} 月</div>
            ${
              isFocusToday
                ? `<span class="soft-today-badge">今天</span>`
                : `<button type="button" class="soft-today-badge is-btn" data-action="jump-today-focus">回到今天</button>`
            }
          </div>
        </header>

        ${renderCompactSyncStrip()}

        <div class="mobile-only-next">
          ${renderLightNextEventCard(nextEvent, now, isFutureDay)}
        </div>

        ${renderConflictBanners(conflicts)}

        <section class="section-block" aria-label="今日時間軸">
          <div class="section-header">
            <h2 class="section-title">${isFocusToday ? '今日時間軸' : `${m}月${d}日 時間軸`}</h2>
            ${renderViewToggle()}
          </div>
          ${
            state.prefs.listMode === 'list' && events.length
              ? renderCompactList(events, { now })
              : renderLightTimelineCard(analysis, now, focusDate, nextEventId)
          }
        </section>

        <div class="mobile-only-stats">
          ${statsHtml}
        </div>
      </div>

      <aside class="today-col-right" aria-label="下一場與統計">
        ${renderLightNextEventCard(nextEvent, now, isFutureDay)}
        ${freeSlotsCardHtml}
        ${statsHtml}
      </aside>
    </div>
  `;
}

function renderDarkTodayPage(allEvents, now) {
  const analysis = analyzeDaySchedule(allEvents, now.date);
  const { events, conflicts, gapsAfterEventId, maxGap } = analysis;
  const { event: nextEvent, isFutureDay } = findNextUpcomingEvent(allEvents, now);
  const heroCopy = getHeroHeadlineDark(nextEvent, now, isFutureDay);

  let heroHtml = '';
  if (nextEvent) {
    const heroLoc = cleanLocation(nextEvent.location);
    const metaParts = [formatTimeRange(nextEvent)];
    if (heroLoc) metaParts.push(heroLoc);
    if (nextEvent.reminder && nextEvent.reminder !== '未設定提醒') metaParts.push(nextEvent.reminder);
    const ck = nextEvent.primaryColorKey;

    heroHtml = `
      <button
        type="button"
        class="hero-card hero-src-${ck}"
        data-action="open-detail"
        data-event-id="${escapeHtml(nextEvent.id)}"
      >
        <span class="hero-kicker">${escapeHtml(heroCopy.kicker)}</span>
        <div class="hero-countdown-big">${escapeHtml(heroCopy.primary)}</div>
        <h2 class="hero-title${getTitleSizeClass(nextEvent.title, 12, 18)}">${renderBalancedTitleHtml(nextEvent.title)}</h2>
        <div class="hero-meta-line">${escapeHtml(metaParts.join(' · '))}</div>
        <div class="hero-footer">
          ${nextEvent.sourceItems
            .map(
              (src) => `
              <span class="hero-source-pill">
                <span class="source-dot src-${src.colorKey}" aria-hidden="true"></span>
                <span>${escapeHtml(src.label)}</span>
              </span>
            `
            )
            .join('')}
          ${nextEvent.hasMsi ? `<span class="hero-lock-pill">唯讀鎖定</span>` : ''}
        </div>
      </button>
    `;
  } else {
    heroHtml = `
      <div class="hero-card is-free">
        <span class="hero-kicker">下一場行程</span>
        <div class="hero-countdown-big">近期全天有空</div>
        <div class="hero-meta-line">目前勾選的行事曆沒有即將到來的行程</div>
      </div>
    `;
  }

  const gapStat = formatStatMaxGap(events, maxGap);
  const gapNumericAttr =
    gapStat.numeric !== null
      ? `data-roll-target="${gapStat.numeric}" data-roll-decimals="${gapStat.decimals}"`
      : '';

  const statsHtml = `
    <div class="card-grid stat-grid-compact" data-count="3plus" aria-label="今日行程摘要">
      <div class="stat-card" style="--stat-top-bar: #38BDF8;">
        <div class="stat-value"><span class="stat-num" data-roll-target="${events.length}" data-roll-decimals="0">${events.length}</span></div>
        <div class="stat-label">今日行程</div>
      </div>
      <div class="stat-card" style="--stat-top-bar: #FB7185;">
        <div class="stat-value ${conflicts.length > 0 ? 'is-conflict' : ''}"><span class="stat-num" data-roll-target="${conflicts.length}" data-roll-decimals="0">${conflicts.length}</span></div>
        <div class="stat-label">撞期提醒</div>
      </div>
      <div class="stat-card" style="--stat-top-bar: #34D399;">
        <div class="stat-value is-gap${gapStat.text.length >= 3 ? ' is-text' : ''}"><span class="stat-num" ${gapNumericAttr}>${escapeHtml(gapStat.text)}</span>${gapStat.unit ? `<span class="stat-unit">${escapeHtml(gapStat.unit)}</span>` : ''}</div>
        <div class="stat-label">最大空檔</div>
      </div>
    </div>
  `;

  const weekData = computeWeeklyBusyness(allEvents, now.date);
  const activeDay = weekData.find((d) => d.date === state.activeChartDate);
  const tooltipHtml = activeDay
    ? `
      <div class="chart-tooltip" id="chart-tooltip" role="status">
        <span class="chart-tooltip-line">${escapeHtml(activeDay.shortDate)} 週${escapeHtml(activeDay.weekday)} · ${escapeHtml(activeDay.levelLabel)}</span>
        <span class="chart-tooltip-sub">共 ${activeDay.count} 場行程 · ${activeDay.hours} 小時</span>
      </div>
    `
    : '';

  const weeklyHtml = `
    <section class="section-block" aria-label="本週忙碌程度">
      <div class="section-header">
        <h2 class="section-title">本週忙碌程度</h2>
        <span class="section-meta">點長條看統計</span>
      </div>
      <div class="weekly-chart-card" id="weekly-chart-card">
        ${tooltipHtml}
        <div class="weekly-bars">
          ${weekData
            .map(
              (day) => `
              <button
                type="button"
                class="week-bar-btn${day.isToday ? ' is-today' : ''}${state.activeChartDate === day.date ? ' is-active' : ''}"
                data-action="select-chart-day"
                data-date="${day.date}"
                aria-label="${day.shortDate} 星期${day.weekday}，共 ${day.count} 場行程，${day.levelLabel}"
              >
                <span class="week-day-label">${day.weekday}</span>
                <span class="week-bar-track">
                  <span
                    class="week-bar-fill${day.level === 'busy' ? ' is-busy' : day.level === 'light' ? ' is-light' : ''}"
                    style="height: ${day.heightPct}%;"
                  ></span>
                </span>
                <span class="week-count-sub">${day.count}場</span>
              </button>
            `
            )
            .join('')}
        </div>
      </div>
    </section>
  `;

  let timelineBody = '';
  if (!events.length) {
    timelineBody = `<div class="empty-card is-compact"><p class="empty-title">今天沒有安排行程・全天有空</p></div>`;
  } else if (state.prefs.listMode === 'list') {
    timelineBody = renderCompactList(events, { now });
  } else {
    timelineBody = `
      <div class="timeline-track">
        ${events
          .map((evt) => {
            const gap = gapsAfterEventId.get(evt.id);
            return `${renderDarkTimelineRow(evt, isEventPast(evt, now))}${gap ? renderDarkTimelineGapRow(gap) : ''}`;
          })
          .join('')}
      </div>
    `;
  }

  return `
    <header class="page-header">
      <div class="page-header-left">
        <div class="page-date-row">
          <span class="page-date">${escapeHtml(formatDateHeading(now.date))}</span>
          <span class="mode-kicker">戰情模式</span>
        </div>
        <h1 class="page-title">今天行程</h1>
      </div>
      <div class="page-header-actions">
        ${renderThemeQuickBtn()}
      </div>
    </header>

    ${renderCompactSyncStrip()}

    <div class="desktop-two-col today-layout">
      <div class="col-primary">
        ${heroHtml}
        ${statsHtml}
        ${weeklyHtml}
      </div>
      <div class="col-secondary">
        ${renderConflictBanners(conflicts)}
        <section class="section-block" aria-label="今日時間軸">
          <div class="section-header">
            <h2 class="section-title">今日時間軸</h2>
            ${renderViewToggle()}
          </div>
          ${timelineBody}
        </section>
      </div>
    </div>
  `;
}

function renderCalendarPage(allEvents, now) {
  const isDark = state.prefs.theme === 'dark';
  const year = state.calendarYear;
  const month = state.calendarMonth;
  const monthPrefix = `${year}-${String(month + 1).padStart(2, '0')}`;
  const monthEventCount = allEvents.filter((e) => e.date.startsWith(monthPrefix)).length;

  const cellsHtml = buildMonthGridCells(
    allEvents,
    year,
    month,
    now.date,
    state.selectedDate,
    'select-calendar-date'
  );

  const dayAnalysis = analyzeDaySchedule(allEvents, state.selectedDate);
  let dayListHtml = '';
  if (!dayAnalysis.events.length) {
    dayListHtml = `<div class="empty-card is-compact"><p class="empty-title">這一天沒有安排行程</p></div>`;
  } else if (isDark) {
    dayListHtml =
      state.prefs.listMode === 'list'
        ? renderCompactList(dayAnalysis.events, { now })
        : `<div class="timeline-track">${dayAnalysis.events
            .map((evt) => {
              const gap = dayAnalysis.gapsAfterEventId.get(evt.id);
              return `${renderDarkTimelineRow(evt, isEventPast(evt, now))}${gap ? renderDarkTimelineGapRow(gap) : ''}`;
            })
            .join('')}</div>`;
  } else {
    dayListHtml = `
      <div class="cal-day-cards">
        ${dayAnalysis.events
          .map((evt) => renderCleanEventCard(evt, { compactInline: true, isPast: isEventPast(evt, now) }))
          .join('')}
      </div>
    `;
  }

  const calHeaderHtml = isDark
    ? `
      <header class="page-header">
        <div class="page-header-left">
          <span class="page-date">點選日期展開當天清單</span>
          <h1 class="page-title">月曆</h1>
        </div>
        <div class="page-header-actions">
          ${renderThemeQuickBtn()}
        </div>
      </header>
    `
    : `
      ${renderLightTopBar('calendar')}
      <header class="soft-month-hero">
        <h1 class="soft-big-month">${month + 1}月</h1>
        <div class="soft-month-meta">
          <div class="soft-month-year-row">
            <span class="soft-month-year">${year}</span>
            <div class="soft-month-arrows">
              <button type="button" class="mini-icon-btn" data-action="prev-month" aria-label="上個月">‹</button>
              <button type="button" class="mini-icon-btn" data-action="next-month" aria-label="下個月">›</button>
            </div>
          </div>
          <div class="soft-month-count">共 ${monthEventCount} 筆行程</div>
          <button type="button" class="soft-today-badge is-btn" data-action="jump-today">回到今天</button>
        </div>
      </header>
    `;

  return `
    ${calHeaderHtml}

    <div class="desktop-two-col calendar-layout">
      <div class="col-primary">
        <section class="calendar-card" aria-label="月曆檢視">
          ${
            isDark
              ? `
            <div class="calendar-toolbar">
              <h2 class="calendar-month-title">${year}年${month + 1}月</h2>
              <div class="calendar-nav-group">
                <button type="button" class="cal-nav-btn" data-action="prev-month" aria-label="上個月">‹</button>
                <button type="button" class="cal-nav-btn" data-action="jump-today">今天</button>
                <button type="button" class="cal-nav-btn" data-action="next-month" aria-label="下個月">›</button>
              </div>
            </div>
          `
              : ''
          }

          <div class="calendar-weekdays" aria-hidden="true">
            <span class="weekday-cell">一</span>
            <span class="weekday-cell">二</span>
            <span class="weekday-cell">三</span>
            <span class="weekday-cell">四</span>
            <span class="weekday-cell">五</span>
            <span class="weekday-cell is-weekend">六</span>
            <span class="weekday-cell is-weekend">日</span>
          </div>

          <div class="calendar-grid">
            ${cellsHtml}
          </div>
        </section>
      </div>

      <div class="col-secondary">
        ${renderConflictBanners(dayAnalysis.conflicts)}
        <section class="section-block" aria-label="所選日期行程">
          <div class="section-header">
            <h2 class="section-title">${escapeHtml(formatDateHeading(state.selectedDate))}</h2>
            ${isDark ? renderViewToggle() : `<span class="section-meta">${dayAnalysis.events.length ? `共 ${dayAnalysis.events.length} 筆` : '全天有空'}</span>`}
          </div>
          ${dayListHtml}
        </section>
      </div>
    </div>
  `;
}

function renderSearchPage(allEvents, now) {
  const isDark = state.prefs.theme === 'dark';
  const conflictIds = new Set();
  const dates = new Set(allEvents.map((e) => e.date));
  for (const d of dates) {
    const res = analyzeDaySchedule(allEvents, d);
    for (const evt of res.events) {
      if (evt.hasConflict) conflictIds.add(evt.id);
    }
  }

  const activeSources = getActiveSources();
  if (state.searchSource !== 'all' && !activeSources.some((s) => s.id === state.searchSource)) {
    state.searchSource = 'all';
  }

  const keyword = state.searchQuery.trim().toLowerCase();
  const filtered = allEvents
    .map((e) => ({ ...e, hasConflict: conflictIds.has(e.id) }))
    .filter((evt) => {
      if (state.searchSource !== 'all' && !evt.sourceIds.includes(state.searchSource)) {
        return false;
      }
      if (keyword) {
        const sourceText = evt.sourceItems.map((s) => s.label).join(' ');
        const hay = `${evt.title} ${evt.location} ${sourceText} ${evt.notes || ''}`.toLowerCase();
        return hay.includes(keyword);
      }
      return true;
    });

  const upcomingFiltered = filtered.filter((e) => !isEventPast(e, now));
  const pastFiltered = filtered.filter((e) => isEventPast(e, now)).reverse();

  const renderGroup = (list, pastFlag) => {
    if (!list.length) return '';
    if (isDark) {
      if (state.prefs.listMode === 'list') {
        return renderCompactList(list, { showDate: true, now, hideMergedBadge: true });
      }
      return `
        <div class="card-grid event-card-grid" data-count="${getCardGridCountAttr(list.length)}">
          ${list.map((evt) => renderDarkEventCard(evt, { showDate: true, isPast: pastFlag, hideMergedBadge: true })).join('')}
        </div>
      `;
    }
    return `
      <div class="card-grid event-card-grid" data-count="${getCardGridCountAttr(list.length)}">
        ${list.map((evt) => renderCleanEventCard(evt, { showDate: true, isPast: pastFlag, hideMergedBadge: true })).join('')}
      </div>
    `;
  };

  let resultsHtml = '';
  if (!filtered.length) {
    resultsHtml = `
      <div class="empty-card is-compact">
        <p class="empty-title">找不到符合條件的行程</p>
      </div>
    `;
  } else {
    const upPart = upcomingFiltered.length
      ? renderGroup(upcomingFiltered, false)
      : `<div class="empty-card is-compact"><p class="empty-title">符合條件的皆為已結束行程</p></div>`;

    const pastPart = pastFiltered.length
      ? `
        <div class="past-collapse-wrap">
          <button
            type="button"
            class="past-collapse-btn"
            data-action="toggle-past-search"
            aria-expanded="${state.showPastSearch}"
          >
            <span>已結束行程（${pastFiltered.length} 筆）</span>
            <span>${state.showPastSearch ? '收合 ▲' : '展開 ▼'}</span>
          </button>
          ${state.showPastSearch ? renderGroup(pastFiltered, true) : ''}
        </div>
      `
      : '';

    resultsHtml = `${upPart}${pastPart}`;
  }

  return `
    ${!isDark ? renderLightTopBar('today') : ''}

    <header class="search-hero-header">
      <div class="page-header-left">
        <h1 class="search-big-title">找行程</h1>
        <span class="search-sub-caption">未來行程在前 · 已取消自動隱藏</span>
      </div>
      ${isDark ? `<div class="page-header-actions">${renderThemeQuickBtn()}</div>` : ''}
    </header>

    <section class="search-bar-block" aria-label="搜尋與篩選">
      <div class="search-input-wrap">
        <input
          type="search"
          id="search-input"
          class="search-input is-big"
          value="${escapeHtml(state.searchQuery)}"
          placeholder="輸入關鍵字，例如：會議"
          aria-label="搜尋標題或地點"
          autocomplete="off"
        />
        ${
          state.searchQuery
            ? `<button type="button" class="search-clear-btn" data-action="clear-search" aria-label="清除搜尋文字">×</button>`
            : ''
        }
      </div>

      ${renderSourceCapsules(state.searchSource, 'select-search-source')}
    </section>

    <section class="section-block" aria-label="搜尋結果">
      ${resultsHtml}
    </section>
  `;
}

function renderGoogleAccountCard() {
  if (!state.googleConfigured) {
    return `
      <div class="settings-card">
        <div class="account-head">
          <span class="status-tag">尚未設定 Google 登入</span>
        </div>
        <div class="info-kv-list">
          <div class="info-kv-row">
            <span class="info-kv-label">設定位置</span>
            <span class="info-kv-value">config.js（googleClientId）</span>
          </div>
          <div class="info-kv-row">
            <span class="info-kv-label">權限範圍</span>
            <span class="info-kv-value">唯讀檢視（calendar.readonly）</span>
          </div>
        </div>
      </div>
    `;
  }

  if (state.dataMode !== 'google') {
    return `
      <div class="settings-card">
        <div class="account-head">
          <span class="status-tag">尚未登入 Google 帳號</span>
        </div>
        <div class="info-kv-list">
          <div class="info-kv-row">
            <span class="info-kv-label">讀取範圍</span>
            <span class="info-kv-value">過去 7 天至未來 180 天（Asia/Taipei）</span>
          </div>
          <div class="info-kv-row">
            <span class="info-kv-label">存取權限</span>
            <span class="info-kv-value">唯讀檢視，不新增、修改或刪除行程</span>
          </div>
        </div>
        <button
          type="button"
          class="primary-action-btn"
          data-action="google-login"
          ${state.isSyncing ? 'disabled' : ''}
        >
          ${state.isSyncing ? '正在登入並同步…' : '登入 Google 帳號（唯讀）'}
        </button>
      </div>
    `;
  }

  const isExpired = state.authExpired || !hasValidToken();
  const statusLabel = state.isSyncing
    ? '同步中…'
    : state.isOffline
      ? '離線快取'
      : isExpired
        ? '登入需續期'
        : '已連結（唯讀）';

  const primaryBtnAction = isExpired ? 'google-renew' : 'google-sync';
  const primaryBtnLabel = state.isSyncing ? '同步中…' : isExpired ? '重新登入' : '立即同步';

  return `
    <div class="settings-card">
      <div class="account-head">
        <span class="status-tag">${escapeHtml(statusLabel)}</span>
        <span class="section-meta">資料時間：${escapeHtml(formatSyncedTimestamp(state.googleSyncedAt))}</span>
      </div>

      ${
        isExpired && !state.isOffline
          ? `<div class="sync-strip is-expired" role="status"><span class="sync-strip-left"><span class="sync-dot is-alert"></span><span>登入已過期，點下方重新登入即可更新</span></span></div>`
          : ''
      }

      <div class="info-kv-list">
        <div class="info-kv-row">
          <span class="info-kv-label">讀取範圍</span>
          <span class="info-kv-value">過去 7 天至未來 180 天（Asia/Taipei）</span>
        </div>
        <div class="info-kv-row">
          <span class="info-kv-label">同步數量</span>
          <span class="info-kv-value">已勾選 ${state.googleSelectedIds.length} 個行事曆，共 ${state.googleEvents.length} 筆項目</span>
        </div>
      </div>

      <div class="card-grid" data-count="2">
        <button
          type="button"
          class="primary-action-btn"
          data-action="${primaryBtnAction}"
          ${state.isSyncing ? 'disabled' : ''}
        >${primaryBtnLabel}</button>
        <button
          type="button"
          class="secondary-action-btn"
          data-action="google-signout"
          ${state.isSyncing ? 'disabled' : ''}
        >登出並清除快取</button>
      </div>
    </div>
  `;
}

function renderSettingsPage() {
  const { theme, listMode, demoEnabledSources } = state.prefs;
  const isGoogle = state.dataMode === 'google';
  const sourceList = getActiveSources();
  const sourceListMeta = isGoogle
    ? `已勾選 ${state.googleSelectedIds.length} / ${sourceList.length} 個`
    : '示意來源';

  const installBtnHtml =
    state.deferredInstallPrompt && !state.isStandalone
      ? `<button type="button" class="primary-action-btn" data-action="install-pwa">安裝到主畫面（PWA）</button>`
      : '';

  return `
    <header class="page-header">
      <div class="page-header-left">
        <h1 class="page-title">設定</h1>
      </div>
      <div class="page-header-actions">
        ${renderThemeQuickBtn()}
      </div>
    </header>

    <div class="desktop-two-col settings-layout">
      <div class="col-primary">
        <section class="section-block" aria-label="Google 帳號與同步">
          <div class="section-header">
            <h2 class="section-title">Google 帳號與同步</h2>
            <span class="section-meta">唯讀直連</span>
          </div>
          ${renderGoogleAccountCard()}
        </section>

        <section class="section-block" aria-label="外觀模式設定">
          <div class="section-header">
            <h2 class="section-title">外觀模式</h2>
          </div>
          <div class="settings-card">
            <div class="card-grid" data-count="2">
              <button
                type="button"
                class="choice-card"
                data-action="set-theme"
                data-theme="light"
                aria-pressed="${theme === 'light'}"
              >
                <span class="choice-title">清爽卡片版</span>
                <span class="choice-desc">預設淺色，柔和簡潔。</span>
                <span class="choice-state">${theme === 'light' ? '使用中' : '切換'}</span>
              </button>

              <button
                type="button"
                class="choice-card"
                data-action="set-theme"
                data-theme="dark"
                aria-pressed="${theme === 'dark'}"
              >
                <span class="choice-title">戰情室版</span>
                <span class="choice-desc">深色模式，含本週忙碌圖表。</span>
                <span class="choice-state">${theme === 'dark' ? '使用中' : '切換'}</span>
              </button>
            </div>
          </div>
        </section>

        <section class="section-block" aria-label="清單顯示預設">
          <div class="section-header">
            <h2 class="section-title">清單預設格式</h2>
          </div>
          <div class="settings-card">
            <div class="card-grid" data-count="2">
              <button
                type="button"
                class="choice-card"
                data-action="set-list-mode"
                data-mode="card"
                aria-pressed="${listMode === 'card'}"
              >
                <span class="choice-title">區塊式</span>
                <span class="choice-desc">時間軸與卡片分層。</span>
                <span class="choice-state">${listMode === 'card' ? '使用中' : '切換'}</span>
              </button>

              <button
                type="button"
                class="choice-card"
                data-action="set-list-mode"
                data-mode="list"
                aria-pressed="${listMode === 'list'}"
              >
                <span class="choice-title">條列式</span>
                <span class="choice-desc">精簡對齊，快速掃描。</span>
                <span class="choice-state">${listMode === 'list' ? '使用中' : '切換'}</span>
              </button>
            </div>
          </div>
        </section>
      </div>

      <div class="col-secondary">
        <section class="section-block" aria-label="行事曆來源顯示">
          <div class="section-header">
            <h2 class="section-title">顯示的行事曆</h2>
            <span class="section-meta">${escapeHtml(sourceListMeta)}</span>
          </div>
          <div class="settings-card">
            <div class="source-setting-list">
              ${sourceList
                .map((src) => {
                  const checked = isGoogle
                    ? state.googleSelectedIds.includes(src.id)
                    : Boolean(demoEnabledSources[src.id]);
                  return `
                    <div class="source-setting-row">
                      <div class="source-setting-info">
                        <div class="source-setting-head">
                          <span class="source-dot src-${src.colorKey}"></span>
                          <span class="source-setting-name">${escapeHtml(src.label)}</span>
                          ${src.isMsi ? `<span class="mini-tag">唯讀鎖定</span>` : ''}
                        </div>
                        <span class="source-setting-desc">${escapeHtml(src.description)}</span>
                      </div>
                      <button
                        type="button"
                        class="switch-btn"
                        role="switch"
                        aria-checked="${checked}"
                        aria-label="切換顯示 ${escapeHtml(src.label)}"
                        data-action="${isGoogle ? 'toggle-google-calendar' : 'toggle-demo-source'}"
                        data-source="${escapeHtml(src.id)}"
                      >
                        <span class="switch-thumb"></span>
                      </button>
                    </div>
                  `;
                })
                .join('')}
            </div>
          </div>
        </section>

        <section class="section-block" aria-label="資料與安全邊界">
          <div class="section-header">
            <h2 class="section-title">資料與安全說明</h2>
          </div>
          <div class="settings-card">
            <div class="info-kv-list">
              <div class="info-kv-row">
                <span class="info-kv-label">資料連線</span>
                <span class="info-kv-value">瀏覽器直連 Google 日曆，不經第三方伺服器</span>
              </div>
              <div class="info-kv-row">
                <span class="info-kv-label">存取權限</span>
                <span class="info-kv-value">只申請唯讀檢視（calendar.readonly）</span>
              </div>
              <div class="info-kv-row">
                <span class="info-kv-label">MSI 工作</span>
                <span class="info-kv-value">永遠唯讀鎖定，無編輯入口</span>
              </div>
              <div class="info-kv-row">
                <span class="info-kv-label">離線與安裝</span>
                <span class="info-kv-value">${escapeHtml(state.swStatus)}</span>
              </div>
            </div>

            ${installBtnHtml}

            <button type="button" class="danger-outline-btn" data-action="reset-prefs">
              清除本機設定與快取並還原預設
            </button>
          </div>
        </section>
      </div>
    </div>
  `;
}

/* ==========================================================================
   唯讀詳情抽屜
   ========================================================================== */

function renderDetailSheet(allEvents) {
  if (!state.activeDetailEventId) {
    dom.detailBackdrop.hidden = true;
    dom.detailSheet.innerHTML = '';
    return;
  }

  const evt = allEvents.find((e) => e.id === state.activeDetailEventId);
  if (!evt) {
    state.activeDetailEventId = null;
    dom.detailBackdrop.hidden = true;
    return;
  }

  const dayAnalysis = analyzeDaySchedule(allEvents, evt.date);
  const analyzed = dayAnalysis.events.find((e) => e.id === evt.id) || evt;
  const loc = cleanLocation(analyzed.location);

  const timeExtra = analyzed.allDay
    ? analyzed.multiDayNote
      ? `（${analyzed.multiDayNote}）`
      : ''
    : analyzed.crossDayNote
      ? `（${analyzed.crossDayNote}）`
      : `（${formatDurationLabel(analyzed.endMin - analyzed.startMin)}）`;

  dom.detailSheet.innerHTML = `
    <div class="sheet-header">
      <h2 class="sheet-title" id="detail-title">${escapeHtml(analyzed.title)}</h2>
      <button type="button" class="sheet-close-btn" data-action="close-detail">關閉</button>
    </div>

    <div class="badge-row">
      ${renderSourceBadges(analyzed.sourceItems)}
      ${analyzed.isMerged ? `<span class="mini-tag">已合併 ${analyzed.sourceItems.length} 來源</span>` : ''}
      ${analyzed.hasMsi ? `<span class="mini-tag">唯讀鎖定</span>` : ''}
      ${analyzed.isRecurring ? `<span class="mini-tag">週期行程</span>` : ''}
      ${analyzed.hasConflict ? `<span class="mini-tag is-conflict">時段重疊</span>` : ''}
    </div>

    ${
      analyzed.hasConflict
        ? `
        <div class="conflict-banner">
          <span class="conflict-icon" aria-hidden="true">!</span>
          <span>與「${escapeHtml(analyzed.conflictWith.join('、'))}」時段重疊</span>
        </div>
      `
        : ''
    }

    <div class="info-kv-list">
      <div class="info-kv-row">
        <span class="info-kv-label">日期</span>
        <span class="info-kv-value">${escapeHtml(formatDateHeading(analyzed.date))}</span>
      </div>
      <div class="info-kv-row">
        <span class="info-kv-label">時間</span>
        <span class="info-kv-value">${escapeHtml(formatTimeRange(analyzed))}${escapeHtml(timeExtra)}</span>
      </div>
      ${
        loc
          ? `
        <div class="info-kv-row">
          <span class="info-kv-label">地點</span>
          <span class="info-kv-value">${escapeHtml(loc)}</span>
        </div>
      `
          : ''
      }
      <div class="info-kv-row">
        <span class="info-kv-label">提醒</span>
        <span class="info-kv-value">${escapeHtml(analyzed.reminder)}</span>
      </div>
      ${
        analyzed.notes
          ? `
        <div class="info-kv-row">
          <span class="info-kv-label">備註</span>
          <span class="info-kv-value">${escapeHtml(analyzed.notes)}</span>
        </div>
      `
          : ''
      }
    </div>

    <div class="readonly-note">
      ${
        analyzed.hasMsi
          ? '「MSI 工作同步」永遠唯讀鎖定；本工具僅供唯讀檢視。'
          : '本工具為唯讀檢視模式，不提供新增、修改或刪除。'
      }
    </div>
  `;

  dom.detailBackdrop.hidden = false;
}

/* ==========================================================================
   原生輕量動效：彈簧滑塊過渡 & 統計數字滾動
   ========================================================================== */

function animateSpringSwitchers() {
  const reduced = prefersReducedMotion();

  const topSeg = document.getElementById('top-seg-switch');
  if (topSeg) {
    const thumb = topSeg.querySelector('.soft-seg-thumb');
    const nextIdx = Number(topSeg.dataset.activeIdx || 0);
    if (thumb) {
      if (reduced || lastRenderedTopSegIdx === nextIdx) {
        thumb.style.transition = 'none';
        thumb.style.transform = `translateX(${nextIdx * 100}%)`;
        thumb.getBoundingClientRect();
        thumb.style.transition = '';
      } else {
        thumb.style.transition = 'none';
        thumb.style.transform = `translateX(${lastRenderedTopSegIdx * 100}%)`;
        thumb.getBoundingClientRect();
        thumb.style.transition = '';
        requestAnimationFrame(() => {
          thumb.style.transform = `translateX(${nextIdx * 100}%)`;
        });
      }
    }
    lastRenderedTopSegIdx = nextIdx;
  }

  const viewToggles = document.querySelectorAll('.view-toggle');
  const nextListIdx = state.prefs.listMode === 'list' ? 1 : 0;
  viewToggles.forEach((vt) => {
    const thumb = vt.querySelector('.view-toggle-thumb');
    if (!thumb) return;
    if (reduced || lastRenderedListIdx === nextListIdx) {
      thumb.style.transition = 'none';
      thumb.style.transform = `translateX(${nextListIdx * 100}%)`;
      thumb.getBoundingClientRect();
      thumb.style.transition = '';
    } else {
      thumb.style.transition = 'none';
      thumb.style.transform = `translateX(${lastRenderedListIdx * 100}%)`;
      thumb.getBoundingClientRect();
      thumb.style.transition = '';
      requestAnimationFrame(() => {
        thumb.style.transform = `translateX(${nextListIdx * 100}%)`;
      });
    }
  });
  lastRenderedListIdx = nextListIdx;
}

function animateStatNumbers() {
  for (const id of statRafIds) cancelAnimationFrame(id);
  statRafIds = [];

  if (!shouldRollStats || prefersReducedMotion()) {
    shouldRollStats = false;
    return;
  }

  const nums = document.querySelectorAll('.stat-num[data-roll-target]');
  if (!nums.length) return;
  shouldRollStats = false;

  const duration = 380;
  nums.forEach((el) => {
    const target = Number(el.dataset.rollTarget);
    const decimals = Number(el.dataset.rollDecimals || 0);
    if (!Number.isFinite(target) || target === 0) return;

    const startTime = performance.now();
    const step = (nowTs) => {
      const p = Math.min(1, (nowTs - startTime) / duration);
      const eased = 1 - Math.pow(1 - p, 3);
      const val = target * eased;
      el.textContent = decimals > 0 ? val.toFixed(decimals) : String(Math.round(val));
      if (p < 1) {
        const rafId = requestAnimationFrame(step);
        statRafIds.push(rafId);
      } else {
        el.textContent = decimals > 0 ? target.toFixed(decimals) : String(target);
      }
    };
    el.textContent = decimals > 0 ? (0).toFixed(decimals) : '0';
    const rafId = requestAnimationFrame(step);
    statRafIds.push(rafId);
  });
}

function positionChartTooltip() {
  if (!state.activeChartDate) return;
  const card = document.getElementById('weekly-chart-card');
  const tooltip = document.getElementById('chart-tooltip');
  const activeBtn = card?.querySelector(`.week-bar-btn[data-date="${state.activeChartDate}"]`);
  if (!card || !tooltip || !activeBtn) return;

  const cardRect = card.getBoundingClientRect();
  const btnRect = activeBtn.getBoundingClientRect();
  const tipRect = tooltip.getBoundingClientRect();
  const pad = 12;

  const center = btnRect.left - cardRect.left + btnRect.width / 2;
  let left = center - tipRect.width / 2;
  if (left < pad) left = pad;
  if (left + tipRect.width > cardRect.width - pad) left = cardRect.width - pad - tipRect.width;

  tooltip.style.left = `${Math.round(left)}px`;
}

/* ==========================================================================
   主題套用、同步圓鈕與主渲染
   ========================================================================== */

function applyTheme() {
  const isDark = state.prefs.theme === 'dark';
  document.documentElement.setAttribute('data-theme', state.prefs.theme);
  if (dom.metaThemeColor) {
    dom.metaThemeColor.setAttribute('content', isDark ? '#0A101F' : '#EDF1F6');
  }
}

function updateSyncFab() {
  if (!dom.syncFab || !dom.syncFabLabel) return;
  const isDark = state.prefs.theme === 'dark';
  const showFab = !isDark && (state.activeTab === 'today' || state.activeTab === 'calendar');
  dom.syncFab.hidden = !showFab;
  dom.syncFab.disabled = state.isSyncing;
  dom.syncFabLabel.textContent = state.isSyncing ? '同步中' : '同步';
}

function showToast(message) {
  dom.toast.textContent = message;
  dom.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    dom.toast.hidden = true;
  }, 2400);
}

function render({ preserveSearchFocus = false } = {}) {
  applyTheme();
  const now = getRuntimeNow(state.dataMode);
  const allEvents = getMergedEvents();

  for (const btn of dom.navButtons) {
    const isCurrent = btn.dataset.tab === state.activeTab;
    if (isCurrent) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  }

  let focusSelectionStart = null;
  if (preserveSearchFocus) {
    const activeInput = document.getElementById('search-input');
    if (activeInput && document.activeElement === activeInput) {
      focusSelectionStart = activeInput.selectionStart;
    }
  }

  let html = '';
  if (state.activeTab === 'today') {
    html = renderTodayPage(allEvents, now);
  } else if (state.activeTab === 'calendar') {
    html = renderCalendarPage(allEvents, now);
  } else if (state.activeTab === 'search') {
    html = renderSearchPage(allEvents, now);
  } else {
    html = renderSettingsPage();
  }

  dom.main.innerHTML = html;
  renderDetailSheet(allEvents);
  updateSyncFab();
  animateSpringSwitchers();
  if (state.activeTab === 'today') {
    animateStatNumbers();
  }

  if (preserveSearchFocus && focusSelectionStart !== null) {
    const nextInput = document.getElementById('search-input');
    if (nextInput) {
      nextInput.focus();
      nextInput.setSelectionRange(focusSelectionStart, focusSelectionStart);
    }
  }

  if (state.activeChartDate) requestAnimationFrame(positionChartTooltip);
}

/* ==========================================================================
   事件監聽與 PWA 註冊（絕不在 onload 自動彈視窗）
   ========================================================================== */

function navigateToTab(nextTab) {
  if (!nextTab) return;
  if (nextTab === 'today' && state.activeTab !== 'today') {
    shouldRollStats = true;
  }
  state.activeTab = nextTab;
  state.activeChartDate = null;
  window.scrollTo({ top: 0, behavior: 'instant' });
  render();
}

dom.navButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    navigateToTab(btn.dataset.tab);
  });
});

document.addEventListener(
  'pointerdown',
  (e) => {
    pointerStart = { x: e.clientX, y: e.clientY };
  },
  { passive: true }
);

window.addEventListener(
  'scroll',
  () => {
    if (state.activeChartDate) {
      state.activeChartDate = null;
      render();
    }
  },
  { passive: true }
);

window.addEventListener('resize', () => {
  if (state.activeChartDate) positionChartTooltip();
});

window.addEventListener('online', () => {
  state.isOffline = false;
  preloadGoogleIdentityScript(APP_CONFIG);
  render();
});

window.addEventListener('offline', () => {
  state.isOffline = true;
  render();
});

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  state.deferredInstallPrompt = e;
  if (state.activeTab === 'settings') render();
});

window.addEventListener('appinstalled', () => {
  state.deferredInstallPrompt = null;
  state.isStandalone = true;
  showToast('已安裝「今日行程」至主畫面');
  render();
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (state.activeDetailEventId) {
      state.activeDetailEventId = null;
      render();
    } else if (state.activeChartDate) {
      state.activeChartDate = null;
      render();
    }
  }
});

document.addEventListener('click', (e) => {
  const target = e.target;
  if (!(target instanceof Element)) return;

  if (target === dom.detailBackdrop) {
    state.activeDetailEventId = null;
    render();
    return;
  }

  const actionEl = target.closest('[data-action]');
  if (!actionEl) {
    if (state.activeChartDate && !target.closest('#weekly-chart-card')) {
      state.activeChartDate = null;
      render();
    }
    return;
  }

  const action = actionEl.dataset.action;

  if (action === 'fab-sync') {
    handleFabSyncClick();
    return;
  }

  if (action === 'switch-tab') {
    navigateToTab(actionEl.dataset.tab);
    return;
  }

  if (action === 'install-pwa' && state.deferredInstallPrompt) {
    const promptEvt = state.deferredInstallPrompt;
    state.deferredInstallPrompt = null;
    promptEvt.prompt();
    promptEvt.userChoice.finally(() => render());
    return;
  }

  if (action === 'toggle-past-search') {
    state.showPastSearch = !state.showPastSearch;
    render();
    return;
  }

  if (action === 'go-settings') {
    navigateToTab('settings');
    return;
  }

  if (action === 'google-login') {
    handleGoogleLogin({ preferSilent: false });
    return;
  }

  if (action === 'google-renew') {
    handleGoogleLogin({ preferSilent: true });
    return;
  }

  if (action === 'google-sync') {
    syncGoogleCalendars({ keepExistingSelection: true });
    return;
  }

  if (action === 'google-signout') {
    handleGoogleSignOut();
    return;
  }

  if (action === 'toggle-google-calendar') {
    const calId = actionEl.dataset.source;
    if (calId) handleToggleGoogleCalendar(calId);
    return;
  }

  if (action === 'toggle-demo-source') {
    const srcId = actionEl.dataset.source;
    if (!srcId || !(srcId in state.prefs.demoEnabledSources)) return;
    state.prefs.demoEnabledSources[srcId] = !state.prefs.demoEnabledSources[srcId];
    savePrefs(state.prefs);
    render();
    return;
  }

  if (action === 'toggle-theme') {
    state.prefs.theme = state.prefs.theme === 'dark' ? 'light' : 'dark';
    state.activeChartDate = null;
    shouldRollStats = true;
    savePrefs(state.prefs);
    render();
    showToast(state.prefs.theme === 'dark' ? '已切換為戰情室深色模式' : '已切換為清爽柔和淺色模式');
    return;
  }

  if (action === 'set-theme') {
    const nextTheme = actionEl.dataset.theme === 'dark' ? 'dark' : 'light';
    state.prefs.theme = nextTheme;
    state.activeChartDate = null;
    shouldRollStats = true;
    savePrefs(state.prefs);
    render();
    showToast(nextTheme === 'dark' ? '已套用戰情室版（深色）' : '已套用清爽卡片版（淺色）');
    return;
  }

  if (action === 'set-list-mode') {
    const nextMode = actionEl.dataset.mode === 'list' ? 'list' : 'card';
    state.prefs.listMode = nextMode;
    savePrefs(state.prefs);
    render();
    return;
  }

  if (action === 'select-chart-day') {
    if (pointerStart) {
      const dx = Math.abs(e.clientX - pointerStart.x);
      const dy = Math.abs(e.clientY - pointerStart.y);
      if (dx > 8 || dy > 8) return;
    }
    const clickedDate = actionEl.dataset.date;
    state.activeChartDate = state.activeChartDate === clickedDate ? null : clickedDate;
    render();
    return;
  }

  if (action === 'open-detail') {
    state.activeDetailEventId = actionEl.dataset.eventId || null;
    render();
    return;
  }

  if (action === 'close-detail') {
    state.activeDetailEventId = null;
    render();
    return;
  }

  if (action === 'select-calendar-date') {
    const dateStr = actionEl.dataset.date;
    if (!dateStr) return;
    state.selectedDate = dateStr;
    const { y, m } = parseDateParts(dateStr);
    state.calendarYear = y;
    state.calendarMonth = m - 1;
    render();
    return;
  }

  if (action === 'select-today-mini-date') {
    const dateStr = actionEl.dataset.date;
    if (!dateStr) return;
    state.todayFocusDate = dateStr;
    const { y, m } = parseDateParts(dateStr);
    state.calendarYear = y;
    state.calendarMonth = m - 1;
    shouldRollStats = true;
    render();
    return;
  }

  if (action === 'jump-today-focus') {
    const now = getRuntimeNow(state.dataMode);
    state.todayFocusDate = now.date;
    state.calendarYear = now.year;
    state.calendarMonth = now.month - 1;
    shouldRollStats = true;
    render();
    return;
  }

  if (action === 'select-today-source') {
    state.todaySourceFilter = actionEl.dataset.value || 'all';
    shouldRollStats = true;
    render();
    return;
  }

  if (action === 'prev-month') {
    state.calendarMonth -= 1;
    if (state.calendarMonth < 0) {
      state.calendarMonth = 11;
      state.calendarYear -= 1;
    }
    render();
    return;
  }

  if (action === 'next-month') {
    state.calendarMonth += 1;
    if (state.calendarMonth > 11) {
      state.calendarMonth = 0;
      state.calendarYear += 1;
    }
    render();
    return;
  }

  if (action === 'jump-today') {
    const now = getRuntimeNow(state.dataMode);
    state.calendarYear = now.year;
    state.calendarMonth = now.month - 1;
    state.selectedDate = now.date;
    render();
    return;
  }

  if (action === 'clear-search') {
    state.searchQuery = '';
    render({ preserveSearchFocus: true });
    return;
  }

  if (action === 'select-search-source') {
    state.searchSource = actionEl.dataset.value || 'all';
    render();
    return;
  }

  if (action === 'reset-prefs') {
    const tokenToRevoke = state.accessToken;
    state.accessToken = null;
    state.tokenExpiresAt = 0;
    state.authExpired = false;
    state.needsExplicitConsent = false;
    state.dataMode = 'demo';
    state.googleSyncedAt = '';
    state.googleCalendars = [];
    state.googleSelectedIds = [];
    state.googleEvents = [];
    localStorage.removeItem(PREFS_KEY);
    clearGoogleCache();
    state.prefs = structuredClone(DEFAULT_PREFS);
    state.searchQuery = '';
    state.searchSource = 'all';
    state.todaySourceFilter = 'all';
    state.activeChartDate = null;
    const demoNow = getRuntimeNow('demo');
    state.selectedDate = demoNow.date;
    state.todayFocusDate = demoNow.date;
    state.calendarYear = demoNow.year;
    state.calendarMonth = demoNow.month - 1;
    shouldRollStats = true;
    if ('caches' in window) {
      caches
        .keys()
        .then((keys) =>
          Promise.all(
            keys
              .filter((k) => k.startsWith('neon-calendar-'))
              .map((k) => caches.delete(k))
          )
        )
        .catch(() => {});
    }
    revokeAccessToken(tokenToRevoke);
    render();
    showToast('已清除本機設定與快取');
  }
});

document.addEventListener('input', (e) => {
  const target = e.target;
  if (target instanceof HTMLInputElement && target.id === 'search-input') {
    state.searchQuery = target.value;
    render({ preserveSearchFocus: true });
  }
});

setInterval(() => {
  if (state.dataMode === 'google' && state.activeTab === 'today') {
    render();
  }
}, 60 * 1000);

function initServiceWorker() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker
      .register('./sw.js', { scope: './' })
      .then(() => {
        state.swStatus = state.isStandalone
          ? '已安裝為獨立 PWA（離線可用）'
          : '已就緒（支援安裝至主畫面與離線檢視）';
        if (state.activeTab === 'settings') render();
      })
      .catch(() => {
        state.swStatus = 'PWA 設定檔已就緒';
        if (state.activeTab === 'settings') render();
      });
  } else {
    state.swStatus = '此瀏覽器不支援離線快取';
  }
}

initServiceWorker();
preloadGoogleIdentityScript(APP_CONFIG);
render();
