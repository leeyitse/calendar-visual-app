/**
 * Google Identity Services 登入與 Google Calendar API 唯讀模組
 *
 * 安全邊界：
 * - 僅申請唯讀權限：https://www.googleapis.com/auth/calendar.readonly
 * - 僅使用 HTTP GET 讀取 calendarList 與 events，絕不呼叫任何寫入介面
 * - Access Token 僅存在記憶體中，不寫入 localStorage 或 Service Worker 快取
 */

import { APP_CONFIG, isGoogleClientConfigured } from './config.js';

export const CALENDAR_API_BASE = 'https://www.googleapis.com/calendar/v3';
export const GIS_SCRIPT_URL = 'https://accounts.google.com/gsi/client';

const CANCELLED_TITLE_RE = /^\s*(?:\[\s*)?(?:canceled|cancelled|已取消)(?:\s*\])?\s*(?:[:：\-－]|\s|$)/i;

let gisLoadPromise = null;

export class CalendarAuthError extends Error {
  constructor(code, userMessage) {
    super(userMessage);
    this.name = 'CalendarAuthError';
    this.code = code;
    this.userMessage = userMessage;
  }
}

export function isCancelledTitle(title) {
  return CANCELLED_TITLE_RE.test(String(title || ''));
}

/* ==========================================================================
   Asia/Taipei 時區與時間格式化工具
   ========================================================================== */

const taipeiDateTimeFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: APP_CONFIG.timeZone,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export function getTaipeiParts(dateInput) {
  const date = dateInput instanceof Date ? dateInput : new Date(dateInput);
  const parts = taipeiDateTimeFmt.formatToParts(date);
  const map = {};
  for (const part of parts) {
    if (part.type !== 'literal') map[part.type] = part.value;
  }
  const hour = map.hour === '24' ? '00' : map.hour;
  const minute = map.minute;
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    dateStr: `${map.year}-${map.month}-${map.day}`,
    timeStr: `${hour}:${minute}`,
    minutesFromMidnight: Number(hour) * 60 + Number(minute),
  };
}

export function addDaysToDateStr(dateStr, offsetDays) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + offsetDays));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

export function buildSyncWindow(nowDate = new Date(), pastDays = APP_CONFIG.pastDays, futureDays = APP_CONFIG.futureDays) {
  const today = getTaipeiParts(nowDate).dateStr;
  const startDate = addDaysToDateStr(today, -pastDays);
  const endDate = addDaysToDateStr(today, futureDays);
  return {
    startDate,
    endDate,
    timeMin: `${startDate}T00:00:00+08:00`,
    timeMax: `${endDate}T23:59:59+08:00`,
  };
}

/* ==========================================================================
   行事曆分類與預設勾選邏輯（主行事曆、家庭、MSI 工作同步、台灣假日）
   ========================================================================== */

export function isMsiWorkCalendar(cal) {
  const name = `${cal.summaryOverride || ''} ${cal.summary || ''}`.toLowerCase();
  return name.includes('msi') || name.includes('工作同步');
}

export function isTaiwanHolidayCalendar(cal) {
  const id = String(cal.id || '').toLowerCase();
  const name = `${cal.summaryOverride || ''} ${cal.summary || ''}`.toLowerCase();
  return (
    id.includes('taiwan#holiday') ||
    id.includes('zh_tw.taiwan') ||
    name.includes('台灣假日') ||
    name.includes('臺灣假日') ||
    name.includes('台灣節日') ||
    name.includes('中華民國') ||
    name.includes('holidays in taiwan')
  );
}

export function isFamilyCalendar(cal) {
  const name = `${cal.summaryOverride || ''} ${cal.summary || ''}`.toLowerCase();
  return name.includes('家庭') || name.includes('家人') || name.includes('family');
}

function getSafeCalendarLabel(cal) {
  const raw = String(cal.summaryOverride || cal.summary || '').trim();
  if (cal.primary && (!raw || raw.includes('@'))) {
    return '主行事曆';
  }
  if (!raw) return '未命名行事曆';
  if (raw.includes('@') && isTaiwanHolidayCalendar(cal)) {
    return '台灣假日';
  }
  return raw;
}

