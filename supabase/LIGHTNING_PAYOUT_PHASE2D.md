# Lightning Payout Phase 2D 운영 준비

회원 화면은 lightning-payout에 연결된다. get_payout_balance의 reservations_enabled가 true이고 출금 가능 금액이 최소 수량 이상일 때만 요청할 수 있다. 미해결 예약이 있거나 해당 탭에서 지급 결과가 불명확하면 재요청을 차단한다.
createEdgePayout은 [Phase 2C 설정](LIGHTNING_PAYOUT_PHASE2C.md)의 연결 지문과 수취처를 서버에서 읽고 지급 원금에 따라 수수료 여유분을 계산한다.
필수 설정이 누락되면 신규 예약을 거부한다. 거부 검증 중에는 지급 모드와 예약 정책을 모두 비활성으로 유지한다.
lightning-payout과 alby-payout-status는 server/payout/nwc-transport.mjs를 공유한다. 각 함수 번들에 포함된 파일의 해시와 배포 버전을 따로 대조한다.

## 계약

- POST /functions/v1/lightning-payout, Content-Type application/json, 최대 2048바이트
- Origin은 https://btcback.kr 또는 https://www.btcback.kr만 허용한다. Origin이 없거나 null이면 거부한다.
- 브라우저는 apikey에 프로젝트 공개 키, Authorization에 현재 회원의 Bearer JWT를 사용한다.
- 수량은 정수 문자열이다. 재요청할 때 동일한 UUID를 사용한다. 아래는 가상 입력이다.

```json
{"amount_sats":"1000","lightning_address":"test@wallet.example","idempotency_key":"22222222-2222-4222-8222-222222222222"}
```

게이트웨이 verify_jwt=true를 유지한다. 함수는 동일한 사용자 토큰으로 Auth /auth/v1/user와
get_payout_balance()를 호출한다. 후자는 auth.uid()와 APPROVED 상태를 확인하며 트랜잭션 동안
기존 advisory lock을 획득한다. user_id, 회원 상태, 잔액 등 추가 입력은 거부한다.
관리자도 별도 예외 없이 회원 자격이 필요하다. 1분 단위로 각 실행 인스턴스에서 인증된 회원별
10회까지만 잔액 RPC에 진입시킨다. 여러 인스턴스 간 한도는 공유되지 않는다.
기존 DB의 예약 한도, 지갑 직렬화와 키 중복 방지는 유지한다.

## 준비와 로컬 확인

Deno 2.5.6에서 다음을 실행한다. 최초 check는 공개 npm 패키지를 내려받는다.

```powershell
deno check --frozen --config supabase/functions/lightning-payout/deno.json supabase/functions/lightning-payout/index.ts
deno test --allow-net=127.0.0.1 --cached-only --frozen --config supabase/functions/lightning-payout/deno.json tests/lightning-payout-edge.test.mjs tests/lightning-payout-http.deno.mjs
npm.cmd test
node scripts/check-payout-dispatch-postgres.cjs
```

Deno의 Node 호환 모듈과 npm 의존성 버전은 함수 디렉터리의 deno.json 및 deno.lock을 사용한다.
Node 테스트는 기존 package-lock.json을 사용한다. HTTP 테스트가 허용하는 네트워크는 루프백뿐이다.
Supabase Auth, PostgREST와 지갑 응답은 테스트 대역을 사용한다. Docker 검증은 별도 임시 DB에서 실행한다.

## 배포 검토 및 승인 후 거부 동작만 확인

1. 기존 Phase 1과 2B 설치 상태를 확인한다. DB 정책 false, 지급 모드 미설정 또는 disabled, 버튼 비활성 상태를 모두 유지한다. 새 SQL은 필요 없다.
2. Supabase 기본 서버 변수 SUPABASE_URL, SUPABASE_ANON_KEY의 제공 여부만 확인한다. SUPABASE_SERVICE_ROLE_KEY는 기존 서버 RPC용이며 거부 경로에서는 읽지 않는다. 지급용 Secret은 등록하지 않는다.
3. Supabase CLI와 대상 런타임이 repo 루트 server/payout 상대 경로, 함수별 npm import, lockfile v5, node:dns/promises 및 node:https를 번들링하는지 로컬에서 확인한다. 기존 JWT 서명 방식에서 게이트웨이 통과도 별도로 검증한다. 인증 검사를 해제하지 않는다.
4. 별도 배포 승인을 받은 경우에만 저장소 루트에서 아래 명령으로 이 함수 하나만 배포한다.

```powershell
supabase functions deploy lightning-payout --project-ref <승인된-project-ref>
```

5. 승인한 운영자가 허용된 사이트의 기존 세션으로 검증한다. 토큰과 응답 원문을 공유하거나 기록하지 않는다.
   - OPTIONS 예상 204. 미인증 및 만료된 토큰은 401. 게이트웨이가 먼저 거부하면 응답 형태는 달라질 수 있다.
   - 비승인 회원은 403. 잘못된 주소·수량과 user_id를 추가한 입력은 승인 회원에게 400.
   - 유효한 승인 회원 요청은 403 payout_disabled. 동일 키 재요청도 동일하다. 503은 정책 확인 성공으로 간주하지 않는다.
   - 테스트 전후 해당 시간대의 payouts, payout_allocations, payout_attempts 변화가 없는지 읽기 전용으로 대조한다. 예약·실행 RPC를 직접 테스트하지 않는다.

## 실제 지급 전 별도 검토

기존 Phase 2C 가이드에 따라 수취처 키 고정, 지갑 승인, 수수료 한도, 지출 예산, 운영자 복구를 확인한다.
Deno에서 HTTPS 요청의 검증된 DNS 주소 고정과 TLS 호스트 검증이 실제로 동작하는지 격리 환경에서
확인하기 전에는 LNURL 경로를 열지 않는다. 로컬 테스트의 Invoice는 합성 데이터다.
실제 Edge WebSocket, Hub, PostgREST 중첩 조회, 타임아웃 및 프로세스 중단 복구도 별도로 확인한다.
기존 recoverProductionPayout은 비공개 운영자용이다. UNKNOWN과 SENDING에 대해 회원 요청으로
재송금하거나 예약을 해제하지 않는다. 예약 정책을 켜면 회원 화면의 버튼도 활성화될 수 있으므로 별도 승인 전까지 정책을 비활성으로 유지한다.

[Supabase 인증](https://supabase.com/docs/guides/functions/auth) · [함수별 의존성](https://supabase.com/docs/guides/functions/dependencies)
