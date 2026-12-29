-- Invoked on startup and once per minute under digest_lock.
DELETE FROM messages WHERE expires <= extract(epoch from now())::bigint + 60;
 DELETE FROM published_facts WHERE expires <= extract(epoch from now())::bigint;
 DELETE FROM participants WHERE seen_at <= extract(epoch from now())::bigint - 604800;
 UPDATE jobs SET parts=NULL,parts_exp=0 WHERE parts IS NOT NULL AND parts_exp <= extract(epoch from now())::bigint + 60;
 DELETE FROM jobs WHERE expires <= extract(epoch from now())::bigint;
 DELETE FROM receipts WHERE expires <= extract(epoch from now())::bigint;
 DELETE FROM dialog WHERE expires <= extract(epoch from now())::bigint;
 DELETE FROM caps WHERE day < floor(extract(epoch from now())/86400)-7;
 DELETE FROM author_caps WHERE day < floor(extract(epoch from now())/86400)-7;
 DELETE FROM late_art WHERE expires <= extract(epoch from now())::bigint;
