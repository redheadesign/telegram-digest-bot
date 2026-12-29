"""Interactive first-run configuration. No credentials in arguments or .env."""
import argparse
import base64
import getpass
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import time
import urllib.request
import warnings

ROOT = Path(__file__).resolve().parent
LANG = "en"


def say(en, ru):
    return ru if LANG == "ru" else en


def ask(prompt, choices, default):
    while True:
        reply = input(prompt + f" [{default}] ").strip().lower() or default
        if reply in choices:
            return reply
        print(" / ".join(choices))


def hidden(label, check):
    # getpass normally falls back to echoing input if the terminal is unavailable.
    with warnings.catch_warnings():
        warnings.simplefilter("error", getpass.GetPassWarning)
        while True:
            value = getpass.getpass(label + " ").strip()
            if check(value):
                return value
            print(say("Check the value and try again.", "Проверь значение и повтори ввод."))


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def identify_owner(token):
    """Verify possession of a new bot's private chat. Never acknowledge queued events."""
    client = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())

    def telegram(method, payload):
        req = urllib.request.Request("https://api.telegram.org/bot" + token + "/" + method,
                                     data=json.dumps(payload).encode(),
                                     headers={"Content-Type": "application/json"})
        with client.open(req, timeout=16) as response:
            data = json.loads(response.read(4_194_304))
        if data.get("ok") is not True:
            raise ValueError
        return data["result"]

    try:
        if telegram("getWebhookInfo", {}).get("url") != "":
            raise ValueError
        code = "/pair_" + secrets.token_hex(8)
        print(say("Within 2 minutes, send this command privately to your new bot. Keep it private.",
                  "В течение двух минут отправь команду в личку новому боту. Никому её не показывай."))
        print(code)
        end = time.monotonic() + 120
        while time.monotonic() < end:
            for event in telegram("getUpdates", {"timeout": 8, "limit": 100}):
                message = event.get("message", {})
                chat = message.get("chat", {})
                user = message.get("from", {})
                uid = user.get("id")
                if (message.get("text") == code and chat.get("type") == "private"
                        and chat.get("id") == uid and user.get("is_bot") is False
                        and type(uid) is int and 0 < uid < 2**53):
                    return str(uid)
            time.sleep(2)
    except Exception:
        # A network exception may include the bot URL and the credential.
        pass
    sys.exit(say("Pairing failed. Check the token, network and webhook, or enter your numeric ID.",
                 "Привязка не удалась. Проверь токен, сеть и webhook или введи числовой ID."))


def private_dir(path):
    path.mkdir(mode=0o700)
    if os.name == "nt":
        # Use the caller's SID, including on localized Windows.
        account = subprocess.check_output(
            ["whoami", "/user", "/fo", "csv", "/nh"], stderr=subprocess.DEVNULL
        )
        sid = re.search(rb"S-1-[0-9-]+", account)
        if not sid:
            raise OSError("SID")
        subprocess.run(["icacls", str(path), "/inheritance:r", "/grant:r",
                        "*" + sid.group().decode("ascii") + ":(OI)(CI)F"],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)


def initialize(path, lang, provider, token, owner, api_key):
    target = path / ".secrets"
    env = path / ".env"
    if env.exists() or env.is_symlink() or target.exists() or target.is_symlink():
        raise FileExistsError
    template = (path / ".env.example").read_text(encoding="utf-8")
    config = template.replace("BOT_LANGUAGE=en", "BOT_LANGUAGE=" + lang).replace(
        "AI_PROVIDER=codex", "AI_PROVIDER=" + provider)
    private_dir(target)
    material = {
        "bot_token": token, "owner_id": owner, "ai_key": api_key,
        "worker_key": secrets.token_urlsafe(48), "db_password": secrets.token_urlsafe(36),
        "pg_admin": secrets.token_urlsafe(36),
        "data_key": base64.b64encode(secrets.token_bytes(32)).decode("ascii"),
    }
    for name, value in material.items():
        dest = target / name
        with dest.open("x", encoding="ascii") as out:
            out.write(value)
        # Compose mounts files separately. The host directory is private (0700).
        if os.name != "nt":
            dest.chmod(0o444)
    with env.open("x", encoding="utf-8", newline="\n") as out:
        out.write(config)


def main():
    global LANG
    parser = argparse.ArgumentParser(description="Telegram Digest · English / Русский")
    parser.add_argument("--language", choices=["en", "ru"], help="Interface and digest language")
    opts = parser.parse_args()
    LANG = opts.language or ask("Bot language / Язык бота    en • English   ru • Русский", ("en", "ru"), "en")
    if (ROOT / ".env").exists() or (ROOT / ".secrets").exists():
        raise FileExistsError
    print(say("Use a new Telegram bot. Only your numeric Telegram user ID can manage it.",
              "Используй нового бота. Для управления укажи свой числовой ID пользователя Telegram."))
    provider = ask(say("AI provider (codex = ChatGPT, openai = compatible HTTPS API)",
                       "Режим ИИ (codex = ChatGPT, openai = совместимый HTTPS API)"),
                   ("codex", "openai"), "codex")
    token = hidden(say("BotFather token", "Токен от BotFather"),
                   lambda x: re.fullmatch(r"[1-9]\d{3,15}:[A-Za-z0-9_-]{20,128}", x, re.ASCII))
    owner = hidden(say("Your Telegram user ID (press Enter to pair a new bot)",
                       "Твой ID пользователя Telegram (Enter для привязки нового бота)"),
                   lambda x: not x or re.fullmatch(r"[1-9][0-9]{0,15}", x) and int(x) < 2**53)
    if not owner:
        owner = identify_owner(token)
    key = "" if provider == "codex" else hidden(say("Provider API key", "API-ключ провайдера"),
                                               lambda x: re.fullmatch(r"[!-~]{8,4096}", x))
    initialize(ROOT, LANG, provider, token, owner, key)
    print(say("Saved. Keep .secrets private. Back up the directory before upgrading.",
              "Готово. Защити каталог .secrets и сохрани его копию перед обновлением."))
    if provider == "openai":
        print(say("Set AI_BASE_URL and model names in .env before startup.",
                  "Перед запуском проверь AI_BASE_URL и названия моделей в .env."))
    else:
        print("docker compose build")
        print("docker compose run --rm --no-deps worker codex login --device-auth")
    print("docker compose up -d --build")


if __name__ == "__main__":
    try:
        main()
    except FileExistsError:
        sys.exit(say("Existing .env or .secrets. Nothing overwritten. To change language edit BOT_LANGUAGE in .env.",
                     "Уже есть .env или .secrets. Файлы сохранены. Для смены языка измени BOT_LANGUAGE в .env."))
    except (getpass.GetPassWarning, EOFError, KeyboardInterrupt):
        sys.exit(say("Cancelled. Use an interactive terminal.", "Ввод отменён. Нужен интерактивный терминал."))
    except (OSError, subprocess.SubprocessError):
        sys.exit(say("Could not save settings. Check local directory permissions.",
                     "Не удалось записать настройки. Проверь права на каталог."))
