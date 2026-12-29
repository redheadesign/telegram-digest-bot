"""Check both language choices with generated values in disposable directories."""
import os
import io
import json
from pathlib import Path
import secrets
import shutil
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import setup


class Installation(unittest.TestCase):
    def test_pairing_uses_private_sender_only(self):
        challenge = secrets.token_hex(8)
        code = "/pair_" + challenge
        user = {"id": 101, "is_bot": False}
        group = {"message": {"chat": {"id": -20, "type": "group"}, "from": user, "text": code}}
        own = {"message": {"chat": {"id": 101, "type": "private"}, "from": user, "text": code}}
        bad = {"message": {"chat": {"id": 55, "type": "private"}, "from": user, "text": code}}
        def result(value):
            return io.BytesIO(json.dumps({"ok": True, "result": value}).encode())
        with patch("builtins.print"), patch("secrets.token_hex", return_value=challenge), \
                patch("urllib.request.build_opener") as client:
            client.return_value.open.side_effect = [result({"url": ""}), result([group, bad, own])]
            self.assertEqual(setup.identify_owner("synthetic"), "101")
            client.return_value.open.side_effect = [result({"url": "https://example.invalid"})]
            with self.assertRaises(SystemExit):
                setup.identify_owner("synthetic")

    def test_interactive(self):
        for lang, provider in (("ru", "openai"), ("en", "codex")):
            with self.subTest(lang=lang), tempfile.TemporaryDirectory() as work:
                root = Path(work)
                shutil.copyfile(ROOT / ".env.example", root / ".env.example")
                fake = ["12345:" + secrets.token_urlsafe(27), "12345", secrets.token_hex(18)]
                with patch.object(setup, "ROOT", root), patch.object(sys, "argv", ["setup.py"]), \
                     patch("builtins.input", side_effect=[lang, provider]), patch("builtins.print"), \
                     patch("getpass.getpass", side_effect=fake):
                    setup.main()
                    cfg = (root / ".env").read_text()
                    self.assertIn("BOT_LANGUAGE=" + lang, cfg)
                    self.assertIn("AI_PROVIDER=" + provider, cfg)
                    self.assertFalse(any(value in cfg for value in fake))
                    folder = root / ".secrets"
                    self.assertEqual(len(list(folder.iterdir())), 7)
                    if os.name != "nt":
                        self.assertEqual(folder.stat().st_mode & 0o777, 0o700)
                    with self.assertRaises(FileExistsError):
                        setup.initialize(root, lang, provider, "", "", "")


if __name__ == "__main__":
    unittest.main()
