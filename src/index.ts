import { publicMarkdown, publicDocumentPaths } from './public-markdown';
import { derivePassword } from './password-digest';
import { Hono } from 'hono';
import { secureFetch,sessionCookieName } from './security';
import { bodyLimit } from 'hono/body-limit';
import { deliverEmails,emailProviderReady,sendPasswordReset,type MailEnvironment } from './email';
import { membership } from './membership';
import { acceptAffiliateTerms,affiliateConsentVersion,affiliateSummary,leaderboard } from './circle';
import { adaLedger } from './ada';
import { kycStatus,registerKycRoutes } from './kyc';
import { shakaMethodology } from './shaka';
import { dashboardMirror } from './dashboard-mirror';
import { adminPage,platformReport } from './admin-page';
import { closeShakaSimulation,scheduleSimulation,simulationAdmin,simulationLedger,verifySimulationMember } from './shaka-simulation';
import { marketPulse,cryptoHeadlines } from './market-intelligence';
import { marketPrices } from './market-prices';
import { marketYtd } from './market-ytd';
import { paymentConfig,pilotAllowed,mainnetPreflight,createQuote,verifyQuote,presentQuote,reconcilePayments,type PaymentEnv } from './payments';
import { setCookie, getCookie, deleteCookie } from 'hono/cookie';
type Bindings = PaymentEnv & { CIV_OWNER_USER_ID?: string; CIV_OWNER_EMAIL?: string; API_LIMITER: RateLimit; AUTH_LIMITER: RateLimit; EMAIL_DELIVERY_ENABLED?: string; RESEND_API_KEY?: string; EMAIL_FROM?: string; EMAIL_PROVIDER?: MailEnvironment['EMAIL_PROVIDER']; SIGNUP_ALERTS_ENABLED?: string; SIGNUP_ALERT_TO?: string; ZOHO_REGION?: string; ZOHO_MAIL_ACCOUNT_ID?: string; ZOHO_FROM_ADDRESS?: string; ZOHO_CLIENT_ID?: string; ZOHO_CLIENT_SECRET?: string; ZOHO_REFRESH_TOKEN?: string; DB: D1Database; ASSETS: Fetcher; APP_ORIGIN: string; FUNDING_ENABLED: string; COINGECKO_DEMO_API_KEY?: string; CRYPTOPANIC_API_TOKEN?: string; CELO_SEPOLIA_RPC_URL?: string; CELO_TEST_USDC_ADDRESS?: string; CELO_TEST_TREASURY_ADDRESS?: string };
type SimulationBindings = Bindings;
const app = new Hono<{Bindings:SimulationBindings}>();
app.onError((error,c)=>{console.error('CIV request failed',c.req.path,error instanceof Error ? error.name : 'UnknownError');return c.json({error:'Account service temporarily unavailable. Please try again.'},503)});
const smallBody=bodyLimit({maxSize:16384,onError:c=>c.json({error:'Request too large'},413)});
app.use('/api/*',async(c,next)=>{if(c.req.method==='POST'&&/^\/api\/investor\/kyc\/documents\/(identity|address)$/.test(c.req.path))return next();return smallBody(c,next)});
const enc = new TextEncoder();
const b64 = (bytes:Uint8Array)=> btoa(String.fromCharCode(...bytes)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=/g,'');
const rand = (n=32)=>b64(crypto.getRandomValues(new Uint8Array(n)));
async function digest(s:string){return b64(new Uint8Array(await crypto.subtle.digest('SHA-256',enc.encode(s))))}
async function passwordHash(password:string,salt:string) {
 // Version 3 uses standard PBKDF2-HMAC-SHA256. Older digests upgrade after a valid login.
 if (salt.startsWith('v3:')) return b64(derivePassword(password,salt,600000));
 if (!salt.startsWith('v2:') && !salt.startsWith('v4:')) return b64(derivePassword(password,salt,310000));
 let material = enc.encode(password);
 const rounds=salt.startsWith('v4:')?6:3;
 for (let round=0; round<rounds; round++) {
   const key=await crypto.subtle.importKey('raw',material,'PBKDF2',false,['deriveBits']);
   const bits=await crypto.subtle.deriveBits({name:'PBKDF2',hash:'SHA-256',salt:enc.encode(salt+':'+round),iterations:100000},key,256);
   material=new Uint8Array(bits);
 }
 return b64(material);
}
function same(a:string,b:string){if(a.length!==b.length)return false;let diff=0;for(let i=0;i<a.length;i++)diff|=a.charCodeAt(i)^b.charCodeAt(i);return diff===0}
type Member = {id:string,email:string};
const memberRequests = new WeakMap<Request,Promise<Member|null>>();
function currentUser<E extends {Bindings:Bindings}>(c:import('hono').Context<E>):Promise<Member|null>{
 const cached=memberRequests.get(c.req.raw);if(cached)return cached;
 const resolve=(async()=>{
  const name=sessionCookieName(c.req.url),rawCookie=c.req.header('Cookie')||'';
  if(rawCookie.split(';').filter(part=>part.trim().startsWith(name+'=')).length!==1)return null;
  const token=getCookie(c,name);if(!token||!/^[A-Za-z0-9_-]{32,128}$/.test(token))return null;
  const hash=await digest(token),now=Date.now();
  const row=await c.env.DB.prepare(`SELECT u.id,u.email,s.expires_at,s.authenticated_at,s.last_seen_at,
   EXISTS(SELECT 1 FROM kyc_reviewers r WHERE r.user_id=u.id AND r.enabled=1) AS reviewer
   FROM sessions s JOIN users u ON u.id=s.user_id WHERE u.access_state='active' AND s.id_hash=? AND s.security_version=1`).bind(hash).first<Member&{expires_at:number,authenticated_at:number,last_seen_at:number,reviewer:number}>();
  if(!row)return null;
  const privileged=row.reviewer||isVaultOwner(c.env,row);
  const idle=privileged?15*60000:86400000,absolute=privileged?8*3600000:7*86400000;
  if(row.expires_at<=now||row.authenticated_at<=0||row.last_seen_at<=0||row.last_seen_at>now+60000||row.authenticated_at>now+60000||now-row.last_seen_at>=idle||now-row.authenticated_at>=absolute)return null;
  if(now-row.last_seen_at>=60000)await c.env.DB.prepare('UPDATE sessions SET last_seen_at=? WHERE id_hash=? AND last_seen_at<?').bind(now,hash,now).run();
  return {id:row.id,email:row.email};
 })();memberRequests.set(c.req.raw,resolve);return resolve;
}
type LoginGuard = {email:string,password_reset_version:number};
async function session(c:import('hono').Context<{Bindings:Bindings}>, id:string, accountWrites:D1PreparedStatement[] = [], login?:LoginGuard) {
  const token = rand();
  const lifetimeSeconds = 7 * 86400;
  const sessionValues = [await digest(token), id, Date.now() + lifetimeSeconds * 1000, Date.now(), Date.now()] as const;
  const insertSession = login
    ?c.env.DB.prepare(`INSERT INTO sessions(id_hash,user_id,expires_at,security_version,authenticated_at,last_seen_at)
       SELECT ?,?,?,1,?,? FROM users WHERE id=? AND email=? AND password_reset_version=? AND access_state='active'`)
       .bind(...sessionValues,id,login.email,login.password_reset_version)
    :c.env.DB.prepare('INSERT INTO sessions(id_hash,user_id,expires_at,security_version,authenticated_at,last_seen_at) VALUES(?,?,?,1,?,?)')
       .bind(...sessionValues);
  const oldToken=getCookie(c,sessionCookieName(c.req.url));
  const retire=oldToken?[c.env.DB.prepare('DELETE FROM sessions WHERE id_hash=?').bind(await digest(oldToken))]:[];
  const results = await c.env.DB.batch([...accountWrites,...retire,c.env.DB.prepare('DELETE FROM sessions WHERE user_id=? AND id_hash NOT IN (SELECT id_hash FROM sessions WHERE user_id=? ORDER BY authenticated_at DESC,id_hash LIMIT 4)').bind(id,id),insertSession]);
  if(!results.at(-1)?.meta.changes)return false;
  setCookie(c, sessionCookieName(c.req.url), token, {
    httpOnly: true, secure: new URL(c.req.url).protocol === 'https:',
    sameSite: 'Strict', path: '/', maxAge: lifetimeSeconds
  });
  deleteCookie(c,'civ_session',{path:'/',secure:true,httpOnly:true,sameSite:'Strict'});
  return true;
}
app.use('/api/*',async(c,next)=>{c.header('Cache-Control','no-store');c.header('X-Content-Type-Options','nosniff');c.header('Referrer-Policy','no-referrer');if(c.req.method!=='GET'&&c.req.method!=='HEAD'){const origin=c.req.header('origin');const url=new URL(c.req.url);if(origin&&origin!==url.origin)return c.json({error:'Cross-origin requests are not allowed'},403)}await next()});
// Reject abusive authentication traffic before password derivation or D1 reads.
app.use('/api/auth/*',async(c,next)=>{
 if (c.req.method==='POST') {
  const {success}=await c.env.AUTH_LIMITER.limit({key:c.req.header('cf-connecting-ip')||'local'});
  if(!success){c.header('Retry-After','60');return c.json({error:'Too many requests. Please wait a minute.'},429)}
 }
 await next();
});
// New private routes inherit an authentication boundary even before their handlers run.
app.use('/api/*',async(c,next)=>{
 const path=c.req.path;
 if(path.startsWith('/api/investor/')||path.startsWith('/api/admin/')||path.startsWith('/api/celo/testnet/')||(path.startsWith('/api/payments/')&&path!=='/api/payments/config')){
  const user=await currentUser(c);if(!user)return c.json({error:'Unauthorized'},401);
  if(path.startsWith('/api/admin/') && !isVaultOwner(c.env,user))return c.json({error:'Administrator access required'},403);
 }
 await next();
});
app.post('/api/admin/operations',async c=>{
 const owner=await currentUser(c);
 if(!owner||!isVaultOwner(c.env,owner))return c.json({error:'Owner access required'},403);
 const body=await c.req.json().catch(()=>null);
 if(!body||typeof body!=='object')return c.json({error:'Invalid action'},400);
 const {id,target,action,asset,reason,password}=body;
 let {expected,value}=body;
 if(![id,target,action,asset,reason,password,expected,value].every(x=>typeof x==='string'&&x.length<=500)
 ||!/^[-a-f0-9]{36}$/i.test(id)||!target||reason.trim().length<5||!password||password.length>128)
 return c.json({error:'A target, reason and owner password are required'},400);
 if(!(await c.env.AUTH_LIMITER.limit({key:'owner-action:'+owner.id})).success)return c.json({error:'Try again later'},429);
 const auth=await c.env.DB.prepare('SELECT salt,password_hash FROM users WHERE id=?').bind(owner.id).first<{salt:string,password_hash:string}>();
 if(!auth||!same(await passwordHash(password,auth.salt),auth.password_hash))return c.json({error:'Password confirmation failed'},403);
 switch(action){
 case 'balance': {
  if(!['USDC','USDT'].includes(asset)||!/^\d{1,10}(\.\d{1,6})?$/.test(value)||!/^[-]?\d+$/.test(expected))return c.json({error:'Enter an exact token balance, up to six decimal places'},400);
  const [whole,fraction='']=value.split('.');
  value=String(BigInt(whole)*1000000n+BigInt(fraction.padEnd(6,'0')));
  if(!Number.isSafeInteger(Number(value))||!Number.isSafeInteger(Number(expected))||value===expected)return c.json({error:'Invalid or unchanged balance'},400);
  break;
 }
 case 'email': value=value.trim().toLowerCase();if(!emailPattern.test(value)||value.length>254)return c.json({error:'Invalid email'},400);break;
 case 'name': value=value.trim();if(value.length<2||value.length>80)return c.json({error:'Enter a name of 2–80 characters'},400);break;
 case 'state': if(!['active','suspended','closed'].includes(value))return c.json({error:'Unknown account state'},400);break;
 case 'referral': if(value&&!referralPattern.test(value))return c.json({error:'Enter the new referrer account ID'},400);break;
 case 'delete': if(!emailPattern.test(value))return c.json({error:'Type the account email to confirm deletion'},400);break;
 case 'commission': if(!['clear','hold','rejected'].includes(value))return c.json({error:'Unknown review state'},400);break;
 case 'claim': if(!['resolved','rejected'].includes(value))return c.json({error:'Invalid claim status'},400);break;
 case 'note': if(!value.trim())return c.json({error:'Enter a note'},400);break;
 default:return c.json({error:'Unknown action'},400);
 }
 try{
  await c.env.DB.prepare('INSERT INTO owner_operations(id,actor,target,action,value,expected,asset,reason) VALUES(?,?,?,?,?,?,?,?)').bind(id,owner.id,target,action,value,expected,asset,reason.trim()).run();
 }catch(error){
  const prior=await c.env.DB.prepare('SELECT id FROM owner_operations WHERE id=? AND actor=? AND target=? AND action=? AND value=? AND expected=? AND asset=? AND reason=?').bind(id,owner.id,target,action,value,expected,asset,reason.trim()).first();
  if(!prior)return c.json({error:'Change could not be applied. Refresh the record and check its state and financial history.'},409);
 }
 return c.json({saved:true});
});
registerKycRoutes(app,currentUser);
const emailPattern=/^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const referralPattern=/^(?:[a-f0-9]{10}|[a-f0-9]{32}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/;
const termsVersion='2026-11-17';
async function referralClaim(c:import('hono').Context<{Bindings:Bindings}>){
 const token=getCookie(c,'civ_invite');if(!token)return null;
 return c.env.DB.prepare('SELECT c.code,a.code AS alias FROM referral_click_claims c JOIN referral_codes r ON r.code=c.code JOIN referral_aliases a ON a.user_id=r.user_id WHERE c.token_hash=? AND c.expires_at>?').bind(await digest(token),Date.now()).first<{code:string,alias:string}>();
}
app.get('/api/referrals/claim',async c=>{const claim=await referralClaim(c);return c.json({code:claim?.alias||null})});
app.get('/api/strategy/shaka',c=>c.json(shakaMethodology()));
app.get('/api/markets/usd-zar',async c=>{
 try {
  const response=await fetch('https://api.frankfurter.dev/v1/latest?base=USD&symbols=ZAR',{
   signal:AbortSignal.timeout(4000),cf:{cacheEverything:true,cacheTtlByStatus:{'200':3600,'400-599':0}}
  });
  if(!response.ok)throw new Error('Reference rate unavailable');
  const data=await response.json<{base:string;date:string;rates?:{ZAR:number}}>();
  const rate=data.rates?.ZAR;
  if(data.base!=='USD'||typeof rate!=='number'||!Number.isFinite(rate)||rate<=0||!/^(\d{4}-\d{2}-\d{2})$/.test(data.date))throw new Error('Invalid reference rate');
  c.header('Cache-Control','public, max-age=900');
  return c.json({rate,date:data.date});
 }catch{return c.json({error:'ZAR reference rate unavailable'},503)}
});
app.get('/api/investor/shaka-simulation',async c=>{
 const user=await currentUser(c);
 return user?c.json(await simulationLedger(c.env.DB,user.id)):c.json({error:'Unauthorized'},401);
});
const simulationAdminApp=new Hono<{Bindings:SimulationBindings;Variables:{adminId:string}}>();
function isVaultOwner(env:Bindings,user:Member){
 const ownerId=env.CIV_OWNER_USER_ID?.trim();
 const ownerEmail=env.CIV_OWNER_EMAIL?.trim().toLowerCase();
 return !!ownerId && !!ownerEmail && user.id===ownerId && user.email.toLowerCase()===ownerEmail;
}
simulationAdminApp.use('*',async(c,next)=>{
 const user=await currentUser(c);
 if(!user)return c.json({error:'Unauthorized'},401);
 if(!isVaultOwner(c.env,user))return c.json({error:'Forbidden'},403);
 c.set('adminId',user.id);
 await next();
});
simulationAdminApp.get('/',async c=>c.json(await simulationAdmin(c.env.DB)));
simulationAdminApp.post('/scenario',async c=>{
 const body=await c.req.json().catch(()=>null);
 const result=await scheduleSimulation(c.env.DB,c.get('adminId'),body?.scenario);
 return result?c.json(result,201):c.json({error:'Unknown paper portfolio scenario'},400);
});
simulationAdminApp.post('/members',async c=>{
 const body=await c.req.json().catch(()=>null);
 const id=body?.userId;
 if(typeof id!=='string'||!(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)))return c.json({error:'Enter a valid member ID'},400);
 const result=await verifySimulationMember(c.env.DB,c.get('adminId'),id.toLowerCase());
 return result?c.json(result):c.json({error:'Member ID was not found'},404);
});
app.route('/api/admin/shaka-simulation',simulationAdminApp);
app.get('/api/affiliates/leaderboard',async c=>{const period=c.req.query('period')||'month';if(!['month','all','newcomers'].includes(period))return c.json({error:'Unknown leaderboard period'},400);return c.json(await leaderboard(c.env.DB,period as 'month'|'all'|'newcomers'))});
app.get('/api/investor/affiliates',async c=>{const user=await currentUser(c);if(!user)return c.json({error:'Unauthorized'},401);return c.json(await affiliateSummary(c.env.DB,user.id))});
app.post('/api/investor/affiliates/consent',async c=>{
 const user=await currentUser(c);
 if(!user)return c.json({error:'Unauthorized'},401);
 const body=await c.req.json().catch(()=>null);
 if(body?.accepted!==true||body?.version!==affiliateConsentVersion)return c.json({error:'Accept the current affiliate terms to join'},400);
 await acceptAffiliateTerms(c.env.DB,user.id);
 return c.json(await affiliateSummary(c.env.DB,user.id));
});
app.post('/api/auth/register',async c=>{
 const body=await c.req.json().catch(()=>null);
 if(!body||typeof body!=='object')return c.json({error:'Invalid request'},400);
 const email=String(body.email||'').trim().toLowerCase(),password=String(body.password||'');
 const name=String(body.name||'').trim().replace(/\s+/g,' ');
 const storedClaim=await referralClaim(c);
 const referral=String(body.referralOverride===true?body.referral||'':storedClaim?.code||body.referral||'').trim().toLowerCase();
 if(email.length>254||!emailPattern.test(email)||password.length<12||password.length>128)
  return c.json({error:'Use a valid email and a password of 12–128 characters'},400);
 if(name.length<2||name.length>80||/[\u0000-\u001f<>]/.test(name))return c.json({error:'Enter your name (2–80 characters)'},400);
 if(body.acceptTerms!==true)return c.json({error:'Accept the Terms, Privacy Notice and Risk Disclosure to continue'},400);
 let attributedCode:string|null=null;
 if(referralPattern.test(referral)) {
  const record=await c.env.DB.prepare('SELECT r.code FROM referral_codes r LEFT JOIN referral_aliases a ON a.user_id=r.user_id WHERE (r.code=? OR r.user_id=? OR a.code=?) AND r.user_id IS NOT NULL').bind(referral,referral,referral).first<{code:string}>();
  attributedCode=record?.code||null;
 }
 const id=crypto.randomUUID(),salt='v4:'+rand(16),hash=await passwordHash(password,salt);
 const writes=[
  c.env.DB.prepare('INSERT INTO users(id,email,password_hash,salt) VALUES(?,?,?,?)').bind(id,email,hash,salt),
  c.env.DB.prepare('INSERT INTO portfolios(user_id) VALUES(?)').bind(id),
  c.env.DB.prepare('INSERT OR IGNORE INTO signup_deposit_requirements(user_id) VALUES(?)').bind(id),
  c.env.DB.prepare('INSERT INTO account_profiles(user_id,display_name,terms_version) VALUES(?,?,?)').bind(id,name,termsVersion),
  c.env.DB.prepare('INSERT INTO referral_codes(code,user_id) VALUES(?,?)').bind(id,id),
  c.env.DB.prepare('INSERT INTO email_outbox(id,user_id,event_type,available_at) VALUES(?,?,?,?)').bind(crypto.randomUUID(),id,'account.welcome.v1',Date.now()),
  c.env.DB.prepare('INSERT INTO audit_events(id,user_id,event_type) VALUES(?,?,?)').bind(crypto.randomUUID(),id,'registered')
 ];
 if(attributedCode)writes.push(c.env.DB.prepare('INSERT INTO referral_attributions(user_id,code) VALUES(?,?)').bind(id,attributedCode));
 const usedClaim=getCookie(c,'civ_invite');if(usedClaim)writes.push(c.env.DB.prepare('DELETE FROM referral_click_claims WHERE token_hash=?').bind(await digest(usedClaim)));
 try{await session(c,id,writes)}catch(error){
  if(String(error).includes('UNIQUE constraint failed: users.email'))return c.json({error:'Unable to create account. Try signing in or use another email.'},409);
  throw error;
 }
 const alias=await c.env.DB.prepare('SELECT code FROM referral_aliases WHERE user_id=?').bind(id).first<{code:string}>();
 deleteCookie(c,'civ_invite',{path:'/'});
 return c.json({user:{id,email,name},referral:{code:alias!.code,url:new URL('/r/'+alias!.code,c.env.APP_ORIGIN).href},signupDeposit:{currency:'USDC_OR_USDT',requiredMinor:100000000,status:'awaiting_payment',collectionEnabled:false},welcomeEmail:envEmailStatus(c.env)},201);
});
function envEmailStatus(env:Bindings){return env.EMAIL_DELIVERY_ENABLED==='true'&&emailProviderReady(env)?'queued':'awaiting_provider'}
app.post('/api/auth/login',async c=>{
 const body=await c.req.json().catch(()=>null);
 if(!body||typeof body!=='object')return c.json({error:'Invalid request'},400);
 const email=String(body.email||'').trim().toLowerCase(),password=String(body.password||'');
 if(!emailPattern.test(email)||email.length>254||!password.length||password.length>128)return c.json({error:'Invalid credentials'},401);
 const now=Date.now();
 const attempts=await c.env.DB.prepare('SELECT locked_until FROM auth_attempts WHERE email=?').bind(email).first<{locked_until:number}>();
 if(attempts&&attempts.locked_until>now){c.header('Retry-After',String(Math.ceil((attempts.locked_until-now)/1000)));return c.json({error:'Too many attempts. Try again later.'},429)}
 const user=await c.env.DB.prepare("SELECT id,email,password_hash,salt,password_reset_version FROM users WHERE email=? AND access_state='active'").bind(email).first<LoginGuard&{id:string,password_hash:string,salt:string}>();
 const check=await passwordHash(password,user?.salt||'v4:fallback');
 if(!user||!same(check,user.password_hash)){
  await c.env.DB.prepare(`INSERT INTO auth_attempts(email,attempts,window_start,locked_until) VALUES(?,1,?,0)
   ON CONFLICT(email) DO UPDATE SET
   attempts=CASE WHEN auth_attempts.window_start>? THEN auth_attempts.attempts+1 ELSE 1 END,
   locked_until=CASE WHEN auth_attempts.window_start>? AND auth_attempts.attempts>=4 THEN ? ELSE 0 END,
   window_start=CASE WHEN auth_attempts.window_start>? THEN auth_attempts.window_start ELSE ? END`)
   .bind(email,now,now-900000,now-900000,now+900000,now-900000,now).run();
  return c.json({error:'Invalid credentials'},401);
 }
 const writes=[c.env.DB.prepare('DELETE FROM auth_attempts WHERE email=?').bind(email)];
 if(!user.salt.startsWith('v4:')){const salt='v4:'+rand(16);writes.push(c.env.DB.prepare('UPDATE users SET password_hash=?,salt=? WHERE id=? AND password_hash=?').bind(await passwordHash(password,salt),salt,user.id,user.password_hash))}
 if(!await session(c,user.id,writes,user))return c.json({error:'Invalid credentials'},401);
 return c.json({user:{id:user.id,email:user.email}});
});
const invalidReset = 'This reset link is invalid or has expired. Request a new link.';
const resetTokenPattern = /^[A-Za-z0-9_-]{43}$/;
const resetLifetime = 30 * 60000;
const resetCooldown = 2 * 60000;

