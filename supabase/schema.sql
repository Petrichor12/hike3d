-- Hike3D sync schema for Supabase.
-- Run once: Supabase dashboard → SQL Editor → New query → paste this file → Run.
-- Every row belongs to the signed-in user; Row Level Security makes sure nobody can see or change anyone else's.

-- ── Hikes ─────────────────────────────────────────────────────────────
create table if not exists public.hikes (
  user_id    uuid        not null default auth.uid() references auth.users (id) on delete cascade,
  id         text        not null,                 -- the app's hike id
  data       jsonb       not null,                 -- the hike record (route, name, status, notes, …)
  deleted    boolean     not null default false,   -- tombstone so deletions reach other devices
  updated_at timestamptz not null default now(),   -- server time of the last write (for incremental pulls)
  primary key (user_id, id)
);

-- ── Photo metadata (the images themselves live in the "photos" storage bucket) ──
create table if not exists public.photos (
  user_id    uuid        not null default auth.uid() references auth.users (id) on delete cascade,
  id         text        not null,
  hike_id    text        not null,
  data       jsonb       not null,                 -- caption, position, capture time, size …
  deleted    boolean     not null default false,
  updated_at timestamptz not null default now(),
  primary key (user_id, id)
);

create index if not exists hikes_user_updated  on public.hikes  (user_id, updated_at);
create index if not exists photos_user_updated on public.photos (user_id, updated_at);

-- updated_at is always the server's clock, whatever the client sends
create or replace function public.touch_updated_at() returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists hikes_touch on public.hikes;
create trigger hikes_touch before insert or update on public.hikes for each row execute function public.touch_updated_at();
drop trigger if exists photos_touch on public.photos;
create trigger photos_touch before insert or update on public.photos for each row execute function public.touch_updated_at();

-- ── API access: only signed-in users reach these tables (newer projects don't grant this automatically) ──
revoke all on public.hikes, public.photos from anon;
grant select, insert, update, delete on public.hikes, public.photos to authenticated;

-- ── Row Level Security: each user sees and changes only their own rows ──
alter table public.hikes  enable row level security;
alter table public.photos enable row level security;

drop policy if exists "own hikes" on public.hikes;
create policy "own hikes" on public.hikes
  for all to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists "own photos" on public.photos;
create policy "own photos" on public.photos
  for all to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- ── Storage for photo files: private bucket, one folder per user ──
insert into storage.buckets (id, name, public)
values ('photos', 'photos', false)
on conflict (id) do nothing;

drop policy if exists "own photo files read" on storage.objects;
create policy "own photo files read" on storage.objects for select to authenticated
  using (bucket_id = 'photos' and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists "own photo files write" on storage.objects;
create policy "own photo files write" on storage.objects for insert to authenticated
  with check (bucket_id = 'photos' and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists "own photo files update" on storage.objects;
create policy "own photo files update" on storage.objects for update to authenticated
  using (bucket_id = 'photos' and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists "own photo files delete" on storage.objects;
create policy "own photo files delete" on storage.objects for delete to authenticated
  using (bucket_id = 'photos' and (storage.foldername(name))[1] = auth.uid()::text);
