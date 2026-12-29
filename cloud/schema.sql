CREATE TABLE IF NOT EXISTS digest_lock (id integer PRIMARY KEY, seen_at bigint NOT NULL DEFAULT 0);
INSERT INTO digest_lock(id) VALUES (1) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS groups (
 id text PRIMARY KEY, title text NOT NULL, member boolean NOT NULL DEFAULT false,
 selected boolean NOT NULL DEFAULT false, active boolean NOT NULL DEFAULT false,
 clock text NOT NULL DEFAULT '19:00', zone text NOT NULL DEFAULT 'Europe/Moscow',
 dest text NOT NULL DEFAULT 'group', cursor_at bigint NOT NULL DEFAULT 0,
 next_at bigint NOT NULL DEFAULT 0, generation integer NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS authors (gid text REFERENCES groups ON DELETE CASCADE, uid text NOT NULL, since_at bigint NOT NULL, PRIMARY KEY(gid,uid));
CREATE TABLE IF NOT EXISTS receipts (id text PRIMARY KEY, expires bigint NOT NULL);
CREATE TABLE IF NOT EXISTS messages (
 gid text REFERENCES groups ON DELETE CASCADE, mid integer NOT NULL, uid text NOT NULL,
 ts bigint NOT NULL, edited bigint NOT NULL, seq bigint NOT NULL, body text NOT NULL,
 expires bigint NOT NULL, PRIMARY KEY(gid,mid));
CREATE INDEX IF NOT EXISTS messages_window ON messages(gid,ts);
CREATE TABLE IF NOT EXISTS jobs (
 id text PRIMARY KEY, gid text REFERENCES groups ON DELETE CASCADE, a bigint NOT NULL, b bigint NOT NULL,
 state text NOT NULL DEFAULT 'queued', lease text, lease_end bigint NOT NULL DEFAULT 0,
 snapshot text, profile text NOT NULL DEFAULT '', parts text, parts_exp bigint NOT NULL DEFAULT 0, first_at bigint NOT NULL DEFAULT 0,
 elapsed integer NOT NULL DEFAULT 0, sent_id integer, note text NOT NULL DEFAULT '',
 count integer NOT NULL DEFAULT 0, expires bigint NOT NULL, UNIQUE(gid,a,b));
CREATE INDEX IF NOT EXISTS jobs_queue ON jobs(state,b);
CREATE TABLE IF NOT EXISTS dialog (id integer PRIMARY KEY, value text NOT NULL, expires bigint NOT NULL);
CREATE TABLE IF NOT EXISTS caps (gid text REFERENCES groups ON DELETE CASCADE, day bigint NOT NULL, n integer NOT NULL, bytes integer NOT NULL DEFAULT 0, limited boolean NOT NULL DEFAULT false, PRIMARY KEY(gid,day));
CREATE TABLE IF NOT EXISTS author_caps (gid text NOT NULL, uid text NOT NULL, day bigint NOT NULL, n integer NOT NULL, bytes integer NOT NULL, PRIMARY KEY(gid,uid,day), FOREIGN KEY(gid,uid) REFERENCES authors ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS participants (
 gid text REFERENCES groups ON DELETE CASCADE, uid text NOT NULL, label text NOT NULL, seen_at bigint NOT NULL, PRIMARY KEY(gid,uid));
CREATE TABLE IF NOT EXISTS published_facts (
 gid text NOT NULL, mid integer NOT NULL, uid text NOT NULL, ts bigint NOT NULL, body text NOT NULL, expires bigint NOT NULL,
 PRIMARY KEY(gid,mid), FOREIGN KEY(gid,uid) REFERENCES authors ON DELETE CASCADE);
CREATE INDEX IF NOT EXISTS facts_window ON published_facts(gid,ts);
ALTER TABLE groups ADD COLUMN IF NOT EXISTS history_from bigint NOT NULL DEFAULT 0;
ALTER TABLE groups ADD COLUMN IF NOT EXISTS checked_at bigint NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS author_exclusions (
 gid text REFERENCES groups ON DELETE CASCADE, uid text NOT NULL, PRIMARY KEY(gid,uid));
UPDATE groups SET history_from=extract(epoch from now())::bigint WHERE active AND history_from=0;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS manual boolean NOT NULL DEFAULT false;
ALTER TABLE groups ADD COLUMN IF NOT EXISTS telegram_id text;
ALTER TABLE groups ADD COLUMN IF NOT EXISTS forum boolean NOT NULL DEFAULT false;
ALTER TABLE groups ADD COLUMN IF NOT EXISTS dest_thread integer;
ALTER TABLE groups ADD COLUMN IF NOT EXISTS illustration_style text NOT NULL DEFAULT 'gazette'
 CHECK (illustration_style IN ('gazette','red_ink'));
CREATE UNIQUE INDEX IF NOT EXISTS groups_telegram_id ON groups(telegram_id) WHERE telegram_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS forum_topics (
 gid text NOT NULL REFERENCES groups(id) ON DELETE CASCADE, thread integer NOT NULL CHECK(thread>1),
 label text, closed boolean NOT NULL DEFAULT false, PRIMARY KEY(gid,thread));
ALTER TABLE forum_topics ADD COLUMN IF NOT EXISTS named_at integer NOT NULL DEFAULT 0;
ALTER TABLE forum_topics ADD COLUMN IF NOT EXISTS state_at integer NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS digest_poll (
 id integer PRIMARY KEY CHECK (id=1), next_update bigint NOT NULL DEFAULT 0,
 committed_at bigint NOT NULL DEFAULT 0, binding text NOT NULL
);
