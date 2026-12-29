"""Verify the entry points and local navigation for both languages."""
from pathlib import Path
import re
from urllib.parse import unquote

ROOT = Path(__file__).resolve().parents[1]
for file in [*ROOT.glob("*.md"), *(ROOT / "docs").glob("*.md")]:
    text = file.read_text(encoding="utf-8")
    assert text.count(chr(96) * 3) % 2 == 0, file
    if file.name.startswith("README"):
        assert "> [!WARNING]" in text
        for term in ("GPL-3.0-or-later", "BOT_LANGUAGE", "setup.py", "AI_BASE_URL",
                     "telegram.org/tos/content-licensing", "telegram.org/tos/bot-developers"):
            assert term in text, (file.name, term)
    for link in re.findall(r"\[[^\]]+\]\(([^)]+)\)", text):
        if link.startswith("https://"):
            continue
        dest, _, anchor = unquote(link).partition("#")
        target = (file.parent / dest).resolve()
        assert target.is_relative_to(ROOT) and target.is_file(), (file.name, link)
        if anchor and target.suffix == ".md":
            heads = re.findall(r"^#+ (.+)$", target.read_text(encoding="utf-8"), flags=re.M)
            assert anchor in [h.lower().replace(" ", "-") for h in heads], (file.name, link)
        elif anchor:
            match = re.fullmatch(r"L(\d+)(?:-L(\d+))?", anchor)
            assert match and int(match[2] or match[1]) <= len(target.read_text(encoding="utf-8").splitlines()), (file.name, link)
print("Local documentation links and language entry points OK")
