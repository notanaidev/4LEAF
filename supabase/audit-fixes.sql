-- Fixes from the December 2026 audit. Safe to run more than once.

-- Upload limit: one person's uploads take turns, so 20 started at once can't all see "49 used".
create or replace function public.take_upload_slot() returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null then return false; end if;
  perform pg_advisory_xact_lock(hashtext('upload_slot:' || auth.uid()::text));
  delete from public.upload_slots where created_at < now() - interval '2 days';
  if (select count(*) from public.upload_slots where user_id = auth.uid() and created_at > now() - interval '1 day') >= 50 then
    return false;
  end if;
  insert into public.upload_slots (user_id) values (auth.uid());
  return true;
end $$;
