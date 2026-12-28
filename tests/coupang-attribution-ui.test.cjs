const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
  try {
    const page = await browser.newPage({ timezoneId: 'America/Los_Angeles' });
    await page.addInitScript(() => { Date.now = () => Date.parse('2026-09-09T01:38:25Z'); });
    let mode = 'failure', calls = 0, release;
    const short = 'https://link.coupang.com/a/test';
    await page.route('**/*', async route => {
      const url = route.request().url();
      if (url === 'https://btcback.test/common.css') return route.fulfill({ contentType: 'text/css', body: fs.readFileSync(path.join(__dirname, '../common.css'), 'utf8') });
      if (url === 'https://btcback.test/shopping.html') return route.fulfill({ contentType: 'text/html', body: fs.readFileSync(path.join(__dirname, '../shopping.html'), 'utf8') });
      if (url === 'https://btcback.test/coupang-attribution.js') return route.fulfill({ contentType: 'text/javascript', body: fs.readFileSync(path.join(__dirname, '../coupang-attribution.js'), 'utf8') });
      if (url === 'https://btcback.test/partner-selector.js?v=cards') return route.fulfill({ contentType: 'text/javascript', body: fs.readFileSync(path.join(__dirname, '../partner-selector.js'), 'utf8') });
      if (url === short) return route.fulfill({ contentType: 'text/html', body: '<p>Mock destination</p>' });
      if (url.includes('/functions/v1/coupang-deeplink')) {
        calls++;
        assert.deepEqual(route.request().postDataJSON(), { coupangUrl: 'https://www.coupang.com/' });
        if (mode === 'delayed') await new Promise(resolve => { release = resolve; });
        return route.fulfill({ status: mode === 'failure' ? 502 : 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify({ success: mode !== 'failure', shortenUrl: mode === 'unsafe' ? 'https://evil.test' : short, landingUrl: 'https://link.coupang.com/re/AFFSDP?subid=btcback_test_001' }) });
      }
      return route.abort();
    });
    await page.goto('https://btcback.test/shopping.html');
    assert.equal(await page.locator('h1').innerText(),'어디에서 쇼핑하시겠어요?');
    assert.deepEqual(await page.locator('.partner-title').allInnerTexts(),['쿠팡','Trip.com']);
    assert.deepEqual(await page.locator('.reward-label').allInnerTexts(),['구매 실적 확인 후 Bitcoin 적립','Bitcoin 적립 지원 확인 중']);
    assert.equal(await page.locator('[role="tab"], .upcoming a, .upcoming button, main iframe').count(),0);
    assert.deepEqual(await page.locator('.upcoming li').evaluateAll(items=>items.map(e=>e.firstChild.textContent.trim())),
      ['iHerb','OliveYoung','LEGO','Agoda','Booking.com','11번가']);
    assert.equal(await page.locator('.upcoming span:text-is("준비 중")').count(),6);
    assert.deepEqual(await page.locator('footer a').evaluateAll(links=>links.map(a=>a.getAttribute('href'))),
      ['terms.html','privacy.html','reward-policy.html','affiliate-disclosure.html','mailto:support@btcback.kr']);
    const trip = page.locator('#trip-link');
    const src = new URL(await trip.getAttribute('href'));
    assert.equal(src.origin + src.pathname,'https://kr.trip.com/hotels/w/home');
    assert.deepEqual(Object.fromEntries(src.searchParams),{Allianceid:'10473870',SID:'330569310',trip_sub1:'260909103825',trip_sub3:'SB19739155'});
    await page.evaluate(() => { Date.now = () => Date.parse('2026-09-10T01:38:25Z'); });
    await page.context().route('https://kr.trip.com/**',route=>route.fulfill({body:'Mock destination'}));
    const [popup] = await Promise.all([page.waitForEvent('popup'),trip.click()]);
    assert.equal(popup.url(),src.href);
    await popup.close();
    for (const width of [320,390,768,1440]) {
      await page.setViewportSize({width,height:900});
      assert(await page.evaluate(()=>{
        const box = s=>document.querySelector(s).getBoundingClientRect();
        const a=box('#panel-coupang'),b=box('#panel-trip'),ad=box('.disclosure');
        const cols=s=>new Set([...document.querySelectorAll(s)].map(e=>e.getBoundingClientRect().left)).size;
        const mobile=innerWidth<=700;
        return document.documentElement.scrollWidth<=innerWidth && ad.top>=box('#coupang-no-subid-prepare').bottom &&
          (mobile ? a.bottom<b.top && cols('.policy-links a')===2 : a.top===b.top && a.right<b.left) &&
          cols('.upcoming li')===(mobile?2:3) && ['#coupang-no-subid-prepare','#trip-link'].every(s=>box(s).width>=a.width-64 && box(s).height>=44);
      }), 'shop layout '+width);
      await page.screenshot({fullPage:true,path:path.join(require('node:os').tmpdir(),'btcback-shop-'+width+'.png')});
    }
    // Retain regression coverage for the archived comparison UI.
    await page.locator('#coupang-legacy-tests').evaluate(e=>{e.hidden=false;});
    assert.equal(await page.locator('#panel-coupang a:not(#coupang-anchor-link):not(#coupang-no-subid-link):not(#coupang-test-d a), #panel-coupang img:not(#coupang-test-d img), #panel-coupang iframe, .standalone-banner').count(), 0);
    assert.equal(await page.locator('#coupang-anchor-link').getAttribute('href'), null);
    assert.equal(await page.locator('#panel-coupang button').count(), 3);
    assert.ok((await page.locator('#panel-coupang .disclosure').textContent()).includes('이에 따른 일정액의 수수료를 제공받습니다.'));
    for (const nextMode of ['failure', 'unsafe']) {
      mode = nextMode;
      await page.locator('#coupang-entry').click();
      await page.waitForFunction(() => !document.getElementById('coupang-entry').disabled);
      assert.ok((await page.locator('#coupang-entry-status').textContent()).length > 0);
      assert.equal(page.url(), 'https://btcback.test/shopping.html');
    }
    mode = 'delayed';
    await page.locator('#coupang-entry').click();
    await page.waitForFunction(() => document.getElementById('coupang-entry').disabled);
    await page.evaluate(() => document.getElementById('coupang-entry').dispatchEvent(new MouseEvent('click')));
    assert.equal(calls, 3);
    while (!release) await new Promise(resolve => setTimeout(resolve, 10));
    release();
    await page.waitForURL(short);
    assert.equal(calls, 3);
    console.log('PASS home deeplink CTA: responsive widths, fixed body, failure/retry, unsafe URL denial, duplicate prevention and shortenUrl navigation');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
