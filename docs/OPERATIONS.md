# Operating Telegram Digest

[English setup](../README.md) · [Русская версия](OPERATIONS.ru.md) · [Prompts](PROMPTS.md)

## Services

| Service | Purpose | Connections |
| --- | --- | --- |
| `bot` | Long polling, owner menu, scheduling, message filters and delivery | Outbound Telegram HTTPS, private database and worker networks |
| `db` | PostgreSQL 17 with a persistent volume | Internal database network only |
| `worker` | Summaries, previews and art | Internal queue over HTTP with a worker key, outbound AI requests |

No service publishes a host port. Use one instance per service. The setup utility connects to Telegram only if you request owner pairing. The bot refuses an existing webhook. Never reuse a token already running elsewhere. The project directory name determines the default Compose project and volume names.

Use a protected host and encrypted storage. The ability to administer Docker gives access to the bot's data. Do not mount the Docker socket or share this account with untrusted people.

## Data lifecycle

- Only the owner can operate the menu. Participant names and IDs may enter the group directory even before collection starts. Inspect permissions and arrange consent **before adding the bot**. Share a clear privacy notice, provider details, retention times and a way to request deletion with everyone concerned.
- While enabled, collection includes new authors by default. Per UTC day the bot accepts up to 2,000 messages or 768 KiB per group, and 400 messages or 192 KiB per author. The schedule uses the group's time zone. A missed window can be combined with the next one.
- Eligible bodies and captions, group labels, saved progress and art tasks are encrypted at the application layer. The database also holds readable routing IDs, timing, counters and job status. Use encryption for the entire disk and backups. Losing the data key can make encrypted content unrecoverable.
- Source messages expire after eight days or are removed after confirmed publication for that interval. Jobs expire after seven days. The recent participant directory ages out after seven days. Author IDs, group settings and exclusions can persist while the group is connected. Cleanup runs on startup and once per minute while the bot is on.
- Excluding an author clears their buffered messages. Disconnecting a group removes its stored data. Already sent posts, provider-side data and backup copies need separate handling. A queued drawing may contain a scene based on the discussion. Delivery stops on relevant participant or destination changes and expires within a day.
- With cloud generation enabled, names, message text, times, source identifiers, reply relationships and captions can go to the model. Optional media previews and generated illustrations use separate settings. Check the provider's handling and retention policy before using it. The bot never changes AI providers automatically.

## Updates and recovery

1. Check the release notes. Confirm that `git status --short` is empty and record `git rev-parse HEAD`. Wait for in-flight work to finish. Stop the application with `docker compose stop worker bot`.
2. Keep `.env` and `.secrets/` in a protected backup separate from the database. Protect the Codex volume or plan to sign in again. During downtime the bot cannot collect events. Do not copy live PostgreSQL volume files.
3. For a database backup, use a private directory on an encrypted disk **outside the checkout**. The example uses its parent. Choose a new filename each time. The dump contains private material. Test restoration on an isolated database without a live Telegram token.

```sh
docker compose exec -T db pg_dump -U postgres -d digest -Fc -f /tmp/digest.dump
docker compose cp db:/tmp/digest.dump ../digest-backup.dump
docker compose exec -T db rm /tmp/digest.dump
```

4. Run `git pull --ff-only`, then `docker compose up -d --build`. Schema changes run when the bot starts. Check `docker compose ps` and send `/start`. To use a particular release, fetch tags and check out that exact tag instead of pulling. Use `git switch main` to resume tracking the branch.
5. For rollback, stop the application services, switch to the recorded revision with `git switch --detach <revision>` and rebuild. If the schema is incompatible, restore into a **fresh** installation with the matching secrets, bot identity and previous version. Never run two live pollers for one token. Start only `db` first.

```sh
docker compose up -d --wait db
docker compose cp ../digest-backup.dump db:/tmp/digest.dump
docker compose exec -T db pg_restore -U postgres -d digest --exit-on-error --single-transaction /tmp/digest.dump
docker compose exec -T db rm /tmp/digest.dump
```

Check delivery state before enabling the restored worker. A stale backup may contain jobs that Telegram has already received. Keep the old volumes intact until you confirm recovery. If a credential leaks, revoke it with the issuer, replace its file privately and recreate the affected container. Do not regenerate the data key or database password on a live volume.

## When something goes wrong

Use `docker compose ps` and inspect recent event codes locally. Share only the time and the code. Keep logs, credentials, IDs and conversations out of issues.

| Symptom or event | What to check |
| --- | --- |
| `invalid_secrets`, `database_unavailable` | Check file permissions, correct volume and database initialization. The database role is created only on first boot. |
| `webhook_active`, `poll_conflict` | Another installation controls the token. Use a new bot or arrange an explicit migration. |
| `installation_mismatch` | The owner, bot or encryption key differs from the original database binding. Restore the matching settings. |
| `telegram_unavailable`, `poll_retry` | Check connectivity, bot token and Telegram availability. |
| No digest | Check the selected group, delivery topic, permissions, collection start time, schedule, pause and 51-message minimum. A quiet day may yield no publishable facts. |
| `worker_unavailable` or repeated model failures | Check provider and model names, credits, and the worker key. For Codex, run `docker compose run --rm --no-deps worker codex login status` privately. |
| `art_pending` | The worker can send text first and retry the drawing as a reply. Check model support and permission to send photos. |
| `unknown` | Inspect the destination first. A timeout, malformed response or lost confirmation can leave delivery uncertain. Use **Retry delivery…** only if the post is missing. |
| `delivery_timeout`, `delivery_transport`, `delivery_upstream_5xx`, `delivery_missing_message_id` | These codes identify the stage without logging response bodies. They do not prove that the post is absent. |

## Offline tests

After installing dependencies, these tests use synthetic messages, a temporary database and simulated external responses. They do not call Telegram or a live AI model. Use Node.js 24 and Python 3.12 in a virtual environment. Run from the repository root in a POSIX shell.

```sh
npm ci --prefix cloud --ignore-scripts
npm test --prefix cloud
python -m pip install -r worker/requirements.txt
python -B tests/test_setup.py
python -B -m unittest discover -s worker
BOT_LANGUAGE=en node tests/pipeline.mjs
BOT_LANGUAGE=ru node tests/pipeline.mjs
```

The [CI workflow](../.github/workflows/check.yml) also builds the containers, starts PostgreSQL and a simulated Telegram connection, checks the worker and restarts the bot. Use a separate test bot for an authorized live check.
