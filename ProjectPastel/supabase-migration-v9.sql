-- ─────────────────────────────────────────────────────────────────────────────
-- ProjectPastel — Migration v9: editable playlists on livestreams.html
-- Paste into the Supabase SQL Editor and click Run. Safe to run twice.
--
--   playlists   YouTube playlists shown on the livestreams page, in sort_order.
--               Anyone can read; signed-in editors add, edit, reorder, delete.
-- The seed copies the list that used to be hardcoded in livestreams.html and
-- only runs while the table is empty.
-- ─────────────────────────────────────────────────────────────────────────────

create table if not exists playlists (
  id         uuid        primary key default gen_random_uuid(),
  youtube_id text        not null,
  title      text        not null,
  cover_url  text        not null default '',
  sort_order int         not null default 0,
  created_at timestamptz not null default now()
);

alter table playlists enable row level security;
drop policy if exists "public read playlists" on playlists;
drop policy if exists "auth write playlists"  on playlists;
create policy "public read playlists" on playlists for select using (true);
create policy "auth write playlists"  on playlists for all using (auth.role() = 'authenticated');

insert into playlists (youtube_id, title, cover_url, sort_order)
select * from (values
  ('PL5BJiQEfMnEmV_LJN_TKKWTtcjjx6qEkG', 'Brotherhood', 'https://i.ytimg.com/vi/Td-DRheHVAc/hqdefault.jpg', 0),
  ('PL5BJiQEfMnEnWzfFF79kivJ-bCqR2a_3m', 'Dark Reign', 'https://i.ytimg.com/vi/NDsf7d5Vy6A/hqdefault.jpg', 1),
  ('PL5BJiQEfMnEnr-_wCZ6FdoqmB58dntQb2', 'Strixhaven: Magic Within', 'https://i.ytimg.com/vi/0xLAOmRIiGw/hqdefault.jpg', 2),
  ('PL5BJiQEfMnElhe-ZVbdweFLQ6wGl7Az0G', 'Fallen Throne', 'https://i.ytimg.com/vi/EtRNICi7xsY/hqdefault.jpg', 3),
  ('PL5BJiQEfMnEkOkf4gpq55agjVoxHp8GDB', 'One Shots', 'https://i.ytimg.com/vi/6ePrjn4WDGU/hqdefault.jpg', 4),
  ('PL5BJiQEfMnEnca84zNanVvE2w-Sovhm-u', 'New Blood', 'https://i.ytimg.com/vi/kuoyUmVQJiE/hqdefault.jpg', 5),
  ('PL5BJiQEfMnEkxMI5pU9yYrfZiivJ7QiU_', 'Bound By Night', 'https://i.ytimg.com/vi/8g1IxkroqrU/hqdefault.jpg', 6),
  ('PL5BJiQEfMnEnrR1jAAm7_2lOfa9LfuJXY', 'Whispering Pantheon', 'https://i.ytimg.com/vi/Sb1-PfLfmHM/hqdefault.jpg', 7),
  ('PL5BJiQEfMnEkJT4OC1QI8KXxDYJIw5g4Q', 'ASMR Roleplay', 'https://i.ytimg.com/vi/UUWptSDzPuU/hqdefault.jpg?sqp=-oaymwEXCOADEI4CSFryq4qpAwkIARUAAIhCGAE=&rs=AOn4CLD_Akk522pFraCD5eKdrm_LcktUGA', 8),
  ('PL5BJiQEfMnElfsIpn4v8rJAxVuc00pPOF', 'Dungeons & Cuties', 'https://i.ytimg.com/vi/mC8Hv9m5z9w/hqdefault.jpg', 9),
  ('PL5BJiQEfMnEmUS_SP5YoyTeHjvXxGvbhi', 'Judas by Night', 'https://i.ytimg.com/vi/yWWHzDbSrzY/hqdefault.jpg', 10),
  ('PL5BJiQEfMnEm-9S3zqaR77q_kFEy7K9tV', 'Salem NY by Night', 'https://i.ytimg.com/vi/aNjCiRNIES4/hqdefault.jpg', 11),
  ('PL5BJiQEfMnEkn9tUqhzCwZH3y9JKnrTi7', 'Call to Shadow', 'https://i.ytimg.com/vi/LlLeNZz67Yk/hqdefault.jpg', 12),
  ('PL5BJiQEfMnEkfRxZl2hsIKkUJD3-ipv6h', 'It Takes Two Playthrough', 'https://i.ytimg.com/vi/tIfP2K1JAJE/hqdefault.jpg', 13),
  ('PL5BJiQEfMnElgtzp_nXq8TYffJqeAYEby', 'Nocturne Mortalis', 'https://i.ytimg.com/vi/iF9PgRWlhKU/hqdefault.jpg', 14),
  ('PL5BJiQEfMnEny9whx4rimFG_o0IyrosYX', 'Witherdeep Forest & Flame', 'https://i.ytimg.com/vi/D1xi2htY6d4/hqdefault.jpg', 15),
  ('PL5BJiQEfMnElyGRQKtFDQjUEwJTLiTd_a', 'Steel & Starlight', 'https://i.ytimg.com/vi/iK_wfirfTsk/hqdefault.jpg', 16),
  ('PL5BJiQEfMnEml2meNSkXmhrFunGBDPdyI', 'Unclaimed Night', 'https://i.ytimg.com/vi/MmbCuqPsVW0/hqdefault.jpg', 17),
  ('PL5BJiQEfMnEmzvVnslvFvW381g3s6AczL', 'RAW Games', 'https://i.ytimg.com/vi/Omba8wJ8sZM/hqdefault.jpg', 18)
) v(youtube_id, title, cover_url, sort_order)
where not exists (select 1 from playlists);
