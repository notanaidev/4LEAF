-- Photos and videos from the camera roll in DMs (applied as migration dm_photos_videos).
-- Paths must be the sender's own Cloudinary uploads; reports on these messages carry the media path
-- ("[photo] <path>" / "[video] <path>" in the excerpt) so moderators can see it. See reports-everything.sql
-- for the rest of fill_report.
alter table public.messages add column if not exists image_path text, add column if not exists video_path text;
alter table public.messages add constraint messages_image_path_check
  check (image_path is null or image_path ~ ('^' || sender_id::text || '/c/[0-9a-f-]{36}$'));
alter table public.messages add constraint messages_video_path_check
  check (video_path is null or video_path ~ ('^' || sender_id::text || '/[0-9a-f-]{36}\.[a-z0-9]{2,5}$'));
grant insert (image_path, video_path) on public.messages to authenticated;
