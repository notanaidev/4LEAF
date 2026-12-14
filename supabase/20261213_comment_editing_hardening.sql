-- Comment editing hardening.
-- The app edits only the comment body; the database owns edited_at.
alter table public.comments
  add column if not exists edited_at timestamptz;

drop policy if exists "edit own comments" on public.comments;
create policy "edit own comments" on public.comments
  for update to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

revoke update on public.comments from anon, authenticated;
grant update (body) on public.comments to authenticated;

create or replace function public.set_comment_edited_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.body is distinct from old.body then
    new.edited_at := now();
  end if;
  return new;
end;
$$;

drop trigger if exists comments_set_edited_at on public.comments;
create trigger comments_set_edited_at
  before update of body on public.comments
  for each row execute function public.set_comment_edited_at();
