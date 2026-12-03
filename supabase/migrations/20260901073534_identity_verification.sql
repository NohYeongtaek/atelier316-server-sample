-- 국내계좌(bank_kr) 정산 인증을 "예금주 조회 대조"에서 "본인인증 + 예금주 대조"로 강화한다.
--
-- 지금까지는 예금주 조회(포트원 /vbanks/holder)가 판매자가 직접 타이핑한 예금주명과
-- 대조하는 것뿐이었다 — 앱이 판매자의 실명을 따로 받은 적이 없어서, "계좌에 적힌 이름이
-- 맞는지"는 확인해도 "그게 진짜 이 사람 계좌인지"는 증명하지 못했다(backend-design.md §5.1).
-- 포트원 본인인증(휴대폰, 다날 등)으로 검증된 실명을 서버가 직접 받아서 저장해두고,
-- 예금주 조회 결과를 이 검증된 이름과 대조하도록 바꾼다 — 판매자가 스스로 타이핑한
-- 텍스트가 아니라 통신사가 확인해준 이름과 비교하는 것으로 신뢰 수준을 올린다.
--
-- 저장하는 실명은 계좌 정보(payout_account)와 같은 민감도의 개인정보라 users에 같이 둔다
-- (본인만 읽는 기존 RLS 그대로 적용됨, 별도 정책 불필요).
alter table public.users
add column identity_verified_name text,
add column identity_verified_at timestamptz,
add column identity_verification_imp_uid text;

comment on column public.users.identity_verified_name is
  '포트원 본인인증으로 확인된 실명. 계좌 예금주명 대조용 — 화면에는 노출하지 않는다(클라이언트는 인증 여부만 본다).';

comment on column public.users.identity_verification_imp_uid is
  '재사용(다른 계정이 같은 인증 결과를 훔쳐 쓰는 것) 방지용 — verify-purchase의 iap_transaction_id 유니크와 같은 이유.';

-- 같은 인증 건이 두 계정에 동시에 쓰이는 것을 DB 레벨에서도 막는다
-- (서버 코드가 먼저 막지만, verify-purchase 사례처럼 경합 상황의 최종 방어선은 항상 DB 제약이었다).
create unique index users_identity_verification_imp_uid_key
  on public.users (identity_verification_imp_uid)
  where identity_verification_imp_uid is not null;

-- ============================================================
-- guard_privileged_user_fields를 이 세 컬럼도 막도록 확장한다.
--
-- "users update own"(auth.uid() = id) 정책은 컬럼 제한이 없어서, 이 가드가 없으면
-- 클라이언트가 본인 행에 identity_verified_name을 그냥 직접 써넣어(예: 아무 이름이나)
-- 오늘 만든 서버 검증을 통째로 우회할 수 있다 — payout_verified/role/banned_*를
-- 막던 것과 똑같은 이유(CLAUDE.md "컬럼 제한 없는 정책은 자기 권한 승격 구멍").
create or replace function public.guard_privileged_user_fields () returns trigger as $$
begin
  -- 서버 쪽(SQL Editor / service_role)에는 auth.uid()가 없다.
  if auth.uid () is null then
    return new;
  end if;

  if (
    new.role is distinct from old.role
    -- false → true 만 막는다. true → false(검증 해제)는 트리거가 정상적으로 하는 일.
    or (new.payout_verified and not old.payout_verified)
    or new.banned_at is distinct from old.banned_at
    or new.banned_reason is distinct from old.banned_reason
    or new.identity_verified_name is distinct from old.identity_verified_name
    or new.identity_verified_at is distinct from old.identity_verified_at
    or new.identity_verification_imp_uid is distinct from old.identity_verification_imp_uid
  ) and not public.is_admin () then
    raise exception 'privileged field change not allowed';
  end if;

  return new;
end;
$$ language plpgsql security definer;
