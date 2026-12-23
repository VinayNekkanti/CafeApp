-- Migration: Partner cafés (rewards-program partners) get a badge and are
-- listed first in the Explore list. Only CHAILO Coffee Club is a partner for now.

alter table public.cafes
  add column if not exists is_partner boolean not null default false;

update public.cafes
set is_partner = true
where id = '9d57969c-8f99-4ef1-beb7-db528ef642b6'; -- CHAILO Coffee Club

-- Expose is_partner through v_cafes_with_ratings. The live view has drifted
-- from the earlier migration files, so rather than restating its definition,
-- read the live one and append c.is_partner to the end of its select list.
-- CREATE OR REPLACE refuses any change to the existing columns, so if the
-- splice lands anywhere but the end, this fails and nothing is applied.
do $$
declare
  def text;
  pos int;
begin
  def := pg_get_viewdef('public.v_cafes_with_ratings'::regclass, true);
  -- Pretty-printed, the top-level FROM is the first one starting its own line.
  pos := position(E'\n   FROM ' in def);
  if pos = 0 then
    raise exception 'v_cafes_with_ratings: unexpected definition format';
  end if;
  def := left(def, pos - 1) || E',\n    c.is_partner' || substr(def, pos);
  execute 'create or replace view public.v_cafes_with_ratings as ' || rtrim(def, E'; \n');
end
$$;

grant select on public.v_cafes_with_ratings to public, anon, authenticated;
