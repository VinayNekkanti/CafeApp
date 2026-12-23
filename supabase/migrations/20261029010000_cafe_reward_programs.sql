-- Migration: Rewards programs for partner cafés. Each café can have its own
-- program; a "verified visit" is a student crowd report, which
-- submit_student_crowd_report already limits to one per café per day and
-- requires being within 200m of the café. Progress resets each calendar month.

-- 1. Programs: one active program per café.
create table if not exists public.cafe_reward_programs (
  id uuid primary key default gen_random_uuid(),
  cafe_id uuid not null references public.cafes(id) on delete cascade,
  title text not null,
  description text not null,
  required_visits integer not null check (required_visits > 0),
  reset_period text not null default 'month' check (reset_period in ('month')),
  is_active boolean not null default true,
  created_at timestamptz not null default timezone('utc'::text, now())
);

create unique index if not exists idx_cafe_reward_programs_one_active
  on public.cafe_reward_programs(cafe_id)
  where is_active;

alter table public.cafe_reward_programs enable row level security;

drop policy if exists "Anyone can read reward programs" on public.cafe_reward_programs;
create policy "Anyone can read reward programs"
  on public.cafe_reward_programs
  for select
  to public
  using (true);

-- No insert/update/delete policies: programs are managed from the dashboard.

-- 2. CHAILO Coffee Club's current program.
insert into public.cafe_reward_programs (cafe_id, title, description, required_visits)
select
  '9d57969c-8f99-4ef1-beb7-db528ef642b6', -- CHAILO Coffee Club
  'Free drink',
  '5 verified reports in a month earns you a free drink.',
  5
where not exists (
  select 1 from public.cafe_reward_programs
  where cafe_id = '9d57969c-8f99-4ef1-beb7-db528ef642b6' and is_active
);

-- 3. The signed-in user's verified visits to a café this America/Los_Angeles
-- calendar month. Security invoker: cafe_student_crowd_reports is already
-- publicly readable, and auth.uid() scopes the count to the caller.
create or replace function public.my_reward_visit_count(p_cafe_id uuid)
returns integer
language sql
stable
set search_path = public
as $$
  select count(*)::integer
  from public.cafe_student_crowd_reports
  where user_id = auth.uid()
    and cafe_id = p_cafe_id
    and created_at >= (
      date_trunc('month', now() at time zone 'America/Los_Angeles')
      at time zone 'America/Los_Angeles'
    );
$$;

revoke execute on function public.my_reward_visit_count(uuid) from public, anon;
grant execute on function public.my_reward_visit_count(uuid) to authenticated;
