const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root = path.join(__dirname, '..');
(async () => {
  const browser = await chromium.launch({executablePath:process.env.CHROME_PATH,headless:true});
  try {
    const page = await browser.newPage();
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.hostname === 'cdn.jsdelivr.net') return route.fulfill({contentType:'application/javascript',body:`window.supabase={createClient:()=>({auth:{getSession:async()=>({data:{session:{}}}),getUser:async()=>({data:{user:{id:'demo',email_confirmed_at:'2026-09-09'}}}),onAuthStateChange:()=>{}},from:t=>t==='rewards'?{select:()=>{const q={eq:()=>q,order:()=>q,range:async()=>({data:[],count:0,error:null})};return q;}}:({select:()=>({eq:()=>({maybeSingle:async()=>({data:{member_status:'APPROVED'}})})})})})};`});
      if (url.hostname !== 'btcback.test') return route.abort();
      const file = url.pathname.slice(1);
      if (file === 'admin-config.js') return route.fulfill({contentType:'application/javascript',body:'const ADMIN_SUPABASE_URL="https://pqlombgqscbacjkudirl.supabase.co";const ADMIN_SUPABASE_KEY="sb_publishable_test";'});
      return route.fulfill({contentType:file.endsWith('.js')?'application/javascript':file.endsWith('.css')?'text/css':'text/html',body:fs.readFileSync(path.join(root,file))});
    });
    for (const name of ['index','dashboard']) {
      const html = fs.readFileSync(path.join(root,name+'.html'),'utf8');
      assert(!html.includes('Shop. Earn sats. Stack Bitcoin.'));
      for (const width of [320,390,768,1440]) {
        await page.setViewportSize({width,height:1000});
        await page.goto('https://btcback.test/'+name+'.html');
        await page.waitForSelector(name === 'index' ? '.hero-promise' : '.brand-message');
        assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
        if (name === 'index') {
          assert.equal(await page.locator('#hero-title').textContent(),'평소처럼 쇼핑하세요. Bitcoin은 따라옵니다.');
          assert.equal(await page.locator('.hero-promise').innerText(),'BTCBack에서 쿠팡으로 이동해 쇼핑하면,\n구매 확인 후 Bitcoin Reward가 자동으로 쌓입니다.');
          assert.equal(await page.locator('.home-hero .eyebrow, .home-hero .brand-message, .home-hero .beta-note').count(),0);
          assert.equal(await page.locator('#shopping-start').innerText(),'쇼핑 시작하기 →');
          assert((await page.locator('header').innerText()).includes('Shop Today. Stack Tomorrow.'));
          assert((await page.locator('footer').innerText()).includes('Shop Today. Stack Tomorrow.'));
          assert.deepEqual(await page.locator('.step-number').allTextContents(),['01 / LOGIN','02 / SHOP','03 / EARN BITCOIN']);
          assert(await page.locator('.hero-promise').evaluate(e=>{const range=document.createRange();range.selectNodeContents(e);const a=range.getBoundingClientRect(),b=e.parentElement.getBoundingClientRect();return Math.abs(a.x+a.width/2-b.x-b.width/2)<1;}));
          assert(await page.locator('.step-number').nth(1).evaluate(e=>{const range=document.createRange();range.selectNodeContents(e);const a=range.getBoundingClientRect(),b=e.parentElement.getBoundingClientRect();return a.left>=b.left && a.right<=b.right;}));
        } else {
          assert.equal(await page.locator('.brand-message').innerText(),'Shop. Earn Bitcoin.');
          assert.equal(await page.locator('#earned-title').innerText(),'Bitcoin Earned · 누적 적립');
          await page.waitForFunction(()=>document.querySelector('[data-field="total_sats_earned"]').textContent==='0');
          assert.match(await page.locator('.earned-balance .sats-total').innerText(),/0\s+sats/);
          assert((await page.locator('main').innerText()).includes('0.00000000 BTC'));
          assert.equal(await page.locator('.demo-badge').count(),0);
        }
        if (width===390 || width===1440) await page.screenshot({path:path.join(require('node:os').tmpdir(),`btcback-copy-${name}-${width}.png`)});
      }
    }
    assert(fs.readFileSync(path.join(root,'reward-policy.html'),'utf8').includes('지급할 sats 수량'));
    console.log('PASS Bitcoin concept copy, real empty-state sats/BTC quantities and 320/390/768/1440 layout');
  } finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
