# Lightning Payout Phase 2C 운영 준비

회원 화면의 지급 버튼은 비활성 상태로 유지한다. 아래 절차는 별도 승인 이후에만 사용한다. createHandler와 reconcileAttempt는 Mock 전용이다.

## 승인 전에 검증할 항목

- Node 22.13 이상 프로젝트 지원 버전에서 내장 WebSocket과 nostr-tools 2.17.0을 사용한다. 운영 Hub 버전과 노드 백엔드를 기록한다. [NIP-47](https://github.com/nostr-protocol/nips/blob/master/47.md)의 NIP-44 v2, 23194/23195, mainnet, get_info, get_balance, pay_invoice, lookup_invoice 지원을 검증한다. NIP-04 전용 지갑은 지원하지 않는다.
- 실제 해당 버전의 outgoing 조회에서 state=settled, payment_hash, amount, fees_paid, 복구용 preimage가 제공되는지 격리된 지갑으로 확인한다. 응답이 부족하면 지급이 미해결로 남을 수 있다. 서명된 이벤트의 expiration 태그는 만료된 발행을 막는 보조 수단이다. 만료 자체를 미지급 증거로 삼지 않는다.
- **실제 Hub 버전과 LDK 수수료 정책을 검증할 때까지 지급을 비활성으로 유지한다.** [NIP-47](https://github.com/nostr-protocol/nips/blob/master/47.md)의 pay_invoice에는 수수료 상한 인자가 없다. 실제 경로 수수료 제한은 Hub가 강제한다. 잔액 여유분과 연결 예산은 이 제한을 대체하지 않는다.
- Phase 1 설치 이력, 실제 지급 이력, 정산 불일치 및 미해결 건을 검토한다. 예약 비활성 상태에서 별도 승인 후 202612120001_payout_dispatch.sql만 검토 적용한다. 일괄 push는 금지한다. 취소 안전성 Migration은 의존하지 않는다. 회원 reserve_payout 직접 실행 차단, service_role 전용 세 RPC, PostgREST 스키마 갱신, payout_attempts에서 payouts로의 내장 조회와 amount_sats::text 응답을 확인한다. 운영에서 검증된 것으로 간주하지 않는다.

## 별도 승인 후 연결 및 배포 순서

1. [Alby Hub App Connections](https://guides.getalby.com/user-guide/alby-hub/app-connections)에서 별도의 사용자 지정 NWC 연결을 만든다. 기존 BTCBack-Wallet-Status는 변경하지 않는다. get_info, get_balance, pay_invoice, lookup_invoice에 필요한 최소 권한만 부여한다. 최초에는 승인된 소액 한 건과 수수료만 감당할 예산과 짧은 유효기간을 지정한다. 자동 예산 갱신은 끄고 다른 앱의 지출도 확인한다.
2. 관리형 서버의 Secret 관리 화면에서 ALBY_PAYOUT_NWC_URL을 지급 프로세스에만 주입한다. 로그, 브라우저, 명령행, 저장소, 빌드 환경에 넣지 않는다. ALBY_PAYOUT_ALLOWED_RELAY는 승인된 wss URL 하나다. 기존 ALBY_NWC_URL에 대한 대체 경로가 없다. Supabase 서버 설정은 SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY다. HTTP 요청 본문과 헤더, Nostr 이벤트, 원본 오류, Invoice, 주소 및 preimage를 수집하지 않는다.
3. BTCBack-Payout-Test 연결만 사용한다. 안전한 별도 관리 환경에서 검토한 NWC URI 전체의 UTF-8 바이트를 줄바꿈 없이 SHA-256으로 계산해 소문자 64자리 hex를 BTCBACK_PAYOUT_NWC_SHA256에 독립 등록한다. 시작 시 현재 URI로 자동 생성하지 않는다. URI와 지문은 출력하거나 저장소에 넣지 않는다. URI 교체 시 재승인이 필요하다. get_info의 metadata.name도 BTCBack-Payout-Test와 정확히 일치해야 한다.
4. BTCBACK_PAYOUT_PROVIDERS는 서버 전용 JSON 배열이다. 형식 예시는 `[["wallet.example","<압축 공개키>"],["other.example","<압축 공개키>"]]`이다. 각 소문자 도메인에 독립적으로 확인한 mainnet 수취 노드 키(02 또는 03으로 시작하는 소문자 hex 66자리) 하나를 등록한다. 같은 도메인에서 여러 사용자명을 사용할 수 있다. Invoice에서 키를 자동 등록하지 않는다. 키가 바뀌거나 여러 노드로 분산되는 서비스는 검토 전 허용하지 않는다.
5. [Hub v1.24.10](https://github.com/getAlby/hub/blob/v1.24.10/transactions/transactions_service.go#L1287-L1288)의 [LDK 경로](https://github.com/getAlby/hub/blob/v1.24.10/lnclient/ldk/ldk.go#L630-L649)를 기준으로 요청마다 원금 msats의 1% 올림과 10,000 msats 중 큰 값을 수수료 여유분으로 잡는다. 기존 RPC의 p_fee_cap_msats에 이 값을 전달한다. 회원에게는 원금만 배정하고 지갑에는 원금과 여유분의 합이 필요하다. 연결 예산은 별도로 확인한다. BTCBACK_PAYOUT_MAX_SATS와 BTCBACK_PAYOUT_FEE_CAP_MSATS는 새 코드에서 무시한다. 이전 버전의 사용 여부와 롤백 계획을 확인한 후 삭제할 수 있다.
6. 서버의 createEdgePayout과 createProductionHandler()는 위 설정을 읽는다. 테스트용 createHandler를 운영에 사용하지 않는다. NODE_ENV=production, BTCBACK_DEPLOYMENT=production, CI 및 NODE_TEST_CONTEXT 미설정이 필요하다. BTCBACK_PAYOUT_MODE 미설정 또는 disabled로 배포한다. lookup은 운영자 복구만 허용한다.
7. 별도 지급 승인 전에는 live 모드, DB 예약 정책과 회원 버튼을 비활성으로 유지한다. 활성화하면 APPROVED 회원 전체가 대상이다. 첫 지급 시 기존 Reward 원금, 예약, 원장, 수취 금액, 지갑 출금 및 실제 수수료를 대조한다. 불일치 또는 미해결이면 즉시 중단한다. 같은 요청을 새 키로 반복하지 않는다.

## 장애 대응 및 복구

긴급 중단 시 신규 요청을 차단하고 예약 정책을 비활성화한다. 모든 워커를 lookup 또는 disabled로 재시작한다. 유출이 의심되면 Hub에서 송금 연결을 즉시 철회한다. 이미 전달한 요청은 취소된다고 가정하지 않는다. 별도 보안 절차로 기존 결제를 조회할 수 있어야 한다.

권한 있는 운영자가 다음 읽기 전용 조회로 미해결 건을 확인한다. 회원 API로 노출하지 않는다.

```sql
select p.id, p.status, p.created_at, a.status as attempt_status, a.updated_at
from public.payouts p
left join public.payout_attempts a on a.payout_id=p.id
where p.status in ('RESERVED','SENDING','UNKNOWN')
order by p.created_at;
```

- RESERVED는 시도 기록, Invoice, 해시가 없고 전송하지 않은 사실을 확인한 후에만 기존 cancel_reserved_payout 절차를 사용한다.
- SENDING 또는 UNKNOWN은 전역 지갑을 잠근다. 원래 지갑과 DB를 연결한 비공개 운영자 워커에서 handler.mjs의 recoverProductionPayout(payoutId)를 호출한다. 이 함수는 조회 결과에 따라 DB에 성공을 기록할 수 있다. 공개 HTTP 라우트로 노출하지 않는다. 다른 지갑으로 교체하기 전에 기존 건을 해소한다.
- 조회는 원장과 시도의 일치 여부, 기존 BOLT11 및 금액, outgoing settled와 preimage를 확인한다. 일치할 때만 기존 finish_payout_dispatch로 기록한다. 미확인, 시간 초과, PAYMENT_FAILED, NOT_FOUND, 결과 쓰기 실패는 보류한다. 반환값이 UNKNOWN이어도 DB는 SENDING 또는 이미 성공 상태일 수 있으므로 다시 조회한다. 인보이스 재발급과 재송금은 금지한다.
- 미지급이 확실한 로컬 전송 전 실패만 자동 해제한다. 지급 완료 시 payout_attempts.fee_paid_msats에 실제 수수료를 기록한다. 원금에서 재현한 여유분보다 크면 payout_fee_overrun 경고에 여유분, 실제 수수료, 초과분만 기록한다. 복구 조회에서도 경고가 반복될 수 있다. 성공 처리를 유지하고 재송금하지 않는다. 자동 중단이나 알림은 없으므로 운영자가 즉시 신규 지급을 중단하고 지갑 정책을 재검토한다. 결과 불명 시 기존 조회 복구 절차를 따른다.

## 로컬 검증

`node --test tests/payout-alby.test.mjs tests/payout-dispatch.test.mjs`, `npm.cmd test`, `node scripts/check-payout-dispatch-postgres.cjs`를 사용한다. 합성 키 및 메모리 릴레이와 임시 PostgreSQL만 사용한다. 실제 Hub 연결, 운영 PostgREST, Alby 지출 한도 강제는 이 테스트의 검증 범위 밖이다.
