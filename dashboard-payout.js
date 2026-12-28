(() => {
  'use strict';
  const get = id => document.getElementById(id);
  const amount = get('payout-amount');
  const address = get('payout-address');
  const max = get('payout-max');
  const retry = get('payout-retry');
  const message = get('payout-message');
  const receive = document.querySelector('.receive');
  const complete = get('payout-complete');
  const processing = get('payout-processing');
  const receipt = get('payout-receipt');
  const hint = get('processing-hint');
  const initialHint = hint.textContent;
  let hintTimer;
  const payoutPath = 'https://pqlombgqscbacjkudirl.supabase.co/functions/v1/lightning-payout';
  const notice = get('payout-notice');
  const progress = 'Bitcoin 지급을 진행하고 있습니다.';
  const unknown = '지급 결과를 확인하고 있습니다. 중복 요청하지 마세요.';
  const failure = '현재 Bitcoin 지급이 어렵습니다. 잠시 후 다시 시도해 주세요.';
  const success = 'Bitcoin 지급이 완료되었습니다.';
  const login = '로그인 상태를 확인해 주세요.';
  const rejected = new Set(['출금 가능 Bitcoin을 초과했습니다.', 'Lightning Address를 확인해 주세요.']);
  const pendingSlot = id => 'btcback-payout-unresolved-' + id;
  const format = sats => sats.toLocaleString('ko-KR') + ' sats';
  const addressPattern = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}@[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$/;
  let revision = 0, member = null, available = 0n, minimum = 0n;
  let completedMember = null;

  complete.addEventListener('cancel', event => {
    if (!processing.hidden) event.preventDefault();
  });
  function showProcessing(requested) {
    receipt.hidden = true;
    processing.hidden = false;
    get('requested-sats').textContent = format(requested);
    complete.setAttribute('aria-labelledby','processing-title');
    complete.setAttribute('aria-describedby','requested-sats processing-description processing-hint');
    complete.showModal();
    hintTimer = setTimeout(() => {
      hint.textContent = '지급 처리가 진행 중입니다. 잠시만 기다려 주세요.';
    }, 10000);
  }
  function stopProcessing() {
    clearTimeout(hintTimer);
    processing.hidden = true;
    hint.textContent = initialHint;
    get('requested-sats').textContent = '';
  }

  function error(input, target, text) {
    input.setAttribute('aria-invalid', String(Boolean(text)));
    get(target).textContent = text;
  }
  function validateAmount() {
    const value = amount.value;
    let text = '';
    if (!/^[0-9]{1,30}$/.test(value) || BigInt(value) === 0n) text = '1 이상의 정수를 입력해 주세요.';
    else if (BigInt(value) > available) text = '출금 가능 Bitcoin을 초과했습니다.';
    else if (BigInt(value) < minimum) text = '최소 출금 수량보다 적습니다.';
    else if (BigInt(value) > BigInt(Number.MAX_SAFE_INTEGER)) text = '출금 수량을 확인해 주세요.';
    error(amount, 'amount-error', text);
  }
  function validateAddress() {
    const value = address.value.trim();
    error(address, 'address-error', !value ? 'Lightning Address를 입력해 주세요.'
      : value.length > 254 || !addressPattern.test(value) ? 'Lightning Address 형식을 확인해 주세요.' : '');
  }
  for (const event of ['input','blur']) {
    amount.addEventListener(event, validateAmount);
    address.addEventListener(event, validateAddress);
  }
  max.addEventListener('click', () => {
    amount.value = available.toString();
    validateAmount();
  });
  retry.addEventListener('click', () => { if (member) void load(member); });

  // The dispatch response confirms the exact request but carries no amount.
  // Only corroborate a success response with the member's read-only ledger.
  async function confirmedAmount(session, requested) {
    const url = new URL('/rest/v1/payouts', ADMIN_SUPABASE_URL);
    url.search = new URLSearchParams({
      select:'user_id,status,amount_sats', user_id:'eq.' + session.user.id,
      status:'eq.SUCCEEDED', order:'completed_at.desc.nullslast,id.desc', limit:'1'
    });
    const response = await fetch(url, {
      headers:{apikey:ADMIN_SUPABASE_KEY,Authorization:'Bearer ' + session.access_token},
      redirect:'error',cache:'no-store',signal:AbortSignal.timeout(10000)
    });
    if (!response.ok) throw Error();
    const rows = await response.json();
    if (!Array.isArray(rows) || rows.length !== 1 || rows[0]?.user_id !== session.user.id ||
        rows[0].status !== 'SUCCEEDED' || String(rows[0].amount_sats) !== String(requested)) throw Error();
    return parseSats(String(rows[0].amount_sats));
  }

  receive.addEventListener('click', async () => {
    if (receive.disabled || !member) return;
    validateAmount();
    validateAddress();
    if (amount.getAttribute('aria-invalid')==='true' || address.getAttribute('aria-invalid')==='true') return;
    const current = revision;
    receive.disabled = true;
    message.textContent = progress;
    const payload = {amount_sats:Number(amount.value),lightning_address:address.value.trim()};
    const pending = pendingSlot(member);
    let submitted = false;
    try {
      const {data,error} = await window.BTCBackMember.getSession();
      if (current!==revision) return;
      const session=data?.session;
      if (error || session?.user?.id!==member || !session.access_token ||
          (session.expires_at != null && session.expires_at <= Date.now()/1000)) {
        reset();
        message.textContent = login;
        return;
      }
      // Persist only an opaque digest and UUID. No address or credentials in storage.
      const bytes = new TextEncoder().encode(JSON.stringify([member,{...payload,amount_sats:String(payload.amount_sats)}]));
      const digest = await crypto.subtle.digest('SHA-256',bytes);
      if (current!==revision) return;
      const slot = 'btcback-payout-' + Array.from(new Uint8Array(digest)).join('.');
      if (sessionStorage.getItem(pending)) {
        message.textContent = unknown;
        return;
      }
      payload.idempotency_key = sessionStorage.getItem(slot) || crypto.randomUUID();
      const completed = slot + '-completed';
      if (sessionStorage.getItem(completed) === payload.idempotency_key) {
        message.textContent = '이미 지급 완료된 요청입니다. My BTCBack에서 지급 내역을 확인해 주세요.';
        return;
      }
      sessionStorage.setItem(slot,payload.idempotency_key);
      // Lock before sending. A lost response must survive a reload in this tab.
      sessionStorage.setItem(pending,payload.idempotency_key);
      submitted = true;
      amount.disabled = address.disabled = max.disabled = true;
      showProcessing(payload.amount_sats);
      const response=await fetch(payoutPath,{method:'POST',redirect:'error',cache:'no-store',
        headers:{apikey:ADMIN_SUPABASE_KEY,Authorization:'Bearer '+session.access_token,'Content-Type':'application/json'},
        body:JSON.stringify(payload),signal:AbortSignal.timeout(30000)});
      const result=await response.json().catch(()=>null);
      // A generic HTTP 200 failure can also be FAILED. Only a confirmed
      // cancellation of this exact request permits a new key on the next click.
      if (result?.status==='CANCELLED' && Object.keys(result).length===2 &&
          (([200,503].includes(response.status) && result.message===failure) ||
           (response.status===400 && result.message==='Lightning Address를 확인해 주세요.')) &&
          sessionStorage.getItem(pending)===payload.idempotency_key &&
          sessionStorage.getItem(slot)===payload.idempotency_key) {
        sessionStorage.removeItem(slot);
        sessionStorage.removeItem(pending);
        if (current!==revision) return;
        amount.disabled = address.disabled = max.disabled = receive.disabled = false;
        message.textContent = '지급이 취소되었습니다. ' + result.message;
        return;
      }
      const messageOnly = typeof result?.message==='string' && Object.keys(result).length===1;
      if (response.status===200 && messageOnly && result.message===success) {
        const paid = await confirmedAmount(session, payload.amount_sats);
        if (sessionStorage.getItem(pending)!==payload.idempotency_key ||
            sessionStorage.getItem(slot)!==payload.idempotency_key) throw Error();
        sessionStorage.setItem(completed, payload.idempotency_key);
        sessionStorage.removeItem(pending);
        completedMember = session.user.id;
        if (current!==revision) return;
        message.textContent = success;
        get('completed-sats').textContent = format(paid);
        get('completed-btc').textContent = `${paid / 100000000n}.${String(paid % 100000000n).padStart(8,'0')} BTC`;
        stopProcessing();
        receipt.hidden = false;
        complete.setAttribute('aria-labelledby','complete-title');
        complete.setAttribute('aria-describedby','completed-sats completed-btc complete-description');
        receipt.querySelector('a').focus();
        return;
      }
      let text = unknown;
      if (response.status===403 && result?.error==='payout_disabled') text=notice.textContent;
      else if (response.status===401 || response.status===403) text=login;
      else if (response.status===400 && messageOnly && rejected.has(result.message)) text=result.message;
      else if (response.status===200 && messageOnly && result.message===failure) text=failure;
      if (text!==unknown && sessionStorage.getItem(pending)===payload.idempotency_key) {
        // Keep the key for a replay of an already settled payout.
        sessionStorage.removeItem(pending);
      }
      if (current!==revision) return;
      if (text===login) reset();
      message.textContent=text;
    } catch {
      if (current===revision) message.textContent=submitted?unknown:failure;
    } finally {
      if (current===revision && !processing.hidden) {
        stopProcessing();
        complete.close();
        message.focus();
      }
    }
  });

  function reset() {
    ++revision;
    stopProcessing();
    receipt.hidden = true;
    complete.close();
    get('completed-sats').textContent = get('completed-btc').textContent = '';
    member = null;
    notice.hidden = true;
    receive.disabled = true;
    available = minimum = 0n;
    amount.disabled = address.disabled = max.disabled = retry.hidden = true;
    amount.value = address.value = message.textContent = get('payout-limit').textContent = '';
    get('payout-maximum').textContent = '';
    get('available-sats').textContent = get('pending-sats').textContent = '-';
    error(amount, 'amount-error', '');
    error(address, 'address-error', '');
  }
  function parseSats(value) {
    if (typeof value !== 'string' || !/^[0-9]{1,30}$/.test(value)) throw Error();
    return BigInt(value);
  }
  async function load(userId) {
    reset();
    member = userId;
    if (userId !== completedMember) completedMember = null;
    const current = revision;
    message.textContent = '잔액을 확인하고 있습니다.';
    try {
      const { data, error } = await window.BTCBackMember.getSession();
      if (current !== revision) return;
      const session = data?.session;
      if (error || !userId || session?.user?.id !== userId || !session.access_token ||
          (session.expires_at != null && session.expires_at <= Date.now()/1000)) throw Error();
      const response = await fetch(ADMIN_SUPABASE_URL + '/rest/v1/rpc/get_payout_balance', {
        method:'POST', cache:'no-store', redirect:'error', signal:AbortSignal.timeout(10000),
        headers:{ apikey:ADMIN_SUPABASE_KEY, Authorization:'Bearer ' + session.access_token, 'Content-Type':'application/json' },
        body:'{}'
      });
      if (!response.ok) throw Error();
      const result = await response.json();
      if (current !== revision) return;
      const free = parseSats(result.available_sats);
      const pending = parseSats(result.pending_sats);
      const limit = parseSats(result.minimum_sats);
      if (!limit) throw Error();
      available = free;
      minimum = limit;
      get('available-sats').textContent = format(free);
      get('pending-sats').textContent = format(pending);
      const maximum = '최대 ' + format(free);
      get('payout-maximum').textContent = maximum;
      get('payout-limit').textContent = '최소 ' + format(limit) + ' · ' + maximum;
      message.textContent = free < limit ? '잔액이 최소 출금 수량보다 적어 출금할 수 없습니다.' : '';
      if (sessionStorage.getItem(pendingSlot(userId)) ||
          (result.reserved_sats !== undefined && parseSats(result.reserved_sats)>0n)) {
        message.textContent = unknown;
        return;
      }
      // A visibility or token refresh must not reopen the form after success.
      if (userId === completedMember) {
        message.textContent = success;
        return;
      }
      notice.hidden = result.reservations_enabled===true;
      amount.disabled = address.disabled = false;
      max.disabled = free === 0n;
      receive.disabled = result.reservations_enabled!==true || free<limit;
    } catch {
      if (current !== revision) return;
      message.textContent = '잔액을 불러올 수 없습니다. 잠시 후 다시 시도해 주세요.';
      retry.hidden = false;
    }
  }
  window.BTCBackPayout = { load, reset };
})();
