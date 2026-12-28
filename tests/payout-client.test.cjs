const {test}=require('node:test');
const assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const endpoint='https://pqlombgqscbacjkudirl.supabase.co/functions/v1/lightning-payout';
const success='Bitcoin 지급이 완료되었습니다.';
const unknown='지급 결과를 확인하고 있습니다. 중복 요청하지 마세요.';
const disabled='출금 기능을 준비 중입니다.';
const login='로그인 상태를 확인해 주세요.';

test('isolated payout browser: policy, authenticated requests and uncertain outcomes',async t=>{
  const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH});
  t.after(()=>browser.close());
  const page=await browser.newPage({serviceWorkers:'block'});
  page.setDefaultTimeout(15000);
  let enabled=false,reserved='0',session='valid',status=200,result={message:success};
  const requests=[];
  const paid={user_id:'a',amount_sats:3700,status:'SUCCEEDED'};
  let ledger=[paid],reads=0;
  const origin='https://btcback.kr';
  await page.route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url());
    if(url.href===endpoint){
      const headers={'Access-Control-Allow-Origin':origin,'Access-Control-Allow-Headers':'authorization,apikey,content-type'};
      if(req.method()==='OPTIONS')return route.fulfill({status:204,headers});
      requests.push({body:req.postDataJSON(),headers:req.headers(),method:req.method()});
      if(status==='timeout') {
        await new Promise(resolve=>setTimeout(resolve,150));
        return route.abort().catch(()=>{});
      }
      return route.fulfill({status,json:result,headers});
    }
    if(url.origin!==origin)return route.abort();
    if(url.pathname==='/rest/v1/payouts'){
      reads++;
      assert.equal(req.method(),'GET');
      assert.equal(req.headers().authorization,'Bearer fixture-jwt');
      assert.equal(url.searchParams.get('user_id'),'eq.a');
      assert.equal(url.searchParams.get('status'),'eq.SUCCEEDED');
      assert.equal(url.searchParams.get('limit'),'1');
      return route.fulfill({status:ledger?200:503,json:ledger??{}});
    }
    if(url.pathname==='/payout.html')return route.fulfill({path:'payout.html',contentType:'text/html'});
    if(url.pathname==='/dashboard-payout.js')return route.fulfill({path:'dashboard-payout.js',contentType:'application/javascript'});
    if(url.pathname==='/member-auth.js')return route.fulfill({contentType:'application/javascript',body:`
      window.ADMIN_SUPABASE_URL=location.origin;window.ADMIN_SUPABASE_KEY='fixture';
      window.sessionMode='${session}';
      window.BTCBackMember={getSession:async()=>({data:{session:sessionMode==='guest'?null:{
        user:{id:'a'},access_token:'fixture-jwt',expires_at:sessionMode==='expired'?1:Date.now()/1000+600}}})};
      const timeout=AbortSignal.timeout.bind(AbortSignal);
      AbortSignal.timeout=ms=>timeout(ms===30000 && ${status==='timeout'}?50:ms);
      document.querySelector('main').hidden=false;BTCBackPayout.load('a');`});
    if(url.pathname==='/rest/v1/rpc/get_payout_balance')return route.fulfill({json:{
      reservations_enabled:enabled,reserved_sats:reserved,available_sats:'4100',minimum_sats:'1000',pending_sats:'0'}});
    return route.abort();
  });
  const go=()=>page.goto(origin+'/payout.html');
  const wait=text=>page.waitForFunction(s=>document.querySelector('#payout-message').textContent===s,text);
  async function submit(expected,amount='3700'){
    await go();
    await page.fill('#payout-amount',amount);
    await page.fill('#payout-address','test@wallet.example');
    const before=requests.length;
    const response=status==='timeout'?null:page.waitForResponse(endpoint);
    await page.locator('.receive').evaluate(el=>{el.click();el.click();});
    if(response) await response;
    await wait(expected);
    assert.equal(requests.length,before+1);
    assert(await page.isDisabled('.receive'));
    return requests.at(-1);
  }
  await go();
  await page.locator('#payout-notice').waitFor();
  assert(await page.isDisabled('.receive'));
  assert.equal(requests.length,0);
  enabled=true;
  reserved='1000';
  await go();await wait(unknown);
  assert(await page.isDisabled('.receive'));
  reserved='0';
  session='guest';
  await go();
  await page.locator('#payout-retry').waitFor();
  assert.equal(await page.innerText('#available-sats'),'-');
  session='valid';
  await go();
  await page.fill('#payout-address','test@wallet.example');
  for(const n of ['999','4101']){
    await page.fill('#payout-amount',n);await page.click('.receive');
    assert.equal(await page.getAttribute('#payout-amount','aria-invalid'),'true');
  }
  await page.fill('#payout-amount','3700');
  await page.evaluate(()=>{sessionMode='expired';});
  await page.click('.receive');await wait(login);
  assert.equal(requests.length,0);

  status=403;result={error:'payout_disabled',message:'private detail'};
  const {body,headers,method}=await submit(disabled);
  assert.equal(method,'POST');
  assert.equal(headers.authorization,'Bearer fixture-jwt');
  assert.equal(headers.apikey,'fixture');
  assert.equal(headers['content-type'],'application/json');
  assert.match(body.idempotency_key,/^[0-9a-f]{8}-(?:[0-9a-f]{4})-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.deepEqual(body,{amount_sats:3700,lightning_address:'test@wallet.example',idempotency_key:body.idempotency_key});
  status=401;result={message:'expired credential'};
  assert.deepEqual((await submit(login)).body,body);
  status=400;result={message:'출금 가능 Bitcoin을 초과했습니다.'};
  assert.notEqual((await submit(result.message,'1100')).body.idempotency_key,body.idempotency_key);
  result={message:'Lightning Address를 확인해 주세요.'};
  await submit(result.message,'1200');
  status=200;result={message:success};
  assert.deepEqual((await submit(success)).body,body);
  assert(await page.isHidden('#payout-notice'));
  const dialog=page.locator('#payout-complete');
  assert(await dialog.isVisible());
  assert.equal(await dialog.locator('strong').innerText(),'3,700 sats');
  assert.equal(await page.innerText('#completed-btc'),'0.00003700 BTC');
  assert.equal(reads,1);
  await page.keyboard.press('Escape');
  assert(await page.isDisabled('.receive'));
  await page.evaluate(()=>BTCBackPayout.load('a'));
  await wait(success);assert(await dialog.isHidden());assert(await page.isDisabled('.receive'));
  const sent=requests.length;
  await page.reload();
  await page.fill('#payout-amount','3700');await page.fill('#payout-address','test@wallet.example');
  await page.click('.receive');
  await wait('이미 지급 완료된 요청입니다. My BTCBack에서 지급 내역을 확인해 주세요.');
  assert(await dialog.isHidden());assert.equal(requests.length,sent);
  for(const rows of [null,[],[{...paid,user_id:'b'}],[{...paid,amount_sats:3701}],
    ...['RESERVED','SENDING','UNKNOWN','FAILED','CANCELLED'].map(state=>[{...paid,status:state}])]){
    await page.evaluate(()=>sessionStorage.clear());
    ledger=rows;
    await submit(unknown);
    assert(await dialog.isHidden());
    assert(await page.evaluate(()=>!!sessionStorage.getItem('btcback-payout-unresolved-a')));
  }
  ledger=[paid];
  const readCount=reads;
  await page.evaluate(()=>sessionStorage.clear());
  const failure='현재 Bitcoin 지급이 어렵습니다. 잠시 후 다시 시도해 주세요.';
  result={message:failure};
  await submit(failure);assert(await dialog.isHidden());
  await page.evaluate(()=>sessionStorage.clear());
  result={message:failure,status:'CANCELLED'};
  await go();await page.fill('#payout-amount','1400');await page.fill('#payout-address','test@wallet.example');
  await page.click('.receive');await wait('지급이 취소되었습니다. '+failure);
  assert(await dialog.isHidden());assert(await page.isEnabled('.receive'));

  for(const [code,json,expected] of [[202,{message:unknown},unknown],[200,{message:unknown},unknown],
      [200,{message:'Bitcoin 지급을 진행하고 있습니다.'},unknown],
      [200,{message:success,error:'unverified'},unknown],[503,{message:success},unknown],
      [200,{message:'private detail'},unknown],['timeout',null,unknown]]){
    await page.evaluate(()=>sessionStorage.clear()); // independent simulated tab session
    status=code;result=json;
    await submit(expected);
    assert(await dialog.isHidden());assert.equal(reads,readCount);
    const before=requests.length;
    assert.equal(await page.innerText('#available-sats'),'4,100 sats');
    const stored=await page.evaluate(()=>JSON.stringify(sessionStorage));
    assert.doesNotMatch(stored,/fixture-jwt|wallet\.example/);
    await page.reload();await wait(unknown);
    assert(await page.isDisabled('.receive'));
    await page.locator('.receive').evaluate(el=>el.click());
    assert.equal(requests.length,before);
    assert.equal(await page.evaluate(()=>JSON.stringify(sessionStorage)),stored);
  }
  await page.evaluate(()=>sessionStorage.clear());
  status=202;result={message:unknown};
  let release;
  const gate=new Promise(resolve=>release=resolve);
  await page.route(endpoint,async route=>{await gate;await route.fallback();});
  await go();await page.fill('#payout-amount','1400');await page.fill('#payout-address','test@wallet.example');
  await page.evaluate(()=>{
    const schedule=window.setTimeout,cancel=window.clearTimeout;
    window.setTimeout=(fn,ms,...args)=>{
      const id=schedule(fn,ms,...args);
      if(ms===10000)window.hintId=id;
      return id;
    };
    window.clearTimeout=id=>{if(id&&id===window.hintId)window.cleaned=true;cancel(id);};
  });
  await page.click('.receive');await page.locator('#payout-processing').waitFor();
  await page.evaluate(()=>BTCBackPayout.reset());
  assert(await dialog.isHidden());assert(await page.evaluate(()=>window.cleaned));
  assert.equal(await page.textContent('#requested-sats'),'');
  const lateResponse=page.waitForResponse(endpoint);
  release();await lateResponse;
  assert(await dialog.isHidden());assert.equal(await page.textContent('#payout-message'),'');
});
