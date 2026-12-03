-- 20261016080000에서 트라이그램 인덱스를 건 뒤 앱(PostgREST)에서 한글 단어 검색이
-- 3초 타임아웃(anon statement_timeout)으로 500이 났다(2026.10.16). PostgREST는 인자를
-- 파라미터로 넘겨서 플래너가 검색어를 모른 채 generic plan을 세우는데, 그 플랜이
-- 트라이그램 인덱스를 고른다 — "사랑"처럼 3글자 미만은 트라이그램이 안 나와 인덱스가
-- 50만 행을 전부 후보로 내놓고 재검사(5.7초). `$2 is null or lang = $2` 꼴도 lang
-- 인덱스를 못 타게 했다.
--
-- 동적 SQL로 값을 리터럴(%L — 따옴표 이스케이프)로 박아 매번 실제 검색어를 보고
-- 플랜을 세우게 한다. 시그니처는 그대로(배포된 앱 호환), diacritics_pattern은 안 씀.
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
language plpgsql
stable
as $$
begin
  return query execute format(
    'select * from bible_verses where search_text ~* %L %s %s %s '
    'order by book_order, chapter, verse limit %s offset %s',
    match_pattern,
    case when target_lang is null then ''
      else format('and lang = %L', target_lang) end,
    case when book_codes is null then ''
      else format('and book_code = any(%L::text[])', book_codes) end,
    case when target_chapters is null then ''
      else format('and chapter = any(%L::int[])', target_chapters) end,
    result_limit, result_offset);
end;
$$;