export function classifyCalendar(cal) {
  const msi = isMsiWorkCalendar(cal);
  const holiday = !msi && isTaiwanHolidayCalendar(cal);
  const family = !msi && !holiday && isFamilyCalendar(cal);
  const primary = Boolean(cal.primary);

  let colorKey = 'personal';
  let categoryOrder = 2;
  if (msi) {
    colorKey = 'msi';
    categoryOrder = 0;
  } else if (family) {
    colorKey = 'family';
    categoryOrder = 1;
  } else if (holiday) {
    colorKey = 'holiday';
    categoryOrder = 3;
  }

  const label = getSafeCalendarLabel(cal);
  const defaultSelected = primary || msi || family || holiday;

  return {
    id: cal.id,
    label,
    colorKey,
    categoryOrder,
    primary,
    isMsi: msi,
    readOnlyLocked: msi || holiday || cal.accessRole === 'reader' || cal.accessRole === 'freeBusyReader',
    defaultSelected,
    defaultReminders: Array.isArray(cal.defaultReminders) ? cal.defaultReminders : [],
    description: msi
      ? '公司工作・永遠唯讀'
      : holiday
        ? '國定假日'
        : primary
          ? '個人主要行事曆'
          : family
            ? '家庭共用'
            : 'Google 行事曆',
  };
}

export function computeDefaultSelectedIds(calendars) {
  return calendars.filter((c) => c.defaultSelected).map((c) => c.id);
}

/* ==========================================================================
   Google Calendar 事件標準化（全天、多日、週期展開、Asia/Taipei、取消過濾、提醒）
   ========================================================================== */

function stripHtmlToPlainText(input) {
  if (!input) return '';
  return String(input)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function formatReminderLabel(itemReminders, calendarDefaultReminders = [], allDay = false) {
  let list = [];
  if (itemReminders && itemReminders.useDefault === false) {
    list = Array.isArray(itemReminders.overrides) ? itemReminders.overrides : [];
  } else {
    list = Array.isArray(calendarDefaultReminders) ? calendarDefaultReminders : [];
  }

  if (!list.length) {
    return itemReminders?.useDefault === false ? '未設定提醒' : '依 Google 日曆預設';
  }

  const minutes = Math.min(...list.map((r) => Number(r.minutes)).filter((n) => Number.isFinite(n) && n >= 0));
  if (!Number.isFinite(minutes)) return '依 Google 日曆預設';

  if (allDay && minutes === 0) return '當天提醒';
  if (minutes === 0) return '準時提醒';
  if (minutes < 60) return `提醒 ${minutes} 分鐘前`;
  if (minutes % 1440 === 0) return `提醒 ${minutes / 1440} 天前`;
  if (minutes % 60 === 0) return `提醒 ${minutes / 60} 小時前`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `提醒 ${h} 小時 ${m} 分鐘前`;
}

export function normalizeGoogleEvent(item, calendarMeta) {
  // 1. 略過 Google 狀態取消或標題以 Canceled:/Cancelled:/已取消 開頭的事件
  if (!item || item.status === 'cancelled') return [];
  const rawTitle = String(item.summary || '').trim();
  if (isCancelledTitle(rawTitle)) return [];

  const title = rawTitle || '（無標題行程）';
  const location = String(item.location || '').trim();
  const notes = stripHtmlToPlainText(item.description || '');
  const isRecurring = Boolean(item.recurringEventId);
  const baseId = `${calendarMeta.id}::${item.id || `${title}-${item.start?.date || item.start?.dateTime || ''}`}`;

  // 2. 全天事件（Google Calendar end.date 為排除日，正確展開至每一天）
  if (item.start?.date) {
    const startDate = item.start.date;
    const rawEndDate = item.end?.date || addDaysToDateStr(startDate, 1);

    const days = [];
    let cursor = startDate;
    let guard = 0;
    while (cursor < rawEndDate && guard < 185) {
      days.push(cursor);
      cursor = addDaysToDateStr(cursor, 1);
      guard += 1;
    }
    if (!days.length) days.push(startDate);

    const reminder = formatReminderLabel(item.reminders, calendarMeta.defaultReminders, true);
    const totalDays = days.length;

    return days.map((dateStr, idx) => ({
      id: totalDays > 1 ? `${baseId}::d${idx + 1}` : baseId,
      date: dateStr,
      start: '00:00',
      end: '23:59',
      allDay: true,
      multiDayNote: totalDays > 1 ? `多日全天行程（第 ${idx + 1}/${totalDays} 天）` : '',
      title,
      location,
      reminder,
      source: calendarMeta.id,
      sourceLabel: calendarMeta.label,
      colorKey: calendarMeta.colorKey,
      isMsi: calendarMeta.isMsi,
      readOnlyLocked: calendarMeta.readOnlyLocked,
      isRecurring,
      notes,
    }));
  }

  // 3. 一般含時間事件（統一換算至 Asia/Taipei 時區）
  if (item.start?.dateTime) {
    const startParts = getTaipeiParts(item.start.dateTime);
    const endRaw = item.end?.dateTime || item.start.dateTime;
    const endParts = getTaipeiParts(endRaw);

    let endTimeStr = endParts.timeStr;
    let endMin = endParts.minutesFromMidnight;
    let crossDayNote = '';

    if (endParts.dateStr > startParts.dateStr) {
      crossDayNote = `跨日結束（隔日 ${endParts.timeStr}）`;
      endTimeStr = '24:00';
      endMin = 24 * 60;
    } else if (endMin <= startParts.minutesFromMidnight) {
      endMin = Math.min(24 * 60, startParts.minutesFromMidnight + 15);
      const hh = String(Math.floor(endMin / 60)).padStart(2, '0');
      const mm = String(endMin % 60).padStart(2, '0');
      endTimeStr = `${hh}:${mm}`;
    }

    const reminder = formatReminderLabel(item.reminders, calendarMeta.defaultReminders, false);

    return [
      {
        id: baseId,
        date: startParts.dateStr,
        start: startParts.timeStr,
        end: endTimeStr,
        allDay: false,
        crossDayNote,
        title,
        location,
        reminder,
        source: calendarMeta.id,
        sourceLabel: calendarMeta.label,
        colorKey: calendarMeta.colorKey,
        isMsi: calendarMeta.isMsi,
        readOnlyLocked: calendarMeta.readOnlyLocked,
        isRecurring,
        notes,
      },
    ];
  }

  return [];
}

/* ==========================================================================
   Google Identity Services 載入、靜默續期與唯讀授權
   ========================================================================== */

export function loadGoogleIdentityScript() {
  if (window.google?.accounts?.oauth2) {
    return Promise.resolve();
  }
  if (gisLoadPromise) return gisLoadPromise;

  gisLoadPromise = new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${GIS_SCRIPT_URL}"]`);
    if (existing) {
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener(
        'error',
        () => reject(new CalendarAuthError('NETWORK', '目前無法載入 Google 登入服務，請確認網路連線後再試。')),
        { once: true }
      );
      return;
    }

    const script = document.createElement('script');
    script.src = GIS_SCRIPT_URL;
    script.async = true;
    script.defer = true;
    script.onload = () => resolve();
    script.onerror = () => {
      gisLoadPromise = null;
      reject(new CalendarAuthError('NETWORK', '目前無法載入 Google 登入服務，請確認網路連線後再試。'));
    };
    document.head.appendChild(script);
  });

  return gisLoadPromise;
}

