const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');

test('isolated payout client shows only safe responses and reuses request ID on reload',async t=>{
  const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  const script=readFileSync('dashboard-payout.js','utf8').replace('const payoutPath = null;', "const payoutPath = '/mock';");
  let message,key,calls=0;
  const requests=[];
  await page.route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url());
    if(url.origin!=='https://payout.test')return route.abort();
    if(url.pathname==='/payout.html')return route.fulfill({path:'payout.html',contentType:'text/html'});
    if(url.pathname==='/dashboard-payout.js')return route.fulfill({contentType:'application/javascript',body:script});
    if(url.pathname==='/member-auth.js')return route.fulfill({contentType:'application/javascript',body:`
      window.ADMIN_SUPABASE_URL=location.origin;window.ADMIN_SUPABASE_KEY='fixture';
      window.BTCBackMember={getSession:async()=>({data:{session:{user:{id:'a'},access_token:'fixture'}}})};
      document.querySelector('main').hidden=false;BTCBackPayout.load('a');`});
    if(url.pathname==='/rest/v1/rpc/get_payout_balance')return route.fulfill({json:{reservations_enabled:true,available_sats:'2000',minimum_sats:'1000',pending_sats:'0'}});
    if(url.pathname==='/mock'){
      calls++;requests.push(req.postDataJSON());
      return route.fulfill({json:{message}});
    }
    return route.abort();
  });
  for(const expected of ['현재 Bitcoin 지급이 어렵습니다. 잠시 후 다시 시도해 주세요.','출금 가능 Bitcoin을 초과했습니다.',
    'Lightning Address를 확인해 주세요.','Bitcoin 지급이 완료되었습니다.','지급 상태를 확인 중입니다. 다시 요청하지 마세요.','Bitcoin 지급을 진행하고 있습니다.']){
    message=expected;
    await page.goto('https://payout.test/payout.html');
    await page.fill('#payout-amount','1000');await page.fill('#payout-address','test@wallet.example');
    const response=page.waitForResponse('**/mock');
    await page.click('.receive');await response;
    await page.waitForFunction(text=>document.querySelector('#payout-message').textContent===text,expected);
    const body=requests.at(-1);
    assert.deepEqual(Object.keys(body).sort(),['amount_sats','idempotency_key','lightning_address']);
    key??=body.idempotency_key;
    assert.equal(body.idempotency_key,key);assert(await page.isDisabled('.receive'));
  }
  assert.equal(calls,6);
});
