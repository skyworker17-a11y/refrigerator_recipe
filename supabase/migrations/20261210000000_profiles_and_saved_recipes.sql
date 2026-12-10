-- 냉장고 셰프 3단계: 프로필과 저장 레시피 (기존 public.todos 는 건드리지 않는다)

create schema if not exists private;

create table public.profiles (
  id                  uuid primary key references auth.users (id) on delete cascade,
  nickname            text not null default '' check (char_length(nickname) <= 20),
  default_servings    int  not null default 2 check (default_servings between 1 and 4),
  default_max_minutes int  not null default 30 check (default_max_minutes in (0, 15, 30, 60)),
  exclude_ingredients text[] not null default '{}' check (cardinality(exclude_ingredients) <= 30),
  pantry              text[] not null default array['소금','설탕','간장','국간장','진간장','식용유','후추','후춧가루','참기름','물']
                      check (cardinality(pantry) <= 30),
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

create table public.saved_recipes (
  id                 uuid primary key default gen_random_uuid(),
  user_id            uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  title              text not null check (char_length(title) between 1 and 60),
  recipe             jsonb not null check (pg_column_size(recipe) <= 32768),
  source_ingredients text[] not null default '{}',
  search_text        text not null default '' check (char_length(search_text) <= 2000),
  note               text not null default '' check (char_length(note) <= 500),
  fingerprint        text not null check (char_length(fingerprint) = 64),
  created_at         timestamptz not null default now(),
  unique (user_id, fingerprint)
);
create index saved_recipes_user_created_idx on public.saved_recipes (user_id, created_at desc);

-- ---------- 접근 제어 ----------
alter table public.profiles enable row level security;
alter table public.saved_recipes enable row level security;

create policy "profiles_select_own" on public.profiles for select to authenticated
  using ((select auth.uid()) = id);
create policy "profiles_update_own" on public.profiles for update to authenticated
  using ((select auth.uid()) = id) with check ((select auth.uid()) = id);

create policy "saved_select_own" on public.saved_recipes for select to authenticated
  using ((select auth.uid()) = user_id);
create policy "saved_insert_own" on public.saved_recipes for insert to authenticated
  with check ((select auth.uid()) = user_id);
create policy "saved_update_own" on public.saved_recipes for update to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "saved_delete_own" on public.saved_recipes for delete to authenticated
  using ((select auth.uid()) = user_id);

revoke all on public.profiles, public.saved_recipes from anon, authenticated;
grant select on public.profiles to authenticated;
grant update (nickname, default_servings, default_max_minutes, exclude_ingredients, pantry) on public.profiles to authenticated;
grant select, insert, delete on public.saved_recipes to authenticated;
grant update (note) on public.saved_recipes to authenticated;

-- ---------- 트리거 (API 에 노출되지 않는 private 스키마) ----------
create function private.set_updated_at() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.updated_at := now();
  return new;
end $$;
create trigger profiles_set_updated_at before update on public.profiles
  for each row execute function private.set_updated_at();

-- 가입 시 프로필 자동 생성. user_metadata 의 닉네임은 표시용일 뿐 권한 판단에 쓰지 않는다.
create function private.handle_new_user() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (id, nickname)
  values (new.id, left(coalesce(new.raw_user_meta_data ->> 'nickname', ''), 20))
  on conflict (id) do nothing;
  return new;
end $$;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function private.handle_new_user();

-- 사용자당 저장 한도 200개
create function private.enforce_recipe_limit() returns trigger
language plpgsql set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(hashtext(new.user_id::text));
  if (select count(*) from public.saved_recipes where user_id = new.user_id) >= 200 then
    raise exception 'recipe_limit';
  end if;
  return new;
end $$;
create trigger saved_recipes_limit before insert on public.saved_recipes
  for each row execute function private.enforce_recipe_limit();

revoke all on all functions in schema private from public, anon, authenticated;

-- 이미 가입한 사용자의 프로필 보충
insert into public.profiles (id) select id from auth.users on conflict (id) do nothing;
