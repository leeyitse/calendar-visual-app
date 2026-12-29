/**
 * 今日行程 — 單一設定檔
 *
 * 說明：
 * - OAuth Client ID 屬公開前端識別碼（不含 Client Secret），由 Google Cloud 授權來源網域與測試使用者管控。
 * - 權限嚴格鎖定為唯讀（calendar.readonly），不申請任何新增、修改或刪除權限。
 */
export const APP_CONFIG = Object.freeze({
  googleClientId: '141719657874-778u71flv1uvd8vhqhovi4h6oftr6b8q.apps.googleusercontent.com',
  googleScope: 'https://www.googleapis.com/auth/calendar.readonly',
  timeZone: 'Asia/Taipei',
  pastDays: 7,
  futureDays: 180,
});

export function isGoogleClientConfigured(config = APP_CONFIG) {
  const id = String(config?.googleClientId || '').trim();
  if (!id) return false;
  if (id.startsWith('YOUR_') || id.includes('PLACEHOLDER') || id.includes('REPLACE')) {
    return false;
  }
  return id.endsWith('.apps.googleusercontent.com') && id.length > 32;
}
