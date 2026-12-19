/**
 * v270 信任裝置：常用的電腦／手機登入一次後，不用每 12 小時重打 PIN。
 *
 * 設計：
 * - 登入（PIN 或 Face ID）時勾選「記住這台裝置」，伺服器發一張隨機 token，
 *   放在 HttpOnly 的 __Host-myw_device cookie；D1 只存 sha256(PIN + token)，
 *   資料庫外洩也拿不到可用的 token。
 * - 12 小時的 Session cookie 照舊。Session 過期時，只要裝置 cookie 有效，
 *   Worker 直接補發新的 Session，前台完全不會跳登入畫面。
 * - 滑動期限：每次補發 Session 時把裝置期限往後延到「今天 + 90 天」；
 *   超過 90 天完全沒用才需要重新輸入 PIN。
 * - 雜湊裡含 PIN：改 FIELD_PIN ＝ 所有信任裝置一次全部失效。
 * - 設定頁可以看到每台裝置、最後使用時間，並個別移除；登出會同時忘記這台裝置。
 * - AI（MCP，主機 fieldlog.internal）不能建立、查看或移除信任裝置。
 */

export const DEVICE_COOKIE = "__Host-myw_device";
export const DEVICE_TTL_SECONDS = 90 * 24 * 60 * 60;
export const SESSION_TTL_SECONDS = 12 * 60 * 60;

function b64url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function tokenHash(pin, token) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`trusted-device:${pin}:${token}`));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function readCookie(request, name) {
  const cookie = request.headers.get("cookie") || "";
  return cookie.split(/;\s*/).find((item) => item.startsWith(`${name}=`))?.split("=").slice(1).join("=") || "";
}

export function deviceCookie(token, maxAge = DEVICE_TTL_SECONDS) {
  return `${DEVICE_COOKIE}=${token}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

export function clearDeviceCookie() {
  return `${DEVICE_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
}

export function sessionCookie(session) {
  return `__Host-myw_session=${session}; Path=/; Max-Age=${SESSION_TTL_SECONDS}; HttpOnly; Secure; SameSite=Strict`;
}

/** 依 User-Agent 給一個看得懂的預設名稱；使用者自己填的名稱優先。 */
export function deviceLabel(request, given = "") {
  const label = String(given || "").trim().slice(0, 40);
  if (label) return label;
  const ua = request.headers.get("user-agent") || "";
  const kind = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android 手機"
    : /Windows/.test(ua) ? "Windows 電腦" : /Macintosh|Mac OS X/.test(ua) ? "Mac" : /Linux/.test(ua) ? "Linux 電腦" : "裝置";
  const browser = /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "";
  return browser ? `${kind}・${browser}` : kind;
}

/** 新增一台信任裝置，回傳要放進 cookie 的 token。 */
export async function createTrustedDevice(db, pin, label) {
  const token = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const nowIso = new Date().toISOString();
  await db.prepare("DELETE FROM trusted_devices WHERE expires_at < ?").bind(Date.now()).run().catch(() => {});
  await db.prepare(
    "INSERT INTO trusted_devices (token_hash, label, created_at, last_used_at, expires_at) VALUES (?, ?, ?, ?, ?)"
  ).bind(await tokenHash(pin, token), label, nowIso, nowIso, Date.now() + DEVICE_TTL_SECONDS * 1000).run();
  return token;
}

/**
 * 驗證裝置 cookie。有效時把期限往後延 90 天並回傳 { id, token }；無效回傳 null。
 * token 格式不對就不查資料庫，避免亂送的 cookie 打 D1。
 */
export async function useTrustedDevice(db, pin, request) {
  const token = readCookie(request, DEVICE_COOKIE);
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const row = await db.prepare("SELECT id, expires_at FROM trusted_devices WHERE token_hash = ?")
    .bind(await tokenHash(pin, token)).first().catch(() => null);
  if (!row || Number(row.expires_at) <= Date.now()) return null;
  await db.prepare("UPDATE trusted_devices SET last_used_at = ?, expires_at = ? WHERE id = ?")
    .bind(new Date().toISOString(), Date.now() + DEVICE_TTL_SECONDS * 1000, row.id).run();
  return { id: Number(row.id), token };
}

/** 這個請求帶的裝置 cookie 對應哪一筆（設定頁標示「這台」、登出時移除用）。 */
export async function currentDeviceId(db, pin, request) {
  const token = readCookie(request, DEVICE_COOKIE);
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const row = await db.prepare("SELECT id FROM trusted_devices WHERE token_hash = ?")
    .bind(await tokenHash(pin, token)).first().catch(() => null);
  return row ? Number(row.id) : null;
}

export async function listTrustedDevices(db) {
  const { results = [] } = await db.prepare(
    "SELECT id, label, created_at, last_used_at, expires_at FROM trusted_devices WHERE expires_at >= ? ORDER BY last_used_at DESC"
  ).bind(Date.now()).all();
  return results.map((row) => ({ ...row, expires_at: new Date(Number(row.expires_at)).toISOString() }));
}

export async function removeTrustedDevice(db, id) {
  const result = await db.prepare("DELETE FROM trusted_devices WHERE id = ?").bind(Number(id)).run();
  return Number(result?.meta?.changes || 0);
}
