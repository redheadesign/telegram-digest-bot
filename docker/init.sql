-- Executed once by the PostgreSQL image in a fresh cluster.
-- The bot has its own role. The bootstrap password is never mounted in the bot.
DO $bootstrap$
DECLARE
    app_password text := trim(pg_read_file('/run/secrets/db_password'));
BEGIN
    IF app_password !~ '^[A-Za-z0-9_-]{40,100}$' THEN
        RAISE EXCEPTION 'Invalid generated application password';
    END IF;
    EXECUTE format('CREATE ROLE digest LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD %L', app_password);
END
$bootstrap$;
ALTER DATABASE digest OWNER TO digest;
REVOKE ALL ON DATABASE digest FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
ALTER SCHEMA public OWNER TO digest;
