"""Drive the real Python worker against the loopback Node queue with fixture AI responses."""
import base64
import io
import json
import os
from pathlib import Path
import sys
from unittest.mock import patch

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "worker"))
import main
import provider

key = sys.stdin.readline().strip()
step = sys.argv[1]
english = os.environ["BOT_LANGUAGE"] == "en"


def fake_model(path, payload, **kwargs):
    if path == "/images/generations":
        if step == "digest":
            raise OSError("simulated temporary failure")
        image = io.BytesIO()
        Image.new("RGB", (600, 400), "white").save(image, format="PNG")
        return {"data": [{"b64_json": base64.b64encode(image.getvalue()).decode()}]}
    assert path == "/chat/completions"
    schema = payload["response_format"]["json_schema"]["schema"]
    fields = schema["properties"]["items"]["items"]["properties"]
    if "slot" in fields:
        items = [{"slot": 0, "scene": "A gardener moves a large calendar between two flower pots."}]
    else:
        items = [{"id": 1000, "kind": "decision", "quote": "Встреча в пятницу",
                  "show_quote": False, "topic": "Garden meeting" if english else "Встреча в саду",
                  "anchor": "Friday" if english else "пятницу",
                  "text": "The meeting is on Friday." if english else "Встречу назначили на пятницу."}]
    return {"choices": [{"message": {"content": json.dumps({"items": items})}}]}


with patch.object(provider, "secret", return_value=key), patch.object(provider, "api", fake_model):
    status = main.tick()
    if step == "digest":
        assert status == "queued", status
        assert len(main.ready.entries) == 1
        with patch.object(provider, "api", side_effect=AssertionError("unexpected regeneration")):
            status = main.tick()
        assert not main.ready.entries
    assert status == ("idle" if step == "again" else "sent"), status
