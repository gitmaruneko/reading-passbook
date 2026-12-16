// Google signs ID tokens with RS256. Verification uses Web Crypto and Google's
// rotating public keys; the browser's email field is never trusted on its own.
const encoder = new TextEncoder();
const keyUrl = 'https://www.googleapis.com/oauth2/v3/certs';
let keyCache = {keys:[],until:0};
const fail = (message,status = 401) => Object.assign(new Error(message),{status});
export const googleEnabled = env => Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_ALLOWED_EMAIL);
function encode(bytes) {
  let value = ''; for (const byte of bytes) value += String.fromCharCode(byte);
  return btoa(value).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
}
function decode(value) {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw fail('登入資料無效，請重新登入。');
  return Uint8Array.from(atob(value.replaceAll('-','+').replaceAll('_','/')),c => c.charCodeAt(0));
}
function object(value) { return JSON.parse(new TextDecoder().decode(decode(value))); }
const seconds = () => Math.floor(Date.now() / 1000);
export function cookieValue(request,name) {
  return (request.headers.get('Cookie') || '').split(';').map(s => s.trim()).find(s => s.startsWith(name + '='))?.slice(name.length + 1) || '';
}
function cookie(name,value,age,url) {
  return `${name}=${value}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=${age}${url.protocol === 'https:' ? '; Secure' : ''}`;
}
async function hmacKey(env) {
  // Never derive Google sessions from the old user-facing access code. Knowing
  // that old code must not let somebody impersonate a Google account.
  let secret = env.GOOGLE_SESSION_SECRET;
  if (!secret && env.DB) {
    let row = await env.DB.prepare("SELECT value FROM metadata WHERE key='google_session_key'").first();
    if (!row) {
      const generated = encode(crypto.getRandomValues(new Uint8Array(32)));
      await env.DB.prepare("INSERT OR IGNORE INTO metadata (key,value) VALUES ('google_session_key',?)").bind(generated).run();
      row = await env.DB.prepare("SELECT value FROM metadata WHERE key='google_session_key'").first();
    }
    secret = row?.value;
  }
  if (typeof secret !== 'string' || secret.length < 32) throw fail('登入服務尚未設定完成。',503);
  return crypto.subtle.importKey('raw',encoder.encode('reading-google:v1:' + secret),{name:'HMAC',hash:'SHA-256'},false,['sign','verify']);
}
async function sign(value,env) {
  const body = encode(encoder.encode(JSON.stringify(value)));
  const signature = await crypto.subtle.sign('HMAC',await hmacKey(env),encoder.encode(body));
  return body + '.' + encode(new Uint8Array(signature));
}
async function verify(value,kind,env) {
  try {
    if (typeof value !== 'string' || value.length > 4096) return null;
    const parts = value.split('.'); if (parts.length !== 2) return null;
    if (!await crypto.subtle.verify('HMAC',await hmacKey(env),decode(parts[1]),encoder.encode(parts[0]))) return null;
    const data = object(parts[0]);
    return data.kind === kind && Number.isInteger(data.exp) && data.exp > seconds() ? data : null;
  } catch { return null; }
}
export async function googleChallenge(request,env) {
  const url = new URL(request.url);
  const nonce = encode(crypto.getRandomValues(new Uint8Array(32)));
  const value = await sign({kind:'challenge',nonce,origin:url.origin,exp:seconds() + 600},env);
  return {nonce,client_id:env.GOOGLE_CLIENT_ID,cookie:cookie('reading_google_challenge',value,600,url)};
}
async function googleKeys(refresh = false) {
  if (!refresh && keyCache.until > Date.now()) return keyCache.keys;
  const response = await fetch(keyUrl,{redirect:'manual',signal:AbortSignal.timeout(5000)});
  if (!response.ok) throw fail('暫時無法連接 Google，請稍後重試。',503);
  const data = await response.json();
  if (!Array.isArray(data.keys) || !data.keys.length) throw fail('Google 登入服務暫時無法使用。',503);
  const age = Number(/(?:^|,)\s*max-age=(\d+)/i.exec(response.headers.get('Cache-Control') || '')?.[1] || 300);
  keyCache = {keys:data.keys,until:Date.now() + Math.min(age,86400) * 1000};
  return data.keys;
}
export async function verifyGoogleToken(token,env,nonce) {
  try {
    if (typeof token !== 'string' || token.length > 16384) throw fail('Google 登入資料無效。');
    const parts = token.split('.'); if (parts.length !== 3) throw fail('Google 登入資料無效。');
    const header = object(parts[0]);
    if (header.alg !== 'RS256' || typeof header.kid !== 'string' || header.kid.length > 256 || header.crit) throw fail('Google 登入資料無效。');
    let keys = await googleKeys();
    if (!keys.some(k => k.kid === header.kid)) keys = await googleKeys(true);
    const jwk = keys.find(k => k.kid === header.kid && k.kty === 'RSA' && (!k.alg || k.alg === 'RS256'));
    if (!jwk) throw fail('無法驗證 Google 登入資料，請重新登入。');
    const key = await crypto.subtle.importKey('jwk',jwk,{name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'},false,['verify']);
    if (!await crypto.subtle.verify('RSASSA-PKCS1-v1_5',key,decode(parts[2]),encoder.encode(parts[0] + '.' + parts[1]))) throw fail('Google 登入驗證失敗。');
    const claims = object(parts[1]); const now = seconds();
    if (!['https://accounts.google.com','accounts.google.com'].includes(claims.iss) || claims.aud !== env.GOOGLE_CLIENT_ID ||
        (claims.azp && claims.azp !== env.GOOGLE_CLIENT_ID) || !Number.isInteger(claims.exp) || claims.exp <= now ||
        !Number.isInteger(claims.iat) || claims.iat > now + 60 || (claims.nbf !== undefined && (!Number.isInteger(claims.nbf) || claims.nbf > now)) ||
        claims.nonce !== nonce || typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 255) throw fail('Google 登入已失效，請重新登入。');
    if (claims.email_verified !== true || typeof claims.email !== 'string' || claims.email.toLowerCase() !== env.GOOGLE_ALLOWED_EMAIL.trim().toLowerCase()) {
      throw fail('這個 Google 帳號沒有權限開啟此閱讀存摺。',403);
    }
    return {sub:claims.sub,email:claims.email.toLowerCase(),client_id:env.GOOGLE_CLIENT_ID};
  } catch (failure) {
    if (failure.status) throw failure;
    if (failure.name === 'TimeoutError' || failure.name === 'TypeError') throw fail('暫時無法驗證 Google 登入，請稍後重試。',503);
    throw fail('Google 登入資料無效，請重新登入。');
  }
}
export async function googleLogin(request,env,credential) {
  const url = new URL(request.url);
  if (request.headers.get('Origin') !== url.origin) throw fail('登入請求來源無效，請重新整理後再試。',403);
  const challenge = await verify(cookieValue(request,'reading_google_challenge'),'challenge',env);
  if (!challenge || challenge.origin !== url.origin) throw fail('登入頁面已過期，請重新整理後再試。');
  const identity = await verifyGoogleToken(credential,env,challenge.nonce);
  const age = 30 * 86400;
  const session = await sign({kind:'session',...identity,exp:seconds() + age},env);
  return {sessionCookie:cookie('reading_google_session',session,age,url),clearChallenge:cookie('reading_google_challenge','',0,url)};
}
export async function googleSession(request,env) {
  const identity = await verify(cookieValue(request,'reading_google_session'),'session',env);
  return identity && identity.client_id === env.GOOGLE_CLIENT_ID && identity.email === env.GOOGLE_ALLOWED_EMAIL.trim().toLowerCase() && typeof identity.sub === 'string' ? identity : null;
}
export function googleLogout(request) {
  return cookie('reading_google_session','',0,new URL(request.url));
}
