-- Bug fixes from the Dec 2026 audit.

-- Helpers for the rules below.
create or replace function public.is_banned() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.profiles where id = auth.uid() and banned_at is not null);
$$;
-- True when `other` has blocked the signed-in user.
create or replace function public.blocked_by(other uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.blocks where blocker_id = other and blocked_id = auth.uid());
$$;

-- 1 + 2. Alerts: none from people you've blocked, and liking/following again doesn't alert twice.
create or replace function public.notify() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  recipient uuid;
  preview text;
begin
  if tg_table_name = 'likes' then
    select user_id into recipient from public.videos where id = new.video_id;
    if recipient is not null and recipient <> new.user_id
       and not exists (select 1 from public.blocks where blocker_id = recipient and blocked_id = new.user_id)
       and not exists (select 1 from public.notifications where user_id = recipient and actor_id = new.user_id and type = 'like' and video_id = new.video_id) then
      insert into public.notifications (user_id, actor_id, type, video_id) values (recipient, new.user_id, 'like', new.video_id);
    end if;
  elsif tg_table_name = 'comments' then
    preview := left(coalesce(nullif(new.body, ''), 'sent a GIF'), 140);
    if new.reply_to is not null and new.reply_to <> new.user_id
       and not exists (select 1 from public.blocks where blocker_id = new.reply_to and blocked_id = new.user_id) then
      insert into public.notifications (user_id, actor_id, type, video_id, body) values (new.reply_to, new.user_id, 'reply', new.video_id, preview);
    end if;
    select user_id into recipient from public.videos where id = new.video_id;
    if recipient is not null and recipient <> new.user_id and recipient is distinct from new.reply_to
       and not exists (select 1 from public.blocks where blocker_id = recipient and blocked_id = new.user_id) then
      insert into public.notifications (user_id, actor_id, type, video_id, body) values (recipient, new.user_id, 'comment', new.video_id, preview);
    end if;
  elsif tg_table_name = 'follows' then
    if not exists (select 1 from public.blocks where blocker_id = new.following_id and blocked_id = new.follower_id)
       and not exists (select 1 from public.notifications where user_id = new.following_id and actor_id = new.follower_id and type = 'follow') then
      insert into public.notifications (user_id, actor_id, type) values (new.following_id, new.follower_id, 'follow');
    end if;
  end if;
  return new;
end;
$$;

-- People you've blocked can't comment on your videos or follow you.
drop policy if exists "not blocked by the creator" on public.comments;
create policy "not blocked by the creator" on public.comments as restrictive for insert to authenticated
  with check (not exists (select 1 from public.videos v where v.id = video_id and public.blocked_by(v.user_id)));
drop policy if exists "not blocked by them" on public.follows;
create policy "not blocked by them" on public.follows as restrictive for insert to authenticated
  with check (not public.blocked_by(following_id));

-- 3. Comments get the same kind of speed limit as DMs.
create or replace function public.comments_rate_limit() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if (select count(*) from public.comments where user_id = new.user_id and created_at > now() - interval '1 minute') >= 15 then
    raise exception 'slow down';
  end if;
  return new;
end;
$$;
drop trigger if exists comments_rate_limit on public.comments;
create trigger comments_rate_limit before insert on public.comments for each row execute function public.comments_rate_limit();

-- 4. Banned accounts can't post anything, right away, and their comments are hidden.
do $$
declare t text;
begin
  foreach t in array array['comments','messages','videos','likes','follows','saved','comment_votes','reports'] loop
    execute format('drop policy if exists "not banned" on public.%I', t);
    execute format('create policy "not banned" on public.%I as restrictive for insert to authenticated with check (not public.is_banned())', t);
  end loop;
end $$;
drop policy if exists "hide banned authors" on public.comments;
create policy "hide banned authors" on public.comments as restrictive for select to public
  using (not exists (select 1 from public.profiles p where p.id = user_id and p.banned_at is not null) or (select public.is_admin()));

-- 5. Profile pictures must be your own upload (or one of the site's own icons).
update public.profiles set avatar_url = 'https://4leaf.pages.dev/icons/claude-avatar.png?v=2'
  where avatar_url = 'https://notanaidev.github.io/myfyp/icons/claude-avatar.png?v=2';
alter table public.profiles drop constraint if exists profiles_avatar_url_check;
alter table public.profiles add constraint profiles_avatar_url_check check (
  avatar_url is null
  or avatar_url like 'https://vnserqkirzpuxnnqmouc.supabase.co/storage/v1/object/public/mytube-media/' || id::text || '/%'
  or avatar_url like 'https://4leaf.pages.dev/icons/%'
);

-- 10. A view counts once per signed-in person per video.
create or replace function public.record_view(vid uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null then return; end if;
  insert into public.watches (user_id, video_id, completion) values (auth.uid(), vid, 0) on conflict do nothing;
  if found then
    update public.videos set views = views + 1 where id = vid and deleted_at is null;
  end if;
end;
$$;

-- 14. Pin the search path like every other function.
alter function public.set_comment_edited_at() set search_path = '';

-- 7. Upload passes: at most 50 videos a day per account.
create table if not exists public.upload_slots (
  user_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);
create index if not exists upload_slots_user_time on public.upload_slots (user_id, created_at);
alter table public.upload_slots enable row level security; -- no policies: only take_upload_slot() touches it
create or replace function public.take_upload_slot() returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null then return false; end if;
  delete from public.upload_slots where created_at < now() - interval '2 days';
  if (select count(*) from public.upload_slots where user_id = auth.uid() and created_at > now() - interval '1 day') >= 50 then
    return false;
  end if;
  insert into public.upload_slots (user_id) values (auth.uid());
  return true;
end;
$$;

-- Signed-in only (functions are executable by everyone unless revoked from public).
revoke execute on function public.record_view(uuid), public.take_upload_slot(), public.is_banned(), public.blocked_by(uuid) from public, anon;
grant execute on function public.record_view(uuid), public.take_upload_slot(), public.is_banned(), public.blocked_by(uuid) to authenticated;

-- Clean up the duplicate like/follow alerts made before fix 2 (keeps the first of each).
delete from public.notifications n using public.notifications o
where n.type in ('like','follow') and o.type = n.type and o.user_id = n.user_id and o.actor_id = n.actor_id
  and o.video_id is not distinct from n.video_id and (o.created_at, o.id) < (n.created_at, n.id);