export async function requestReadOnlyAccessToken({ prompt = 'consent', config = APP_CONFIG } = {}) {
  if (!isGoogleClientConfigured(config)) {
    throw new CalendarAuthError('NOT_CONFIGURED', '尚未設定 Google 登入，請先於設定檔填入設定值。');
  }

  await loadGoogleIdentityScript();

  if (!window.google?.accounts?.oauth2?.initTokenClient) {
    throw new CalendarAuthError('GIS_UNAVAILABLE', 'Google 登入服務暫時無法使用，請稍後再試。');
  }

  return new Promise((resolve, reject) => {
    try {
      const tokenClient = window.google.accounts.oauth2.initTokenClient({
        client_id: config.googleClientId,
        scope: config.googleScope, // 嚴格鎖定為 calendar.readonly
        callback: (response) => {
          if (!response || response.error || !response.access_token) {
            if (response?.error === 'access_denied') {
              reject(new CalendarAuthError('CANCELLED', '已取消 Google 登入，畫面維持原樣。'));
              return;
            }
            reject(new CalendarAuthError('AUTH_FAILED', '無法完成 Google 登入，請稍後再試一次。'));
            return;
          }
          const expiresInSec = Number(response.expires_in) || 3500;
          resolve({
            accessToken: response.access_token,
            expiresAt: Date.now() + Math.max(60, expiresInSec - 60) * 1000,
          });
        },
        error_callback: () => {
          reject(new CalendarAuthError('POPUP_CLOSED', '登入視窗已關閉，尚未完成 Google 登入。'));
        },
      });

      tokenClient.requestAccessToken({ prompt });
    } catch {
      reject(new CalendarAuthError('AUTH_FAILED', '無法啟動 Google 登入視窗，請稍後再試。'));
    }
  });
}

/**
 * 嘗試以 Google Identity Services 靜默續期（prompt: ''），失敗時靜默回傳 null，不跳錯或彈提示
 */
