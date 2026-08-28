-- Remove ability rows that point at a channel which no longer exists.
--
-- `abilities` is a denormalised copy of "which channel can serve which model in
-- which group", rebuilt from the channel row on every channel write
-- (rebuildAbilitiesForChannel in src/model/ability.ts). Deleting a channel
-- through the app clears them too, but there is no foreign key, so any direct
-- DELETE against `channels` leaves the ability rows behind.
--
-- A stale row used to be able to win the weighted pick in pickChannelForModel
-- and then resolve to no channel, so the relay answered 503 "no available
-- channel" at random even though a healthy channel existed for that model. The
-- picker now joins `channels`, so orphans are inert; this clears the ones
-- already stored, which otherwise get scanned on every relay request.
DELETE FROM abilities
WHERE channel_id NOT IN (SELECT id FROM channels);
