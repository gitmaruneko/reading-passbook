import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {readFile} from 'node:fs/promises';
import {verifyGoogleToken,googleChallenge,googleLogin,googleSession} from './google-auth.mjs';

const pair = await crypto.subtle.generateKey({name:'RSASSA-PKCS1-v1_5',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['sign','verify']);
const jwk = {...await crypto.subtle.exportKey('jwk',pair.publicKey),kid:'google-test-key',alg:'RS256'};
const env = {ACCESS_CODE:'private-local-test-access-code-123456',GOOGLE_SESSION_SECRET:'separate-private-session-key-123456789',GOOGLE_CLIENT_ID:'test-client.apps.googleusercontent.com',GOOGLE_ALLOWED_EMAIL:'owner@gmail.com'};
const origin = 'https://reading.example';
async function token(nonce,overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({alg:'RS256',kid:jwk.kid})).toString('base64url');
  const payload = Buffer.from(JSON.stringify({iss:'https://accounts.google.com',aud:env.GOOGLE_CLIENT_ID,sub:'google-user-123',email:env.GOOGLE_ALLOWED_EMAIL,email_verified:true,nonce,iat:now,exp:now+3600,...overrides})).toString('base64url');
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5',pair.privateKey,Buffer.from(header + '.' + payload));
  return header + '.' + payload + '.' + Buffer.from(signature).toString('base64url');
}
const publicKeys = () => new Response(JSON.stringify({keys:[jwk]}),{headers:{'Cache-Control':'public, max-age=3600'}});

test('Google verifies signatures, audience, issuer, nonce, expiration and allowed verified email',async t => {
  t.mock.method(globalThis,'fetch',async url => {
    assert.equal(url,'https://www.googleapis.com/oauth2/v3/certs');
    return publicKeys();
  });
  assert.equal((await verifyGoogleToken(await token('nonce'),env,'nonce')).sub,'google-user-123');
  for (const claims of [
    {aud:'another-app'}, {azp:'another-app'}, {iss:'https://attacker.example'}, {nonce:'wrong'},
    {exp:1}, {iat:Math.floor(Date.now()/1000)+3600}, {sub:''}, {email_verified:false},
  ]) await assert.rejects(verifyGoogleToken(await token('nonce',claims),env,'nonce'),e => e.status === 401 || e.status === 403);
  await assert.rejects(verifyGoogleToken(await token('nonce',{email:'other@gmail.com'}),env,'nonce'),e => e.status === 403);
  const forged = (await token('nonce')).split('.');
  forged[1] = Buffer.from(JSON.stringify({email:env.GOOGLE_ALLOWED_EMAIL})).toString('base64url');
  await assert.rejects(verifyGoogleToken(forged.join('.'),env,'nonce'),e => e.status === 401);
  await assert.rejects(verifyGoogleToken('eyJhbGciOiJub25lIn0.e30.eA',env,'nonce'),e => e.status === 401);
});

test('Google login binds to same-origin challenge and creates a signed private expiring session',async t => {
  t.mock.method(globalThis,'fetch',async () => publicKeys());
  const challenge = await googleChallenge(new Request(origin + '/api/auth/google/challenge'),env);
  const credential = await token(challenge.nonce);
  const request = (cookie,source = origin) => new Request(origin + '/api/login/google',{method:'POST',headers:{Origin:source,Cookie:cookie}});
  const challengeCookie = challenge.cookie.split(';')[0];
  await assert.rejects(googleLogin(request(''),env,credential),e => e.status === 401);
  await assert.rejects(googleLogin(request(challengeCookie,'https://attacker.example'),env,credential),e => e.status === 403);
  await assert.rejects(googleLogin(request(challengeCookie),env,await token('another-nonce')),e => e.status === 401);
  const login = await googleLogin(request(challengeCookie),env,credential);
  assert.match(login.sessionCookie,/HttpOnly/); assert.match(login.sessionCookie,/SameSite=Strict/); assert.match(login.sessionCookie,/Secure/);
  assert.match(login.clearChallenge,/Max-Age=0/);
  assert.equal((await googleSession(request(login.sessionCookie.split(';')[0]),env)).email,env.GOOGLE_ALLOWED_EMAIL);
  assert.equal(await googleSession(request(login.sessionCookie.split(';')[0] + 'x'),env),null);
  assert.equal(await googleSession(request(login.sessionCookie.split(';')[0]),{...env,GOOGLE_ALLOWED_EMAIL:'other@gmail.com'}),null);
  assert.equal(await googleSession(request(login.sessionCookie.split(';')[0]),{...env,GOOGLE_CLIENT_ID:'changed-client'}),null);
  assert.equal(await googleSession(request(login.sessionCookie.split(';')[0]),{...env,GOOGLE_SESSION_SECRET:'rotated-private-session-key-1234567890'}),null);
  const future = Date.now() + 31 * 86400000;
  t.mock.method(Date,'now',() => future);
  assert.equal(await googleSession(request(login.sessionCookie.split(';')[0]),env),null);
});

