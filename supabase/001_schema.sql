-- Bon Temps Boards — 001_schema.sql
-- One database for the whole platform. Boards are rows, not databases:
-- events -> editions -> boards -> pins / contributions.
-- Run in the Supabase SQL Editor (Dashboard > SQL Editor) on project
-- yumpoqjplcnrkzxrxner ("Bon Temps Boards", ian@applifyhq.com's Org).
-- GRANTs are included (the 001/002 lesson: migrations that omit GRANTs
-- break anon/authenticated access).

create extension if not exists "pgcrypto";

-- ---------------------------------------------------------------- events
create table if not exists public.events (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  slug text not null unique,
  description text,
  created_at timestamptz not null default now()
);

-- -------------------------------------------------------------- editions
-- One row per year of an event. Pins belong to a board in an edition, so a
-- new year is a fresh board — but all past editions stay in the DB as
-- history (the Chamber or other groups may need the name/location data).
create table if not exists public.editions (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  year int not null,
  name text not null,
  starts_at date,
  ends_at date,
  is_current boolean not null default false,
  created_at timestamptz not null default now(),
  unique (event_id, year)
);

-- ---------------------------------------------------------------- boards
create table if not exists public.boards (
  id uuid primary key default gen_random_uuid(),
  edition_id uuid not null references public.editions(id) on delete cascade,
  name text not null,
  slug text not null unique,
  type text not null default 'map'
    check (type in ('map', 'shoutout', 'photo', 'poll', 'leaderboard', 'cookoff')),
  tagline text,
  settings jsonb not null default
    '{"approve_comments": true, "show_names": true, "word_filter": true}'::jsonb,
  created_at timestamptz not null default now()
);

-- ------------------------------------------------------------------ pins
-- A pin goes live the moment it is inserted (name + hometown are public
-- immediately). The optional comment lives in contributions, not here, so
-- it can wait for approval without holding the pin back.
create table if not exists public.pins (
  id uuid primary key default gen_random_uuid(),
  board_id uuid not null references public.boards(id) on delete cascade,
  hometown text not null,
  latitude double precision not null,
  longitude double precision not null,
  state_region text,
  country text,
  country_code text,
  display_name text,
  created_at timestamptz not null default now()
);
create index if not exists pins_board_id_idx on public.pins(board_id);
create index if not exists pins_board_created_idx on public.pins(board_id, created_at desc);

-- --------------------------------------------------------- contributions
-- Shout-outs and check-in comments. Status starts 'pending' and only
-- 'approved' rows are publicly readable. Moderation happens through the
-- SECURITY DEFINER RPCs below, never through direct table writes.
create table if not exists public.contributions (
  id uuid primary key default gen_random_uuid(),
  board_id uuid not null references public.boards(id) on delete cascade,
  pin_id uuid references public.pins(id) on delete cascade,
  type text not null default 'comment' check (type in ('comment', 'shoutout')),
  text text not null,
  author text,
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  created_at timestamptz not null default now()
);
create index if not exists contributions_board_status_idx
  on public.contributions(board_id, status, created_at desc);

-- ------------------------------------------------------- board_moderators
-- No accounts: moderators unlock the console with a per-board code. Only
-- the sha256 hex of the code is stored. This table has NO public RLS
-- policy at all — it is only ever read by the SECURITY DEFINER RPCs below,
-- so code hashes never leak through the API.
create table if not exists public.board_moderators (
  id uuid primary key default gen_random_uuid(),
  board_id uuid not null references public.boards(id) on delete cascade,
  name text not null,
  code_hash text not null,
  created_at timestamptz not null default now(),
  unique (board_id, name)
);

-- --------------------------------------------------------------- ad_slots
-- Local sponsor slots shown rotating on the display view. No AdSense in v1.
create table if not exists public.ad_slots (
  id uuid primary key default gen_random_uuid(),
  board_id uuid not null references public.boards(id) on delete cascade,
  sponsor_name text not null,
  sponsor_text text not null,
  link_url text,
  is_active boolean not null default true,
  sort_order int not null default 0,
  created_at timestamptz not null default now()
);
create index if not exists ad_slots_board_idx on public.ad_slots(board_id, sort_order);

-- ------------------------------------------------------------------- RLS
alter table public.events enable row level security;
alter table public.editions enable row level security;
alter table public.boards enable row level security;
alter table public.pins enable row level security;
alter table public.contributions enable row level security;
alter table public.board_moderators enable row level security;
alter table public.ad_slots enable row level security;

-- Public read of the catalog: events, editions, boards.
create policy "public read events" on public.events
  for select using (true);
create policy "public read editions" on public.editions
  for select using (true);
create policy "public read boards" on public.boards
  for select using (true);

-- Pins: everyone reads them, anyone inserts them (they go live at once).
create policy "public read pins" on public.pins
  for select using (true);
create policy "public insert pins" on public.pins
  for insert with check (true);

-- Contributions: only approved rows are publicly readable; inserts must
-- start as pending (a visitor cannot approve their own shout-out).
create policy "public read approved contributions" on public.contributions
  for select using (status = 'approved');
create policy "public insert pending contributions" on public.contributions
  for insert with check (status = 'pending');

-- Ad slots: only active ones are publicly readable.
create policy "public read active ad slots" on public.ad_slots
  for select using (is_active = true);

-- board_moderators: intentionally NO policies. All access is through the
-- SECURITY DEFINER functions below, which compare code hashes server-side.

-- ---------------------------------------------------------------- GRANTs
-- RLS does the enforcing; grants just let anon/authenticated reach the tables.
grant select, insert, update, delete
  on public.events, public.editions, public.boards, public.pins,
     public.contributions, public.board_moderators, public.ad_slots
  to anon, authenticated;

-- ------------------------------------------------- moderator RPC helpers
-- is_moderator is SECURITY DEFINER so it can read board_moderators (which
-- has no public policy) without exposing hashes. Keeping the check in one
-- helper also keeps the policy graph a DAG — no policy ever references
-- board_moderators, so there is no recursion risk (the Harvest Tracker
-- join_blind / is_blind_member pattern).
create or replace function public.is_moderator(p_board_id uuid, p_code text)
returns boolean
language sql
security definer
stable
as $$
  select exists (
    select 1
    from public.board_moderators
    where board_id = p_board_id
      and code_hash = encode(digest(p_code, 'sha256'), 'hex')
  );
$$;

create or replace function public.verify_moderator_code(p_board_id uuid, p_code text)
returns boolean
language sql
security definer
stable
as $$
  select public.is_moderator(p_board_id, p_code);
$$;

-- Pending queue for the console (pending rows are invisible to anon REST,
-- so moderators fetch them through this function).
create or replace function public.get_pending_contributions(p_board_id uuid, p_code text)
returns table (
  id uuid,
  board_id uuid,
  pin_id uuid,
  type text,
  text text,
  author text,
  status text,
  created_at timestamptz,
  pin_hometown text,
  pin_name text
)
language sql
security definer
stable
as $$
  select c.id, c.board_id, c.pin_id, c.type, c.text, c.author, c.status,
         c.created_at, p.hometown, p.display_name
  from public.contributions c
  left join public.pins p on p.id = c.pin_id
  where c.board_id = p_board_id
    and c.status = 'pending'
    and public.is_moderator(p_board_id, p_code)
  order by c.created_at asc;
$$;

create or replace function public.approve_contribution(p_board_id uuid, p_contribution_id uuid, p_code text)
returns boolean
language plpgsql
security definer
as $$
begin
  if not public.is_moderator(p_board_id, p_code) then
    return false;
  end if;
  update public.contributions
     set status = 'approved'
   where id = p_contribution_id
     and board_id = p_board_id
     and status = 'pending';
  return found;
end;
$$;

create or replace function public.reject_contribution(p_board_id uuid, p_contribution_id uuid, p_code text)
returns boolean
language plpgsql
security definer
as $$
begin
  if not public.is_moderator(p_board_id, p_code) then
    return false;
  end if;
  update public.contributions
     set status = 'rejected'
   where id = p_contribution_id
     and board_id = p_board_id
     and status = 'pending';
  return found;
end;
$$;

-- Deleting a pin also deletes its linked contributions (on delete cascade).
create or replace function public.delete_pin(p_board_id uuid, p_pin_id uuid, p_code text)
returns boolean
language plpgsql
security definer
as $$
begin
  if not public.is_moderator(p_board_id, p_code) then
    return false;
  end if;
  delete from public.pins
   where id = p_pin_id
     and board_id = p_board_id;
  return found;
end;
$$;

create or replace function public.add_moderator(p_board_id uuid, p_code text, p_name text, p_new_code text)
returns boolean
language plpgsql
security definer
as $$
begin
  if not public.is_moderator(p_board_id, p_code) then
    return false;
  end if;
  insert into public.board_moderators (board_id, name, code_hash)
  values (p_board_id, p_name, encode(digest(p_new_code, 'sha256'), 'hex'));
  return true;
exception when unique_violation then
  return false;
end;
$$;

create or replace function public.remove_moderator(p_board_id uuid, p_code text, p_name text)
returns boolean
language plpgsql
security definer
as $$
declare
  v_count int;
begin
  if not public.is_moderator(p_board_id, p_code) then
    return false;
  end if;
  -- Never remove the last moderator: a board must always have one.
  select count(*) into v_count
    from public.board_moderators
   where board_id = p_board_id;
  if v_count <= 1 then
    return false;
  end if;
  delete from public.board_moderators
   where board_id = p_board_id
     and name = p_name;
  return found;
end;
$$;

create or replace function public.list_moderators(p_board_id uuid, p_code text)
returns table (name text, created_at timestamptz)
language sql
security definer
stable
as $$
  select m.name, m.created_at
    from public.board_moderators m
   where m.board_id = p_board_id
     and public.is_moderator(p_board_id, p_code)
   order by m.created_at asc;
$$;

create or replace function public.add_ad_slot(p_board_id uuid, p_code text, p_sponsor_name text, p_sponsor_text text, p_link_url text)
returns uuid
language plpgsql
security definer
as $$
declare
  v_id uuid;
begin
  if not public.is_moderator(p_board_id, p_code) then
    return null;
  end if;
  insert into public.ad_slots (board_id, sponsor_name, sponsor_text, link_url)
  values (p_board_id, p_sponsor_name, p_sponsor_text, nullif(p_link_url, ''))
  returning id into v_id;
  return v_id;
end;
$$;

create or replace function public.set_ad_active(p_board_id uuid, p_code text, p_ad_id uuid, p_active boolean)
returns boolean
language plpgsql
security definer
as $$
begin
  if not public.is_moderator(p_board_id, p_code) then
    return false;
  end if;
  update public.ad_slots
     set is_active = p_active
   where id = p_ad_id
     and board_id = p_board_id;
  return found;
end;
$$;

create or replace function public.delete_ad_slot(p_board_id uuid, p_code text, p_ad_id uuid)
returns boolean
language plpgsql
security definer
as $$
begin
  if not public.is_moderator(p_board_id, p_code) then
    return false;
  end if;
  delete from public.ad_slots
   where id = p_ad_id
     and board_id = p_board_id;
  return found;
end;
$$;

create or replace function public.list_ad_slots(p_board_id uuid, p_code text)
returns table (
  id uuid,
  sponsor_name text,
  sponsor_text text,
  link_url text,
  is_active boolean,
  sort_order int,
  created_at timestamptz
)
language sql
security definer
stable
as $$
  select a.id, a.sponsor_name, a.sponsor_text, a.link_url,
         a.is_active, a.sort_order, a.created_at
    from public.ad_slots a
   where a.board_id = p_board_id
     and public.is_moderator(p_board_id, p_code)
   order by a.sort_order asc, a.created_at asc;
$$;

-- ------------------------------------------------------------------- seed
-- Board #1: Eunice Cajun Mardi Gras Festival, 2027 edition (Feb 5–9, 2027).
insert into public.events (id, name, slug, description)
values (
  'e0000000-0000-4000-8000-000000000001',
  'Eunice Cajun Mardi Gras Festival',
  'eunice-cajun-mardi-gras-festival',
  'Five days of Courir de Mardi Gras, music, and food in downtown Eunice, Louisiana.'
)
on conflict (slug) do nothing;

insert into public.editions (id, event_id, year, name, starts_at, ends_at, is_current)
values (
  'e0000000-0000-4000-8000-000000000002',
  'e0000000-0000-4000-8000-000000000001',
  2027,
  'Mardi Gras 2027',
  '2027-02-05',
  '2027-02-09',
  true
)
on conflict (event_id, year) do nothing;

insert into public.boards (id, edition_id, name, slug, type, tagline)
values (
  'e0000000-0000-4000-8000-000000000003',
  'e0000000-0000-4000-8000-000000000002',
  'Where Y''All From',
  'eunice-mg27',
  'map',
  'Put your hometown on the big map downtown.'
)
on conflict (slug) do nothing;

-- First moderator: Ian Oliver. The code itself is NOT in this file — only
-- its sha256 hex. The code was given to Ian separately when the board was
-- set up; he can add more moderators from the console.
insert into public.board_moderators (board_id, name, code_hash)
values (
  'e0000000-0000-4000-8000-000000000003',
  'Ian Oliver',
  '3eca116d80c169b91ea6e1ba3e827bbeba0a9cc21f43864974550d5329a8f48d'
)
on conflict (board_id, name) do nothing;

-- One honest placeholder sponsor slot. Replace with real sponsors from the
-- console; the display rotates the active slots.
insert into public.ad_slots (board_id, sponsor_name, sponsor_text, link_url, is_active, sort_order)
values (
  'e0000000-0000-4000-8000-000000000003',
  'Your Business Here',
  'This display faces downtown foot traffic all five days — ask the festival office about sponsor slots.',
  null,
  true,
  99
);
