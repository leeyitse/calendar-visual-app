import { APP_CONFIG, isGoogleClientConfigured } from './config.js';
import {
  MOCK_NOW,
  CALENDAR_SOURCES,
  RAW_MOCK_EVENTS,
} from './data.js';
import {
  CalendarAuthError,
  getTaipeiParts,
  addDaysToDateStr,
  computeDefaultSelectedIds,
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
  theme: 'light', // A 清爽卡片版為預設淺色模式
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

/**
 * 本機快取只保存顯示所需欄位（不含 Access Token、Email 或原始回應）
 */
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
        location: e.location,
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
  // 僅存記憶體的授權狀態
  accessToken: null,
  tokenExpiresAt: 0,
  // 同步與連線狀態
  isSyncing: false,
  authExpired: Boolean(initialCache && navigator.onLine !== false),
  isOffline: typeof navigator !== 'undefined' && navigator.onLine === false,
  lastNoticeMessage: '',
  // Google 資料（來自同步或本機快取）
  googleSyncedAt: initialCache?.syncedAt || '',
  googleCalendars: initialCache?.calendars || [],
  googleSelectedIds: initialCache?.selectedCalendarIds || [],
  googleEvents: initialCache?.events || [],
  // 介面導覽與篩選狀態
  activeTab: 'today',
  selectedDate: initialNow.date,
  calendarYear: initialNow.year,
  calendarMonth: initialNow.month - 1,
  searchQuery: '',
  searchSource: 'all',
  searchRange: 'all',
  openDropdown: null,
  activeChartDate: null,
  activeDetailEventId: null,
  swStatus: '檢查中',
};

const dom = {
  main: document.getElementById('main-content'),
  navButtons: Array.from(document.querySelectorAll('.nav-btn')),
  detailBackdrop: document.getElementById('detail-backdrop'),
  detailSheet: document.getElementById('detail-sheet'),
  toast: document.getElementById('toast'),
  metaThemeColor: document.getElementById('meta-theme-color'),
};

let toastTimer = null;
let pointerStart = null;

/* ==========================================================================
   日期與格式化工具
   ========================================================================== */

