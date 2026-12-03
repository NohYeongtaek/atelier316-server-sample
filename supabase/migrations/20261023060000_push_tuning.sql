-- 푸시 빈도·측정 조정(2026.10.23). 외국어 사용자가 2주간 하루 1회꼴(매일 새 작품 + 패치노트
-- 공지 + 관리자 푸시)로 받는데, 그 푸시로 다시 들어온 흔적이 없어서 줄이고 측정을 붙인다.

-- 1) 자동 패치노트 공지는 x.y.0(새 기능 버전)만 푸시한다. 버그 수정 버전(x.y.z, z>0)은
--    알림함·공지사항에만 남긴다 — payload.silent를 send-push가 보고 건너뛴다.
create or replace function public.post_release_notice (
  p_version text,
  p_platform text,
  p_title text,
  p_body text
) returns boolean as $$
declare
  nid uuid;
begin
  insert into public.release_announcements (version, platform)
  values (p_version, p_platform)
  on conflict (version) do nothing;
  if not found then
    return false;
  end if;

  insert into public.notices (title, body) values (p_title, p_body) returning id into nid;
  update public.release_announcements set notice_id = nid where version = p_version;

  insert into public.notifications (user_id, type, payload)
  select id, 'announcement', jsonb_build_object(
    'title', p_title,
    'body', p_body,
    'silent', p_version !~ '^\d+\.\d+\.0$'
  )
  from public.users;

  return true;
end;
$$ language plpgsql security definer
set search_path = '';

-- 2) 실제 알림 권한 상태. 토큰은 권한을 거부해도 발급되므로(iOS·Android 13+) fcm_token만으로는
--    알림이 실제로 뜨는지 알 수 없다. 값은 firebase_messaging의 AuthorizationStatus 이름
--    (authorized / denied / notDetermined / provisional).
alter table public.users add column push_permission text;

-- 3) 푸시를 탭해서 앱에 들어온 기록. type은 FCM data의 type(new_post, announcement,
--    daily_new_artworks 등).
create table public.push_opens (
  id bigint generated always as identity primary key,
  user_id uuid not null default auth.uid() references public.users (id) on delete cascade,
  type text,
  notification_id uuid,
  opened_at timestamptz not null default now()
);

create index push_opens_user_idx on public.push_opens (user_id);

alter table public.push_opens enable row level security;

-- 본인 기록만 넣는다. 읽기는 관리자만(집계용).
create policy "push_opens insert own" on public.push_opens
  for insert to authenticated with check (user_id = auth.uid());

create policy "push_opens admin read" on public.push_opens
  for select to authenticated using (public.is_admin());
