-- 판매(다운로드) 수에서 작가 본인의 다운로드를 뺀다(2026.10.12 요청).
--
-- 작가가 자기 작품을 받아 적용해 보는 것도 purchases 행이 생겨서 sold_count가 올랐다.
-- 2026.10.12 기준 130건 중 43건이 본인 다운로드(전부 무료)였다. 판매 수는 인기순 정렬,
-- 작가 통계(조회 대비 판매), 상세 표시에 다 쓰이므로 실제 남의 다운로드만 센다.
--
-- 증가(bump)·감소(unbump) 둘 다 같은 조건을 걸어야 환불·삭제 때 짝이 맞는다.
create or replace function public.bump_sold_count () returns trigger as $$
begin
  update public.products
  set sold_count = sold_count + 1
  where id = new.product_id
    and seller_id <> new.user_id;
  return new;
end;
$$ language plpgsql security definer;

create or replace function public.unbump_sold_count () returns trigger as $$
begin
  update public.products
  set sold_count = greatest(sold_count - 1, 0)
  where id = old.product_id
    and seller_id <> old.user_id;
  return old;
end;
$$ language plpgsql security definer;

-- 백필 — 지금까지 쌓인 값을 "본인 제외 구매 수"로 다시 맞춘다.
update public.products p
set sold_count = (
  select count(*)
  from public.purchases pu
  where pu.product_id = p.id
    and pu.user_id <> p.seller_id
);
