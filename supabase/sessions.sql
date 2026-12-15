-- Interactive quiz sessions + homework assignments.
-- Run once in Supabase SQL Editor. All participant operations go through RPCs;
-- quiz answer keys are never exposed by table SELECT policies.

create extension if not exists pgcrypto;

create table if not exists public.quiz_sessions (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,
  host_id uuid references auth.users(id) on delete cascade,
  host_token uuid not null default gen_random_uuid(),
  title text not null check (char_length(title) between 1 and 100),
  mode text not null check (mode in ('live','self','homework')),
  status text not null default 'lobby' check (status in ('lobby','active','completed')),
  quiz_data jsonb not null,
  current_index integer not null default 0 check (current_index >= 0),
  due_at timestamptz,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz
);

alter table public.quiz_sessions alter column host_id drop not null;
alter table public.quiz_sessions add column if not exists host_token uuid not null default gen_random_uuid();

create table if not exists public.quiz_participants (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.quiz_sessions(id) on delete cascade,
  nickname text not null check (char_length(nickname) between 1 and 30),
  access_token uuid not null default gen_random_uuid() unique,
  user_id uuid references auth.users(id) on delete set null,
  score integer not null default 0,
  completed_at timestamptz,
  joined_at timestamptz not null default now()
);

create unique index if not exists quiz_participants_name_uq
  on public.quiz_participants(session_id, lower(nickname));
create index if not exists quiz_sessions_host_created_idx
  on public.quiz_sessions(host_id, created_at desc);
create index if not exists quiz_sessions_code_idx on public.quiz_sessions(code);
create index if not exists quiz_participants_session_idx on public.quiz_participants(session_id);

create table if not exists public.quiz_answers (
  id uuid primary key default gen_random_uuid(),
  participant_id uuid not null references public.quiz_participants(id) on delete cascade,
  question_index integer not null check (question_index >= 0),
  answer_text text not null,
  is_correct boolean not null,
  answered_at timestamptz not null default now(),
  unique(participant_id, question_index)
);
create index if not exists quiz_answers_participant_idx on public.quiz_answers(participant_id);

alter table public.quiz_sessions enable row level security;
alter table public.quiz_participants enable row level security;
alter table public.quiz_answers enable row level security;

drop policy if exists "quiz_sessions_host_select" on public.quiz_sessions;
create policy "quiz_sessions_host_select" on public.quiz_sessions
  for select to authenticated using (host_id = auth.uid());
drop policy if exists "quiz_sessions_host_update" on public.quiz_sessions;
create policy "quiz_sessions_host_update" on public.quiz_sessions
  for update to authenticated using (host_id = auth.uid()) with check (host_id = auth.uid());

drop policy if exists "quiz_participants_host_select" on public.quiz_participants;
create policy "quiz_participants_host_select" on public.quiz_participants
  for select to authenticated using (
    exists (select 1 from public.quiz_sessions s where s.id = session_id and s.host_id = auth.uid())
  );
drop policy if exists "quiz_answers_host_select" on public.quiz_answers;
create policy "quiz_answers_host_select" on public.quiz_answers
  for select to authenticated using (
    exists (
      select 1 from public.quiz_participants p
      join public.quiz_sessions s on s.id = p.session_id
      where p.id = participant_id and s.host_id = auth.uid()
    )
  );

-- Do not grant direct participant/table access. Anonymous students use RPCs with
-- an unguessable per-participant token; correct answers remain server-side.
revoke all on public.quiz_sessions, public.quiz_participants, public.quiz_answers from anon, authenticated;
-- No direct table grants: all access is mediated by the security-definer RPCs.

create or replace function public.create_quiz_session(
  p_title text,
  p_quiz_data jsonb,
  p_mode text,
  p_due_at timestamptz default null
) returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_host_token uuid := gen_random_uuid();
  v_code text;
  v_id uuid;
  v_count integer;
