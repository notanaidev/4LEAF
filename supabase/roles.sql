-- Roles: badges like "Creative Director" that admins give people in the moderator panel. Everyone sees them; they carry no powers.
-- Kept apart from profiles, which people can write to themselves.
create table public.roles (
  id uuid primary key default gen_random_uuid(),
  name text not null check (name = btrim(name) and char_length(name) between 1 and 24),
  emoji text not null check (char_length(emoji) between 1 and 16),
  created_at timestamptz not null default clock_timestamp()
);
create unique index roles_name on public.roles (lower(name));
create table public.user_roles (
  user_id uuid not null references public.profiles on delete cascade,
  role_id uuid not null references public.roles on delete cascade,
  primary key (user_id, role_id)
);
create index user_roles_role on public.user_roles (role_id);
alter table public.roles enable row level security;
alter table public.user_roles enable row level security;
revoke all on public.roles, public.user_roles from anon, authenticated;
grant select on public.roles, public.user_roles to anon, authenticated;
grant insert, delete on public.roles, public.user_roles to authenticated;
create policy "roles are public" on public.roles for select using (true);
create policy "admins add roles" on public.roles for insert to authenticated with check ((select public.is_admin()));
create policy "admins delete roles" on public.roles for delete to authenticated using ((select public.is_admin()));
create policy "given roles are public" on public.user_roles for select using (true);
create policy "admins give roles" on public.user_roles for insert to authenticated with check ((select public.is_admin()));
create policy "admins take roles" on public.user_roles for delete to authenticated using ((select public.is_admin()));

insert into public.roles (emoji, name) values
  ('👑', 'Founder'), ('🤝', 'Co-Founder'), ('🎨', 'Creative Director'), ('💻', 'Developer'), ('🖌️', 'Designer'), ('🛡️', 'Moderator'),
  ('🧪', 'Alpha Tester'), ('🔬', 'Beta Tester'), ('💡', 'Idea Maker'), ('🐛', 'Bug Hunter'), ('⭐', 'Top Creator'), ('🎵', 'Musician'),
  ('✏️', 'Artist'), ('🌱', 'Early Member'), ('💎', 'VIP'), ('🍀', 'Friend of 4leaf');

-- The finish of a role's badge; admins pick it in the moderator panel.
alter table public.roles add column look text not null default 'silver'
  check (look in ('gold','holo','midnight','ruby','emerald','sapphire','amethyst','rose','silver','bronze'));
grant update (look) on public.roles to authenticated;
create policy "admins restyle roles" on public.roles for update to authenticated using ((select public.is_admin())) with check ((select public.is_admin()));

-- Badges show the name only now, so new roles come without an emoji.
alter table public.roles alter column emoji drop not null;
