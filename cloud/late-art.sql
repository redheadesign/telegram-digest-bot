-- Apply after schema.sql. The digest stays sent even if every image fails.
CREATE TABLE IF NOT EXISTS late_art (
 id text PRIMARY KEY,
 job_id text NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
 slot text NOT NULL,
 body text,
 state text NOT NULL DEFAULT 'staged'
   CHECK (state IN ('staged','queued','running','sending','sent','unknown','failed')),
 attempts smallint NOT NULL DEFAULT 0,
 lease text,
 lease_end bigint NOT NULL DEFAULT 0,
 sent_id integer,
 expires bigint NOT NULL,
 UNIQUE (job_id, slot)
);
CREATE INDEX IF NOT EXISTS late_art_queue ON late_art(state,lease_end);
CREATE INDEX IF NOT EXISTS late_art_expiry ON late_art(expires);

-- Only an acknowledged parent can release its pictures. A failed, interrupted
-- or retried parent must not leave the previous scene available for delivery.
CREATE OR REPLACE FUNCTION release_digest_art() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.state = 'sent' AND NEW.sent_id > 0 THEN
   UPDATE late_art SET state='queued' WHERE job_id=NEW.id AND state='staged';
 ELSE
   DELETE FROM late_art WHERE job_id=NEW.id;
 END IF;
 RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS digest_art_delivery ON jobs;
CREATE TRIGGER digest_art_delivery AFTER UPDATE OF state ON jobs
 FOR EACH ROW WHEN (OLD.state='sending' AND NEW.state IS DISTINCT FROM OLD.state)
 EXECUTE FUNCTION release_digest_art();

-- The original messages have already been erased. Invalidate the entire
-- group's remaining scenes on a withdrawal rather than retain an author list.
CREATE OR REPLACE FUNCTION cancel_digest_art() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE affected text;
BEGIN
 IF TG_TABLE_NAME='groups' THEN
   affected := OLD.id;
 ELSIF TG_OP='DELETE' THEN
   affected := OLD.gid;
 ELSE
   affected := NEW.gid;
 END IF;
 DELETE FROM late_art a USING jobs j WHERE j.gid=affected AND a.job_id=j.id;
 RETURN NULL;
END
$$;
DROP TRIGGER IF EXISTS digest_art_author ON authors;
CREATE TRIGGER digest_art_author AFTER DELETE ON authors
 FOR EACH ROW EXECUTE FUNCTION cancel_digest_art();
DROP TRIGGER IF EXISTS digest_art_exclusion ON author_exclusions;
CREATE TRIGGER digest_art_exclusion AFTER INSERT ON author_exclusions
 FOR EACH ROW EXECUTE FUNCTION cancel_digest_art();
DROP TRIGGER IF EXISTS digest_art_group ON groups;
CREATE TRIGGER digest_art_group AFTER UPDATE ON groups FOR EACH ROW
 WHEN ((OLD.active,OLD.member,OLD.selected,OLD.dest,OLD.dest_thread,OLD.telegram_id,OLD.forum)
   IS DISTINCT FROM
   (NEW.active,NEW.member,NEW.selected,NEW.dest,NEW.dest_thread,NEW.telegram_id,NEW.forum))
 EXECUTE FUNCTION cancel_digest_art();