begin
  if p_mode not in ('live','self','homework') then raise exception 'Невідомий режим тестування.'; end if;
  if jsonb_typeof(p_quiz_data->'qs') <> 'array' then raise exception 'У квізі немає списку запитань.'; end if;
  v_count := jsonb_array_length(p_quiz_data->'qs');
  if v_count < 3 or v_count > 100 then raise exception 'Квіз має містити від 3 до 100 запитань.'; end if;
  if coalesce(length(trim(p_title)),0) < 1 then raise exception 'Вкажіть назву тесту.'; end if;
  if p_mode = 'homework' and (p_due_at is null or p_due_at <= now()) then
    raise exception 'Для домашнього завдання встановіть майбутній термін виконання.';
  end if;
  loop
    v_code := upper(substr(replace(gen_random_uuid()::text,'-',''),1,6));
    exit when not exists(select 1 from public.quiz_sessions where code=v_code);
  end loop;
  if coalesce((p_quiz_data->>'shuffle_questions')::boolean,true) then
    p_quiz_data := jsonb_set(p_quiz_data,'{qs}',(
      select jsonb_agg(item order by random()) from jsonb_array_elements(p_quiz_data->'qs') as items(item)
    ));
  end if;
  p_quiz_data := p_quiz_data - 'shuffle_questions';
  insert into public.quiz_sessions(code,host_id,host_token,title,mode,quiz_data,due_at)
  values(v_code,v_uid,v_host_token,left(trim(p_title),100),p_mode,p_quiz_data,p_due_at)
  returning id into v_id;
  return jsonb_build_object('id',v_id,'code',v_code,'title',left(trim(p_title),100),'mode',p_mode,'status','lobby','host_token',v_host_token);
end;
$$;

create or replace function public.join_quiz_session(p_code text, p_nickname text)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_session public.quiz_sessions%rowtype;
  v_participant public.quiz_participants%rowtype;
begin
  select * into v_session from public.quiz_sessions where code=upper(trim(p_code));
  if not found then raise exception 'Сесію з таким кодом не знайдено.'; end if;
  if v_session.status='completed' then raise exception 'Ця сесія вже завершена.'; end if;
  if v_session.mode='homework' and v_session.due_at <= now() then raise exception 'Термін виконання цього завдання минув.'; end if;
  if char_length(trim(p_nickname)) not between 1 and 30 then raise exception 'Ім’я має містити від 1 до 30 символів.'; end if;
  insert into public.quiz_participants(session_id,nickname,user_id)
  values(v_session.id,trim(p_nickname),auth.uid())
  returning * into v_participant;
  return jsonb_build_object('participant_id',v_participant.id,'token',v_participant.access_token,'title',v_session.title,'mode',v_session.mode,'status',v_session.status,'code',v_session.code);
exception when unique_violation then
  raise exception 'Це ім’я вже зайняте в цій сесії. Оберіть інше.';
end;
$$;

drop function if exists public.start_quiz_session(uuid);
create or replace function public.start_quiz_session(p_session_id uuid, p_host_token uuid default null)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare v_session public.quiz_sessions%rowtype;
begin
  update public.quiz_sessions set status='active',started_at=coalesce(started_at,now()),current_index=0
  where id=p_session_id and (host_id=auth.uid() or host_token=p_host_token) and status='lobby'
  returning * into v_session;
  if not found then raise exception 'Не вдалося запустити сесію.'; end if;
  return jsonb_build_object('id',v_session.id,'status',v_session.status);
end;
$$;

drop function if exists public.advance_quiz_session(uuid);
create or replace function public.advance_quiz_session(p_session_id uuid, p_host_token uuid default null)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare v_session public.quiz_sessions%rowtype; v_total integer;
begin
  select * into v_session from public.quiz_sessions where id=p_session_id and (host_id=auth.uid() or host_token=p_host_token) for update;
  if not found then raise exception 'Сесію не знайдено або немає доступу.'; end if;
  v_total:=jsonb_array_length(v_session.quiz_data->'qs');
  if v_session.status <> 'active' then raise exception 'Сесія не активна.'; end if;
  if v_session.current_index + 1 >= v_total then
    update public.quiz_sessions set status='completed',finished_at=now() where id=p_session_id;
    update public.quiz_participants set completed_at=coalesce(completed_at,now()) where session_id=p_session_id;
    return jsonb_build_object('status','completed');
  end if;
  update public.quiz_sessions set current_index=current_index+1 where id=p_session_id;
  return jsonb_build_object('status','active','current_index',v_session.current_index+1);
end;
$$;

create or replace function public.submit_quiz_answer(
  p_code text,
  p_token uuid,
  p_question_index integer,
  p_answer text
) returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_session public.quiz_sessions%rowtype;
  v_participant public.quiz_participants%rowtype;
  v_question jsonb;
  v_correct text;
  v_ok boolean;
  v_total integer;
  v_next integer;
