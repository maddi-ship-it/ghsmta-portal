-- Preserve every prior criterion score and observation before it is changed.
-- The live row remains fast to read while this immutable history makes any
-- successful autosave recoverable without restoring the entire database.

begin;

create table if not exists public.adjudication_score_revisions (
  id uuid primary key default gen_random_uuid(),
  score_id uuid references public.adjudication_scores(id) on delete set null,
  scorecard_id uuid not null
    references public.adjudication_scorecards(id) on delete cascade,
  application_id uuid not null
    references public.applications(id) on delete cascade,
  adjudicator_user_id uuid not null
    references public.profiles(id) on delete cascade,
  criterion_id uuid not null
    references public.scoring_criteria(id) on delete cascade,
  score numeric(5,2),
  observation text,
  actor_user_id uuid references public.profiles(id) on delete set null,
  source text not null default 'autosave',
  saved_at timestamptz not null default now(),
  constraint adjudication_score_revisions_score_check
    check (score is null or (score >= 1 and score <= 10)),
  constraint adjudication_score_revisions_source_check
    check (source in ('autosave', 'initial_snapshot', 'manual_restore', 'backup_recovery'))
);

create index if not exists adjudication_score_revisions_scorecard_saved_idx
  on public.adjudication_score_revisions(scorecard_id, saved_at desc);

create index if not exists adjudication_score_revisions_application_saved_idx
  on public.adjudication_score_revisions(application_id, saved_at desc);

alter table public.adjudication_score_revisions enable row level security;

drop policy if exists "participants read own score history"
on public.adjudication_score_revisions;
create policy "participants read own score history"
on public.adjudication_score_revisions
for select
to authenticated
using ((select auth.uid()) = adjudicator_user_id);

drop policy if exists "owners read score history"
on public.adjudication_score_revisions;
create policy "owners read score history"
on public.adjudication_score_revisions
for select
to authenticated
using (public.current_user_role() = 'owner'::public.app_role);

grant select on public.adjudication_score_revisions to authenticated;
revoke insert, update, delete, truncate
on public.adjudication_score_revisions
from anon, authenticated;

comment on table public.adjudication_score_revisions is
  'Immutable server-side snapshots of criterion scores and observations before every change.';

create or replace function private.archive_adjudication_score_revision()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  scorecard_row public.adjudication_scorecards%rowtype;
begin
  select *
  into scorecard_row
  from public.adjudication_scorecards
  where id = old.scorecard_id;

  insert into public.adjudication_score_revisions (
    score_id,
    scorecard_id,
    application_id,
    adjudicator_user_id,
    criterion_id,
    score,
    observation,
    actor_user_id,
    source,
    saved_at
  ) values (
    old.id,
    old.scorecard_id,
    scorecard_row.application_id,
    scorecard_row.adjudicator_user_id,
    old.criterion_id,
    old.score,
    old.observation,
    (select auth.uid()),
    'autosave',
    now()
  );

  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

revoke all on function private.archive_adjudication_score_revision()
from public, anon, authenticated;

drop trigger if exists archive_adjudication_score_revision_update
on public.adjudication_scores;
create trigger archive_adjudication_score_revision_update
before update of score, observation
on public.adjudication_scores
for each row
when (
  old.score is distinct from new.score
  or old.observation is distinct from new.observation
)
execute function private.archive_adjudication_score_revision();

drop trigger if exists archive_adjudication_score_revision_delete
on public.adjudication_scores;
create trigger archive_adjudication_score_revision_delete
before delete
on public.adjudication_scores
for each row
execute function private.archive_adjudication_score_revision();

insert into public.adjudication_score_revisions (
  score_id,
  scorecard_id,
  application_id,
  adjudicator_user_id,
  criterion_id,
  score,
  observation,
  actor_user_id,
  source,
  saved_at
)
select
  score.id,
  score.scorecard_id,
  scorecard.application_id,
  scorecard.adjudicator_user_id,
  score.criterion_id,
  score.score,
  score.observation,
  null,
  'initial_snapshot',
  score.updated_at
from public.adjudication_scores score
join public.adjudication_scorecards scorecard
  on scorecard.id = score.scorecard_id
where score.score is not null
   or nullif(trim(coalesce(score.observation, '')), '') is not null;

commit;
