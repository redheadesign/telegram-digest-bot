# Telegram Digest

**English** · [Русский](README.ru.md) · [How the prompts work](docs/PROMPTS.md) · [Latest release](https://github.com/redheadesign/telegram-digest-bot/releases/latest) · [Support the project](https://donatex.gg/donate/redheadesign)

Turn a busy Telegram group into a daily digest of decisions, tasks, open questions and memorable moments. Read it privately or post it to a group or forum topic. Run the bot, database and queue on one computer with Docker Compose. Choose English or Russian during setup.

> [!WARNING]
> **Intended for personal use.** Once collection is on, the bot includes new authors automatically unless you exclude them. It does not collect individual consent. Names, messages, replies and optional image previews can reach your chosen AI service. Personal use alone does not grant permission.
>
> Before adding the bot, explain the purpose, provider, retention and deletion process. Check [Telegram’s bot rules, section 4](https://telegram.org/tos/bot-developers#4-privacy) and [its AI and content terms](https://telegram.org/tos/content-licensing#large-language-models-and-ai). Telegram restricts AI use and describes possible exceptions involving explicit, informed, ongoing consent from everyone concerned for the specific content and chat. If you cannot establish permission, leave collection off and keep the bot out of the group.
>
> Alternatives include a separate group for volunteers, manually submitting only selected messages, or getting everyone's agreement and checking again when membership changes. These require your own procedures or code changes. The bot does not enforce them.

## Before you start

- Use a Linux server or a computer running Linux containers through Docker Desktop. Install [Docker with Compose v2 or newer](https://docs.docker.com/compose/install/), [Git](https://git-scm.com/downloads) and [Python 3.10+](https://www.python.org/downloads/). The images target Linux x86-64 and ARM64.
- Create a **new bot** in [@BotFather](https://t.me/BotFather). Keep its token private. Use an account with Codex access or a compatible HTTPS model API with your own key. Hosting and models may cost money.
- The computer must be online to receive messages and send digests. [Telegram keeps pending updates for at most 24 hours](https://core.telegram.org/bots/api#getting-updates). No public port, domain, cloud database or Vercel account is required. AI inference still uses an external service.

## Install

Run these commands in a private terminal under your own user account. On Windows, use PowerShell and substitute `py -3` for `python3`.

```sh
git clone https://github.com/redheadesign/telegram-digest-bot.git
cd telegram-digest-bot
python3 setup.py
```

Choose `en` or `ru`, select a provider, and paste the BotFather token at the hidden prompt. Enter **your own numeric Telegram user ID**, or press Enter and privately send the one-time pairing command to your new bot within two minutes. Pairing requires a new bot without a webhook. Do not share that command. The installer refuses to overwrite an existing setup.

### Option A · Codex with ChatGPT

```sh
docker compose build
docker compose run --rm --no-deps worker codex login --device-auth
docker compose up -d
```

Follow the [device sign-in instructions](https://developers.openai.com/codex/auth#device-code-authentication). Sign in on your own device. Keep the code and the login volume private. You can leave the model names empty to use the CLI defaults.

### Option B · Compatible model API

Choose `openai` in the installer. Enter the key at the hidden prompt. **Check `AI_BASE_URL` before starting** so the key and messages go to the right service. In `.env`, set the provider's HTTPS base URL and model names. For example, the built-in OpenAI defaults are

```dotenv
AI_PROVIDER=openai
AI_BASE_URL=https://api.openai.com/v1
TEXT_MODEL=gpt-4.1-mini
VISION_MODEL=gpt-4.1-mini
IMAGE_MODEL=gpt-image-1
```

The text API must support Chat Completions with strict JSON Schema. Previews require image inputs. Drawings require Images Generations with `1536x1024` and `data[].b64_json`. Provider compatibility varies. For a text-only setup, set `ILLUSTRATIONS=false`, `MEMES=false` and `CLOUD_PREVIEWS=false`.

```sh
docker compose up -d --build
```

## Send the first digest

1. Run `docker compose ps`. The database and bot should be healthy and the worker running. In your private chat with the bot, send `/start`. Only the configured owner can use the menu.
2. In BotFather, adjust [Group Privacy](https://core.telegram.org/bots/features#privacy-mode) only if you have permission to process ordinary group messages. With privacy mode on, most ordinary messages are invisible. Re-add the bot if you changed that setting after adding it. Grant only the posting and media permissions you need.
3. Choose **Add group → Choose group**, then add the bot from your account. Under **My groups**, choose the group, set **Time and time zone** (for example `19:00 Europe/London`) and **Delivery settings**. Check the displayed destination and time zone before proceeding. The default schedule is `19:00 Europe/Moscow`.
4. Choose **Start collection**. The bot sees new messages only. The destination topic controls where the digest goes. The input covers the connected group. Use **Members** to exclude an author and delete their buffered messages.
5. After **51 eligible messages**, use **Create and send digest** for 24 hours, 2 days or 7 days, or wait for the daily schedule. Commands, bot posts, external forwards and excluded authors do not count. A conversation with no useful points or memes can yield an empty issue.

For a first test, use an isolated group with invented messages and delivery to your private chat. A manual digest consumes the messages it delivers. Switching between private and group delivery clears the old buffer. A 24-hour pause stops processing while collection continues. Use **Stop collection** to stop intake.

## Language, images and recovery

Change `BOT_LANGUAGE=en` to `BOT_LANGUAGE=ru` in `.env`, or vice versa. Run `docker compose up -d` and send `/start` again. Menus, notifications, headings, summaries and meme captions follow this installation-wide setting. Evidence quotes keep their original language. Changing the language does not translate earlier digests.

| Setting | Default | Effect |
| --- | --- | --- |
| `ILLUSTRATIONS` | `true` | Draw up to three topic illustrations and illustrate selected memes. Choose a style under **Illustrations**. |
| `MEMES` | `true` | Select up to three jokes with source evidence. When drawings are off, captions can still appear. |
| `CLOUD_PREVIEWS` | `false` | When enabled, send resized images and sticker previews to the configured model. Captions are text and may still be processed when off. |

[See the editorial rules, image prompts and a worked example](docs/PROMPTS.md). Verify important facts against the original messages.

**Late illustrations.** The bot publishes the text with any finished drawings. As the remaining pictures become available, it edits the original post to place them under their headings or in the meme carousel. It can retry each missing picture up to three times within 24 hours, while the source data is still eligible.

**Automatic retries.** Temporary failures trigger up to eight attempts in total. If Telegram might have accepted a post but the confirmation was lost, the bot schedules **one retry after 10 minutes**. This can create a duplicate if the first post went through. If the bot stops retrying, check the destination before choosing **Retry delivery…**. See [retry timing and limits](docs/OPERATIONS.md#automatic-retries).

## Update safely

This update needs no database migration. Older jobs that would have sent pictures as replies lack the original post template. The bot discards those jobs and leaves the published digests intact.

Use the same directory and Compose project name so the database and login volumes stay attached. Keep your changes in `.env` and `.secrets/`. Back up your settings, secrets, database and login volume on encrypted storage before upgrading. Check the [release notes](https://github.com/redheadesign/telegram-digest-bot/releases) for migration instructions.

```sh
git status --short
git pull --ff-only
docker compose up -d --build
docker compose ps
```

If your checkout has edits, review them first. To follow releases, use **Watch → Custom → Releases** on GitHub. To stop the service without removing volumes, run `docker compose stop`. Avoid `down -v`, which removes named volumes. See [operations and recovery](docs/OPERATIONS.md) for backups, rollback, diagnostics and the offline test suite.

## Privacy and license

The bot stores encrypted message bodies, selected labels and pending artwork in PostgreSQL. Routing IDs, timestamps and some operational metadata are stored separately in the database in readable form. Use disk encryption, protect backups and keep the data key separate. Never publish `.env`, `.secrets/`, Docker volumes, screenshots or real conversations. [Read the data lifecycle and security notes](docs/OPERATIONS.md#data-lifecycle).

Copyright © 2026 Telegram Digest contributors. Released under [GNU GPL version 3 or any later version](LICENSE), SPDX `GPL-3.0-or-later`. You can use, modify and redistribute the code, including commercially. When distributing modified versions, preserve notices, identify changes, license the covered work under the GPL and provide corresponding source as required. The personal-use warning explains the project's intended use. Telegram and model providers have separate terms. The software comes without warranty.
