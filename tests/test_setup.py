"""Check both language choices with generated values in disposable directories."""
import os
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