async function issuePasswordReset(env:Bindings,email:string) {
 const token = rand();
 const now = Date.now();
 // Atomic per-account cooldown. A later request never invalidates an earlier link.
 const issued = await env.DB.prepare(`INSERT INTO password_resets(token_hash,user_id,requested_at,expires_at)
   SELECT ?,u.id,?,? FROM users u WHERE u.email=? AND u.access_state='active'
   AND NOT EXISTS(SELECT 1 FROM password_resets r WHERE r.user_id=u.id AND r.requested_at>?)`)
   .bind(await digest(token),now,now+resetLifetime,email,now-resetCooldown).run();
 if(issued.meta.changes)await sendPasswordReset(env,email,token);
}

app.post('/api/auth/password-reset/request',async c=>{
 const body=await c.req.json().catch(()=>null);
 const email=typeof body?.email==='string'?body.email.trim().toLowerCase():'';
 if(!emailPattern.test(email)||email.length>254)return c.json({error:'Enter a valid email address'},400);
 if(!emailProviderReady(c.env))return c.json({error:'Password reset email is unavailable. Please contact CIV support.'},503);
 // Keep both response content and response timing independent of account existence.
 c.executionCtx.waitUntil(issuePasswordReset(c.env,email).catch(()=>console.error('CIV password reset dispatch failed')));
 return c.json({ok:true},202);
});

