const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root = path.join(__dirname, '..');
const mock = `window.supabase={createClient:(url,key,options)=>{window.options=options;window.calls=[];let cb;return {
auth:{getSession:async()=>{if(window.holdSession)await new Promise(resolve=>window.releaseSession=resolve);return window.sessionError?{error:{}}:{data:{session:window.session?{user:{id:'u'}}:null}}},getUser:async()=>window.userError?{error:{}}:({data:{user:{id:'u',email_confirmed_at:window.unverified?null:'2026-09-09'}}}),
signInWithPassword:async x=>{window.calls.push(['login',x]);if(window.loginError)return {error:window.loginError};window.session=true;return {error:null}},
signOut:async x=>{window.calls.push(['logout',x]);if(window.logoutError)return {error:{}};window.session=false;cb('SIGNED_OUT');return {error:null}},onAuthStateChange:f=>{cb=f;window.emit=f}},
from:t=>t==='rewards'?{select:()=>{const q={eq:()=>q,order:()=>q,range:async()=>({data:[],count:0,error:null})};return q;}}:({select:cols=>({eq:(key,id)=>({maybeSingle:async()=>{window.calls.push(['profile',t,cols,key,id]);return window.profileError?{error:{}}:{data:window.member===null?null:{member_status:window.member}}}})})})}}};`;
(async()=>{
 const b=await chromium.launch({executablePath:process.env.CHROME_PATH,headless:true});
 try {
  const p=await b.newPage();let initialSession=false,member='PENDING',cdnFails=false;
  await p.addInitScript(()=>{window.session=false;});
  await p.route('https://btcback.test/**',r=>{const f=new URL(r.request().url()).pathname.slice(1);if(f==='admin-config.js')return r.fulfill({contentType:'application/javascript',body:'const ADMIN_SUPABASE_URL="https://pqlombgqscbacjkudirl.supabase.co";const ADMIN_SUPABASE_KEY="sb_publishable_test";'});if(f==='shopping.html')return r.fulfill({contentType:'text/html',body:'<h1>Shopping destination</h1>'});return r.fulfill({contentType:f.endsWith('.js')?'application/javascript':f.endsWith('.css')?'text/css':'text/html',body:fs.readFileSync(path.join(root,f),'utf8')});});
  await p.route('https://cdn.jsdelivr.net/**',r=>cdnFails?r.abort():r.fulfill({contentType:'application/javascript',body:`window.session=${initialSession};window.member=${JSON.stringify(member)};`+mock}));
  const open=async f=>{await p.goto('about:blank');await p.goto('https://btcback.test/'+f+'.html');};
  const ready=()=>p.waitForFunction(()=>!document.querySelector('#member-status').textContent.includes('확인하고 있습니다.'));
  const login=async()=>{await p.fill('#email','test@example.com');await p.fill('#password','test-password');await p.click('#login-submit');};
  await open('login');await p.waitForSelector('#login-form');await login();await p.waitForFunction(()=>document.querySelector('#member-status').textContent.includes('승인 대기'));
  assert.deepEqual((await p.evaluate(()=>calls)).find(x=>x[0]==='profile'),['profile','profiles','member_status','id','u']);
  assert.equal(await p.inputValue('#password'),'');assert.equal(await p.evaluate(()=>options.auth.storageKey),'btcback-member-auth');assert(await p.evaluate(()=>options.auth.persistSession&&options.auth.autoRefreshToken&&!options.auth.detectSessionInUrl));
  await p.evaluate(()=>window.member='APPROVED');await p.click('#member-retry');await p.waitForURL('**/shopping.html');
  for(const state of ['PENDING','BLOCKED',null]){initialSession=true;member=state;await open('login');await ready();assert(await p.isHidden('#login-form'));assert((await p.innerText('#member-status')).includes(state==='PENDING'?'승인 대기':state==='BLOCKED'?'이용이 제한':'회원 정보를 확인할 수 없습니다'));}
  member='APPROVED';await open('login');await p.waitForURL('**/shopping.html');
  initialSession=false;await open('dashboard');await p.waitForURL('**/login.html');
  for(const state of ['PENDING','BLOCKED',null,'APPROVED']){initialSession=true;member=state;await open('dashboard');await ready();assert.equal(await p.isVisible('#member-dashboard'),state==='APPROVED');}
  assert.equal(await p.locator('.demo-badge,.demo-notice').count(),0);
  await p.evaluate(()=>{window.member='BLOCKED';document.dispatchEvent(new Event('visibilitychange'));});await ready();assert(await p.isHidden('#member-dashboard'));
  await p.evaluate(()=>window.logoutError=true);await p.click('#member-logout');await p.waitForFunction(()=>document.querySelector('#member-status').textContent.includes('로그아웃하지 못했습니다'));assert(await p.isHidden('#member-dashboard'));
  initialSession=false;await p.evaluate(()=>window.logoutError=false);await p.click('#member-logout');await p.waitForURL('**/login.html');await p.waitForSelector('#login-form');
  for(const error of [{code:'invalid_credentials'},{code:'email_not_confirmed'},{status:429}]){await open('login');await p.waitForSelector('#login-form');await p.evaluate(e=>window.loginError=e,error);await login();await p.waitForSelector('#member-status.error');assert(await p.isVisible('#login-form'));assert.equal(await p.inputValue('#password'),'');}
  for(const width of [320,390,768,1440]){await p.setViewportSize({width,height:900});await open('login');await p.waitForSelector('#login-form');assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));}
  initialSession=true;member='APPROVED';await open('dashboard');await ready();await p.evaluate(()=>{window.session=false;window.emit('SIGNED_OUT');});initialSession=false;await p.waitForURL('**/login.html');
  // About page uses the same shopping gate and native keyboard-accessible FAQ.
  initialSession=false;await open('about');
  assert.equal(await p.locator('h1').innerText(),'평소의 쇼핑이\nBitcoin이 되는 곳.');
  const questions=p.locator('#faq summary');
  assert.equal(await questions.count(),10);
  assert.deepEqual(await p.locator('details[open] summary').allInnerTexts(),['BTCBack은 어떻게 운영되나요?']);
  assert.deepEqual(await p.locator('footer a').evaluateAll(as=>as.map(a=>a.getAttribute('href'))),
    ['terms.html','privacy.html','reward-policy.html','affiliate-disclosure.html','mailto:support@btcback.kr']);
  for(const width of [320,390,768,1440]){
    await p.setViewportSize({width,height:900});
    assert(await p.evaluate(()=>{
      const cols=s=>new Set([...document.querySelectorAll(s)].map(e=>e.getBoundingClientRect().left)).size;
      const mobile=innerWidth<=700;
      return document.documentElement.scrollWidth<=innerWidth && cols('.steps li')===(mobile?1:3)
        && (mobile?!document.querySelector('.features').offsetHeight:cols('.features article')===3)
        && (!mobile||cols('.policy-links a')===2)
        && [...document.querySelectorAll('summary,#shopping-start')].every(e=>e.offsetHeight>=44);
    }), 'About layout '+width);
    await p.screenshot({fullPage:true,path:path.join(require('node:os').tmpdir(),'btcback-about-'+width+'.png')});
    await questions.first().press('Enter');
    assert.equal(await p.locator('details[open]').count(),0);
    for(const question of await questions.all()) await question.click();
    assert.equal(await p.locator('details[open]').count(),10);
    assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    for(const question of (await questions.all()).slice(1)) await question.press('Space');
    await p.evaluate(()=>scrollTo({top:0,behavior:'instant'}));
  }
  await p.click('#shopping-start');await p.waitForURL('**/login.html');
  initialSession=true;member='PENDING';await open('about');await p.click('#shopping-start');
  await p.waitForFunction(()=>document.querySelector('#shopping-start-status').textContent.includes('승인 대기'));
  member='APPROVED';await open('about');await p.click('#shopping-start');await p.waitForURL('**/shopping.html');
  initialSession=false;member='APPROVED';await open('index');await p.click('#shopping-start');await p.waitForURL('**/login.html');
  assert.equal(await p.locator('main a[href="signup.html"]').count(),1);
  await login();await p.waitForURL('**/shopping.html');
  for(const state of ['PENDING','BLOCKED',null,'UNKNOWN']){
    initialSession=true;member=state;await open('index');await p.click('#shopping-start');
    await p.waitForFunction(()=>!document.querySelector('#shopping-start').disabled);
    assert(p.url().endsWith('/index.html'));
    assert.match(await p.locator('#shopping-start-status').innerText(),state==='PENDING'?/승인 대기/:state==='BLOCKED'?/이용이 제한/:/회원 정보를 확인할 수 없습니다/);
  }
  for(const flag of ['profileError','sessionError','userError','unverified']){
    initialSession=true;member='APPROVED';await open('index');await p.evaluate(flag=>window[flag]=true,flag);
    await p.click('#shopping-start');await p.waitForFunction(()=>!document.querySelector('#shopping-start').disabled);
    assert(p.url().endsWith('/index.html'));assert.match(await p.locator('#shopping-start-status').innerText(),flag==='unverified'?/이메일 인증/:/회원 정보를 확인할 수 없습니다/);
  }
  member='PENDING';await open('index');await p.waitForFunction(()=>calls.some(c=>c[0]==='profile'));
  await p.evaluate(()=>{window.holdSession=true;document.querySelector('#shopping-start').click();document.querySelector('#shopping-start').click();});
  await p.waitForFunction(()=>typeof releaseSession==='function');assert(await p.locator('#shopping-start').isDisabled());
  const profileCount=await p.evaluate(()=>calls.filter(c=>c[0]==='profile').length);
  await p.evaluate(()=>{window.holdSession=false;releaseSession();});await p.waitForFunction(()=>!document.querySelector('#shopping-start').disabled);
  assert.equal(await p.evaluate(()=>calls.filter(c=>c[0]==='profile').length),profileCount+1);
  member='APPROVED';await open('index');await p.locator('#shopping-start').focus();await p.keyboard.press('Enter');await p.waitForURL('**/shopping.html');
  initialSession=false;await open('index');await p.evaluate(()=>window.session=false);await p.click('#shopping-start');await p.waitForURL('**/login.html');
  initialSession=true;await p.goto('https://btcback.test/login.html?next=https://evil.example');await p.waitForURL('**/shopping.html');
  cdnFails=true;await open('index');await p.click('#shopping-start');await p.waitForSelector('#shopping-start-status.error');assert(p.url().endsWith('/index.html'));
  await open('dashboard');await p.waitForSelector('#member-status.error');assert(await p.isHidden('#member-dashboard'));
  const js=fs.readFileSync(path.join(root,'member-auth.js'),'utf8');assert(!/console\.|\.insert\(|\.update\(|localStorage\.setItem|sessionStorage\.setItem/.test(js));
  console.log('PASS login, UUID profile lookup, all statuses, existing sessions, logout/failure, status refresh, dashboard fail closed, responsive and signup-independent storage');
 }finally{await b.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