begin
  select s.* into v_session
  from public.quiz_sessions s
  join public.quiz_participants p on p.session_id=s.id
  where s.code=upper(trim(p_code)) and p.access_token=p_token;
  if not found then raise exception 'Не вдалося знайти учасника цієї сесії.'; end if;
  select * into v_participant from public.quiz_participants where access_token=p_token and session_id=v_session.id for update;
  if v_session.status <> 'active' then raise exception 'Тест ще не розпочався або вже завершений.'; end if;
  if v_session.mode='live' and p_question_index <> v_session.current_index then raise exception 'Зараз відкрите інше запитання.'; end if;
  if v_session.mode='homework' and v_session.due_at <= now() then raise exception 'Термін виконання минув.'; end if;
  v_total:=jsonb_array_length(v_session.quiz_data->'qs');
  if p_question_index < 0 or p_question_index >= v_total then raise exception 'Неправильний номер запитання.'; end if;
  if exists(select 1 from public.quiz_answers where participant_id=v_participant.id and question_index=p_question_index) then
    raise exception 'Відповідь на це запитання вже збережена.';
  end if;
  v_question:=v_session.quiz_data->'qs'->p_question_index;
  v_correct:=v_question->'o'->>0;
  v_ok:=lower(trim(coalesce(p_answer,'')))=lower(trim(coalesce(v_correct,'')));
  insert into public.quiz_answers(participant_id,question_index,answer_text,is_correct)
  values(v_participant.id,p_question_index,left(coalesce(p_answer,''),300),v_ok);
  if v_ok then update public.quiz_participants set score=score+1 where id=v_participant.id returning * into v_participant; end if;
  select count(*)::integer into v_next from public.quiz_answers where participant_id=v_participant.id;
  if v_next >= v_total then update public.quiz_participants set completed_at=coalesce(completed_at,now()) where id=v_participant.id; end if;
  return jsonb_build_object('correct',v_ok,'correct_answer',v_correct,'score',v_participant.score,'answered',v_next,'total',v_total,'completed',v_next>=v_total);
end;
$$;

drop function if exists public.get_quiz_session(text,uuid);
create or replace function public.get_quiz_session(p_code text, p_token uuid default null, p_host_token uuid default null)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_session public.quiz_sessions%rowtype;
  v_participant public.quiz_participants%rowtype;
  v_host boolean := false;
  v_index integer := 0;
  v_q jsonb;
  v_total integer;
  v_answered integer := 0;
  v_answered_current boolean := false;
  v_result jsonb;
begin
  select * into v_session from public.quiz_sessions where code=upper(trim(p_code));
  if not found then raise exception 'Сесію не знайдено.'; end if;
  v_host := (auth.uid() is not null and auth.uid()=v_session.host_id) or (p_host_token is not null and p_host_token=v_session.host_token);
  v_total:=jsonb_array_length(v_session.quiz_data->'qs');
  if v_host then
    select coalesce(jsonb_agg(jsonb_build_object('nickname',p.nickname,'score',p.score,'completed',p.completed_at is not null,'answered',(select count(*)::integer from public.quiz_answers a where a.participant_id=p.id)) order by p.score desc,p.joined_at), '[]'::jsonb)
      into v_result from public.quiz_participants p where p.session_id=v_session.id;
    v_index:=least(v_session.current_index,v_total-1);
    v_q:=v_session.quiz_data->'qs'->v_index;
    return jsonb_build_object('host',true,'id',v_session.id,'title',v_session.title,'mode',v_session.mode,'status',v_session.status,'current_index',v_session.current_index,'total',v_total,'question',case when v_session.status='active' then jsonb_build_object('q',v_q->>'q','o',v_q->'o') else null end,'participants',v_result,'due_at',v_session.due_at);
  end if;
  if p_token is null then raise exception 'Для перегляду сесії потрібен код учасника.'; end if;
  select * into v_participant from public.quiz_participants where session_id=v_session.id and access_token=p_token;
  if not found then raise exception 'Код учасника недійсний.'; end if;
  select count(*)::integer into v_answered from public.quiz_answers where participant_id=v_participant.id;
  if v_session.mode='live' then
    v_index:=v_session.current_index;
    select exists(select 1 from public.quiz_answers where participant_id=v_participant.id and question_index=v_index) into v_answered_current;
  else
    v_index:=v_answered;
  end if;
  if v_index < v_total and v_session.status='active' and not v_answered_current then
    v_q:=v_session.quiz_data->'qs'->v_index;
  else v_q:=null; end if;
  if v_q is not null then
    select jsonb_set(v_q,'{o}',coalesce(jsonb_agg(value order by random()),'[]'::jsonb))
      into v_q from jsonb_array_elements(v_q->'o');
  end if;
  return jsonb_build_object('host',false,'title',v_session.title,'mode',v_session.mode,'status',v_session.status,'current_index',v_index,'total',v_total,'question',case when v_q is null then null else jsonb_build_object('q',v_q->>'q','o',v_q->'o') end,'score',v_participant.score,'answered',v_answered,'completed',v_participant.completed_at is not null,'due_at',v_session.due_at,'waiting',v_session.status='lobby' or (v_session.mode='live' and v_answered_current));
end;
$$;

