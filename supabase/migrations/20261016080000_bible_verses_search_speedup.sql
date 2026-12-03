-- 단어 검색 속도 개선(2026.10.16). search_bible_verses_normalized가 행마다
-- regexp_replace(부호 제거)를 한 뒤 정규식을 비교해서 인덱스를 못 타고 50만 행
-- (15개 언어)을 매번 다 훑었다 — 말씀 검색 단어 1.4초, 홈 피드 searchWithin 2.3초.
--
-- 부호를 미리 뗀 search_text를 생성 컬럼으로 두고 pg_trgm GIN 인덱스를 건다
-- (pg_trgm은 ~* 정규식도 인덱스로 거른다). 부호 범위는 Dart _diacritics와 같다.
-- 함수 시그니처는 그대로 둔다 — 이미 배포된 앱이 같은 인자로 부르므로
-- diacritics_pattern은 받기만 하고 쓰지 않는다.
create extension if not exists pg_trgm with schema extensions;

alter table bible_verses
  add column search_text text generated always as (
    regexp_replace(
      book_name || ' ' || text,
      '[֑-ׇֽֿׁׂًׅׄ-ٰٕ]',
      '', 'g')
  ) stored;

create index bible_verses_search_trgm_idx
  on bible_verses using gin (search_text extensions.gin_trgm_ops);

-- 홈 피드 searchWithin(book_code + chapter로 좁힘)용. pkey는 translation_id가
-- 맨 앞이라 이 조건엔 안 맞았다.
create index bible_verses_book_chapter_idx on bible_verses (book_code, chapter);

create or replace function search_bible_verses_normalized(
  diacritics_pattern text,
  match_pattern text,
  target_lang text default null,
  book_codes text[] default null,
  target_chapters int[] default null,
  result_limit int default 50,
  result_offset int default 0
)
returns setof bible_verses
language sql
stable
as $$
  select *
  from bible_verses
  where (target_lang is null or lang = target_lang)
    and (book_codes is null or book_code = any(book_codes))
    and (target_chapters is null or chapter = any(target_chapters))
    and search_text ~* match_pattern
  order by book_order, chapter, verse
  limit result_limit offset result_offset;
$$;