function toMinutes(hhmm) {
  if (hhmm === '24:00') return 24 * 60;
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

function parseDateParts(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return { y, m, d };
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

function formatSyncedTimeOnly(isoStr) {
  if (!isoStr) return MOCK_NOW.syncTimeLabel;
  return getTaipeiParts(isoStr).timeStr;
}

function formatTimeRange(evt) {
  if (evt.allDay) return '全天';
  if (evt.crossDayNote) return `${evt.start}–24:00`;
  return `${evt.start}–${evt.end}`;
}

function formatDurationLabel(minutes) {
  if (minutes <= 0) return '';
  if (minutes < 60) return `${minutes} 分鐘`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? `${h} 小時` : `${h} 小時 ${m} 分鐘`;
}

function getWeekDatesFor(baseDateStr) {
  const { y, m, d } = parseDateParts(baseDateStr);
  const dt = new Date(y, m - 1, d);
  const mondayOffset = (dt.getDay() + 6) % 7;
  const mondayStr = addDaysToDateStr(baseDateStr, -mondayOffset);
  return Array.from({ length: 7 }, (_, i) => addDaysToDateStr(mondayStr, i));
}

function escapeHtml(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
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

/* ==========================================================================
   資料來源與跨行事曆去重合併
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
  if (state.dataMode === 'google') {
    const selectedSet = new Set(state.googleSelectedIds);
    return state.googleEvents.filter((evt) => selectedSet.has(evt.source));
  }
  return getDemoEventsNormalized();
}

/**
 * 合併跨行事曆相同日期、相同起訖時間、相同標題的重複行程，並保留全部來源標示
 */
function getMergedEvents() {
  const visibleRaw = getRawVisibleEvents();
  const map = new Map();

  for (const item of visibleRaw) {
    const normTitle = String(item.title || '').trim().replace(/\s+/g, ' ').toLowerCase();
    const timeKey = item.allDay ? 'ALLDAY' : `${item.start}-${item.end}`;
    const key = `${item.date}|${timeKey}|${normTitle}`;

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
        sourceItems: [sourceBadgeObj],
        mergedIds: [item.id],
      });
    } else {
      const existing = map.get(key);
      if (!existing.sourceItems.some((s) => s.id === sourceBadgeObj.id)) {
        existing.sourceItems.push(sourceBadgeObj);
      }
      if (!existing.location || existing.location === '未填寫地點') {
        if (item.location && item.location !== '未填寫地點') existing.location = item.location;
      }
      if (!existing.notes && item.notes) existing.notes = item.notes;
      existing.isRecurring = existing.isRecurring || Boolean(item.isRecurring);
      existing.mergedIds.push(item.id);
    }
  }

  const merged = Array.from(map.values()).map((evt) => {
    evt.sourceItems.sort(
      (a, b) => COLOR_ORDER.indexOf(a.colorKey) - COLOR_ORDER.indexOf(b.colorKey) || a.label.localeCompare(b.label, 'zh-Hant')
    );
    const primaryItem = evt.sourceItems[0];
    const hasMsi = evt.sourceItems.some((s) => s.isMsi);
    const isLocked = evt.sourceItems.some((s) => s.readOnlyLocked);
    return {
      ...evt,
      primaryColorKey: primaryItem.colorKey,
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

/**
 * 分析指定日期的行程：重疊撞期、空檔與最大空檔
 */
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
  let maxGap = 0;
  let maxGapRange = '';

  if (timed.length >= 2) {
    let runningEnd = timed[0].endMin;
    let runningEndEventId = timed[0].id;
    let runningEndLabel = timed[0].end;

    for (let i = 1; i < timed.length; i++) {
      const curr = timed[i];
      if (curr.startMin > runningEnd) {
        const gapMin = curr.startMin - runningEnd;
        if (gapMin >= 15) {
          const rangeLabel = `${runningEndLabel}–${curr.start}`;
          gapsAfterEventId.set(runningEndEventId, {
            minutes: gapMin,
            range: rangeLabel,
            isMax: false,
          });
          if (gapMin > maxGap) {
            maxGap = gapMin;
            maxGapRange = rangeLabel;
          }
        }
      }
      if (curr.endMin >= runningEnd) {
        runningEnd = curr.endMin;
        runningEndEventId = curr.id;
        runningEndLabel = curr.end;
      }
    }

    for (const gap of gapsAfterEventId.values()) {
      if (gap.minutes === maxGap && maxGap > 0) {
        gap.isMax = true;
      }
    }
  }

  return {
    events: dayEvents,
    conflicts,
    gapsAfterEventId,
    maxGap,
    maxGapRange,
  };
}

function getNextUpcomingEvent(todayEvents, nowMinutes) {
  const timed = todayEvents.filter((e) => !e.allDay);
  const upcoming = timed.find((e) => e.startMin >= nowMinutes);
  if (upcoming) return upcoming;
  const ongoing = timed.find((e) => e.startMin <= nowMinutes && nowMinutes < e.endMin);
  if (ongoing) return ongoing;
  return todayEvents.find((e) => e.allDay) || timed[timed.length - 1] || null;
}

function getCountdownLabel(evt, nowMinutes) {
  if (!evt) return '';
  if (evt.allDay) return '今日全天行程';
  const diff = evt.startMin - nowMinutes;
  if (diff > 0) {
    if (diff < 60) return `下一場 · ${diff} 分鐘後`;
    const h = Math.floor(diff / 60);
    const m = diff % 60;
    return m === 0 ? `下一場 · ${h} 小時後` : `下一場 · ${h} 小時 ${m} 分鐘後`;
  }
  if (nowMinutes < evt.endMin) {
    return '進行中';
  }
  return '今日已結束';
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
   Google 登入、同步與登出流程（唯讀）
   ========================================================================== */

function hasValidToken() {
  return Boolean(state.accessToken && Date.now() < state.tokenExpiresAt);
}

async function syncGoogleCalendars({ keepExistingSelection = true } = {}) {
  if (!hasValidToken()) {
    state.authExpired = true;
    state.lastNoticeMessage = 'Google 登入授權已過期，請重新登入以更新行程。';
    render();
    return false;
  }

  state.isSyncing = true;
  state.lastNoticeMessage = '';
  render();

  try {
    const calendars = await fetchCalendarList(state.accessToken);

    let selectedIds;
    if (keepExistingSelection && state.googleSelectedIds.length > 0) {
      const validIds = new Set(calendars.map((c) => c.id));
      selectedIds = state.googleSelectedIds.filter((id) => validIds.has(id));
      if (!selectedIds.length) {
        selectedIds = computeDefaultSelectedIds(calendars);
      }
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
    state.isOffline = false;
    state.searchSource = 'all';

    // 將月曆與今日基準日切換為真實今天
    const now = getRuntimeNow('google');
    state.selectedDate = now.date;
    state.calendarYear = now.year;
    state.calendarMonth = now.month - 1;

    saveGoogleCache({
      syncedAt,
      calendars,
      selectedCalendarIds: selectedIds,
      events,
    });

    showToast(`同步完成，已更新 ${events.length} 筆唯讀行程`);
    return true;
  } catch (err) {
    if (err instanceof CalendarAuthError) {
      if (err.code === 'AUTH_EXPIRED') {
        state.accessToken = null;
        state.tokenExpiresAt = 0;
        state.authExpired = true;
        state.lastNoticeMessage = err.userMessage;
        showToast('登入授權已過期，請重新登入');
      } else if (err.code === 'OFFLINE') {
        state.isOffline = true;
        state.lastNoticeMessage = err.userMessage;
        showToast('目前離線，顯示上次快取資料');
      } else {
        state.lastNoticeMessage = err.userMessage;
        showToast(err.userMessage);
      }
    } else {
      state.lastNoticeMessage = '暫時無法讀取 Google 日曆資料，請稍後再試。';
      showToast('暫時無法讀取資料，請稍後再試');
    }
    return false;
  } finally {
    state.isSyncing = false;
    render();
  }
}

async function handleGoogleLogin({ prompt = 'consent' } = {}) {
  if (!state.googleConfigured) {
    showToast('尚未設定 Google 登入，請先於 config.js 填入設定值');
    return;
  }

  state.isSyncing = true;
  state.lastNoticeMessage = '';
  render();

  try {
    const tokenRes = await requestReadOnlyAccessToken({ prompt, config: APP_CONFIG });
    state.accessToken = tokenRes.accessToken;
    state.tokenExpiresAt = tokenRes.expiresAt;
    state.authExpired = false;
    state.isOffline = false;
    await syncGoogleCalendars({ keepExistingSelection: state.dataMode === 'google' && state.googleSelectedIds.length > 0 });
  } catch (err) {
    state.isSyncing = false;
    const msg =
      err instanceof CalendarAuthError
        ? err.userMessage
        : '無法完成 Google 登入，請稍後再試。';
    state.lastNoticeMessage = msg;
    showToast(msg);
    render();
  }
}

async function handleGoogleSignOut() {
  const tokenToRevoke = state.accessToken;
  state.accessToken = null;
  state.tokenExpiresAt = 0;
  state.authExpired = false;
  state.lastNoticeMessage = '';
  state.dataMode = 'demo';
  state.googleSyncedAt = '';
  state.googleCalendars = [];
  state.googleSelectedIds = [];
  state.googleEvents = [];
  state.searchSource = 'all';
  state.activeChartDate = null;
  state.activeDetailEventId = null;

  clearGoogleCache();

  const demoNow = getRuntimeNow('demo');
  state.selectedDate = demoNow.date;
  state.calendarYear = demoNow.year;
  state.calendarMonth = demoNow.month - 1;

  render();
  await revokeAccessToken(tokenToRevoke);
  showToast('已登出並清除本機快取資料');
}

async function handleToggleGoogleCalendar(calId) {
  const exists = state.googleSelectedIds.includes(calId);
  const nextIds = exists
    ? state.googleSelectedIds.filter((id) => id !== calId)
    : [...state.googleSelectedIds, calId];

  state.googleSelectedIds = nextIds;

  // 若剛勾選的新行事曆目前快取沒有事件，且有有效授權，直接補抓最新事件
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
        state.lastNoticeMessage = err.userMessage;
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

function renderSyncStatusPill() {
  if (state.isSyncing) {
    return `<div class="sync-pill" aria-label="正在同步資料"><span class="sync-dot is-warn" aria-hidden="true"></span><span>同步中…</span></div>`;
  }
  if (state.dataMode === 'google') {
    if (state.isOffline) {
      return `<div class="sync-pill" aria-label="離線快取模式"><span class="sync-dot is-warn" aria-hidden="true"></span><span>離線快取 · ${escapeHtml(formatSyncedTimeOnly(state.googleSyncedAt))}</span></div>`;
    }
    if (state.authExpired || !hasValidToken()) {
      return `<div class="sync-pill" aria-label="登入已過期"><span class="sync-dot is-alert" aria-hidden="true"></span><span>登入已過期</span></div>`;
    }
    return `<div class="sync-pill" aria-label="同步狀態正常"><span class="sync-dot" aria-hidden="true"></span><span>同步正常 · ${escapeHtml(formatSyncedTimeOnly(state.googleSyncedAt))}</span></div>`;
  }
  if (!state.googleConfigured) {
    return `<div class="sync-pill" aria-label="尚未設定 Google 登入"><span class="sync-dot is-neutral" aria-hidden="true"></span><span>示意資料</span></div>`;
  }
  return `<div class="sync-pill" aria-label="尚未登入 Google 帳號"><span class="sync-dot is-neutral" aria-hidden="true"></span><span>未登入 · 示意</span></div>`;
}

function renderDataStatusBanner() {
  // 1. 已連結 Google 但授權已過期 -> 白話提醒重新登入，仍保留快取可檢視
  if (state.dataMode === 'google' && (state.authExpired || !hasValidToken()) && !state.isOffline) {
    return `
      <div class="status-notice is-expired" role="alert">
        <div class="status-notice-body">
          <strong class="status-notice-title">登入已過期，請重新登入</strong>
          <span class="status-notice-desc">目前先顯示上次快取資料（資料時間 ${escapeHtml(formatSyncedTimestamp(state.googleSyncedAt))}）。</span>
        </div>
        <button type="button" class="status-notice-btn" data-action="google-login">重新登入</button>
      </div>
    `;
  }

  // 2. 已連結 Google 但目前離線 -> 明確標示離線與快取時間
  if (state.dataMode === 'google' && state.isOffline) {
    return `
      <div class="status-notice is-offline" role="status">
        <div class="status-notice-body">
          <strong class="status-notice-title">目前離線，顯示本機快取資料</strong>
          <span class="status-notice-desc">資料時間：${escapeHtml(formatSyncedTimestamp(state.googleSyncedAt))}，恢復連線後可點設定頁同步。</span>
        </div>
      </div>
    `;
  }

  // 3. 已連結 Google 且連線正常 -> 淺色版也清楚標示資料時間與唯讀來源
  if (state.dataMode === 'google') {
    return `
      <div class="status-notice is-live" role="status">
        <div class="status-notice-body">
          <strong class="status-notice-title">Google 日曆唯讀資料</strong>
          <span class="status-notice-desc">資料時間：${escapeHtml(formatSyncedTimestamp(state.googleSyncedAt))}（含過去 7 天至未來 180 天）</span>
        </div>
        <button type="button" class="status-notice-btn" data-action="google-sync" ${state.isSyncing ? 'disabled' : ''}>
          ${state.isSyncing ? '同步中' : '立即同步'}
        </button>
      </div>
    `;
  }

  // 4. 尚未設定 Google Client ID -> 白話提示「尚未設定 Google 登入」，仍可看示意資料
  if (!state.googleConfigured) {
    return `
      <div class="status-notice is-unconfigured" role="status">
        <div class="status-notice-body">
          <strong class="status-notice-title">尚未設定 Google 登入</strong>
          <span class="status-notice-desc">目前顯示示意資料，待填入設定檔後即可唯讀讀取自己的 Google 日曆。</span>
        </div>
        <button type="button" class="status-notice-btn" data-action="go-settings">查看設定</button>
      </div>
    `;
  }

  // 5. 已設定 Client ID 但尚未登入
  return `
    <div class="status-notice is-unconfigured" role="status">
      <div class="status-notice-body">
        <strong class="status-notice-title">目前顯示示意資料</strong>
        <span class="status-notice-desc">登入自己的 Google 帳號後，即可唯讀檢視真實行程。</span>
      </div>
      <button type="button" class="status-notice-btn" data-action="google-login">登入 Google</button>
    </div>
  `;
}

function renderViewToggle() {
  const mode = state.prefs.listMode;
  return `
    <div class="view-toggle" role="group" aria-label="清單顯示方式">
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

function renderEventCard(evt, { showDate = false } = {}) {
  const accent = getAccentVar(evt.primaryColorKey);
  const conflictClass = evt.hasConflict ? ' is-conflict' : '';

  return `
    <button
      type="button"
      class="event-card${conflictClass}"
      style="--event-accent: ${accent};"
      data-action="open-detail"
      data-event-id="${escapeHtml(evt.id)}"
    >
      <div class="event-card-top">
        <div class="event-time-col">
          <span class="event-time">${escapeHtml(formatTimeRange(evt))}</span>
          ${showDate ? `<span class="event-date-tag">${escapeHtml(formatShortDate(evt.date))}</span>` : ''}
          ${evt.isRecurring ? `<span class="meta-pill">週期</span>` : ''}
        </div>
        ${evt.hasConflict ? `<span class="conflict-badge">撞期重疊</span>` : ''}
      </div>

      <h3 class="event-title">${escapeHtml(evt.title)}</h3>

      <div class="event-meta-bar">
        <span class="event-location">
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"></path>
            <circle cx="12" cy="10" r="3"></circle>
          </svg>
          <span>${escapeHtml(evt.location)}</span>
        </span>
        <div class="badge-row">
          ${renderSourceBadges(evt.sourceItems)}
          ${evt.isMerged ? `<span class="merged-badge">已合併 ${evt.sourceItems.length} 來源</span>` : ''}
          ${evt.hasMsi ? `<span class="lock-badge">唯讀鎖定</span>` : ''}
        </div>
      </div>
    </button>
  `;
}

function renderCompactList(events, { showDate = false } = {}) {
  return `
    <div class="compact-list">
      ${events
        .map(
          (evt) => `
          <button
            type="button"
            class="compact-row"
            data-action="open-detail"
            data-event-id="${escapeHtml(evt.id)}"
          >
            <div class="compact-time-col">
              <span class="compact-time">${escapeHtml(evt.allDay ? '全天' : evt.start)}</span>
              ${
                showDate
                  ? `<span class="compact-date">${escapeHtml(formatShortDate(evt.date))}</span>`
                  : `<span class="compact-date">${escapeHtml(evt.allDay ? '整日' : evt.end)}</span>`
              }
            </div>
            <div class="compact-body">
              <span class="compact-title">${escapeHtml(evt.title)}</span>
              <div class="compact-sub">
                <span>${escapeHtml(evt.location)}</span>
                ${renderSourceBadges(evt.sourceItems)}
                ${evt.hasConflict ? `<span class="conflict-badge">撞期重疊</span>` : ''}
                ${evt.isMerged ? `<span class="merged-badge">已合併 ${evt.sourceItems.length} 來源</span>` : ''}
              </div>
            </div>
          </button>
        `
        )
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
        <span class="conflict-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round">
            <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path>
            <line x1="12" y1="9" x2="12" y2="13"></line>
            <line x1="12" y1="17" x2="12.01" y2="17"></line>
          </svg>
        </span>
        <span>${escapeHtml(c.range)} 時段重疊：「${escapeHtml(c.titles[0])}」與「${escapeHtml(c.titles[1])}」，請確認行程安排</span>
      </div>
    `
    )
    .join('');
}

function renderGapBanner(gap, isToday = true) {
  const maxTag = gap.isMax ? (isToday ? '（今日最大空檔）' : '（當日最大空檔）') : '';
  return `
    <div class="gap-banner">
      <span class="gap-icon" aria-hidden="true">✓</span>
      <span>${escapeHtml(gap.range)} 有 ${gap.minutes} 分鐘空檔${maxTag}</span>
    </div>
  `;
}

/* ==========================================================================
   四頁渲染函式
   ========================================================================== */

function renderTodayPage(allEvents, now) {
  const isDark = state.prefs.theme === 'dark';
  const analysis = analyzeDaySchedule(allEvents, now.date);
  const { events, conflicts, gapsAfterEventId, maxGap } = analysis;
  const nextEvent = getNextUpcomingEvent(events, now.minutesFromMidnight);

  const heroHtml = nextEvent
    ? `
      <button
        type="button"
        class="hero-card"
        data-action="open-detail"
        data-event-id="${escapeHtml(nextEvent.id)}"
      >
        <div class="hero-kicker-row">
          <span class="hero-countdown">${escapeHtml(getCountdownLabel(nextEvent, now.minutesFromMidnight))}</span>
        </div>
        <h2 class="hero-title">${escapeHtml(nextEvent.title)}</h2>
        <div class="hero-meta-row">
          <span class="hero-time">${escapeHtml(formatTimeRange(nextEvent))}</span>
          <span class="hero-submeta">${escapeHtml(nextEvent.location)} · ${escapeHtml(nextEvent.reminder)}</span>
        </div>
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
    `
    : `
      <div class="empty-card">
        <p class="empty-title">今天目前沒有顯示中的行程</p>
        <p class="empty-desc">可在「設定」勾選行事曆來源，或切換到月曆查看其他日期。</p>
      </div>
    `;

  const statsHtml = `
    <div class="card-grid" data-count="3plus" aria-label="今日行程摘要">
      <div class="stat-card" style="--stat-top-bar: #38BDF8;">
        <div class="stat-value">${events.length}</div>
        <div class="stat-label">今日行程</div>
      </div>
      <div class="stat-card" style="--stat-top-bar: #FB7185;">
        <div class="stat-value ${conflicts.length > 0 ? 'is-conflict' : ''}">${conflicts.length}</div>
        <div class="stat-label">撞期提醒</div>
      </div>
      <div class="stat-card" style="--stat-top-bar: #34D399;">
        <div class="stat-value is-gap">${maxGap}<span class="stat-unit">分</span></div>
        <div class="stat-label">最大空檔</div>
      </div>
    </div>
  `;

  let weeklyHtml = '';
  if (isDark) {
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

    weeklyHtml = `
      <section class="section-block" aria-label="本週忙碌程度">
        <div class="section-header">
          <h2 class="section-title">本週忙碌程度</h2>
          <span class="section-meta">點長條看當日統計</span>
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
  }

  let timelineContent = '';
  if (!events.length) {
    timelineContent = `
      <div class="empty-card">
        <p class="empty-title">今天沒有安排行程</p>
        <p class="empty-desc">如需檢視其他行事曆，可前往「設定」調整勾選項目。</p>
      </div>
    `;
  } else if (state.prefs.listMode === 'list') {
    const gapItems = Array.from(gapsAfterEventId.values())
      .map((g) => renderGapBanner(g, true))
      .join('');
    timelineContent = `${renderCompactList(events)}${gapItems}`;
  } else {
    timelineContent = `
      <div class="timeline-list">
        ${events
          .map((evt) => {
            const gap = gapsAfterEventId.get(evt.id);
            return `${renderEventCard(evt)}${gap ? renderGapBanner(gap, true) : ''}`;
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
          ${isDark ? `<span class="mode-kicker">戰情模式</span>` : ''}
        </div>
        <h1 class="page-title">今天行程</h1>
      </div>
      <div class="page-header-actions">
        ${isDark ? renderSyncStatusPill() : ''}
        ${renderThemeQuickBtn()}
      </div>
    </header>

    ${renderDataStatusBanner()}
    ${heroHtml}
    ${statsHtml}
    ${weeklyHtml}
    ${renderConflictBanners(conflicts)}

    <section class="section-block" aria-label="今日時間軸">
      <div class="section-header">
        <h2 class="section-title">接下來</h2>
        ${renderViewToggle()}
      </div>
      ${timelineContent}
    </section>
  `;
}

function renderCalendarPage(allEvents, now) {
  const year = state.calendarYear;
  const month = state.calendarMonth;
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
    if (dateStr === now.date) classes.push('is-today');
    if (dateStr === state.selectedDate) classes.push('is-selected');

    cells.push(`
      <button
        type="button"
        class="${classes.join(' ')}"
        data-action="select-calendar-date"
        data-date="${dateStr}"
        aria-pressed="${dateStr === state.selectedDate}"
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

  const dayAnalysis = analyzeDaySchedule(allEvents, state.selectedDate);
  const isSelectedToday = state.selectedDate === now.date;
  let dayListHtml = '';
  if (!dayAnalysis.events.length) {
    dayListHtml = `
      <div class="empty-card">
        <p class="empty-title">這一天沒有安排行程</p>
        <p class="empty-desc">點選其他有色點的日期即可檢視當天安排。</p>
      </div>
    `;
  } else if (state.prefs.listMode === 'list') {
    dayListHtml = renderCompactList(dayAnalysis.events);
  } else {
    dayListHtml = `
      <div class="timeline-list">
        ${dayAnalysis.events
          .map((evt) => {
            const gap = dayAnalysis.gapsAfterEventId.get(evt.id);
            return `${renderEventCard(evt)}${gap ? renderGapBanner(gap, isSelectedToday) : ''}`;
          })
          .join('')}
      </div>
    `;
  }

  const legendItems = [
    { colorKey: 'msi', label: 'MSI 工作' },
    { colorKey: 'family', label: '家庭' },
    { colorKey: 'personal', label: '個人' },
    { colorKey: 'holiday', label: '假日' },
  ];

  return `
    <header class="page-header">
      <div class="page-header-left">
        <span class="page-date">點選日期展開當天清單</span>
        <h1 class="page-title">月曆</h1>
      </div>
      <div class="page-header-actions">
        ${renderThemeQuickBtn()}
      </div>
    </header>

    <section class="calendar-card" aria-label="月曆檢視">
      <div class="calendar-toolbar">
        <h2 class="calendar-month-title">${year}年${month + 1}月</h2>
        <div class="calendar-nav-group">
          <button type="button" class="cal-nav-btn" data-action="prev-month" aria-label="上個月">‹</button>
          <button type="button" class="cal-nav-btn" data-action="jump-today">今天</button>
          <button type="button" class="cal-nav-btn" data-action="next-month" aria-label="下個月">›</button>
        </div>
      </div>

      <div class="calendar-weekdays" aria-hidden="true">
        <span class="weekday-cell">一</span>
        <span class="weekday-cell">二</span>
        <span class="weekday-cell">三</span>
        <span class="weekday-cell">四</span>
        <span class="weekday-cell">五</span>
        <span class="weekday-cell">六</span>
        <span class="weekday-cell">日</span>
      </div>

      <div class="calendar-grid">
        ${cells.join('')}
      </div>

      <div class="calendar-legend" aria-label="圖例說明">
        ${legendItems
          .map(
            (src) => `
          <span class="legend-item">
            <span class="source-dot src-${src.colorKey}"></span>
            <span>${escapeHtml(src.label)}</span>
          </span>
        `
          )
          .join('')}
        <span class="legend-item">
          <span class="legend-bar" style="background-color: var(--color-conflict);"></span>
          <span>較忙碌</span>
        </span>
      </div>
    </section>

    ${renderConflictBanners(dayAnalysis.conflicts)}

    <section class="section-block" aria-label="所選日期行程">
      <div class="section-header">
        <div>
          <h2 class="section-title">${escapeHtml(formatDateHeading(state.selectedDate))}</h2>
          <span class="section-meta">共 ${dayAnalysis.events.length} 筆行程${dayAnalysis.maxGap ? ` · 最大空檔 ${dayAnalysis.maxGap} 分鐘` : ''}</span>
        </div>
        ${renderViewToggle()}
      </div>
      ${dayListHtml}
    </section>
  `;
}

function renderSearchPage(allEvents, now) {
  const conflictIds = new Set();
  const dates = new Set(allEvents.map((e) => e.date));
  for (const d of dates) {
    const res = analyzeDaySchedule(allEvents, d);
    for (const evt of res.events) {
      if (evt.hasConflict) conflictIds.add(evt.id);
    }
  }

  const weekDates = getWeekDatesFor(now.date);
  const currentMonthPrefix = now.date.slice(0, 7);
  const future30End = addDaysToDateStr(now.date, 30);

  const keyword = state.searchQuery.trim().toLowerCase();
  const filtered = allEvents
    .map((e) => ({ ...e, hasConflict: conflictIds.has(e.id) }))
    .filter((evt) => {
      if (state.searchSource !== 'all' && !evt.sourceIds.includes(state.searchSource)) {
        return false;
      }
      if (state.searchRange === 'today' && evt.date !== now.date) {
        return false;
      }
      if (state.searchRange === 'week' && !weekDates.includes(evt.date)) {
        return false;
      }
      if (state.searchRange === 'month' && !evt.date.startsWith(currentMonthPrefix)) {
        return false;
      }
      if (state.searchRange === 'next30' && (evt.date < now.date || evt.date > future30End)) {
        return false;
      }
      if (keyword) {
        const sourceText = evt.sourceItems.map((s) => s.label).join(' ');
        const hay = `${evt.title} ${evt.location} ${sourceText} ${evt.notes || ''}`.toLowerCase();
        return hay.includes(keyword);
      }
      return true;
    });

  const activeSources = getActiveSources();
  const sourceOptions = [
    { value: 'all', label: '全部來源', colorKey: null },
    ...activeSources.map((s) => ({ value: s.id, label: s.label, colorKey: s.colorKey })),
  ];

  // 若切換模式後舊篩選值不存在，回到全部
  if (!sourceOptions.some((o) => o.value === state.searchSource)) {
    state.searchSource = 'all';
  }

  const rangeOptions = [
    { value: 'all', label: '全部日期' },
    { value: 'today', label: `今天（${now.month}/${now.day}）` },
    { value: 'week', label: '本週' },
    { value: 'month', label: `${now.year} 年 ${now.month} 月` },
    { value: 'next30', label: '未來 30 天' },
  ];

  const currentSourceLabel =
    sourceOptions.find((o) => o.value === state.searchSource)?.label || '全部來源';
  const currentRangeLabel =
    rangeOptions.find((o) => o.value === state.searchRange)?.label || '全部日期';

  let resultsHtml = '';
  if (!filtered.length) {
    resultsHtml = `
      <div class="empty-card">
        <p class="empty-title">找不到符合條件的行程</p>
        <p class="empty-desc">試著清除關鍵字，或將來源與時間範圍改回全部。</p>
      </div>
    `;
  } else if (state.prefs.listMode === 'list') {
    resultsHtml = renderCompactList(filtered, { showDate: true });
  } else {
    resultsHtml = `
      <div class="card-grid event-card-grid" data-count="${getCardGridCountAttr(filtered.length)}">
        ${filtered.map((evt) => renderEventCard(evt, { showDate: true })).join('')}
      </div>
    `;
  }

  return `
    <header class="page-header">
      <div class="page-header-left">
        <span class="page-date">依標題、地點或來源快速篩選</span>
        <h1 class="page-title">搜尋</h1>
      </div>
      <div class="page-header-actions">
        ${renderThemeQuickBtn()}
      </div>
    </header>

    <section class="search-panel" aria-label="搜尋與篩選">
      <div class="search-input-wrap">
        <span class="search-input-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="11" cy="11" r="7.5"></circle>
            <line x1="20" y1="20" x2="16.4" y2="16.4"></line>
          </svg>
        </span>
        <input
          type="search"
          id="search-input"
          class="search-input"
          value="${escapeHtml(state.searchQuery)}"
          placeholder="搜尋標題或地點（如：會議室）"
          aria-label="搜尋標題或地點"
          autocomplete="off"
        />
        ${
          state.searchQuery
            ? `<button type="button" class="search-clear-btn" data-action="clear-search" aria-label="清除搜尋文字">×</button>`
            : ''
        }
      </div>

      <div class="filter-dropdown-grid">
        <div class="dropdown-wrap">
          <button
            type="button"
            class="dropdown-trigger"
            id="dropdown-trigger-source"
            data-action="toggle-dropdown"
            data-dropdown="source"
            aria-haspopup="listbox"
            aria-expanded="${state.openDropdown === 'source'}"
          >
            <span class="dropdown-trigger-text">
              <span class="dropdown-caption">來源行事曆</span>
              <span class="dropdown-value">${escapeHtml(currentSourceLabel)}</span>
            </span>
            <span aria-hidden="true">▾</span>
          </button>

          <div
            class="dropdown-menu"
            id="dropdown-menu-source"
            role="listbox"
            aria-label="選擇來源行事曆"
            ${state.openDropdown === 'source' ? '' : 'hidden'}
          >
            ${sourceOptions
              .map(
                (opt) => `
                <button
                  type="button"
                  class="dropdown-option"
                  role="option"
                  aria-selected="${state.searchSource === opt.value}"
                  data-action="select-search-source"
                  data-value="${escapeHtml(opt.value)}"
                >
                  <span class="dropdown-option-left">
                    ${opt.colorKey ? `<span class="source-dot src-${opt.colorKey}"></span>` : ''}
                    <span>${escapeHtml(opt.label)}</span>
                  </span>
                  <span>${state.searchSource === opt.value ? '✓' : ''}</span>
                </button>
              `
              )
              .join('')}
          </div>
        </div>

        <div class="dropdown-wrap">
          <button
            type="button"
            class="dropdown-trigger"
            id="dropdown-trigger-range"
            data-action="toggle-dropdown"
            data-dropdown="range"
            aria-haspopup="listbox"
            aria-expanded="${state.openDropdown === 'range'}"
          >
            <span class="dropdown-trigger-text">
              <span class="dropdown-caption">時間範圍</span>
              <span class="dropdown-value">${escapeHtml(currentRangeLabel)}</span>
            </span>
            <span aria-hidden="true">▾</span>
          </button>

          <div
            class="dropdown-menu"
            id="dropdown-menu-range"
            role="listbox"
            aria-label="選擇時間範圍"
            ${state.openDropdown === 'range' ? '' : 'hidden'}
          >
            ${rangeOptions
              .map(
                (opt) => `
                <button
                  type="button"
                  class="dropdown-option"
                  role="option"
                  aria-selected="${state.searchRange === opt.value}"
                  data-action="select-search-range"
                  data-value="${opt.value}"
                >
                  <span>${escapeHtml(opt.label)}</span>
                  <span>${state.searchRange === opt.value ? '✓' : ''}</span>
                </button>
              `
              )
              .join('')}
          </div>
        </div>
      </div>
    </section>

    <section class="section-block" aria-label="搜尋結果">
      <div class="section-header">
        <div>
          <h2 class="section-title">搜尋結果</h2>
          <span class="section-meta">共 ${filtered.length} 筆（重複已合併）</span>
        </div>
        ${renderViewToggle()}
      </div>
      ${resultsHtml}
    </section>
  `;
}

function renderGoogleAccountCard() {
  // 情況 1：尚未填入真實 Client ID
  if (!state.googleConfigured) {
    return `
      <div class="settings-card">
        <div class="account-head">
          <span class="status-tag">尚未設定 Google 登入</span>
        </div>
        <p class="account-copy">
          目前先用示意資料顯示完整畫面。待確認測試結果並於設定檔填入 Google 登入編號後，即可直接讀取個人 Google 日曆。
        </p>
        <div class="info-kv-list">
          <div class="info-kv-row">
            <span class="info-kv-label">設定檔位置</span>
            <span class="info-kv-value">config.js（googleClientId 欄位）</span>
          </div>
          <div class="info-kv-row">
            <span class="info-kv-label">唯讀權限</span>
            <span class="info-kv-value">只申請檢視行程，不新增、修改或刪除</span>
          </div>
        </div>
      </div>
    `;
  }

  // 情況 2：已設定 Client ID，但尚未登入且無本機快取
  if (state.dataMode !== 'google') {
    return `
      <div class="settings-card">
        <div class="account-head">
          <span class="status-tag">尚未登入 Google 帳號</span>
        </div>
        <p class="account-copy">
          登入後會直接向 Google 日曆唯讀取得過去 7 天至未來 180 天的行程，資料不經過任何第三方伺服器。
        </p>
        ${
          state.lastNoticeMessage
            ? `<div class="inline-alert" role="status">${escapeHtml(state.lastNoticeMessage)}</div>`
            : ''
        }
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

  // 情況 3：已連結 Google（線上正常 / 離線快取 / 授權過期）
  const isExpired = state.authExpired || !hasValidToken();
  const statusLabel = state.isSyncing
    ? '同步中…'
    : state.isOffline
      ? '離線快取模式'
      : isExpired
        ? '登入已過期'
        : '已連結（唯讀）';

  const primaryBtnAction = isExpired ? 'google-login' : 'google-sync';
  const primaryBtnLabel = state.isSyncing
    ? '同步中…'
    : isExpired
      ? '重新登入'
      : '立即同步';

  return `
    <div class="settings-card">
      <div class="account-head">
        <span class="status-tag">${escapeHtml(statusLabel)}</span>
        <span class="section-meta">資料時間：${escapeHtml(formatSyncedTimestamp(state.googleSyncedAt))}</span>
      </div>

      ${
        isExpired && !state.isOffline
          ? `<div class="inline-alert is-expired" role="alert">登入授權已過期，目前先顯示本機快取資料。請點「重新登入」更新最新行程。</div>`
          : state.isOffline
            ? `<div class="inline-alert" role="status">目前無網路連線，已自動顯示最後一次成功快取的資料。</div>`
            : state.lastNoticeMessage
              ? `<div class="inline-alert" role="status">${escapeHtml(state.lastNoticeMessage)}</div>`
              : ''
      }

      <div class="info-kv-list">
        <div class="info-kv-row">
          <span class="info-kv-label">讀取範圍</span>
          <span class="info-kv-value">過去 7 天至未來 180 天（Asia/Taipei）</span>
        </div>
        <div class="info-kv-row">
          <span class="info-kv-label">目前行程</span>
          <span class="info-kv-value">已勾選 ${state.googleSelectedIds.length} 個行事曆，共 ${state.googleEvents.length} 筆原始項目</span>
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
    : '示意資料來源管理';

  const sourceHelper = isGoogle
    ? `<p class="account-copy">預設會自動勾選主行事曆、家庭、MSI 工作同步與台灣假日；若名稱不同可直接於下方手動勾選。</p>`
    : '';

  return `
    <header class="page-header">
      <div class="page-header-left">
        <span class="page-date">Google 唯讀同步、外觀與資料邊界</span>
        <h1 class="page-title">設定</h1>
      </div>
    </header>

    <section class="section-block" aria-label="Google 帳號與同步">
      <div class="section-header">
        <h2 class="section-title">Google 帳號與同步</h2>
        <span class="section-meta">唯讀直連</span>
      </div>
      ${renderGoogleAccountCard()}
    </section>

    <section class="section-block" aria-label="行事曆來源顯示">
      <div class="section-header">
        <h2 class="section-title">顯示的行事曆</h2>
        <span class="section-meta">${escapeHtml(sourceListMeta)}</span>
      </div>
      <div class="settings-card">
        ${sourceHelper}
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
                      ${src.isMsi ? `<span class="lock-badge">唯讀鎖定</span>` : ''}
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

    <section class="section-block" aria-label="外觀模式設定">
      <div class="section-header">
        <h2 class="section-title">外觀模式</h2>
        <span class="section-meta">切換後自動記住</span>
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
            <div class="choice-top">
              <span class="choice-title">清爽卡片版</span>
            </div>
            <span class="choice-desc">預設淺色模式，大卡片清楚呈現今日行程。</span>
            <span class="choice-state">${theme === 'light' ? '目前使用中' : '點選切換'}</span>
          </button>

          <button
            type="button"
            class="choice-card"
            data-action="set-theme"
            data-theme="dark"
            aria-pressed="${theme === 'dark'}"
          >
            <div class="choice-top">
              <span class="choice-title">戰情室版</span>
            </div>
            <span class="choice-desc">深色模式，另顯示同步狀態與本週忙碌程度。</span>
            <span class="choice-state">${theme === 'dark' ? '目前使用中' : '點選切換'}</span>
          </button>
        </div>
      </div>
    </section>

    <section class="section-block" aria-label="清單顯示預設">
      <div class="section-header">
        <h2 class="section-title">清單預設格式</h2>
        <span class="section-meta">預設區塊式</span>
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
            <div class="choice-top">
              <span class="choice-title">區塊式</span>
            </div>
            <span class="choice-desc">獨立大卡片分區顯示，重點資訊一眼看懂。</span>
            <span class="choice-state">${listMode === 'card' ? '目前使用中' : '點選切換'}</span>
          </button>

          <button
            type="button"
            class="choice-card"
            data-action="set-list-mode"
            data-mode="list"
            aria-pressed="${listMode === 'list'}"
          >
            <div class="choice-top">
              <span class="choice-title">條列式</span>
            </div>
            <span class="choice-desc">時間與標題對齊成欄，適合一次快速掃描。</span>
            <span class="choice-state">${listMode === 'list' ? '目前使用中' : '點選切換'}</span>
          </button>
        </div>
      </div>
    </section>

    <section class="section-block" aria-label="資料與安全邊界">
      <div class="section-header">
        <h2 class="section-title">資料與安全說明</h2>
        <span class="section-meta">唯讀邊界</span>
      </div>
      <div class="settings-card">
        <div class="info-kv-list">
          <div class="info-kv-row">
            <span class="info-kv-label">資料連線</span>
            <span class="info-kv-value">瀏覽器直接連線 Google 日曆，不經過第三方伺服器</span>
          </div>
          <div class="info-kv-row">
            <span class="info-kv-label">存取權限</span>
            <span class="info-kv-value">只申請唯讀權限，不新增、修改或刪除任何行程</span>
          </div>
          <div class="info-kv-row">
            <span class="info-kv-label">MSI 工作</span>
            <span class="info-kv-value">永遠唯讀鎖定，不提供任何編輯入口</span>
          </div>
          <div class="info-kv-row">
            <span class="info-kv-label">提醒機制</span>
            <span class="info-kv-value">不做推播通知，第一版提醒交由 Google 日曆處理</span>
          </div>
          <div class="info-kv-row">
            <span class="info-kv-label">離線支援</span>
            <span class="info-kv-value">${escapeHtml(state.swStatus)}</span>
          </div>
        </div>

        <button type="button" class="danger-outline-btn" data-action="reset-prefs">
          清除本機設定與快取並還原預設
        </button>
      </div>
    </section>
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
      ${analyzed.isMerged ? `<span class="merged-badge">已合併 ${analyzed.sourceItems.length} 個來源</span>` : ''}
      ${analyzed.hasMsi ? `<span class="lock-badge">唯讀鎖定</span>` : ''}
      ${analyzed.isRecurring ? `<span class="meta-pill">週期行程</span>` : ''}
      ${analyzed.hasConflict ? `<span class="conflict-badge">時段重疊</span>` : ''}
    </div>

    ${
      analyzed.hasConflict
        ? `
        <div class="conflict-banner">
          <span class="conflict-icon" aria-hidden="true">!</span>
          <span>此行程與「${escapeHtml(analyzed.conflictWith.join('、'))}」時段重疊，請確認是否需要調整。</span>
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
      <div class="info-kv-row">
        <span class="info-kv-label">地點</span>
        <span class="info-kv-value">${escapeHtml(analyzed.location)}</span>
      </div>
      <div class="info-kv-row">
        <span class="info-kv-label">提醒</span>
        <span class="info-kv-value">${escapeHtml(analyzed.reminder)}（由 Google 日曆提醒）</span>
      </div>
      <div class="info-kv-row">
        <span class="info-kv-label">備註</span>
        <span class="info-kv-value">${escapeHtml(analyzed.notes || '無額外備註')}</span>
      </div>
    </div>

    <div class="readonly-note">
      ${
        analyzed.hasMsi
          ? '「MSI 工作同步」永遠唯讀鎖定；第一版全站皆為唯讀檢視，不提供編輯或刪除。'
          : '第一版為唯讀檢視模式，不提供新增、修改或刪除行程。'
      }
    </div>
  `;

  dom.detailBackdrop.hidden = false;
}

/* ==========================================================================
   下拉選單與圖表說明框夾邊定位
   ========================================================================== */

function positionOpenDropdown() {
  if (!state.openDropdown) return;
  const trigger = document.getElementById(`dropdown-trigger-${state.openDropdown}`);
  const menu = document.getElementById(`dropdown-menu-${state.openDropdown}`);
  if (!trigger || !menu) return;

  const rect = trigger.getBoundingClientRect();
  const margin = 16;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const desiredWidth = Math.max(rect.width, 210);
  const clampedWidth = Math.min(desiredWidth, vw - margin * 2);

  menu.style.width = `${clampedWidth}px`;
  menu.style.left = '0px';
  menu.style.top = '0px';

  const menuHeight = menu.offsetHeight || 240;
  let left = rect.left;
  if (left + clampedWidth > vw - margin) {
    left = vw - margin - clampedWidth;
  }
  if (left < margin) {
    left = margin;
  }

  let top = rect.bottom + 6;
  if (top + menuHeight > vh - 86) {
    top = Math.max(margin, rect.top - menuHeight - 6);
  }

  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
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
  if (left + tipRect.width > cardRect.width - pad) {
    left = cardRect.width - pad - tipRect.width;
  }

  tooltip.style.left = `${Math.round(left)}px`;
}

/* ==========================================================================
   主題套用、主渲染與回饋提示
   ========================================================================== */

function applyTheme() {
  const isDark = state.prefs.theme === 'dark';
  document.documentElement.setAttribute('data-theme', state.prefs.theme);
  if (dom.metaThemeColor) {
    dom.metaThemeColor.setAttribute('content', isDark ? '#0A101F' : '#5B4CE6');
  }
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
    if (isCurrent) {
      btn.setAttribute('aria-current', 'page');
    } else {
      btn.removeAttribute('aria-current');
    }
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

  if (preserveSearchFocus && focusSelectionStart !== null) {
    const nextInput = document.getElementById('search-input');
    if (nextInput) {
      nextInput.focus();
      nextInput.setSelectionRange(focusSelectionStart, focusSelectionStart);
    }
  }

  if (state.openDropdown) {
    requestAnimationFrame(positionOpenDropdown);
  }
  if (state.activeChartDate) {
    requestAnimationFrame(positionChartTooltip);
  }
}

/* ==========================================================================
   事件監聽與網路／定時更新
   ========================================================================== */

dom.navButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    const nextTab = btn.dataset.tab;
    if (!nextTab) return;
    state.activeTab = nextTab;
    state.openDropdown = null;
    state.activeChartDate = null;
    window.scrollTo({ top: 0, behavior: 'instant' });
    render();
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
    let changed = false;
    if (state.activeChartDate) {
      state.activeChartDate = null;
      changed = true;
    }
    if (state.openDropdown) {
      state.openDropdown = null;
      changed = true;
    }
    if (changed) render();
  },
  { passive: true }
);

window.addEventListener('resize', () => {
  if (state.openDropdown) positionOpenDropdown();
  if (state.activeChartDate) positionChartTooltip();
});

window.addEventListener('online', () => {
  state.isOffline = false;
  render();
});

window.addEventListener('offline', () => {
  state.isOffline = true;
  render();
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (state.activeDetailEventId) {
      state.activeDetailEventId = null;
      render();
    } else if (state.openDropdown) {
      state.openDropdown = null;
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
    if (state.openDropdown && !target.closest('.dropdown-menu')) {
      state.openDropdown = null;
      render();
    }
    if (state.activeChartDate && !target.closest('#weekly-chart-card')) {
      state.activeChartDate = null;
      render();
    }
    return;
  }

  const action = actionEl.dataset.action;

  if (action === 'go-settings') {
    state.activeTab = 'settings';
    state.openDropdown = null;
    state.activeChartDate = null;
    window.scrollTo({ top: 0, behavior: 'instant' });
    render();
    return;
  }

  if (action === 'google-login') {
    handleGoogleLogin({ prompt: 'consent' });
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
    savePrefs(state.prefs);
    render();
    showToast(state.prefs.theme === 'dark' ? '已切換為戰情室深色模式' : '已切換為清爽卡片淺色模式');
    return;
  }

  if (action === 'set-theme') {
    const nextTheme = actionEl.dataset.theme === 'dark' ? 'dark' : 'light';
    state.prefs.theme = nextTheme;
    state.activeChartDate = null;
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

  if (action === 'toggle-dropdown') {
    const name = actionEl.dataset.dropdown;
    state.openDropdown = state.openDropdown === name ? null : name;
    render();
    return;
  }

  if (action === 'select-search-source') {
    state.searchSource = actionEl.dataset.value || 'all';
    state.openDropdown = null;
    render();
    return;
  }

  if (action === 'select-search-range') {
    state.searchRange = actionEl.dataset.value || 'all';
    state.openDropdown = null;
    render();
    return;
  }

  if (action === 'reset-prefs') {
    const tokenToRevoke = state.accessToken;
    state.accessToken = null;
    state.tokenExpiresAt = 0;
    state.authExpired = false;
    state.lastNoticeMessage = '';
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
    state.searchRange = 'all';
    state.activeChartDate = null;
    const demoNow = getRuntimeNow('demo');
    state.selectedDate = demoNow.date;
    state.calendarYear = demoNow.year;
    state.calendarMonth = demoNow.month - 1;
    if ('caches' in window) {
      caches.keys().then((keys) => Promise.all(keys.map((k) => caches.delete(k)))).catch(() => {});
    }
    revokeAccessToken(tokenToRevoke);
    render();
    showToast('已清除本機設定與快取，並還原預設淺色模式');
  }
});

document.addEventListener('input', (e) => {
  const target = e.target;
  if (target instanceof HTMLInputElement && target.id === 'search-input') {
    state.searchQuery = target.value;
    render({ preserveSearchFocus: true });
  }
});

// 真實資料模式每分鐘自動更新倒數時間
setInterval(() => {
  if (state.dataMode === 'google' && state.activeTab === 'today') {
    render();
  }
}, 60 * 1000);

function initServiceWorker() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker
      .register('./sw.js')
      .then(() => {
        state.swStatus = '已啟用 PWA 離線快取（僅快取介面檔案）';
        if (state.activeTab === 'settings') render();
      })
      .catch(() => {
        state.swStatus = '目前預覽環境未啟用離線快取，PWA 設定檔已就緒';
        if (state.activeTab === 'settings') render();
      });
  } else {
    state.swStatus = '此瀏覽器不支援 Service Worker';
  }
}

initServiceWorker();
render();