app.post('/api/auth/password-reset/confirm',async c=>{
 const body=await c.req.json().catch(()=>null);
 const {token,password}=body??{};
 if(typeof token!=='string'||!resetTokenPattern.test(token))return c.json({error:invalidReset},400);
 if(typeof password!=='string'||password.length<12||password.length>128)
  return c.json({error:'Use a password of 12–128 characters'},400);
 const tokenHash=await digest(token);
 const reset=await c.env.DB.prepare('SELECT user_id FROM password_resets WHERE token_hash=? AND expires_at>?')
  .bind(tokenHash,Date.now()).first<{user_id:string}>();
 if(!reset)return c.json({error:invalidReset},400);

 const salt='v4:'+rand(16);
 const hash=await passwordHash(password,salt);
 const applied = 'SELECT 1 FROM users WHERE id=? AND salt=?';
 const [change] = await c.env.DB.batch([
  c.env.DB.prepare(`UPDATE users SET salt=?,password_hash=?,password_reset_version=password_reset_version+1
    WHERE id=? AND access_state='active' AND EXISTS(
      SELECT 1 FROM password_resets WHERE token_hash=? AND user_id=users.id AND expires_at>?
    )`).bind(salt,hash,reset.user_id,tokenHash,Date.now()),
  c.env.DB.prepare('DELETE FROM password_resets WHERE user_id=? AND EXISTS('+applied+')').bind(reset.user_id,reset.user_id,salt),
  c.env.DB.prepare('DELETE FROM sessions WHERE user_id=? AND EXISTS('+applied+')').bind(reset.user_id,reset.user_id,salt),
  c.env.DB.prepare('DELETE FROM auth_attempts WHERE email=(SELECT email FROM users WHERE id=? AND salt=?)').bind(reset.user_id,salt),
  c.env.DB.prepare("INSERT INTO audit_events(id,user_id,event_type) SELECT ?,id,'password_reset' FROM users WHERE id=? AND salt=?")
   .bind(crypto.randomUUID(),reset.user_id,salt)
 ]);
 if(!change.meta.changes)return c.json({error:invalidReset},400);
 return c.json({ok:true});
});
app.post('/api/auth/logout',async c=>{const token=getCookie(c,sessionCookieName(c.req.url));if(token)await c.env.DB.prepare('DELETE FROM sessions WHERE id_hash=?').bind(await digest(token)).run();deleteCookie(c,sessionCookieName(c.req.url),{path:'/',secure:new URL(c.req.url).protocol==='https:',httpOnly:true,sameSite:'Strict'});deleteCookie(c,'civ_session',{path:'/',secure:true,httpOnly:true,sameSite:'Strict'});return c.json({ok:true})});
app.get('/api/me',async c=>{const user=await currentUser(c);if(!user)return c.json({error:'Unauthorized'},401);const portfolio=await c.env.DB.prepare('SELECT cash_usdt,updated_at FROM portfolios WHERE user_id=?').bind(user.id).first();return c.json({user,portfolio,fundingEnabled:false,product:'The Big 7'})});
app.get('/api/investor/overview',async c=>{
  const user=await currentUser(c);
  if(!user)return c.json({error:'Unauthorized'},401);
  const [portfolio,events,funding]=await Promise.all([
    c.env.DB.prepare('SELECT cash_usdt,updated_at FROM portfolios WHERE user_id=?').bind(user.id).first<{cash_usdt:number,updated_at:string}>(),
    c.env.DB.prepare('SELECT event_type,detail,created_at FROM audit_events WHERE user_id=? ORDER BY created_at DESC LIMIT 20').bind(user.id).all(),membership(c.env.DB,user.id)
  ]);
  return c.json({
    user,fundingBalances:funding.balances,portfolio:{cashUsdt:Math.max(0,Number(portfolio?.cash_usdt||0)),updatedAt:portfolio?.updated_at||null},
    holdings:[],holdingsSource:'No positions ledger has been activated',
    activity:(events.results||[]).map((e:any)=>({type:e.event_type,at:e.created_at})),
    fundingEnabled:false,withdrawalsEnabled:false,liveTradingEnabled:false,
    notice:'Account balances reflect recorded funding. ADA displays reconciled account activity and performance updates.'
  });
});
app.get('/api/investor/onboarding',async c=>{
 const user=await currentUser(c);if(!user)return c.json({error:'Unauthorized'},401);
 const [profile,email,member,identity]=await Promise.all([
  c.env.DB.prepare('SELECT display_name,terms_accepted_at FROM account_profiles WHERE user_id=?').bind(user.id).first<{display_name:string,terms_accepted_at:string}>(),
  c.env.DB.prepare("SELECT status FROM email_outbox WHERE user_id=? AND event_type='account.welcome.v1'").bind(user.id).first<{status:string}>(),
  membership(c.env.DB,user.id),kycStatus(c.env.DB,user.id)
 ]);
 return c.json({name:profile?.display_name||null,memberId:user.id,termsAcceptedAt:profile?.terms_accepted_at||null,
  emailVerified:false,identity,welcomeEmail:email?.status==='sent'?'sent':envEmailStatus(c.env),
  signupDeposit:{...member.deposit,collectionEnabled:paymentConfig(c.env).liveDepositsEnabled&&pilotAllowed(c.env,user.email)},activated:member.activated,balances:member.balances,promotion:member.promotion,perks:member.perks,
  referral:{code:member.invitationCode,url:new URL('/r/'+member.invitationCode,c.env.APP_ORIGIN).href,...member.referral,rewardsEnabled:true},referralWallet:member.referralWallet});
});

