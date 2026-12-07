import { chromium } from 'playwright-core';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
const app = `file://${resolve(process.cwd(), 'kiroshi_minimalist_web_dashboard.html')}`;
const url = 'https://pwezmenywetxfxzwhase.supabase.co';
const key = 'sb_publishable_NZV-Coy9AJEr6xBltqTdwg_zHg_n9Zd';
const browser = await chromium.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
const page = await browser.newPage();
const errors=[];page.on('pageerror',e=>errors.push(e.message));
const results=[];const check=(n,v,d='')=>{results.push(v);console.log(`${v?'PASS':'FAIL'} ${n}${d?' '+d:''}`)};
async function wait(fn,ms=20000,arg){try{await page.waitForFunction(fn,arg,{timeout:ms})}catch(e){const state=await page.evaluate(()=>({url:location.href,supa:!!window.__kiroshiSupabase,sync:!!window.__kiroshiSync,ready:window.__kiroshiSync?.whenReady?true:false})).catch(()=>({}));throw Error('wait failed '+JSON.stringify(state)+': '+e.message)}}
async function ready(){await page.goto(app);await wait(()=>!!window.__kiroshiSupabase&&!!window.__kiroshiSync);await page.evaluate(()=>window.__kiroshiSync.whenReady)}
async function createAccount(){const email=`kiroshi-${Date.now()}-${randomBytes(3).toString('hex')}@example.com`,password=`K!${randomBytes(18).toString('base64url')}a9`;await page.locator('[data-auth-open]:visible').first().click();await page.locator('#auth-switch').click();await page.locator('#auth-email').fill(email);await page.locator('#auth-password').fill(password);await page.locator('#auth-form').evaluate(f=>f.requestSubmit());await wait(()=>!!window.__kiroshiSync.getUser());return {email,password,id:await page.evaluate(()=>window.__kiroshiSync.getUser().id)}}
async function signOut(){const btn=page.locator('[data-auth-signout]:visible').first();if(await btn.count())await btn.click();await wait(()=>!!window.__kiroshiSync&&!window.__kiroshiSync.getUser())}
async function signIn(a){await page.locator('[data-auth-open]:visible').first().click();await page.locator('#auth-email').fill(a.email);await page.locator('#auth-password').fill(a.password);await page.locator('#auth-form').evaluate(f=>f.requestSubmit());await wait(id=>!!window.__kiroshiSync&&window.__kiroshiSync.getUser()?.id===id,20000,a.id);await page.evaluate(()=>window.__kiroshiSync.flushThenPull());}
async function rest(path,token){const r=await fetch(`${url}/rest/v1/${path}`,{headers:{apikey:key,authorization:`Bearer ${token}`}});return {status:r.status,body:await r.json()}}
try{
 await ready();check('Live app and Supabase initialize',true);
 const base=await page.evaluate(()=>window.__kiroshiSync.getState().savedIds.slice());check('Anonymous deck available',base.length===6);
 const a=await createAccount();check('Real sign-up through UI',!!a.id);
 await page.locator('nav [data-nav-target="dictionary"]').click();
 const save=page.locator('[data-save="w3"]');await save.click();await page.evaluate(()=>window.__kiroshiSync.flushThenPull());
 const aState=await page.evaluate(()=>window.__kiroshiSync.getState());check('Save word while authenticated',aState.savedIds.includes('w3'));
 const session=await page.evaluate(()=>window.__kiroshiSupabase.auth.getSession().then(r=>r.data.session.access_token));
 const ar=await rest('saved_words?select=word_id,status,deleted_at',session);check('Cloud row persisted',ar.status===200&&ar.body.some(r=>r.word_id==='w3'&&!r.deleted_at),`rows=${ar.body.length}`);
 await page.reload();await wait(id=>!!window.__kiroshiSync&&window.__kiroshiSync.getUser()?.id===id,20000,a.id).catch(async e=>{const d=await page.evaluate(async()=>({ready:!!window.__kiroshiSupabase,storage:Object.keys(localStorage),session:await window.__kiroshiSupabase?.auth.getSession().then(r=>({has:!!r.data.session,error:r.error?.message})),diag:window.__kiroshiIsolation?{active:window.__kiroshiIsolation.activeKey()}:null}));throw Error('reload restore: '+JSON.stringify(d))});check('Session and deck survive reload',await page.evaluate(()=>window.__kiroshiSync.getState().savedIds.includes('w3')));
 await signOut();check('Sign-out hides prior account deck',await page.evaluate(()=>!window.__kiroshiSync.getState().savedIds.includes('w3')));
 const b=await createAccount();check('Second account isolated',await page.evaluate(()=>!window.__kiroshiSync.getState().savedIds.includes('w3')));await page.waitForTimeout(2500);
 const btoken=await page.evaluate(()=>window.__kiroshiSupabase.auth.getSession().then(r=>r.data.session.access_token));const br=await rest('saved_words?select=word_id',btoken);check('Second account cloud has no A words',br.status===200&&!br.body.some(r=>r.word_id==='w3'));
 await signOut();await signIn(a);check('Returning A restores saved word',await page.evaluate(()=>window.__kiroshiSync.getState().savedIds.includes('w3')));
 const fresh=await browser.newPage();await fresh.goto(app);await fresh.waitForFunction(()=>!!window.__kiroshiSupabase&&!!window.__kiroshiSync);await fresh.evaluate(()=>window.__kiroshiSync.whenReady);await fresh.locator('[data-auth-open]:visible').first().click();await fresh.locator('#auth-email').fill(a.email);await fresh.locator('#auth-password').fill(a.password);await fresh.locator('#auth-form').evaluate(f=>f.requestSubmit());await fresh.waitForFunction(id=>window.__kiroshiSync.getUser()?.id===id,a.id);await fresh.evaluate(()=>window.__kiroshiSync.flushThenPull());await fresh.waitForFunction(id=>!!localStorage.getItem('kiroshi_last_sync_'+id),a.id);check('Fresh browser restores cloud deck',await fresh.evaluate(()=>window.__kiroshiSync.getState().savedIds.includes('w3')));await fresh.close();
 // Use the current session token for the real RPC POST.
 const rpc=await fetch(`${url}/rest/v1/rpc/get_user_state`,{method:'POST',headers:{apikey:key,authorization:`Bearer ${await page.evaluate(()=>window.__kiroshiSupabase.auth.getSession().then(r=>r.data.session.access_token))}`,'content-type':'application/json'},body:'{}'});const doc=await rpc.json();check('Delta RPC works',rpc.status===200&&Array.isArray(doc.saved_words)&&doc.saved_words.some(r=>r.word_id==='w3'));
 const bad=await fetch(`${url}/rest/v1/streaks`,{method:'POST',headers:{apikey:key,authorization:`Bearer ${await page.evaluate(()=>window.__kiroshiSupabase.auth.getSession().then(r=>r.data.session.access_token))}`,'content-type':'application/json'},body:JSON.stringify({current:9999,longest:9999})});check('Direct streak write denied',[401,403].includes(bad.status),`HTTP ${bad.status}`);
 check('No runtime errors',errors.length===0,errors.join(';'));
}catch(e){check('Harness execution',false,e.message)}finally{await browser.close()}
console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);process.exit(results.every(Boolean)?0:1);
