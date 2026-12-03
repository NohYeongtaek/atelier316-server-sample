-- 관리자 도구: 작품 삭제/복구, 사용자 서버 차단.
--
-- **권한은 전부 RLS로 막는다.** 앱에서 role만 보고 버튼을 숨기는 것은 보여주기일 뿐이고,
-- 클라이언트가 API를 직접 부르면 그만이다. 여기서 막지 못하면 아무나 남의 작품을 지울 수 있다.

-- ============================================================
-- 0) 권한 상승 구멍 막기 (기존 결함 — 관리자 역할이 생기면서 실제 위험이 됐다)
-- ============================================================
-- "users update own" 정책에 컬럼 제한이 없어 본인 행의 아무 컬럼이나 바꿀 수 있었다.
--   - role = 'admin'      → 스스로 관리자가 된다
--   - payout_verified = t → 스스로 지급 대상이 된다(payouts_due에 올라와 실제로 송금됨).
--     reset_payout_verification은 계좌 정보가 바뀔 때만 돌아서 이 값만 건드리면 안 잡혔다.

create function public.is_admin () returns boolean as $$
  -- users는 본인만 읽는 정책이라 security definer로 우회해야 한다.
  select exists (
    select 1 from public.users where id = auth.uid () and role = 'admin'
  );
$$ language sql security definer stable set search_path = public;

create function public.guard_privileged_user_fields () returns trigger as $$
begin
  -- 서버 쪽(SQL Editor / service_role)에는 auth.uid()가 없다.
  -- 최초 관리자 지정 경로까지 막으면 아무도 관리자가 될 수 없다.
  if auth.uid () is null then
    return new;
  end if;

  if (
    new.role is distinct from old.role
    or new.payout_verified is distinct from old.payout_verified
    or new.banned_at is distinct from old.banned_at
    or new.banned_reason is distinct from old.banned_reason
  ) and not public.is_admin () then
    raise exception 'privileged field change not allowed';
  end if;

  return new;
end;
$$ language plpgsql security definer;

-- ============================================================
-- 1) 서버 차단 컬럼
-- ============================================================
-- 차단 범위는 "해를 끼치는 행위"만이다. 로그인과 **이미 구매한 작품 열람은 그대로** 둔다 —
-- 돈 낸 콘텐츠를 못 쓰게 만들면 환불 사유가 되고 스토어는 구매자 편을 든다.
alter table public.users
add column if not exists banned_at timestamptz,
add column if not exists banned_reason text;

-- 가드는 banned_* 컬럼이 생긴 뒤에 붙여야 한다
create trigger on_privileged_user_fields before
update on public.users for each row
execute function public.guard_privileged_user_fields ();

-- ============================================================
-- 2) 작품 삭제 상태
-- ============================================================
-- 소프트 삭제. 되돌릴 수 있어야 오조작이 사고로 남지 않는다.
alter table public.products
drop constraint if exists products_status_check;

alter table public.products add constraint products_status_check check (
  status in ('published', 'hidden', 'removed')
);

-- ============================================================
-- 3) 피드 정책 교체 — 차단된 판매자와 삭제된 작품을 제외
-- ============================================================
drop policy if exists "products read published not blocked" on public.products;

create policy "products read visible" on public.products for select using (
  status = 'published'
  and not exists (
    select 1
    from public.blocks
    where blocker_id = auth.uid ()
      and blocked_id = seller_id
  )
  -- 서버 차단된 판매자의 작품은 누구에게도 보이지 않는다
  and not exists (
    select 1
    from public.users u
    where u.id = seller_id
      and u.banned_at is not null
  )
);

-- ============================================================
-- 4) 차단된 사용자는 새로 게시하거나 신고/차단할 수 없다
-- ============================================================
create function public.is_banned () returns boolean as $$
  select exists (
    select 1 from public.users where id = auth.uid () and banned_at is not null
  );
$$ language sql security definer stable set search_path = public;

drop policy if exists "products seller manage own" on public.products;

create policy "products seller manage own" on public.products for all using (
  auth.uid () = seller_id
) with check (
  auth.uid () = seller_id
  and not public.is_banned ()
);

drop policy if exists "reports insert own" on public.reports;

create policy "reports insert own" on public.reports for insert
with check (auth.uid () = reporter_id and not public.is_banned ());

-- ============================================================
-- 5) 관리자 권한
-- ============================================================
-- 삭제된 작품을 읽을 수 있다.
-- **범위를 removed로 좁히는 게 중요하다.** RLS 정책은 OR로 합쳐지므로 무제한으로 주면
-- 관리자의 홈 피드에 숨김·삭제 작품이 전부 섞여 나온다.
create policy "products admin read removed" on public.products for select using (
  status = 'removed'
  and public.is_admin ()
);

create policy "products admin update" on public.products for update using (
  public.is_admin ()
) with check (public.is_admin ());

create policy "products admin delete" on public.products for delete using (
  public.is_admin ()
);

-- 관리자는 모든 사용자를 읽는다(차단 목록·차단 대상 조회).
create policy "users admin read" on public.users for select using (
  public.is_admin ()
);

-- 차단/해제는 다른 사람의 행을 고치는 것이므로 별도 정책이 필요하다.
-- 어떤 컬럼을 바꿀 수 있는지는 위 guard 트리거가 함께 제한한다.
create policy "users admin update" on public.users for update using (
  public.is_admin ()
) with check (public.is_admin ());