app.get('/api/payments/config',async c=>{
 const member=await currentUser(c);
 const {rpc,treasury,...config}=paymentConfig(c.env);
 const permitted=pilotAllowed(c.env,member?.email);
 return c.json({...config,ready:config.ready&&permitted,liveDepositsEnabled:config.liveDepositsEnabled&&permitted,pilotOnly:true});
});
app.get('/api/payments/preflight',async c=>{
 const member=await currentUser(c);
 if(!member)return c.json({error:'Unauthorized'},401);
 if(!pilotAllowed(c.env,member.email))return c.json({error:'Production pilot access is restricted'},403);
 try{return c.json(await mainnetPreflight(c.env))}
 catch(error){console.error('CIV mainnet preflight failed',error instanceof Error?error.message:'unknown');return c.json({ready:false,error:'Production mainnet validation did not pass. Do not send funds.'},503)}
});
app.get('/api/payments/quotes',async c=>{
 const user=await currentUser(c);if(!user)return c.json({error:'Unauthorized'},401);
 const rows=await c.env.DB.prepare('SELECT * FROM payment_quotes WHERE user_id=? ORDER BY created_at DESC LIMIT 20').bind(user.id).all();
 return c.json({quotes:rows.results.map(presentQuote)});
});
app.post('/api/payments/quotes',async c=>{
 const user=await currentUser(c);if(!user)return c.json({error:'Unauthorized'},401);
 const {success}=await c.env.AUTH_LIMITER.limit({key:'payments:'+user.id});if(!success)return c.json({error:'Please wait before requesting another quote'},429);
 const body=await c.req.json().catch(()=>null);
 const config=paymentConfig(c.env);
 if(!pilotAllowed(c.env,user.email))return c.json({error:'Live deposits are restricted to one authorized pilot account',code:'PILOT_ACCESS_RESTRICTED'},403);
 if(!config.ready)return c.json({error:'Production pilot payment configuration is incomplete',code:'PILOT_NOT_CONFIGURED'},503);
 if(!config.supportedTokens.includes(body?.symbol)||typeof body?.sender!=='string'||!config.depositPresets.includes(body?.amount))return c.json({error:'Choose a supported token and amount for the selected network'},400);
 if(config.treasury&&body.sender.toLowerCase()===config.treasury)return c.json({error:'This MiniPay wallet is set as CIV’s receiving wallet. Use a separate paying wallet for the deposit.',code:'RECEIVING_WALLET_CANNOT_PAY_ITSELF'},409);
 const existing=await c.env.DB.prepare('SELECT COUNT(*) AS count FROM funding_receipts WHERE user_id=? AND chain_id=42220').bind(user.id).first<{count:number}>();
 if(Number(existing?.count||0)>0)return c.json({error:'The private pilot permits one verified real-money deposit per authorized account. Further deposits are paused for review.',code:'PILOT_DEPOSIT_LIMIT'},409);
 try{await mainnetPreflight(c.env)}catch{return c.json({error:'Celo mainnet or token verification failed. No transfer was initiated.',code:'MAINNET_PREFLIGHT_FAILED'},503)}
 try{return c.json(await createQuote(c.env,user.id,body.symbol,body.sender,body.amount),201)}catch(error){console.error('Quote unavailable',error instanceof Error?error.message:'error');return c.json({error:'Payment quote unavailable. Check payment setup or try again shortly.'},503)}
});
app.post('/api/payments/quotes/:id/verify',async c=>{
 const user=await currentUser(c);if(!user)return c.json({error:'Unauthorized'},401);
 const {success}=await c.env.AUTH_LIMITER.limit({key:'verify:'+user.id});if(!success)return c.json({error:'Please wait before checking again'},429);
 const q=await c.env.DB.prepare('SELECT * FROM payment_quotes WHERE id=? AND user_id=?').bind(c.req.param('id'),user.id).first<any>();if(!q)return c.json({error:'Quote not found'},404);
 const body=await c.req.json().catch(()=>null);if(!/^0x[a-fA-F0-9]{64}$/.test(body?.txHash||''))return c.json({error:'Invalid transaction hash'},400);
 return c.json(await verifyQuote(c.env,q,body.txHash.toLowerCase()));
});
app.get('/api/payments/wallet',async c=>{
 const user=await currentUser(c);if(!user)return c.json({error:'Unauthorized'},401);
 const config=paymentConfig(c.env),allowed=pilotAllowed(c.env,user.email);
 return c.json({memberId:user.id,network:config.mode==='production'?'Celo mainnet':'Celo Sepolia',chainId:config.chainId,address:config.liveDepositsEnabled&&allowed?config.treasury:null,ready:config.liveDepositsEnabled&&allowed,minimumDeposit:100,manualVerification:'review_required',cardCheckoutEnabled:false,pilotOnly:true});
});
app.post('/api/payments/manual-claims',async c=>{
 const user=await currentUser(c);if(!user)return c.json({error:'Unauthorized'},401);
 const config=paymentConfig(c.env);
 if(config.pilotOnly)return c.json({error:'Manual transfer claims are disabled during the pilot; use verified MiniPay checkout only'},403);
 if(!config.liveDepositsEnabled)return c.json({error:'Production collection is not configured'},503);
 const {success}=await c.env.AUTH_LIMITER.limit({key:'claims:'+user.id});if(!success)return c.json({error:'Please wait before submitting another transfer'},429);
 const body=await c.req.json().catch(()=>null);if(!['USDC','USDT'].includes(body?.asset)||!/^0x[a-fA-F0-9]{64}$/.test(body?.txHash||''))return c.json({error:'Provide a Celo transaction hash and token'},400);
 await c.env.DB.prepare('INSERT OR IGNORE INTO manual_deposit_claims(id,user_id,chain_id,asset,tx_hash) VALUES(?,?,?,?,?)').bind(crypto.randomUUID(),user.id,42220,body.asset,body.txHash.toLowerCase()).run();
 return c.json({status:'pending_review',notice:'A transfer hash alone does not establish ownership. Reconciliation and proof of the funding source are required before credit.'},202);
});
app.get('/api/investor/preferences',async c=>{
 const user=await currentUser(c);if(!user)return c.json({error:'Unauthorized'},401);
 const selected=await c.env.DB.prepare('SELECT entry_tier_usd,payout_cycle,acknowledgement_at,updated_at FROM investor_preferences WHERE user_id=?').bind(user.id).first<any>();
 return c.json({preference:selected?{entryTierUsd:selected.entry_tier_usd,payoutCycle:selected.payout_cycle,acknowledgedAt:selected.acknowledgement_at,updatedAt:selected.updated_at}:null,availableTiersUsd:[100,200],fundingEnabled:false,weeklyPayoutsEnabled:false});
});
app.put('/api/investor/preferences',async c=>{
 const user=await currentUser(c);if(!user)return c.json({error:'Unauthorized'},401);
 let body:any;try{body=await c.req.json()}catch{return c.json({error:'Invalid JSON'},400)}
 const amount=body?.entryTierUsd;
 if(!Number.isInteger(amount)||![100,200].includes(amount)||body?.acknowledgeRisk!==true)return c.json({error:'Select $100 or $200 and acknowledge the risk notice'},400);
 const now=new Date().toISOString();
 await c.env.DB.prepare("INSERT INTO investor_preferences(user_id,entry_tier_usd,payout_cycle,acknowledgement_at,updated_at) VALUES(?,?,'weekly',?,?) ON CONFLICT(user_id) DO UPDATE SET entry_tier_usd=excluded.entry_tier_usd,acknowledgement_at=excluded.acknowledgement_at,updated_at=excluded.updated_at").bind(user.id,amount,now,now).run();
 await c.env.DB.prepare('INSERT INTO audit_events(id,user_id,event_type,detail) VALUES(?,?,?,?)').bind(crypto.randomUUID(),user.id,'tier_preference_saved',JSON.stringify({entryTierUsd:amount})).run();
 return c.json({ok:true,entryTierUsd:amount,payoutCycle:'weekly',fundingEnabled:false,weeklyPayoutsEnabled:false});
});
app.get('/api/investor/ledger',async c=>{
 const user=await currentUser(c);if(!user)return c.json({error:'Unauthorized'},401);
 return c.json({...await adaLedger(c.env.DB,user.id),depositsEnabled:paymentConfig(c.env).liveDepositsEnabled&&pilotAllowed(c.env,user.email)});
});
app.get('/api/investor/projection',async c=>{
 const user=await currentUser(c);if(!user)return c.json({error:'Unauthorized'},401);
 const principal=Number(c.req.query('principal')||100),rate=Number(c.req.query('dailyRate')||0),days=Number(c.req.query('days')||7);
 if(![100,200].includes(principal)||!Number.isFinite(rate)||rate< -100||rate>100||!Number.isInteger(days)||days<1||days>365)return c.json({error:'Invalid projection parameters'},400);
 const values=Array.from({length:days+1},(_,day)=>({day,valueUsd:Number((principal*Math.pow(1+rate/100,day)).toFixed(2))}));
 return c.json({kind:'hypothetical_projection',principalUsd:principal,dailyRatePct:rate,days,values,weeklyDistribution:'Not calculated: actual distributable profits and fees are unknown',notice:'Illustration only. No actual investment return, account credit, guaranteed growth or payout.'});
});
// MiniPay-compatible Celo Sepolia payment sandbox. Never credits the production ledger.
const celoChainId=11142220;
const addressPattern=/^0x[a-fA-F0-9]{40}$/;
const hashPattern=/^0x[a-fA-F0-9]{64}$/;
const transferTopic='0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const topicAddress=(a:string)=>'0x'+'0'.repeat(24)+a.slice(2).toLowerCase();
async function celoRpc(c:any,method:string,params:any[]){
 const url=c.env.CELO_SEPOLIA_RPC_URL;
 if(!url||!url.startsWith('https://'))throw Error('Celo Sepolia RPC is not configured');
 const r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),signal:AbortSignal.timeout(9000)});
 if(!r.ok)throw Error('Blockchain RPC unavailable');
 const d:any=await r.json();if(d.error||!d.result)throw Error('Blockchain RPC returned an error');return d.result;
}
app.get('/api/celo/config',c=>{
 const token=c.env.CELO_TEST_USDC_ADDRESS,treasury=c.env.CELO_TEST_TREASURY_ADDRESS;
 return c.json({mode:'testnet_only',network:'Celo Sepolia',chainId:celoChainId,tokenAddress:token&&addressPattern.test(token)?token:null,treasuryAddress:treasury&&addressPattern.test(treasury)?treasury:null,ready:Boolean(c.env.CELO_SEPOLIA_RPC_URL&&addressPattern.test(token||'')&&addressPattern.test(treasury||'')),liveDepositsEnabled:false,livePayoutsEnabled:false});
});
function transferData(id:string, treasury:string, minor:number) {
 // The ERC-20 transfer arguments are followed by the account-specific intent reference.
 return '0xa9059cbb' + treasury.slice(2).padStart(64,'0') +
   minor.toString(16).padStart(64,'0') + id.replaceAll('-','');
}

