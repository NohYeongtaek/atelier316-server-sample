-- 작품 요청 게시판(2026.10.12) — 구매자가 "이 구절로 이런 분위기의 배경화면이 있으면
-- 좋겠다"를 남기면 작가가 보고 만든다. 수요(구매자)와 공급(작가)을 직접 잇는다.
--
-- UGC라 Apple 1.2 / Play UGC 정책상 신고·차단이 필수 — 댓글(20260918050000)과 같은 기준:
-- 차단한 사용자·서버 차단된 사용자의 글은 안 보이고, 서버 차단된 사용자는 못 쓴다.
-- 삭제는 본인 또는 관리자만.
create table public.art_requests (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (id) on delete cascade,
  body text not null check (char_length(body) between 1 and 300),
  created_at timestamptz not null default now()
);

create index art_requests_created_idx on public.art_requests (created_at desc);

alter table public.art_requests enable row level security;

create policy "art_requests read visible" on public.art_requests for select using (
  not exists (
    select 1
    from public.blocks
    where blocker_id = auth.uid ()
      and blocked_id = art_requests.user_id
  )
  and not exists (
    select 1
    from public.users u
    where u.id = art_requests.user_id
      and u.banned_at is not null
  )
);

create policy "art_requests insert own" on public.art_requests for insert
with check (auth.uid () = user_id and not public.is_banned ());

create policy "art_requests delete own or admin" on public.art_requests for delete using (
  auth.uid () = user_id
  or public.is_admin ()
);

-- 요청 글도 신고 대상
alter table public.reports drop constraint reports_target_type_check;
alter table public.reports add constraint reports_target_type_check
  check (target_type = any (array['product', 'user', 'comment', 'request']));
