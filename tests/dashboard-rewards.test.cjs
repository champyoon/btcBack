const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root = path.join(__dirname,'..');
const mock = `
window.payoutRows=[];window.payoutQueries=[];
window.balance={paid_sats:'0',available_sats:'0'};window.userId='member-a';window.rows=[];window.queries=[];window.fail=false;window.hold=false;window.foreign=false;
let callback=()=>{};
window.emit=()=>callback('TOKEN_REFRESHED');
window.supabase={createClient:()=>({auth:{
 getSession:async()=>({data:{session:userId?{access_token:'test-member',user:{id:userId,email:'member@example.com'}}:null}}),
 getUser:async()=>({data:{user:{id:userId,email_confirmed_at:'2026-09-09'}}}),
 onAuthStateChange:cb=>callback=cb,
 signOut:async()=>{userId=null;callback('SIGNED_OUT');return {};}
},rpc:name=>({abortSignal:async signal=>{
 if(name!=='get_payout_balance'||!signal||!userId)throw Error('Unexpected RPC');
 const data=window.balance;
 if(window.holdBalance){window.holdBalance=false;await new Promise(resolve=>window.releaseBalance=resolve);}
 return data?{data}:{error:{message:'sensitive raw balance'}};
}}),from:table=>{
 if(table==='profiles')return {select:()=>({eq:()=>({maybeSingle:async()=>({data:{member_status:window.memberStatus||'APPROVED'}})})})};
 if(table==='payouts'){
   let owner,columns,options,sort=[];
   const query={
     select(c,o){columns=c;options=o;return query;},
     eq(key,id){if(key!=='user_id')throw Error('Missing member filter');owner=id;return query;},
     order(key,o){sort.push([key,o.ascending]);return query;},
     range(start,end){return {abortSignal:async()=>{
       payoutQueries.push({owner,columns,options,sort,start,end});
       const data=payoutRows.filter(p=>window.foreignPayout||p.user_id===owner)
         .sort((a,b)=>b.created_at.localeCompare(a.created_at)||b.id.localeCompare(a.id));
       if(window.holdPayout){window.holdPayout=false;await new Promise(resolve=>window.releasePayout=resolve);}
       if(window.failPayout)return {error:{message:'sensitive raw payout error'}};
       return {data:data.slice(start,end+1),count:data.length};
     }};}
   };return query;
 }
 if(table!=='rewards')throw Error('Unexpected table');
 let owner,columns,options,sort=[];
 const q={select:(c,o)=>{columns=c;options=o;return q;},eq:(key,id)=>{if(key!=='user_id')throw Error('Missing user filter');owner=id;return q;},order:(key,o)=>{sort.push([key,o]);return q;},range:async(start,end)=>{
 queries.push({owner,columns,options,sort,start,end});
 const data=rows.filter(r=>foreign||r.user_id===owner).sort((a,b)=>b.created_at.localeCompare(a.created_at)||b.id.localeCompare(a.id));
 const result=fail?{error:{code:'42501',message:'sensitive raw server text'}}:{data:data.slice(start,Math.min(end+1,start+100)),count:data.length,error:null};
 if(hold){hold=false;await new Promise(resolve=>window.release=resolve);}
 return result;
 }};return q;
}})};
`;
(async()=>{
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH});
 try{
 const page=await browser.newPage(),errors=[],logs=[];
 let payout={available_sats:'9007199254740993',pending_sats:'235',minimum_sats:'1250',reservations_enabled:false};
 let payoutCalls=0;
 const unexpected=[];
 let priceBody={success:true,market:'KRW-BTC',price:150000000},priceStatus=200,priceCalls=0,holdPrice=false,releasePrice;
 page.on('pageerror',e=>errors.push(e.message));page.on('console',m=>{if(m.type()==='error')logs.push(m.text());});
 await page.route('**/*',async r=>{
 const url=new URL(r.request().url());
 if(url.href==='https://pqlombgqscbacjkudirl.supabase.co/rest/v1/rpc/get_payout_balance'){
   const req=r.request();
   assert.equal(req.method(),'POST');assert.equal(req.postData(),'{}');
   assert.equal(req.headers().authorization,'Bearer test-member');
   assert.equal(req.headers().apikey,'sb_publishable_test');
   payoutCalls++;
   return r.fulfill({status:payout?200:503,json:payout??{},headers:{'Access-Control-Allow-Origin':'*'}});
 }
 if(url.hostname==='pqlombgqscbacjkudirl.supabase.co'&&url.pathname==='/functions/v1/btc-krw-price'){
   priceCalls++;assert.equal(r.request().method(),'GET');assert.equal(url.search,'');
   const body=JSON.stringify({price_at:new Date().toISOString(),...priceBody}),status=priceStatus;
   if(holdPrice){holdPrice=false;await new Promise(resolve=>releasePrice=resolve);}
   return r.fulfill({status,body,contentType:'application/json',headers:{'Access-Control-Allow-Origin':'*'}}).catch(()=>{});
 }
 if(url.hostname==='cdn.jsdelivr.net')return r.fulfill({contentType:'application/javascript',body:mock});
 if(url.hostname==='ads-partners.coupang.com'&&url.pathname==='/banners/1026300'&&r.request().resourceType()==='image')return r.abort();
 if(url.hostname!=='btcback.test'){unexpected.push(url.pathname);return r.abort();}
 const file=url.pathname.slice(1);
 if(file.startsWith('assets/wos/')&&file.endsWith('.png'))return r.fulfill({path:path.join(root,file),contentType:'image/png'});
 const body=file==='admin-config.js'?'const ADMIN_SUPABASE_URL="https://pqlombgqscbacjkudirl.supabase.co";const ADMIN_SUPABASE_KEY="sb_publishable_test";':fs.readFileSync(path.join(root,file),'utf8');
 return r.fulfill({body,contentType:file.endsWith('.js')?'application/javascript':file.endsWith('.css')?'text/css':'text/html'});
 });
 await page.goto('https://btcback.test/dashboard.html');
 const ready=()=>page.waitForFunction(()=>document.querySelector('#member-dashboard').getAttribute('aria-busy')==='false');
 await ready();
 const value=name=>page.locator(`[data-field="${name}"]`).innerText();
 assert.equal(payoutCalls,0);
 assert.equal(await page.locator('#payout-amount,.payout').count(),0);
 await page.click('.payout-link');
 await page.waitForURL('**/payout.html');
 const amount=page.locator('#payout-amount'),address=page.locator('#payout-address');
 await page.waitForFunction(()=>!document.querySelector('#payout-max').disabled);
 assert.equal(await page.innerText('#available-sats'),'9,007,199,254,740,993 sats');
 assert.equal(await page.innerText('#pending-sats'),'235 sats');
 const checkLimits=async (upper,range)=>{
   assert.equal(await page.textContent('#payout-maximum'),upper);
   assert.equal(await page.textContent('#payout-limit'),range);
 };
 await checkLimits('최대 9,007,199,254,740,993 sats','최소 1,250 sats · 최대 9,007,199,254,740,993 sats');
 await page.click('#payout-max');assert.equal(await amount.inputValue(),payout.available_sats);
 for(const input of ['0','-1','1.5','1e5','1249','9007199254740994']){
   await amount.fill(input);assert.equal(await amount.getAttribute('aria-invalid'),'true');
 }
 await amount.fill('1250');assert.equal(await amount.getAttribute('aria-invalid'),'false');
 for(const input of ['not-an-address','a@localhost','']){
   await address.fill(input);assert.equal(await address.getAttribute('aria-invalid'),'true');
 }
 await address.fill('member@wallet.example');assert.equal(await address.getAttribute('aria-invalid'),'false');
 await address.press('Enter');
 assert(await page.isDisabled('.receive'));await page.locator('.receive').evaluate(el=>el.click());
 assert.equal(payoutCalls,1);assert.deepEqual(unexpected,[]);
 const guide=page.locator('#wallet-instructions'),toggle=page.locator('.guide-toggle');
 assert.equal(await address.getAttribute('placeholder'),'내 주소@walletofsatoshi.com');
 assert.equal(await page.innerText('#wallet-support'),'현재 Wallet of Satoshi 지갑만 지원합니다.');
 assert.deepEqual(await guide.locator('a').evaluateAll(links=>links.map(a=>a.href)),[
   'https://apps.apple.com/app/wallet-of-satoshi/id1438599608',
   'https://play.google.com/store/apps/details?id=com.livingroomofsatoshi.wallet'
 ]);
 for(const width of [320,390,768,1440]){
   await page.setViewportSize({width,height:2000});
   if(width<=960){
     assert(await guide.isHidden());
     assert(await page.evaluate(()=>document.querySelector('#payout-address').getBoundingClientRect().bottom<=document.querySelector('.guide-toggle').getBoundingClientRect().top&&document.querySelector('.guide-toggle').getBoundingClientRect().bottom<=document.querySelector('.receive').getBoundingClientRect().top));
     await toggle.click();
   }else{
     assert(await toggle.isHidden());
     assert(await page.evaluate(()=>document.querySelector('#payout-address').getBoundingClientRect().right<document.querySelector('#wallet-instructions').getBoundingClientRect().left));
   }
   assert(await guide.isVisible());
   assert.equal(await guide.locator('img').count(),4);
   assert(await guide.locator('img').evaluateAll(images=>images.every(i=>i.alt&&i.naturalWidth>0&&i.clientWidth>=46&&Math.abs(i.clientHeight-i.clientWidth*i.naturalHeight/i.naturalWidth)<1)));
   assert(await page.locator('.payout').evaluate(el=>el.scrollWidth<=el.clientWidth&&document.documentElement.scrollWidth<=innerWidth));
   await page.evaluate(()=>window.scrollTo(0,0));
   await page.locator('.payout').screenshot({path:path.join(require('node:os').tmpdir(),`btcback-guide-${width}.png`)});
   if(width<=960){await toggle.click();assert(await guide.isHidden());}
   assert.equal(await amount.inputValue(),'1250');assert.equal(await address.inputValue(),'member@wallet.example');
 }
 assert.equal(payoutCalls,1);assert.deepEqual(unexpected,[]);
 await page.evaluate(()=>{window.memberStatus='PENDING';emit();});
 await page.waitForFunction(()=>document.querySelector('#member-status').textContent.includes('승인 대기'));
 assert(await page.locator('.payout').isHidden());
 assert.equal(await amount.inputValue(),'');assert.equal(await address.inputValue(),'');
 assert.equal(await page.textContent('#available-sats'),'-');assert.equal(payoutCalls,1);
 await checkLimits('','');
 payout=null;await page.evaluate(()=>{window.memberStatus='APPROVED';userId='member-b';emit();});await page.locator('#payout-retry').waitFor();
 assert.equal(await page.innerText('#available-sats'),'-');assert(await amount.isDisabled());
 await checkLimits('','');
 payout={available_sats:'0',pending_sats:'500',minimum_sats:'1250',reservations_enabled:false};
 await page.click('#payout-retry');await page.waitForFunction(()=>document.querySelector('#available-sats').textContent==='0 sats');
 assert(await page.isDisabled('#payout-max'));assert(await page.isDisabled('.receive'));
 await checkLimits('최대 0 sats','최소 1,250 sats · 최대 0 sats');
 assert.match(await page.innerText('#payout-message'),/출금할 수 없습니다/);
 assert.equal(payoutCalls,3);
 await page.click('.back-link');await page.waitForURL('**/dashboard.html');
 await ready();
 assert.equal(payoutCalls,3);
 const row=(id,status,amount,extra={})=>({id,user_id:'member-a',source_type:'ATTENDANCE',merchant:null,amount_sats:amount,status,created_at:'2026-09-14T00:00:00Z',...extra});
 const refresh=async rows=>{const before=await page.evaluate(()=>queries.length);await page.evaluate(data=>{window.rows=data;window.emit();},rows);await page.waitForFunction(n=>queries.length>n&&document.querySelector('#member-dashboard').getAttribute('aria-busy')==='false'&&document.querySelector('[data-field="total_sats_earned"]').textContent!=='-',before);};
 for(const name of ['total_sats_earned'])assert.equal(await value(name),'0');
 assert.equal(await value('btc_amount'),'0.00000000');assert.match(await value('reward_history'),/아직 Reward 기록이 없습니다/);
 assert.equal(await value('current_value_krw'),'약 ₩0');assert.equal(priceCalls,0);
 assert.equal(await page.locator('.reward-status,.status-item').count(),0);
 assert.equal(await page.locator('[data-field="price_time"]').isHidden(),true);
 assert.equal(await value('btc_krw_price'),'-');
 assert.equal(await page.locator('.satoshi-equation').innerText(),'1 BTC = 100,000,000 sats');
 const noScroll=()=>page.locator('#history-panel .history-list').evaluate(el=>getComputedStyle(el).overflowY!=='auto');
 const shopping=(id,price,amount,extra={})=>row(id,'PENDING',amount,{source_type:'SHOPPING',merchant:'COUPANG',purchase_amount:price,purchase_currency:'KRW',...extra});
 await refresh([shopping('s1',24400,658),shopping('s2',15100,407),row('a','CONFIRMED',100,{purchase_amount:null,purchase_currency:null}),shopping('s3',null,25),shopping('s4','9223372036854775807','1234567890123456789',{status:'CANCELLED'}),shopping('s5',100,1,{purchase_currency:'USD'})]);
 assert.equal(await page.locator('.history-purchase').count(),3);
 const history=await value('reward_history');assert(history.includes('₩24,400'));assert(history.includes('+658 sats'));assert(history.includes('₩15,100'));assert(history.includes('+407 sats'));
 assert.equal(await value('total_sats_earned'),'1,191');
 assert.equal(await value('confirmed_sats'),'100 sats');
 assert.equal(await value('pending_sats'),'1,091 sats');
 assert(await page.evaluate(()=>queries.at(-1).columns.includes('purchase_amount,purchase_currency')));
 for(const width of [320,390,768,1440]){
   await page.setViewportSize({width,height:900});
   assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
   await page.locator('.reward-history').screenshot({path:path.join(require('node:os').tmpdir(),`btcback-purchase-history-${width}.png`)});
 }
 const planned='2026-11-17T00:00:00Z';
 await refresh([
   shopping('planned',49900,1347,{created_at:'2026-09-18T00:00:00Z',confirm_eligible_at:planned}),
   shopping('without-date',24400,100,{confirm_eligible_at:null}),
   row('attendance','CONFIRMED',100,{confirm_eligible_at:planned}),
   shopping('confirmed',15100,50,{status:'CONFIRMED',confirm_eligible_at:planned}),
   shopping('cancelled',13000,0,{status:'CANCELLED',confirm_eligible_at:planned})
 ]);
 const plannedRow=page.locator('.history-item').filter({hasText:'+1,347 sats'});
 assert.match(await plannedRow.innerText(),/확인 중/);
 assert.doesNotMatch(await plannedRow.innerText(),/확정 예정/);
 assert.match(await plannedRow.innerText(),/₩49,900/);
 assert.equal(await plannedRow.locator('time').innerText(),'2026.09.18');
 assert.equal(await value('total_sats_earned'),'1,597');
 assert.equal(await page.locator('.history-item').filter({hasText:'출석 Reward'}).locator('.history-purchase').count(),0);
 assert.match(await page.locator('.history-item').filter({hasText:'출석 Reward'}).innerText(),/적립 완료/);
 assert(await page.evaluate(()=>queries.at(-1).columns.includes('confirm_eligible_at')));
 for(const width of [320,390,768,1440]){
   await page.setViewportSize({width,height:900});
   assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
   await page.locator('.reward-history').screenshot({path:path.join(require('node:os').tmpdir(),`btcback-history-dates-${width}.png`)});
 }
 await refresh([shopping('invalid-date',24400,658,{confirm_eligible_at:'not-a-date'})]);
 assert.equal(await page.locator('.history-item time').count(),1);
 await refresh([row('1','CONFIRMED',100)]);
 assert.equal(await value('total_sats_earned'),'100');assert.equal(await value('btc_amount'),'0.00000100');assert.match(await value('reward_history'),/출석 Reward/);
 assert.ok(await noScroll());
 await refresh([row('1','CONFIRMED',100),row('2','PENDING',2150,{source_type:'SHOPPING',merchant:'COUPANG',created_at:'2026-09-15T00:00:00Z'}),row('3','CANCELLED',900),row('other','CONFIRMED',999999,{user_id:'member-b'})]);
 assert.equal(await value('total_sats_earned'),'2,250');
 assert.equal(await page.locator('.history-list tbody tr').count(),3);assert.match(await page.locator('.history-list tbody tr').first().innerText(),/쿠팡 쇼핑/);
 assert.match(await page.locator('[data-status="CANCELLED"]').innerText(),/취소됨/);assert.equal(await page.locator('[data-status="CANCELLED"] strong').innerText(),'900 sats');
 assert.doesNotMatch(await value('reward_history'),/999,999/);
 const valueIs=text=>page.waitForFunction(s=>document.querySelector('[data-field="current_value_krw"]').textContent===s,text);
 await valueIs('약 ₩3,375');
 const quoteTime=new Date().toISOString();
 priceBody.price_at=quoteTime;
 await refresh([shopping('partial',11900,321,{status:'CONFIRMED',cancellation_status:'PARTIAL'}),row('paid','PAID',100),row('confirmed','CONFIRMED',100),row('cancelled','CANCELLED',999),shopping('full',0,500,{cancellation_status:'FULL'}),shopping('full2',0,600,{status:'CONFIRMED',cancellation_status:'FULL'})]);
 assert(await page.evaluate(()=>queries.at(-1).columns.split(',').includes('cancellation_status')));
 assert.equal(await value('total_sats_earned'),'421');await valueIs('약 ₩632');
 assert.match(await page.locator('[data-status="PAID"]').innerText(),/지급 완료/);
 assert.equal(await page.locator('[data-field="price_time"]').getAttribute('datetime'),quoteTime);
 const expectedTime=new Intl.DateTimeFormat('ko-KR',{timeZone:'Asia/Seoul',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(quoteTime));
 assert.equal(await value('price_time'),`${expectedTime} 기준 (KST)`);
 await refresh([row('same','PAID',100)]);assert.equal(await value('total_sats_earned'),'0');
 await page.evaluate(()=>{rows=[rows[0],rows[0]];emit();});await page.locator('#rewards-message.error').waitFor();
 assert.equal(await value('total_sats_earned'),'-');
 delete priceBody.price_at;
 const checkBalance=async (data,total,paid,available)=>{
   await page.evaluate(b=>window.balance=b,data);
   await refresh([row('earned','CONFIRMED',total)]);
   assert.equal(await value('total_sats_earned'),total.toLocaleString('en-US'));
   assert.equal(await value('paid_sats'),paid);
   assert.equal(await value('available_sats'),available);
 };
 await checkBalance({paid_sats:'0',available_sats:'2400'},2400,'0 sats','2,400 sats');
 priceBody.price=66700000;
 await checkBalance({paid_sats:'1000',available_sats:'1400'},2400,'1,000 sats','1,400 sats');
 await valueIs('약 ₩1,601');
 assert.equal(await value('btc_amount'),'0.00002400');
 assert.equal(await value('available_btc'),'0.00001400 BTC');
 assert.equal(await value('available_krw'),'약 ₩934');
 assert.equal(await value('btc_krw_price'),'₩66,700,000');
 priceBody.price=150000000;
 await checkBalance({paid_sats:'2400',available_sats:'0'},2400,'2,400 sats','0 sats');
 assert.equal(await value('available_btc'),'0.00000000 BTC');
 assert.equal(await value('available_krw'),'약 ₩0');
 await checkBalance({paid_sats:'1000',available_sats:'1800'},2800,'1,000 sats','1,800 sats');
 await checkBalance({paid_sats:'1000',available_sats:'800',reserved_sats:'1000'},2800,'1,000 sats','800 sats');
 await valueIs('약 ₩4,200');
 assert.equal(await value('available_krw'),'약 ₩1,200');
 await checkBalance(null,2800,'조회 실패','조회 실패');
 await valueIs('약 ₩4,200');
 assert.equal(await value('available_btc'),'-');
 assert.equal(await value('available_krw'),'-');
 await checkBalance({paid_sats:'0'},2800,'조회 실패','조회 실패');
 await checkBalance({paid_sats:'1000',available_sats:'1800'},2800,'1,000 sats','1,800 sats');
 await valueIs('약 ₩4,200');
 const callsBeforeCard=priceCalls;
 priceBody={success:true,market:'KRW-BTC',price:109180000,price_at:quoteTime};
 await page.evaluate(()=>window.balance={paid_sats:'0',available_sats:'4720'});
 await refresh([row('card','CONFIRMED',4720),shopping('new',50000,15395,{cancellation_status:'PARTIAL'})]);
 await valueIs('약 ₩21,962');
 assert.equal(await value('total_sats_earned'),'20,115');
 assert.equal(await value('confirmed_sats'),'4,720 sats');
 assert.equal(await value('pending_sats'),'15,395 sats');
 assert.equal(await value('paid_sats'),'0 sats');
 assert.equal(await value('available_sats'),'4,720 sats');
 assert.equal(await value('available_btc'),'0.00004720 BTC');
 assert.equal(await value('available_krw'),'약 ₩5,153');
 assert.equal(priceCalls-callsBeforeCard,1);
 assert.equal(await value('btc_krw_price'),'₩109,180,000');
 assert.equal(await value('btc_amount'),'0.00020115');
 assert.equal(await page.locator('[data-field="price_time"]').getAttribute('datetime'),quoteTime);
 for(const width of [320,390,768,1440]){
   await page.setViewportSize({width,height:1000});
   assert(await page.evaluate(()=>{
     const box=s=>document.querySelector(s).getBoundingClientRect();
     const left=box('.earned-balance'),right=box('.available-balance'),note=box('.satoshi-note');
     const [earned,available]=document.querySelectorAll('.sats-total');
     const quote=box('.market-quote'),link=box('.available-balance .payout-link');
     const amounts=[...document.querySelectorAll('.payout-summary dd')];
     return amounts.length===3&&amounts.every(el=>getComputedStyle(el).textAlign==='right'&&el.previousElementSibling.getBoundingClientRect().right<=el.getBoundingClientRect().left)&&
       getComputedStyle(amounts[1]).color===getComputedStyle(earned).color&&
       getComputedStyle(earned).fontSize===getComputedStyle(available).fontSize&&
       link.width>=right.width-66&&link.bottom<=right.bottom&&quote.top>=Math.max(left.bottom,right.bottom)&&
       document.documentElement.scrollWidth<=innerWidth&&note.top>=quote.bottom&&
       (innerWidth<=700||box('.earned-balance .sats-total').top===box('.available-balance .sats-total').top)&&
       (innerWidth<=700?left.bottom<=right.top:Math.abs(left.top-right.top)<1&&left.right<right.left);
   }),`integrated card layout at ${width}`);
   await page.setViewportSize({width,height:1400});
   await page.evaluate(()=>window.scrollTo(0,0));
   await page.locator('.earned').screenshot({path:path.join(require('node:os').tmpdir(),`btcback-earned-card-${width}.png`)});
 }
 priceBody={success:true,market:'KRW-BTC',price:150000000};
 const order=shopping('transition',30000,1000);
 const attendance=row('check-in','CONFIRMED',100);
 const transition=async (rows,confirmed,pending,paid,available)=>{
   await page.evaluate(b=>window.balance=b,{paid_sats:String(paid),available_sats:String(available)});
   await refresh(rows);
   const formatted=n=>n.toLocaleString('en-US')+' sats';
   assert.equal(await value('total_sats_earned'),(confirmed+pending).toLocaleString('en-US'));
   assert.equal(await value('confirmed_sats'),formatted(confirmed));
   assert.equal(await value('pending_sats'),formatted(pending));
   assert.equal(await value('paid_sats'),formatted(paid));
   assert.equal(await value('available_sats'),formatted(available));
 };
 await transition([order],0,1000,0,0);
 order.status='CONFIRMED';
 await transition([order],1000,0,0,1000);
 await transition([order,attendance],1100,0,0,1100);
 await transition([order,attendance],1100,0,1000,100);
 await page.evaluate(()=>window.balance={paid_sats:'1000',available_sats:'1800'});
 const pricingRows=[row('confirmed','CONFIRMED',1400),row('pending','PENDING',600),row('cancelled','CANCELLED',999999)];
 holdPrice=true;await refresh(pricingRows);
 assert.equal(await value('total_sats_earned'),'2,000');assert.equal(await value('btc_amount'),'0.00002000');
 assert.equal(await value('current_value_krw'),'불러오는 중...');
 assert.equal(await value('btc_krw_price'),'-');
 assert.equal(await page.locator('[data-field="price_time"]').getAttribute('datetime'),null);
 while(!releasePrice)await new Promise(resolve=>setTimeout(resolve,10));releasePrice();releasePrice=undefined;
 await valueIs('약 ₩3,000');
 for(const bad of [{success:true,market:'KRW-BTC',price:0},{success:true,market:'KRW-BTC',price:-1},{success:true,market:'KRW-BTC',price:'150000000'},{success:true,market:'KRW-ETH',price:100},{}]){
   priceBody=bad;await refresh(pricingRows);await valueIs('현재 가치를 불러올 수 없습니다.');
   assert.equal(await value('total_sats_earned'),'2,000');
   assert.equal(await page.locator('.history-list tbody tr').count(),3);assert.equal(await page.locator('#rewards-message.error').count(),0);
 }
 priceStatus=502;await refresh(pricingRows);await valueIs('현재 가치를 불러올 수 없습니다.');assert.equal(await value('btc_amount'),'0.00002000');
 assert.equal(await value('available_sats'),'1,800 sats');
 assert.equal(await value('available_btc'),'0.00001800 BTC');
 assert.equal(await value('available_krw'),'현재 가치를 불러올 수 없습니다.');
 assert.equal(await page.locator('[data-field="price_time"]').isHidden(),true);
 assert.equal(await value('btc_krw_price'),'-');
 assert.equal(await page.locator('[data-field="price_time"]').getAttribute('datetime'),null);
 priceStatus=200;
 for(const price_at of [null,'bad',new Date(Date.now()-360000).toISOString(),new Date(Date.now()+60000).toISOString()]){
   priceBody={success:true,market:'KRW-BTC',price:150000000,price_at};
   await refresh(pricingRows);await valueIs('현재 가치를 불러올 수 없습니다.');
   assert.equal(await value('total_sats_earned'),'2,000');
   assert.equal(await page.locator('[data-field="price_time"]').isHidden(),true);
 }
 priceStatus=200;priceBody={success:true,market:'KRW-BTC',price:150000000};
 await refresh([row('round','CONFIRMED',1)]);await valueIs('약 ₩2');
 priceBody.price=149999999.5;await refresh([row('round','CONFIRMED',1)]);await valueIs('약 ₩1');
 priceBody.price=150000000;
 holdPrice=true;await refresh(pricingRows);while(!releasePrice)await new Promise(resolve=>setTimeout(resolve,10));
 await refresh([]);releasePrice();releasePrice=undefined;await valueIs('약 ₩0');
 const many=Array.from({length:505},(_,i)=>row(String(i).padStart(4,'0'),'CONFIRMED',100,{source_type:'SHOPPING',merchant:i===0?'<img src=x onerror=alert(1)>':i===1?'IHERB':'TRIPCOM'}));
 await refresh(many);assert.equal(await value('total_sats_earned'),'50,500');assert.equal(await page.locator('.history-list tbody tr').count(),10);assert.equal(await page.locator('.history-list img').count(),0);
 assert.match(await value('reward_history'),/Trip.com/);
 await valueIs('약 ₩75,750');
 for(const width of [320,390,768,1440]){
 await page.setViewportSize({width,height:900});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
 assert.ok(await page.evaluate(()=>{
   const box=s=>document.querySelector(s).getBoundingClientRect();
   const main=box('main'),earned=box('.earned'),history=box('.reward-history');
   const aligned=r=>Math.abs(r.left-main.left)<1&&Math.abs(r.right-main.right)<1;
   return aligned(earned)&&aligned(history)&&earned.bottom<=history.top;
 }),`layout order/width at ${width}`);
 await page.screenshot({path:path.join(require('node:os').tmpdir(),`btcback-rewards-${width}.png`)});
 }
 await page.click('#history-more');assert.equal(await page.locator('.history-item').count(),20);
 await page.click('#history-attendance');assert.equal(await page.locator('.history-item').count(),0);assert.match(await value('reward_history'),/아직 Reward/);
 assert.equal(await value('total_sats_earned'),'50,500');assert.equal(await value('confirmed_sats'),'50,500 sats');
 assert.equal(await page.locator('#history-more').isHidden(),true);
 await page.click('#history-shopping');assert.equal(await page.locator('.history-item').count(),10);
 await page.click('#history-all');assert.equal(await page.locator('.history-item').count(),10);
 await refresh([row('kst','CONFIRMED',100,{created_at:'2026-10-23T16:00:00Z'}),shopping('shop',1000,90)]);
 assert.equal(await page.locator('.history-item time').first().innerText(),'2026.10.24');
 await page.click('#history-shopping');assert.equal(await page.locator('.history-item').count(),1);assert.match(await value('reward_history'),/쿠팡 쇼핑/);
 await page.click('#history-attendance');assert.equal(await page.locator('.history-item').count(),1);assert.match(await value('reward_history'),/출석 Reward/);
 assert.equal(await page.getAttribute('#history-title','aria-selected'),'true');
 assert.equal(await page.evaluate(()=>payoutQueries.length),0);
 const payouts=page.locator('#payout-panel tbody tr');
 const payoutNotice=()=>page.innerText('#payout-history-message');
 const statuses=['SUCCEEDED','RESERVED','SENDING','UNKNOWN','FAILED','CANCELLED'];
 const payments=Array.from({length:11},(_,i)=>({
   id:String(20-i),user_id:'member-a',amount_sats:1000+i,status:statuses[i%6],
   created_at:'2026-12-'+(26-i)+'T16:30:00Z'
 }));
 payments.push({...payments[0],id:'foreign',user_id:'member-b',amount_sats:999999});
 await page.evaluate(data=>window.payoutRows=data, payments.reverse());
 await page.click('#payout-title');
 assert(await page.isHidden('#reward-panel'));
 assert.equal(await payouts.count(),10);
 assert.deepEqual(await payouts.first().locator('td').allTextContents(),['2026.12.27','Lightning 지급지급 완료','1,000 sats']);
 assert.deepEqual((await payouts.locator('small').allTextContents()).slice(0,6),['지급 완료','확인 중','확인 중','확인 중','지급 실패','취소됨']);
 assert.equal(await value('paid_sats'),'1,000 sats');
 for(const width of [320,390,768,1440]){
   await page.setViewportSize({width,height:900});
   assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth&&
     [...document.querySelectorAll('#payout-panel td,.history-switch button')].every(el=>el.scrollWidth<=el.clientWidth)));
 }
 await page.click('#payout-more');assert.equal(await payouts.count(),11);assert(await page.isHidden('#payout-more'));
 assert.doesNotMatch(await value('payout_history'),/999,999/);
 const calls=await page.evaluate(()=>payoutQueries);
 assert.deepEqual(calls.map(q=>[q.start,q.end]),[[0,9],[10,19]]);
 assert.deepEqual(calls[0].sort,[['created_at',false],['id',false]]);
 assert.equal(calls[0].columns,'id,user_id,created_at,status,amount_sats');
 assert.equal(calls[0].owner,'member-a');
 await page.click('#history-title');assert.equal(await page.getAttribute('#history-attendance','aria-selected'),'true');
 await page.evaluate(()=>window.failPayout=true);
 await refresh([row('earned','CONFIRMED',2800)]);await page.click('#payout-title');
 assert.equal(await payoutNotice(),'지급 내역을 불러오지 못했습니다.');
 assert.equal(await value('total_sats_earned'),'2,800');assert.equal(await value('available_sats'),'1,800 sats');
 await page.evaluate(()=>{window.failPayout=false;window.foreignPayout=true;});
 await page.click('#payout-more');assert.equal(await payouts.count(),0);
 assert.equal(await payoutNotice(),'지급 내역을 불러오지 못했습니다.');
 await page.evaluate(()=>{window.foreignPayout=false;window.payoutRows=[];});
 await page.click('#payout-more');assert.equal(await payoutNotice(),'아직 지급 내역이 없습니다.');
 await page.click('#history-title');assert.match(await value('reward_history'),/출석 Reward/);
 await page.click('#history-all');
 await refresh([row('large','CONFIRMED','9007199254740993')]);assert.equal(await value('total_sats_earned'),'9,007,199,254,740,993');assert.equal(await value('btc_amount'),'90071992.54740993');
 await page.setViewportSize({width:320,height:900});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
 await page.evaluate(()=>{fail=true;emit();});await page.locator('#rewards-message.error').waitFor();
 assert.equal(await value('total_sats_earned'),'-');assert.equal(await page.locator('.history-list tbody tr').count(),0);assert.ok(!logs.join(' ').includes('sensitive raw'));
 await page.evaluate(()=>fail=false);await page.click('#rewards-retry');await ready();assert.equal(await value('total_sats_earned'),'9,007,199,254,740,993');
 await page.evaluate(()=>{foreign=true;rows=[{id:'other',user_id:'member-b',amount_sats:999999,status:'CONFIRMED',created_at:'2026-09-14'}];emit();});await page.locator('#rewards-message.error').waitFor();assert.equal(await page.locator('.history-list tbody tr').count(),0);
 await page.evaluate(()=>{foreign=false;rows=[];hold=true;window.holdBalance=true;emit();});await page.waitForFunction(()=>typeof release==='function'&&typeof releaseBalance==='function');assert.equal(await value('total_sats_earned'),'-');
 assert.equal(await value('paid_sats'),'-');assert.equal(await value('available_sats'),'-');
 assert.equal(await value('confirmed_sats'),'-');assert.equal(await value('pending_sats'),'-');
 assert.equal(await value('available_btc'),'-');assert.equal(await value('available_krw'),'-');
 await page.evaluate(data=>{window.payoutRows=data;window.holdPayout=true;},payments);
 await page.click('#payout-title');assert.equal(await payoutNotice(),'지급 내역을 불러오는 중입니다.');
 await page.evaluate(()=>{userId='member-b';window.balance={paid_sats:'0',available_sats:'750'};rows=[];emit();});
 await ready();await page.click('#payout-title');await page.evaluate(()=>{release();releaseBalance();releasePayout();});
 assert.equal(await payouts.count(),1);assert.match(await value('payout_history'),/999,999/);
 assert.equal(await value('paid_sats'),'0 sats');assert.equal(await value('available_sats'),'750 sats');assert.equal(await value('total_sats_earned'),'0');
 assert.equal(await value('available_btc'),'0.00000750 BTC');
 await page.waitForFunction(()=>document.querySelector('[data-field="available_krw"]').textContent==='약 ₩1,125');
 const queries=await page.evaluate(()=>queries);assert.ok(queries.every(q=>q.owner&&q.options.count==='exact'&&q.sort[0][0]==='created_at'&&q.sort[0][1].ascending===false));
 assert.equal(payoutCalls,3);
 payout={available_sats:'750',pending_sats:'0',minimum_sats:'1000',reservations_enabled:false};
 await page.click('.payout-link');await page.waitForURL('**/payout.html');
 await page.waitForFunction(()=>!document.querySelector('#payout-address').disabled);
 await checkLimits('최대 750 sats','최소 1,000 sats · 최대 750 sats');
 assert.match(await page.innerText('#payout-message'),/출금할 수 없습니다/);
 await page.click('#payout-max');assert.equal(await amount.inputValue(),'750');
 assert.equal(await amount.getAttribute('aria-invalid'),'true');
 await amount.fill('751');assert.equal(await page.innerText('#amount-error'),'출금 가능 Bitcoin을 초과했습니다.');
 await address.fill('member@wallet.example');
 payout={available_sats:'1400',pending_sats:'0',minimum_sats:'1000',reservations_enabled:true};
 const completedRow={id:'paid-1400',user_id:'member-a',status:'SUCCEEDED',amount_sats:1400,created_at:'2026-12-27T13:00:00Z'};
 let sends=0,reads=0,finishPayment,finishRead;
 const paymentGate=new Promise(resolve=>finishPayment=resolve);
 const readGate=new Promise(resolve=>finishRead=resolve);
 const api='https://pqlombgqscbacjkudirl.supabase.co';
 const cors={'Access-Control-Allow-Origin':'*'};
 await page.route(api+'/functions/v1/lightning-payout',async r=>{
   assert.equal(r.request().postDataJSON().amount_sats,1400);
   sends++;
   await paymentGate;
   return r.fulfill({json:{message:'Bitcoin 지급이 완료되었습니다.'},headers:cors});
 });
 await page.route(api+'/rest/v1/payouts?*',async r=>{
   reads++;
   await readGate;
   return r.fulfill({json:[completedRow],headers:cors});
 });
 await page.reload();await page.click('#payout-max');
 await address.fill('fixture@walletofsatoshi.com');
 await page.click('.receive');
 const receipt=page.locator('#payout-complete');
 await receipt.waitFor();
 const loading=page.locator('#payout-processing');
 assert(await loading.isVisible());assert(await page.isHidden('#payout-receipt'));
 assert.equal(await page.innerText('#requested-sats'),'1,400 sats');
 assert.equal(await page.innerText('#processing-hint'),'처리가 완료될 때까지 잠시만 기다려 주세요.');
 assert(await page.isDisabled('.receive'));assert(await loading.locator('button').isDisabled());
 assert.equal(await loading.locator('[role=progressbar]').getAttribute('aria-valuenow'),null);
 await page.keyboard.press('Escape');await page.mouse.click(2,2);
 assert(await loading.isVisible());
 await receipt.evaluate(el=>el.addEventListener('close',()=>window.closedEarly=true));
 const animationNames=()=>loading.evaluate(el=>el.getAnimations({subtree:true}).map(a=>a.animationName).sort());
 assert.deepEqual(await animationNames(),['payout-slide','payout-spin']);
 for(const width of [320,390,768,1440]){
   await page.setViewportSize({width,height:width===320?568:900});
   assert(await receipt.evaluate(el=>el.scrollWidth<=el.clientWidth&&el.getBoundingClientRect().width<innerWidth&&el.querySelector('button').getBoundingClientRect().bottom<=innerHeight));
   await receipt.screenshot({path:path.join(require('node:os').tmpdir(),`btcback-loading-${width}.png`)});
 }
 await page.emulateMedia({reducedMotion:'reduce'});
 assert.deepEqual(await animationNames(),[]);
 await page.emulateMedia({reducedMotion:'no-preference'});
 await page.waitForFunction(()=>document.querySelector('#processing-hint').textContent==='지급 처리가 진행 중입니다. 잠시만 기다려 주세요.');
 assert.equal(sends,1);assert.equal(reads,0);
 const verifying=page.waitForRequest(api+'/rest/v1/payouts?*');
 finishPayment();await verifying;
 assert(await loading.isVisible());assert(await page.isHidden('#payout-receipt'));
 finishRead();await page.locator('#payout-receipt').waitFor();
 assert(await loading.isHidden());assert.deepEqual(await animationNames(),[]);
 assert(!await page.evaluate(()=>window.closedEarly));
 assert.equal(await page.innerText('#completed-sats'),'1,400 sats');
 assert.equal(await page.innerText('#completed-btc'),'0.00001400 BTC');
 assert(await page.isDisabled('.receive'));
 for(const width of [320,390,768,1440]){
   await page.setViewportSize({width,height:width===320?568:900});
   assert(await receipt.evaluate(el=>el.scrollWidth<=el.clientWidth&&el.getBoundingClientRect().width<innerWidth&&el.querySelector('a').getBoundingClientRect().bottom<=innerHeight));
   await receipt.screenshot({path:path.join(require('node:os').tmpdir(),`btcback-complete-${width}.png`)});
 }
 await page.route('https://cdn.jsdelivr.net/**',r=>r.fulfill({contentType:'application/javascript',body:mock+
   'window.balance={paid_sats:"2400",available_sats:"0"};window.rows='+JSON.stringify([row('earned','CONFIRMED',2400)])+
   ';window.payoutRows='+JSON.stringify([completedRow])+';'}));
 await receipt.locator('a').click();await page.waitForURL('**/dashboard.html');await ready();
 assert.equal(await value('total_sats_earned'),'2,400');
 assert.equal(await value('paid_sats'),'2,400 sats');assert.equal(await value('available_sats'),'0 sats');
 await page.click('#payout-title');assert.match(await value('payout_history'),/1,400 sats/);
 assert.equal(await payouts.locator('small').innerText(),'지급 완료');
 await page.goBack();await page.waitForURL('**/payout.html');
 await page.reload();assert(await receipt.isHidden());assert.equal(sends,1);assert.equal(reads,1);
 await page.click('#member-logout');await page.waitForURL('**/login.html');
 const beforeGuest=payoutCalls;
 await page.addInitScript(()=>Object.defineProperty(window,'userId',{get:()=>null,set:()=>{}}));
 await page.goto('https://btcback.test/dashboard.html');await page.waitForURL('**/login.html');
 await page.goto('https://btcback.test/payout.html');await page.waitForURL('**/login.html');
 assert.equal(payoutCalls,beforeGuest);assert.deepEqual(unexpected,[]);
 assert.deepEqual(errors,[]);
 const source=fs.readFileSync(path.join(root,'dashboard-rewards.js'),'utf8');assert.doesNotMatch(source,/\.insert\(|\.update\(|\.delete\(/);
 console.log('PASS rewards: empty/confirmed/pending/cancelled, user isolation, paging, exact sats/BTC, safe HTML/errors, retry, session races and responsive');
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
