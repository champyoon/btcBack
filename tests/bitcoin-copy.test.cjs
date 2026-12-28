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
          assert.equal(await page.locator('#hero-title').innerText(),'쿠팡에서 쇼핑하고,\nBitcoin을 돌려받으세요.');
          assert.equal(await page.locator('.hero-promise').textContent(),'BTCBack을 통해 평소처럼 쿠팡에서 쇼핑하세요. 제휴 수수료의 일부가 Bitcoin(sats)으로 적립됩니다.');
          assert.equal(await page.locator('.home-hero .eyebrow, .home-hero .brand-message, .home-hero .beta-note').count(),0);
          assert.equal((await page.locator('#shopping-start').innerText()).trim(),'쿠팡 쇼핑 시작하기');
          assert.equal(await page.innerText('#shopping-note'),'추가 구매 비용 없이 Bitcoin을 모아보세요.');
          assert((await page.locator('header').innerText()).includes('Shop Today. Stack Tomorrow.'));
          assert((await page.locator('footer').innerText()).includes('Shop Today. Stack Tomorrow.'));
          assert.deepEqual(await page.locator('.step-card h3').allTextContents(),['BTCBack 로그인','쿠팡에서 쇼핑','Bitcoin 적립']);
          assert.deepEqual(await page.locator('footer a').evaluateAll(links=>links.map(a=>a.getAttribute('href'))),
            ['terms.html','privacy.html','reward-policy.html','affiliate-disclosure.html','mailto:support@btcback.kr']);
          assert(await page.evaluate(()=>{
            const box=s=>document.querySelector(s).getBoundingClientRect();
            const title=document.querySelector('h1'),cta=box('#shopping-start'),flow=box('.reward-flow');
            const start=box('.flow-node'),end=box('.flow-reward');
            const steps=[...document.querySelectorAll('.step-card')].map(e=>e.getBoundingClientRect());
            const links=[...document.querySelectorAll('.policy-links a')].map(e=>e.getBoundingClientRect());
            if(title.clientHeight>2*parseFloat(getComputedStyle(title).lineHeight)+1||flow.bottom>box('.works').top)return false;
            if(innerWidth<=700)return cta.width>=innerWidth-38&&cta.bottom<=568&&box('#shopping-note').bottom<=flow.top&&
              start.right<end.left&&steps[0].bottom<steps[1].top&&steps[1].bottom<steps[2].top&&
              links[0].top===links[1].top&&links[2].top>=links[0].bottom&&links.every(a=>a.height>=44);
            return box('.hero-copy').right<flow.left&&start.bottom<end.top&&steps.every(s=>s.top===steps[0].top&&s.height<180)&&links.every(a=>a.top===links[0].top);
          }),`Home layout at ${width}px`);
          await page.screenshot({fullPage:true,path:path.join(require('node:os').tmpdir(),`btcback-home-${width}.png`)});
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