app.post('/api/celo/testnet/intents', async c => {
 const user = await currentUser(c);
 if (!user) return c.json({error:'Unauthorized'},401);
 const token = c.env.CELO_TEST_USDC_ADDRESS?.toLowerCase();
 const treasury = c.env.CELO_TEST_TREASURY_ADDRESS?.toLowerCase();
 if (!token || !treasury || !addressPattern.test(token) || !addressPattern.test(treasury) || /^0x0{40}$/.test(treasury))
   return c.json({error:'The test treasury is not configured.'},503);
 const body = await c.req.json().catch(()=>null);
 if (![100,200].includes(body?.amountUsd) || !addressPattern.test(body?.sender))
   return c.json({error:'Select a test amount and connect MiniPay.'},400);
 const id = crypto.randomUUID(), minor = body.amountUsd * 1000000;
 const rpc = {env:c.env};
 if (Number(await celoRpc(rpc,'eth_chainId',[])) !== celoChainId) return c.json({error:'Unexpected test network'},503);
 const block = Number(await celoRpc(rpc,'eth_blockNumber',[]));
 await c.env.DB.batch([
   c.env.DB.prepare('INSERT INTO celo_testnet_deposit_intents(id,user_id,amount_minor,sender,token,treasury) VALUES(?,?,?,?,?,?)')
     .bind(id,user.id,minor,body.sender.toLowerCase(),token,treasury),
   c.env.DB.prepare('INSERT OR IGNORE INTO celo_scan_cursor VALUES(?,?,?)').bind(token,treasury,block)
 ]);
 return c.json({id,chainId:celoChainId,to:token,data:transferData(id,treasury,minor)},201);
});

