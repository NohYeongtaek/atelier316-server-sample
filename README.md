1인 개발·운영 중인 성경 말씀 배경화면 마켓 '아틀리에316'의 서버 코드 일부. 원본 저장소는 비공개.

- App Store: https://apps.apple.com/kr/app/id6808108442
- Google Play: https://play.google.com/store/apps/details?id=com.ruach.threeonesix.threeonesix

## 전체 구조

```
Flutter 앱 (iOS/Android)
   │  supabase-js / PostgREST (JWT)
   ▼
Supabase ── PostgreSQL (RLS · 트리거 · 함수)
   │         ├─ Edge Functions (Deno)
   │         │    verify-purchase ← 앱이 결제 직후 호출 (스토어 서버에 영수증 재검증)
   │         │    apple-webhook / google-webhook ← 스토어 환불·취소 알림
   │         │    daily-new-artworks / send-push → FCM·APNs 푸시
   │         └─ Storage
   └──▶ Cloud Run 워커 (Node + ffmpeg): 영상 원본 → H.264 mp4 · 포스터 · 미리보기
```

규모: 마이그레이션 124개 · 테이블 31개 · RLS 정책 86개 · Edge Function 19개. 이 저장소에는 그중 일부만 담았다.

## 파일별 설명

**supabase/migrations/20260813071000_admin_moderation.sql, 20260901073534_identity_verification.sql**
- 문제: `users` 본인 수정 정책에 컬럼 제한이 없어 `role='admin'`, `payout_verified=true`로 스스로 권한 상승(지급 대상 등록)이 가능했다.
- 해결: `guard_privileged_user_fields` 트리거로 막았다. 서버(service_role)는 `auth.uid()`가 없으니 통과. 계좌 변경 시 다른 트리거가 `payout_verified`를 내리는 것과 충돌해 저장이 실패해서, 막는 방향을 `false → true`만으로 좁혔다(트리거 실행 순서는 이름 알파벳 순). 뒤 파일은 이후 컬럼을 더해 확장한 최신 정의.

**20261012020000_art_requests.sql** (작품 요청 게시판)
- 문제: 사용자 글(UGC)이라 Apple 1.2 / Play 정책상 신고·차단이 필수.
- 해결: RLS로 내가 차단한 사용자·서버 차단된 사용자의 글을 빼고 읽게 하고, 쓰기는 본인 id·미차단 사용자만, 삭제는 본인 또는 관리자.

**20261012030000_sold_count_exclude_self.sql**
- 문제: 작가 본인의 무료 다운로드가 판매 수에 섞였다(구매 130건 중 43건).
- 해결: 증가·감소 트리거 양쪽에 `seller_id <> user_id` 조건을 걸어 환불 때도 짝이 맞게 하고, 기존 값은 재계산(합계 130 → 87, 불일치 0).

**20261016080000_bible_verses_search_speedup.sql, 20261016090000_bible_search_dynamic_plan.sql**
- 문제: 말씀 검색이 행마다 정규식을 돌려 50만 행을 전부 읽었고(1.4초), 인덱스 추가 뒤에도 앱(PostgREST 파라미터 호출)에서는 generic plan 때문에 한글 2글자 검색이 timeout(500).
- 해결: 전처리 값을 생성 컬럼 + `pg_trgm` GIN 인덱스로 두고(약 70ms), 검색 함수를 plpgsql 동적 SQL(`format('%L')`)로 바꿔 값마다 플랜을 새로 세웠다.

**20261023060000_push_tuning.sql, functions/daily-new-artworks, functions/_shared/fcm.ts**
- 문제: 외국인 사용자에게 하루 1회꼴로 푸시(패치노트 포함)가 가고 현지 새벽에도 도착.
- 해결: 패치노트는 `x.y.0` 버전만 푸시(나머지는 `silent`), 새 작품 알림은 현지 15:33 · 주 2회(월·목) · 해당 언어 작품이 있을 때만.

**functions/verify-purchase** — 클라이언트를 믿지 않는 결제 기록. JWT 신원, 가격·티어 일치, 스토어 서버에 영수증 직접 검증, transaction_id 중복 차단.
**functions/apple-webhook** — App Store Server Notifications V2. 환불·취소 시 소장·멤버십 회수. JWS 서명 체인은 Apple 공식 라이브러리로 검증.
**worker/** — Cloud Run 영상 변환 워커(ffmpeg). 공유 비밀 헤더로 호출 제한.

비밀값은 모두 환경변수(`Deno.env.get`, `process.env`)로만 읽는다.
