-- Безкоштовний ліміт майстерні: не більше 10 пакетів на одного користувача.
-- Пакет рахується незалежно від статусу (на модерації, схвалений або відхилений).
-- Видалення власного пакета звільняє місце. Адміністратор не обмежується.

create or replace function public.enforce_free_pack_limit()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count integer;
begin
  if auth.uid() is null or public.is_admin() then
    return new;
  end if;

  if new.author_id <> auth.uid() then
    raise exception 'Можна публікувати пакети лише від власного акаунта.';
  end if;

  -- Блокуємо рядок профілю, щоб паралельні запити не могли обійти ліміт.
  perform 1 from public.profiles where id = new.author_id for update;

  select count(*)::integer into v_count
  from public.packs
  where author_id = new.author_id;

  if v_count >= 10 then
    raise exception 'Досягнуто безкоштовний ліміт: 10 пакетів на акаунт. Видаліть один зі своїх пакетів, щоб звільнити місце.';
  end if;

  return new;
end;
$$;

drop trigger if exists packs_free_limit_before_insert on public.packs;
create trigger packs_free_limit_before_insert
before insert on public.packs
for each row execute function public.enforce_free_pack_limit();