test('real Worker requires Google instead of old code cookies and keeps existing D1 records',async t => {
  const {GOOGLE_SESSION_SECRET:ignored,...productionEnv} = env;
  const mf = new Miniflare(await convertV4MiniflareOptions({name:'app',modules:[
    {type:'ESModule',path:'cloudflare/worker.mjs'},{type:'ESModule',path:'cloudflare/books.mjs'},
    {type:'ESModule',path:'cloudflare/google-auth.mjs'}],compatibilityDate:'2026-12-15',d1Databases:{DB:'google-library'},
    bindings:productionEnv,cf:false,outboundService:async request => {
      assert.equal(request.url,'https://www.googleapis.com/oauth2/v3/certs'); return publicKeys();
    }}));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DB');
  for (const sql of (await readFile(new URL('migrations/0001_library.sql',import.meta.url),'utf8')).split(';').filter(s => s.trim())) await db.prepare(sql).run();
  await db.prepare('INSERT INTO records VALUES (?,?,1,?)').bind('existing',JSON.stringify({id:'existing',title:'Existing book'}),'2026-12-15').run();
  const dispatch = (path,options = {}) => mf.dispatchFetch(origin + path,options);
  const coverPath = '/api/cover?isbn=9789865730918';
  const image = new Uint8Array([255,216,255,...Array(400).fill(120)]);
  await db.prepare('INSERT INTO covers VALUES (?,?,?)').bind('9789865730918','image/jpeg',image.buffer).run();
  assert.equal((await dispatch(coverPath)).status,401);
  assert.equal((await (await dispatch('/api/auth/config')).json()).provider,'google');
  const legacyHash = Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode('reading-session:v1:' + env.ACCESS_CODE))).toString('hex');
  assert.equal((await dispatch('/api/records',{headers:{Cookie:'reading_session=' + legacyHash}})).status,401);
  const forgedPayload = Buffer.from(JSON.stringify({kind:'session',sub:'forged',email:env.GOOGLE_ALLOWED_EMAIL,client_id:env.GOOGLE_CLIENT_ID,exp:Math.floor(Date.now()/1000)+3600})).toString('base64url');
  const legacyKey = await crypto.subtle.importKey('raw',new TextEncoder().encode('reading-google:v1:' + env.ACCESS_CODE),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  const forgedSignature = Buffer.from(await crypto.subtle.sign('HMAC',legacyKey,Buffer.from(forgedPayload))).toString('base64url');
  assert.equal((await dispatch('/api/records',{headers:{Cookie:'reading_google_session=' + forgedPayload + '.' + forgedSignature}})).status,401);
  assert.equal((await dispatch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({code:env.ACCESS_CODE})})).status,401);
  const challengeResponse = await dispatch('/api/auth/google/challenge');
  const challenge = await challengeResponse.json();
  const login = await dispatch('/api/login/google',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json',Cookie:challengeResponse.headers.get('Set-Cookie').split(';')[0]},body:JSON.stringify({credential:await token(challenge.nonce)})});
  assert.equal(login.status,200,login.status === 200 ? '' : await login.text());
  const cookie = login.headers.getSetCookie().find(s => s.startsWith('reading_google_session=')).split(';')[0];
  const library = await (await dispatch('/api/records',{headers:{Cookie:cookie}})).json();
  const cover = await dispatch(coverPath,{headers:{Cookie:cookie}});
  assert.equal(cover.headers.get('Cache-Control'),'private, no-store');
  assert.deepEqual(new Uint8Array(await cover.arrayBuffer()),image);
  assert.equal(library.records[0].title,'Existing book');
  const sessionKey = await db.prepare("SELECT value FROM metadata WHERE key='google_session_key'").first();
  assert.equal(sessionKey.value.length >= 32,true);
  assert.notEqual(sessionKey.value,env.ACCESS_CODE);
  assert.equal((await dispatch('/api/logout',{method:'POST',headers:{Origin:origin,Cookie:cookie}})).status,200);
  assert.equal((await dispatch(coverPath)).status,401);
  assert.equal((await dispatch('/api/records')).status,401);
});
