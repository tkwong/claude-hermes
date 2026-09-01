-- Provenance for backfilled messages.
--
-- The broker's inbox.db has always been the real transcript (inbox = what the
-- user sent, message_log = what we sent back), while the per-lane state.db
-- `messages` table — the one recall_memory searches — was only ever written by
-- the metered CLI path in runner.ts. Broker lanes never go through that path,
-- so `messages` sat empty and recall found nothing.
--
-- Replaying inbox.db into `messages` is a one-shot import over real data, and it
-- WILL be run more than once (per machine, and again after a bad run). These two
-- columns record where a row came from; the partial unique index makes a second
-- run a no-op at the storage layer rather than trusting the importer to be
-- careful. Live-path rows leave both NULL and are untouched by the index.

ALTER TABLE messages ADD COLUMN origin TEXT;
ALTER TABLE messages ADD COLUMN origin_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_origin
  ON messages(origin, origin_id)
  WHERE origin IS NOT NULL;