create or replace function public.get_my_quiz_sessions()
returns jsonb
language sql security definer set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object('id',s.id,'code',s.code,'title',s.title,'mode',s.mode,'status',s.status,'created_at',s.created_at,'due_at',s.due_at) order by s.created_at desc),'[]'::jsonb)
  from public.quiz_sessions s where s.host_id=auth.uid();
$$;

revoke all on function public.create_quiz_session(text,jsonb,text,timestamptz) from public, anon, authenticated;
revoke all on function public.join_quiz_session(text,text) from public, anon, authenticated;
revoke all on function public.start_quiz_session(uuid,uuid) from public, anon, authenticated;
revoke all on function public.advance_quiz_session(uuid,uuid) from public, anon, authenticated;
revoke all on function public.submit_quiz_answer(text,uuid,integer,text) from public, anon, authenticated;
revoke all on function public.get_quiz_session(text,uuid,uuid) from public, anon, authenticated;
revoke all on function public.get_my_quiz_sessions() from public, anon, authenticated;
grant execute on function public.create_quiz_session(text,jsonb,text,timestamptz) to anon, authenticated;
grant execute on function public.join_quiz_session(text,text) to anon, authenticated;
grant execute on function public.start_quiz_session(uuid,uuid) to anon, authenticated;
grant execute on function public.advance_quiz_session(uuid,uuid) to anon, authenticated;
grant execute on function public.submit_quiz_answer(text,uuid,integer,text) to anon, authenticated;
grant execute on function public.get_quiz_session(text,uuid,uuid) to anon, authenticated;
grant execute on function public.get_my_quiz_sessions() to authenticated;

drop function if exists public.finish_quiz_session(uuid);
create or replace function public.finish_quiz_session(p_session_id uuid, p_host_token uuid default null)
returns jsonb
language plpgsql security definer set search_path = public
as $$
begin
  update public.quiz_sessions set status='completed',finished_at=coalesce(finished_at,now())
  where id=p_session_id and (host_id=auth.uid() or host_token=p_host_token) and status <> 'completed';
  if not found then raise exception 'Не вдалося завершити сесію.'; end if;
  update public.quiz_participants set completed_at=coalesce(completed_at,now())
  where session_id=p_session_id;
  return jsonb_build_object('status','completed');
end;
$$;
revoke all on function public.finish_quiz_session(uuid,uuid) from public, anon, authenticated;
grant execute on function public.finish_quiz_session(uuid,uuid) to anon, authenticated;


drop function if exists public.get_quiz_session_report(text,uuid);
create or replace function public.get_quiz_session_report(p_code text,p_host_token uuid)
returns jsonb
language plpgsql security definer set search_path=public
as $$
declare v_session public.quiz_sessions%rowtype; v_result jsonb;
begin
  select * into v_session from public.quiz_sessions where code=upper(trim(p_code));
  if not found or p_host_token is null or p_host_token<>v_session.host_token then
    raise exception 'Немає доступу до звіту цієї сесії.';
  end if;
  select coalesce(jsonb_agg(jsonb_build_object(
    'nickname',p.nickname,'score',p.score,'completed',p.completed_at is not null,
    'answers',coalesce((
      select jsonb_agg(jsonb_build_object(
        'question',q.value->>'q',
        'answer',a.answer_text,
        'correct_answer',q.value->'o'->>0,
        'is_correct',a.is_correct
      ) order by a.question_index)
      from public.quiz_answers a
      join lateral (select v_session.quiz_data->'qs'->a.question_index as value) q on true
      where a.participant_id=p.id
    ),'[]'::jsonb)
  ) order by p.score desc,p.joined_at),'[]'::jsonb)
  into v_result from public.quiz_participants p where p.session_id=v_session.id;
  return jsonb_build_object('participants',v_result);
end;
$$;

drop function if exists public.delete_quiz_session(uuid,uuid);
create or replace function public.delete_quiz_session(p_session_id uuid,p_host_token uuid default null)
returns jsonb
language plpgsql security definer set search_path=public
as $
begin
  delete from public.quiz_sessions
  where id=p_session_id
    and (host_id=auth.uid() or (p_host_token is not null and host_token=p_host_token));
  if not found then raise exception 'Не вдалося видалити кімнату: немає прав власника або ключ ведучого неправильний.'; end if;
  return jsonb_build_object('deleted',true);
end;
$;

revoke all on function public.get_quiz_session_report(text,uuid) from public,anon,authenticated;
grant execute on function public.get_quiz_session_report(text,uuid) to anon,authenticated;
revoke all on function public.delete_quiz_session(uuid,uuid) from public,anon,authenticated;
grant execute on function public.delete_quiz_session(uuid,uuid) to anon,authenticated;
