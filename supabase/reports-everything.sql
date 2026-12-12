-- Reports for comments, direct messages and profiles (videos could already be reported).
-- Each report keeps a copy of what was reported (excerpt) and who it's about, filled in by the database,
-- so moderators still see it if the person deletes it, and nobody can fake those fields.
alter table public.reports alter column video_id drop not null;
alter table public.reports
  add column if not exists comment_id uuid references public.comments(id) on delete set null,
  add column if not exists message_id uuid references public.messages(id) on delete set null,
  add column if not exists profile_id uuid references public.profiles(id) on delete cascade,
  add column if not exists kind text,
  add column if not exists reported_user_id uuid references auth.users(id) on delete cascade,
  add column if not exists excerpt text;
update public.reports set kind = 'video' where kind is null;
alter table public.reports alter column kind set not null;
alter table public.reports drop constraint if exists reports_kind_check;
alter table public.reports add constraint reports_kind_check check (kind in ('video','comment','message','profile'));
-- At most one target (a deleted comment/message leaves none, but the excerpt stays).
alter table public.reports drop constraint if exists reports_one_target;
alter table public.reports add constraint reports_one_target check (num_nonnulls(video_id, comment_id, message_id, profile_id) <= 1);
create index if not exists reports_reported_user_idx on public.reports (reported_user_id);

create or replace function public.fill_report()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare me uuid := auth.uid();
begin
  if num_nonnulls(new.video_id, new.comment_id, new.message_id, new.profile_id) <> 1 then
    raise exception 'report exactly one thing';
  end if;
  -- No flooding: 30 reports an hour per person.
  if (select count(*) from public.reports where reporter_id = me and created_at > now() - interval '1 hour') >= 30 then
    raise exception 'too many reports, try again later';
  end if;
  if new.video_id is not null then
    new.kind := 'video';
    select v.user_id, v.title into new.reported_user_id, new.excerpt from public.videos v where v.id = new.video_id;
  elsif new.comment_id is not null then
    new.kind := 'comment';
    select c.user_id, c.body into new.reported_user_id, new.excerpt from public.comments c where c.id = new.comment_id;
  elsif new.message_id is not null then
    new.kind := 'message';
    -- Only messages sent to you can be reported.
    select m.sender_id, m.body into new.reported_user_id, new.excerpt from public.messages m
      where m.id = new.message_id and m.recipient_id = me;
    if not found then raise exception 'you can only report messages sent to you'; end if;
  else
    new.kind := 'profile';
    select p.id, '@' || p.username || coalesce(' · ' || p.display_name, '') || coalesce(E'\n' || p.bio, '')
      into new.reported_user_id, new.excerpt from public.profiles p where p.id = new.profile_id;
  end if;
  if new.reported_user_id is null then raise exception 'nothing to report'; end if;
  if new.reported_user_id = me then raise exception 'you can''t report yourself'; end if;
  new.excerpt := left(new.excerpt, 1000);
  return new;
end;
$$;
drop trigger if exists fill_report on public.reports;
create trigger fill_report before insert on public.reports for each row execute function public.fill_report();

-- Moderators can remove a reported comment.
create or replace function public.admin_delete_comment(cid uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.is_admin() then raise exception 'admins only'; end if;
  delete from public.comments where id = cid;
end;
$$;
revoke all on function public.admin_delete_comment(uuid) from public, anon;
grant execute on function public.admin_delete_comment(uuid) to authenticated;