async function creditTransfer(env:Bindings, intent:any, txHash:string, finalized:number) {
 const rpc = {env};
 const tx = await celoRpc(rpc,'eth_getTransactionByHash',[txHash]);
 if (tx.from?.toLowerCase()!==intent.sender || tx.to?.toLowerCase()!==intent.token ||
     tx.input?.toLowerCase()!==transferData(intent.id,intent.treasury,intent.amount_minor)) return 'mismatch';
 const receipt = await celoRpc(rpc,'eth_getTransactionReceipt',[txHash]);
 if (receipt.status!=='0x1') return 'failed';
 if (Number(receipt.blockNumber)>finalized) return 'pending';
 const log = receipt.logs.find((item:any)=>!item.removed && item.address.toLowerCase()===intent.token &&
   item.topics[0]===transferTopic && item.topics[1]===topicAddress(intent.sender) &&
   item.topics[2]===topicAddress(intent.treasury) && BigInt(item.data)===BigInt(intent.amount_minor));
 if (!log) return 'mismatch';
 await env.DB.batch([
   env.DB.prepare('INSERT INTO celo_test_credits VALUES(?,?,?,?,?,?,?) ON CONFLICT(intent_id) DO NOTHING')
     .bind(intent.id,celoChainId,intent.token,txHash,Number(log.logIndex),intent.amount_minor,receipt.blockHash),
   env.DB.prepare("UPDATE celo_testnet_deposit_intents SET status='observed',tx_hash=?,verified_at=CURRENT_TIMESTAMP WHERE id=? AND status='awaiting_transfer'")
     .bind(txHash,intent.id)
 ]);
 return 'credited';
}

async function finalizedHeight(env:Bindings) {
 const rpc = {env};
 if (Number(await celoRpc(rpc,'eth_chainId',[]))!==celoChainId) throw Error('Unexpected chain');
 const block = await celoRpc(rpc,'eth_getBlockByNumber',['finalized',false]);
 if (!/^0x[0-9a-f]+$/i.test(block.number)) throw Error('Missing finality');
 return Number(block.number);
}

app.post('/api/celo/testnet/intents/:id/verify',async c=>{
 const user=await currentUser(c);
 if (!user) return c.json({error:'Unauthorized'},401);
 const intent=await c.env.DB.prepare('SELECT * FROM celo_testnet_deposit_intents WHERE id=? AND user_id=?')
   .bind(c.req.param('id'),user.id).first<any>();
 if (!intent?.sender) return c.json({error:'Wallet-bound intent required'},404);
 if (intent.status==='observed') return c.json({status:'credited'});
 const body=await c.req.json().catch(()=>null);
 if (!hashPattern.test(body?.txHash)) return c.json({error:'Invalid transaction'},400);
 const status=await creditTransfer(c.env,intent,body.txHash.toLowerCase(),await finalizedHeight(c.env));
 return c.json({status});
});