export async function trySilentReadOnlyToken({ config = APP_CONFIG, timeoutMs = 4500 } = {}) {
  if (!isGoogleClientConfigured(config)) return null;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return null;

  try {
    await loadGoogleIdentityScript();
  } catch {
    return null;
  }

  if (!window.google?.accounts?.oauth2?.initTokenClient) return null;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };

    const timer = setTimeout(() => finish(null), timeoutMs);

    try {
      const tokenClient = window.google.accounts.oauth2.initTokenClient({
        client_id: config.googleClientId,
        scope: config.googleScope, // 嚴格鎖定為 calendar.readonly
        callback: (response) => {
          if (!response || response.error || !response.access_token) {
            finish(null);
            return;
          }
          const expiresInSec = Number(response.expires_in) || 3500;
          finish({
            accessToken: response.access_token,
            expiresAt: Date.now() + Math.max(60, expiresInSec - 60) * 1000,
          });
        },
        error_callback: () => finish(null),
      });

      tokenClient.requestAccessToken({ prompt: '' });
    } catch {
      finish(null);
    }
  });
}

export function revokeAccessToken(accessToken) {
  if (!accessToken) return Promise.resolve();
  return new Promise((resolve) => {
    try {
      if (window.google?.accounts?.oauth2?.revoke) {
        window.google.accounts.oauth2.revoke(accessToken, () => resolve());
      } else {
        resolve();
      }
    } catch {
      resolve();
    }
  });
}

/* ==========================================================================
   Google Calendar API 唯讀呼叫（僅限 HTTP GET）
   ========================================================================== */

async function fetchGoogleReadOnlyJson(url, accessToken) {
  let response;
  try {
    response = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
    });
  } catch {
    throw new CalendarAuthError('OFFLINE', '目前沒有網路連線，已為你顯示上次快取的行程資料。');
  }

  if (response.status === 401 || response.status === 403) {
    throw new CalendarAuthError('AUTH_EXPIRED', 'Google 登入已過期，請重新登入以更新行程。');
  }

  if (!response.ok) {
    throw new CalendarAuthError('API_ERROR', '暫時無法讀取 Google 日曆資料，請稍後再試。');
  }

  return response.json();
}

export async function fetchCalendarList(accessToken) {
  const collected = [];
  let pageToken = '';

  do {
    const params = new URLSearchParams({
      minAccessRole: 'reader',
      showHidden: 'false',
      maxResults: '250',
    });
    if (pageToken) params.set('pageToken', pageToken);

    const url = `${CALENDAR_API_BASE}/users/me/calendarList?${params.toString()}`;
    const data = await fetchGoogleReadOnlyJson(url, accessToken);
    if (Array.isArray(data.items)) {
      collected.push(...data.items);
    }
    pageToken = data.nextPageToken || '';
  } while (pageToken);

  return collected
    .map(classifyCalendar)
    .sort((a, b) => a.categoryOrder - b.categoryOrder || a.label.localeCompare(b.label, 'zh-Hant'));
}

export async function fetchEventsForCalendar(accessToken, calendarMeta, syncWindow) {
  const collected = [];
  let pageToken = '';

  do {
    const params = new URLSearchParams({
      singleEvents: 'true',
      orderBy: 'startTime',
      showDeleted: 'false',
      timeZone: APP_CONFIG.timeZone,
      timeMin: syncWindow.timeMin,
      timeMax: syncWindow.timeMax,
      maxResults: '2500',
    });
    if (pageToken) params.set('pageToken', pageToken);

    const encodedId = encodeURIComponent(calendarMeta.id);
    const url = `${CALENDAR_API_BASE}/calendars/${encodedId}/events?${params.toString()}`;
    const data = await fetchGoogleReadOnlyJson(url, accessToken);

    if (Array.isArray(data.items)) {
      for (const rawItem of data.items) {
        const normalized = normalizeGoogleEvent(rawItem, calendarMeta);
        if (normalized.length) collected.push(...normalized);
      }
    }
    pageToken = data.nextPageToken || '';
  } while (pageToken);

  return collected;
}

export async function fetchAllSelectedEvents(accessToken, calendars, selectedIds, nowDate = new Date()) {
  const syncWindow = buildSyncWindow(nowDate);
  const activeCalendars = calendars.filter((c) => selectedIds.includes(c.id));
  const results = await Promise.all(
    activeCalendars.map((cal) => fetchEventsForCalendar(accessToken, cal, syncWindow))
  );
  return {
    syncWindow,
    events: results.flat(),
  };
}