async function reconcile(env:Bindings) {
 const rows=await env.DB.prepare('SELECT * FROM celo_scan_cursor').all<{token:string,treasury:string,next_block:number}>();
 if (!rows.results.length) return;
 const finalized=await finalizedHeight(env);
 for (const row of rows.results) {
   const end=Math.min(row.next_block+999,finalized);
   if (end<row.next_block) continue;
   const hex=(n:number)=>'0x'+n.toString(16);
   const logs=await celoRpc({env},'eth_getLogs',[{address:row.token,fromBlock:hex(row.next_block),toBlock:hex(end),
     topics:[transferTopic,null,topicAddress(row.treasury)]}]);
   for (const event of logs) {
     const tx=await celoRpc({env},'eth_getTransactionByHash',[event.transactionHash]);
     const match=/^0xa9059cbb[0-9a-f]{128}([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})$/i.exec(tx.input);
     if (!match) continue;
     const intent=await env.DB.prepare("SELECT * FROM celo_testnet_deposit_intents WHERE id=? AND status='awaiting_transfer'").bind(match.slice(1).join('-').toLowerCase()).first();
     if (intent) await creditTransfer(env,intent,event.transactionHash.toLowerCase(),finalized);
   }
   await env.DB.prepare('UPDATE celo_scan_cursor SET next_block=? WHERE token=? AND treasury=? AND next_block=?')
     .bind(end+1,row.token,row.treasury,row.next_block).run();
 }
}
app.get('/api/celo/testnet/intents',async c=>{
 const user=await currentUser(c);if(!user)return c.json({error:'Unauthorized'},401);
 const rows=await c.env.DB.prepare('SELECT id,amount_minor,status,tx_hash,created_at,verified_at FROM celo_testnet_deposit_intents WHERE user_id=? ORDER BY created_at DESC LIMIT 30').bind(user.id).all();
 const balance=await c.env.DB.prepare('SELECT COALESCE(SUM(c.amount_minor),0) AS total FROM celo_test_credits c JOIN celo_testnet_deposit_intents i ON i.id=c.intent_id WHERE i.user_id=?').bind(user.id).first<{total:number}>();
 return c.json({testUsdcMinor:balance?.total??0,mode:'testnet_only',intents:(rows.results||[]).map((x:any)=>({id:x.id,amountTestUsdc:x.amount_minor/1000000,status:x.status,txHash:x.tx_hash,createdAt:x.created_at,verifiedAt:x.verified_at})),liveBalanceCredits:false});
});
app.get('/api/celo/payout-signer/status',c=>c.json({mode:'disabled',mainnetSigningEnabled:false,testnetSigningEnabled:false,reason:'Signer must be isolated in a separate, authenticated treasury service with dual approval and hardware-backed keys. No signing key is stored in the public web worker.'}));
// Market-reference APIs never read or write the financial ledger.
app.get('/api/market-pulse',c=>marketPulse(c.env,c.req.raw,c.executionCtx));
app.get('/api/headlines',c=>cryptoHeadlines(c.env,c.req.raw,c.executionCtx));
app.get('/api/markets',c=>marketPrices(c.env));
app.get('/api/markets/:symbol/ytd',c=>marketYtd(c.env,c.req.param('symbol')));
const disclosureCategories=['performance','custody','legal','fees','risk','team','withdrawals'] as const;
app.get('/api/transparency',async c=>{
  const disclosures=await c.env.DB.prepare("SELECT category,title,summary,status,evidence_url,verified_by,verified_at,published_at,updated_at FROM disclosures WHERE status IN ('published','verified') ORDER BY category,updated_at DESC").all();
  const latest=await c.env.DB.prepare("SELECT period_start,period_end,net_return_pct,max_drawdown_pct,fees_pct,verification_url,verified_by,published_at FROM strategy_performance WHERE verification_url IS NOT NULL AND verified_by IS NOT NULL ORDER BY period_end DESC LIMIT 12").all();
  const announcements=await c.env.DB.prepare("SELECT title,body,published_at FROM platform_announcements ORDER BY published_at DESC LIMIT 5").all();
  const categories=disclosureCategories.map(category=>({category,items:(disclosures.results||[]).filter((d:any)=>d.category===category),status:(disclosures.results||[]).some((d:any)=>d.category===category)?'published':'not_published'}));
  return c.json({asOf:new Date().toISOString(),fundingEnabled:false,liveTradingEnabled:false,categories,verifiedPerformance:latest.results||[],announcements:announcements.results||[],notice:'No publication is proof of independent verification unless the source and verifier are provided. Historical performance does not guarantee future returns.'});
});
app.all('/api/funding/*',c=>c.json({error:'Funding and withdrawals are not enabled'},403));
app.get('/api/status',c=>c.json({platform:'Crypto Investment Vault',product:'The Big 7',release:'stablecoin-funding-v4',membershipDepositsEnabled:false,pilotOnly:true,fundingEnabled:false,liveTradingEnabled:false}));
app.get('/api/ready',async c=>{
 // Preparing these queries validates required columns as well as table presence.
 await c.env.DB.batch([
  c.env.DB.prepare('SELECT id,email,password_hash,salt,access_state,password_reset_version FROM users LIMIT 0'),
  c.env.DB.prepare('SELECT email,attempts,window_start,locked_until FROM auth_attempts LIMIT 0'),
  c.env.DB.prepare('SELECT token_hash,user_id,requested_at,expires_at FROM password_resets LIMIT 0'),
  c.env.DB.prepare('SELECT user_id,display_name,terms_version FROM account_profiles LIMIT 0'),
  c.env.DB.prepare('SELECT user_id,code FROM referral_attributions LIMIT 0'),
  c.env.DB.prepare('SELECT status,available_at,lease_until FROM email_outbox LIMIT 0'),
  c.env.DB.prepare('SELECT sender,token,treasury FROM celo_testnet_deposit_intents LIMIT 0'),
  c.env.DB.prepare('SELECT event_key,amount_minor FROM ledger_entries LIMIT 0'),
  c.env.DB.prepare('SELECT intent_id,amount_minor FROM celo_test_credits LIMIT 0'),
  c.env.DB.prepare('SELECT required_minor,settled_minor,active FROM member_activation LIMIT 0'),
  c.env.DB.prepare('SELECT payment_ref,refunded_minor,environment FROM signup_deposits LIMIT 0'),
  c.env.DB.prepare('SELECT metric,threshold,status FROM member_perks LIMIT 0'),
  c.env.DB.prepare('SELECT token_minor,funding_minor,purpose,expires_at FROM payment_quotes LIMIT 0'),
  c.env.DB.prepare('SELECT user_id,asset,amount_minor,refunded_minor FROM funding_receipts LIMIT 0'),
  c.env.DB.prepare('SELECT user_id,status FROM deposit_promotions LIMIT 0'),
  c.env.DB.prepare('SELECT code,user_id FROM referral_aliases LIMIT 0'),
  c.env.DB.prepare('SELECT user_id,status FROM referral_wallet LIMIT 0'),
  c.env.DB.prepare('SELECT user_id,status FROM manual_deposit_claims LIMIT 0'),
  c.env.DB.prepare('SELECT cache_key,response_json,updated_at_ms FROM market_data_cache LIMIT 0'),
  c.env.DB.prepare('SELECT version,tier,amount_minor,status FROM circle_wallet LIMIT 0'),
  c.env.DB.prepare('SELECT public_alias,publication_policy FROM affiliate_profiles LIMIT 0'),
  c.env.DB.prepare('SELECT status,evidence_ref FROM ada_transactions LIMIT 0'),
  c.env.DB.prepare('SELECT user_id,asset,bucket,amount_minor FROM ada_balances LIMIT 0'),
  c.env.DB.prepare('SELECT user_id,status,revision FROM kyc_submissions LIMIT 0'),
  c.env.DB.prepare('SELECT document_id,part,body FROM kyc_document_chunks LIMIT 0'),
  c.env.DB.prepare('SELECT user_id,enabled FROM kyc_reviewers LIMIT 0'),
  c.env.DB.prepare('SELECT user_id,idempotency_key FROM withdrawal_requests LIMIT 0')
,
  c.env.DB.prepare('SELECT user_id,starts_on FROM shaka_sim_members LIMIT 0'),
  c.env.DB.prepare('SELECT id,starts_on,rates_json FROM shaka_sim_schedules LIMIT 0'),
  c.env.DB.prepare('SELECT trading_day,schedule_id,rate_bps FROM shaka_sim_closes LIMIT 0'),
  c.env.DB.prepare('SELECT user_id,receipt_id,starts_on FROM shaka_sim_activations LIMIT 0'),
  c.env.DB.prepare('SELECT user_id,terms_version,accepted_at FROM affiliate_consents LIMIT 0'),
  c.env.DB.prepare('SELECT security_version,authenticated_at,last_seen_at FROM sessions LIMIT 0')
 ]);
 return c.json({ready:true,schema:24,passwordResetEnabled:emailProviderReady(c.env),membershipDepositsEnabled:false,pilotOnly:true,registrationEnabled:true,emailDelivery:envEmailStatus(c.env),liveDepositsEnabled:false});
});
app.all('/api/*',c=>c.json({error:'Not found'},404));
// Return the complete signup page to social crawlers without needing client JavaScript.
async function entryPage(c:import('hono').Context<{Bindings:Bindings}>) {
 const response=await c.env.ASSETS.fetch(new Request(new URL('/',c.req.url)));
 let html=await response.text();
 const canonical=new URL(c.req.path==='/dashboard'?'/dashboard':'/',c.env.APP_ORIGIN).href;
 const socialUrl=new URL(c.req.path,c.env.APP_ORIGIN).href;
 html=html.replace('<link rel="canonical" href="https://cryptoinvestmentvault.com/">',`<link rel="canonical" href="${canonical}">`).replace('<meta property="og:url" content="https://cryptoinvestmentvault.com/">',`<meta property="og:url" content="${socialUrl}">`);
 html=html.replace('index,follow,max-image-preview:large','noindex,follow');
 if(c.req.path==='/dashboard')html=html.replace('noindex,follow','noindex,nofollow');
 if(c.req.path==='/join')html=html.replace('<title>Crypto Investment Vault (CIV) | Crypto Market Research</title>','<title>Create your CIV account | Crypto Investment Vault</title>').replace('Explore cryptoasset markets, Shaka methodology and risk information from CIV in South Africa. Public funding, live trading and payouts are not enabled.','Create your CIV account and explore market research. No wallet or deposit is required to register.').replace('Seven assets.<br><span style="color:#b5f269">One strategy.</span>','Your account.<br><span style="color:#b5f269">Your next move.</span>');
 c.header('X-Robots-Tag',c.req.path==='/dashboard'?'noindex, nofollow':'noindex, follow');
 c.header('Cache-Control','no-store');
 c.header('X-Content-Type-Options','nosniff');
 return c.html(html);
}
app.get('/join',entryPage);
app.get('/dashboard',entryPage);
app.get('/reset-password',async c=>{
 c.header('X-Robots-Tag','noindex, nofollow, noarchive');
 const page=await c.env.ASSETS.fetch(new Request(new URL('/reset-password',c.req.url)));
 if(!page.ok)return c.text('Password reset is temporarily unavailable.',503);
 return c.html(await page.text());
});
app.on('GET',['/admin','/admin/'],async c=>{
 const user=await currentUser(c);if(!user)return c.redirect('/join?returnTo=%2Fadmin',303);
 const reviewer=isVaultOwner(c.env,user) && !!await c.env.DB.prepare('SELECT user_id FROM kyc_reviewers WHERE user_id=? AND enabled=1').bind(user.id).first();
 const operator=isVaultOwner(c.env,user);
 c.header('Content-Security-Policy',"default-src 'none'; script-src 'self'; connect-src 'self'; img-src 'self'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
 c.header('Cache-Control','private, no-store');
 const page=Number(c.req.query('page') || 1);
 if(!Number.isSafeInteger(page)||page<1||page>Math.floor(Number.MAX_SAFE_INTEGER/25))return c.text('Invalid page',400);
 const report=operator?await platformReport(c.env.DB,c.req.query('view') || 'accounts',page):'';
 return c.html(adminPage(reviewer,operator,report),reviewer||operator?200:403);
});

app.on('GET',['/dashboard/mirror','/dashboard/mirror/'],async c=>{
 c.header('Cache-Control','private, no-store');
 c.header('X-Robots-Tag','noindex, nofollow');
 c.header('Content-Security-Policy',"default-src 'none'; img-src 'self'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
 const user=await currentUser(c);
 if(!user||!isVaultOwner(c.env,user))return c.notFound();
 return c.html(dashboardMirror);
});
app.get('/r/:code',async c=>{
 const code=c.req.param('code').toLowerCase();
 if(!referralPattern.test(code))return c.text('Invitation not found',404);
 const found=await c.env.DB.prepare('SELECT r.user_id,a.code FROM referral_codes r JOIN referral_aliases a ON a.user_id=r.user_id WHERE (r.code=? OR r.user_id=? OR a.code=?) AND r.user_id IS NOT NULL').bind(code,code,code).first<{user_id:string,code:string}>();
 if(!found)return c.text('Invitation not found',404);
 if(c.req.param('code')!==found.code)return c.redirect('/r/'+found.code,301);
 if(!await referralClaim(c)){
  const token=rand();await c.env.DB.prepare('INSERT INTO referral_click_claims(token_hash,code,expires_at) SELECT ?,code,? FROM referral_codes WHERE user_id=?').bind(await digest(token),Date.now()+30*86400000,found.user_id).run();
  setCookie(c,'civ_invite',token,{httpOnly:true,secure:true,sameSite:'Lax',path:'/',maxAge:30*86400});
 }
 return entryPage(c);
});
// Reviewer HTML and its script are private resources, including extensionless aliases.
app.get('/review-identity*',async c=>{
 const path=c.req.path;
 if(!['/review-identity','/review-identity/','/review-identity.html','/review-identity.js'].includes(path))return c.text('Not found',404);
 const user=await currentUser(c);if(!user)return path.endsWith('.js')?c.text('Unauthorized',401):c.redirect('/join',303);
 if(!isVaultOwner(c.env,user) || !await c.env.DB.prepare('SELECT user_id FROM kyc_reviewers WHERE user_id=? AND enabled=1').bind(user.id).first())return c.text('Access denied',403);
 const target=path.endsWith('.js')?'/review-identity.js':'/review-identity';
 return c.env.ASSETS.fetch(new Request(new URL(target,c.req.url)));
});
// Normalize only known public documents; referral and account routes are untouched.
app.on(['GET','HEAD'],publicDocumentPaths.filter(p=>p!=='/').map(p=>p+'.html'),c=>{const u=new URL(c.req.url);return c.redirect(u.pathname.slice(0,-5)+u.search,308)});
app.get('*',async c=>{
 const headers=new Headers(c.req.raw.headers);
 if(!/\.(?:js|css|svg|png|ico|xml|txt)$/.test(c.req.path)){headers.delete('If-None-Match');headers.delete('If-Modified-Since')}
 return c.env.ASSETS.fetch(new Request(c.req.raw,{headers}));
});
export default {fetch:(request:Request,env:SimulationBindings,ctx:ExecutionContext)=>secureFetch(request,env,ctx,(r,e,x)=>publicMarkdown(r) ?? app.fetch(r,e,x)), scheduled(event:ScheduledController,env:SimulationBindings,ctx:ExecutionContext){
 ctx.waitUntil(closeShakaSimulation(env.DB,new Date(event.scheduledTime)));
 ctx.waitUntil(reconcile(env).catch(()=>console.error('Testnet reconciliation unavailable')));
 ctx.waitUntil(deliverEmails(env));
 ctx.waitUntil(reconcilePayments(env));
 ctx.waitUntil(env.DB.batch([
  env.DB.prepare('DELETE FROM sessions WHERE expires_at<?').bind(Date.now()),
  env.DB.prepare('DELETE FROM password_resets WHERE expires_at<=?').bind(Date.now()),
  env.DB.prepare('DELETE FROM referral_click_claims WHERE expires_at<?').bind(Date.now()),
  env.DB.prepare('DELETE FROM auth_attempts WHERE window_start<? AND locked_until<?').bind(Date.now()-86400000,Date.now())
 ]));
}};
