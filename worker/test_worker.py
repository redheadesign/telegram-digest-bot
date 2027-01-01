"""Offline tests. Every message, image, model response and queue lease is synthetic."""
import base64
from copy import deepcopy
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
import uuid

from PIL import Image

import codex_digest as ai
import gazette
import main
import provider
import summary


SOURCE = "Прогулка перенесена на субботу, встреча в 12."
FACT = {"id": 1, "kind": "decision", "quote": "встреча в 12", "show_quote": True,
        "topic": "Прогулка в субботу", "anchor": "встреча в 12",
        "text": "В субботу встреча в 12."}
SCENE = "Two anonymous hikers pull a heavy clock across a wooden bridge."


def picture(fmt="PNG"):
    data = io.BytesIO()
    Image.new("RGB", (480, 320), "turquoise").save(data, format=fmt)
    return data.getvalue()


class Queue:
    def __init__(self, *, art=None, **extra):
        self.calls = []
        self.job = {
            "status": "job", "id": "issue", "lease": "lease",
            "snapshot": "1" * 64, "group_generation": 1,
            "illustration_style": "gazette", "meme_gallery": False,
            "expires": int(time.time()) + 900, "parts": [], "illustrations": True,
            "messages": [{"id": i, "text": SOURCE if i == 1 else "да"} for i in range(1, 52)],
            **extra,
        }
        if art:
            self.job.update(status="art", art=art)

    def __call__(self, payload):
        self.calls.append(deepcopy(payload))
        op = payload["op"]
        if op == "claim":
            return deepcopy(self.job)
        if op == "image":
            return {"status": "image", "data": base64.b64encode(picture()).decode()}
        if op == "page":
            return {"status": "page", "messages": [{"id": 52, "text": "новая реплика"}], "parts": []}
        if op in ("defer", "art_defer"):
            return {"status": "queued"}
        if op in ("finish", "art_finish"):
            return {"status": "sent"}
        return {"status": "ok"}

    @property
    def ops(self):
        return [r["op"] for r in self.calls]


class WorkerTests(unittest.TestCase):
    def setUp(self):
        settings = patch.dict(os.environ, {
            "AI_BASE_URL": "https://example.invalid/v1", "CLOUD_PREVIEWS": "false",
            "ILLUSTRATIONS": "true", "MEMES": "true",
        }, clear=True)
        settings.start()
        self.addCleanup(settings.stop)
        provider_choice = patch.object(ai, "PROVIDER", "openai")
        provider_choice.start()
        self.addCleanup(provider_choice.stop)
        drafts = patch.object(main, "ready", main.ReadyIssues())
        drafts.start()
        self.addCleanup(drafts.stop)

    def test_api_round_trip(self):
        q = Queue(next=51)
        def fake(url, payload, bearer, timeout, limit):
            self.assertTrue(url.startswith("https://example.invalid/v1/"))
            if url.endswith("/images/generations"):
                self.assertIn(SCENE, payload["prompt"])
                self.assertNotIn(SOURCE, payload["prompt"])
                return {"data": [{"b64_json": base64.b64encode(picture()).decode()}]}
            self.assertTrue(url.endswith("/chat/completions"))
            schema = payload["response_format"]["json_schema"]["schema"]
            fields = schema["properties"]["items"]["items"]["properties"]
            if "topic" in fields:
                self.assertIn("новая реплика", payload["messages"][1]["content"])
                items = [FACT]
            else:
                items = [{"slot": 0, "scene": SCENE}]
            return {"choices": [{"message": {"content": json.dumps({"items": items})}}]}
        with patch.object(provider, "secret", return_value="test"), patch.object(provider, "request_json", fake):
            self.assertEqual(main.tick(q), "sent")
        self.assertEqual(q.ops, ["claim", "page", "checkpoint", "finish"])
        self.assertEqual(q.calls[-1]["items"], [FACT])
        self.assertEqual(q.calls[-1]["pending_art"], [])
        jpeg = base64.b64decode(q.calls[-1]["illustrations"][0]["jpeg"])
        self.assertTrue(jpeg.startswith(bytes((255, 216))))
        self.assertLessEqual(len(jpeg), gazette.MAX_JPEG)

    def test_delayed_image_supplies_exact_heading_without_evidence(self):
        q = Queue()
        with patch.object(ai, "run", side_effect=[[FACT], [{"slot": 0, "scene": SCENE}]]), \
                patch.object(provider, "image", side_effect=ai.Unavailable("limit")):
            self.assertEqual(main.tick(q), "sent")
        self.assertEqual(q.calls[-1]["items"], [FACT])
        art, = q.calls[-1]["pending_art"]
        self.assertEqual(art, {"slot": "art:0", "style": "gazette", "issue": "issue",
                               "scene": SCENE, "topic": FACT["topic"]})
        retry = Queue(art=art)
        with patch.object(ai, "run", side_effect=AssertionError), patch.object(provider, "image", return_value=picture()):
            self.assertEqual(main.tick(retry), "sent")
        self.assertEqual(retry.ops, ["claim", "art_finish"])
        self.assertEqual(set(retry.calls[-1]), {"op", "id", "lease", "jpeg"})

    def test_art_plan_outage_schedules_minimal_heading(self):
        q = Queue()
        with patch.object(ai, "run", side_effect=[[FACT], ai.Unavailable("connection")]):
            self.assertEqual(main.tick(q), "sent")
        art, = q.calls[-1]["pending_art"]
        self.assertEqual(art["subject"], FACT["topic"])
        self.assertEqual(art["topic"], FACT["topic"])
        self.assertNotIn(FACT["quote"], str(art))
        with patch.object(ai, "run", return_value=[{"slot": 0, "scene": SCENE}]), \
                patch.object(provider, "image", return_value=picture()):
            self.assertEqual(main.tick(Queue(art=art)), "sent")

    def test_partial_art_retry_preserves_good_image_and_meme_caption(self):
        q = Queue(meme_gallery=True)
        meme = {"sourceId": 1, "evidence": "встреча в 12", "score": 2,
                "caption": "Часы на мосту", "scene": SCENE}
        with patch.object(ai, "run", side_effect=[[FACT], [meme], [{"slot": 0, "scene": SCENE}]]), \
                patch.object(provider, "image", side_effect=[picture(), ValueError()]):
            self.assertEqual(main.tick(q), "sent")
        result = q.calls[-1]
        self.assertEqual(len(result["illustrations"]), 1)
        self.assertEqual(result["memes"], [{"sourceId": 1, "caption": meme["caption"]}])
        self.assertEqual(result["pending_art"][0]["slot"], "meme:0")
        self.assertNotIn("evidence", result["pending_art"][0])

    def test_planner_first_slot_can_target_another_heading(self):
        os.environ["BOT_LANGUAGE"] = "en"
        facts = [dict(FACT, topic="Walk"), dict(FACT, id=2, topic="A change of plans")]
        q = Queue(parts=[facts])
        with patch.object(gazette, "plan", return_value=[{"topic": facts[1]["topic"], "scene": SCENE}]), \
                patch.object(provider, "image", side_effect=TimeoutError):
            self.assertEqual(main.tick(q), "sent")
        art, = q.calls[-1]["pending_art"]
        self.assertEqual(art["slot"], "art:0")
        self.assertEqual(art["topic"], "A change of plans")

    def test_queued_delivery_reuses_text_and_images_with_new_lease(self):
        q = Queue()
        def delayed(payload):
            answer = q(payload)
            return {"status": "queued"} if payload["op"] == "finish" else answer
        with patch.object(ai, "run", side_effect=[[FACT], [{"slot": 0, "scene": SCENE}]]), \
                patch.object(provider, "image", return_value=picture()):
            self.assertEqual(main.tick(delayed), "queued")
        previous = q.calls[-1]
        self.assertTrue(previous["illustrations"][0]["jpeg"])
        self.assertIn("issue", main.ready.entries)
        def wait(payload):
            q(payload)
            if payload["op"] == "outcome":
                return {"status": "queued", "snapshot": q.job["snapshot"]}
            return {"status": "idle"}
        self.assertEqual(main.tick(wait), "idle")
        self.assertEqual(q.ops[-2:], ["claim", "outcome"])
        q.job.update(lease="fresh", next=51)
        with patch.object(main, "issue", side_effect=AssertionError):
            self.assertEqual(main.tick(q), "sent")
        self.assertEqual(q.ops[-2:], ["claim", "finish"])
        self.assertEqual(q.calls[-1], dict(previous, lease="fresh"))
        self.assertFalse(main.ready.entries)

    def test_changed_or_ambiguous_context_rejects_cached_issue(self):
        for change in ({"id": "elsewhere"}, {"snapshot": "b" * 64}, {"snapshot": None},
                       {"illustration_style": "red_ink"}, {"group_generation": 2},
                       {"illustrations": False}, {"meme_gallery": True}):
            with self.subTest(change=change):
                q = Queue()
                old = main.ready.scope(q.job, "profile")
                main.ready.keep(q.job, old, {"items": [FACT]})
                current = dict(q.job, **change)
                self.assertIsNone(main.ready.load(current, main.ready.scope(current, "profile")))
                if current["id"] == q.job["id"]:
                    self.assertFalse(main.ready.entries)
                main.ready.discard(q.job)
        q = Queue()
        main.ready.keep(q.job, main.ready.scope(q.job, "old"), {"items": [FACT]})
        self.assertIsNone(main.ready.load(q.job, main.ready.scope(q.job, "new")))
        self.assertFalse(main.ready.entries)

    def test_cache_size_age_and_source_deadline_are_bounded(self):
        now = int(time.time())
        cache = main.ready
        with patch.object(main.time, "time", return_value=now) as clock:
            for index in range(cache.LIMIT + 1):
                job = Queue(id=str(index), expires=now + 999999).job
                cache.keep(job, cache.scope(job, "profile"), {"items": [FACT]})
            self.assertNotIn("0", cache.entries)
            self.assertEqual(len(cache.entries), cache.LIMIT)
            oversized = Queue(id="oversized").job
            with patch.object(cache, "MAX_BYTES", 30):
                cache.keep(oversized, cache.scope(oversized, "profile"), {"items": [FACT]})
            self.assertNotIn("oversized", cache.entries)
            clock.return_value += 600
            cache.keep(job, cache.scope(job, "profile"), {"items": [FACT]})
            clock.return_value = now + cache.MAX_AGE
            cache.prune()
            self.assertFalse(cache.entries)
            expires = Queue().job
            cache.keep(expires, cache.scope(expires, "profile"), {"items": [FACT]})
            clock.return_value = expires["expires"]
            cache.prune()
            self.assertFalse(cache.entries)

    def test_dropped_finish_response_reconciles_without_resending(self):
        for outcome in ("sent", "cancelled", "unknown", "failed", "stale", "queued"):
            q = Queue(parts=[[FACT]], illustrations=False)
            def drop(payload):
                answer = q(payload)
                if payload["op"] == "finish":
                    raise TimeoutError
                if payload["op"] == "outcome":
                    # A queued job with revoked sources has no live snapshot.
                    return {"status": outcome, "snapshot": None}
                return answer
            with self.assertRaises(TimeoutError):
                main.tick(drop)
            self.assertIn("issue", main.ready.entries)
            q.job["status"] = "idle"
            self.assertEqual(main.tick(drop), "idle")
            self.assertEqual(q.ops, ["claim", "finish", "claim", "outcome"])
            self.assertFalse(main.ready.entries)

    def test_rejected_finish_discards_ready_issue(self):
        for status in ("failed", "stale", "unknown"):
            q = Queue()
            def reject(payload):
                answer = q(payload)
                return {"status": status} if payload["op"] == "finish" else answer
            with patch.object(main, "issue", return_value={"items": [FACT]}) as build:
                wrapped = main.ready.scope(q.job, "profile")
                with patch.object(main.ready, "scope", return_value=wrapped):
                    main.ready.keep(q.job, wrapped, {"items": [FACT]})
                    if status == "stale":
                        with self.assertRaises(main.Stale):
                            main.tick(reject)
                    else:
                        self.assertEqual(main.tick(reject), status)
                build.assert_not_called()
            self.assertFalse(main.ready.entries)

    def test_rejected_rich_message_reuses_existing_jpeg(self):
        jpeg = base64.b64encode(picture("JPEG")).decode()
        q = Queue(art={"slot": "art:prepared:test", "jpeg": jpeg})
        with patch.object(provider, "image", side_effect=AssertionError):
            self.assertEqual(main.tick(q), "sent")
        self.assertEqual(q.ops, ["claim", "art_finish"])
        self.assertEqual(q.calls[-1]["jpeg"], jpeg)

    def test_art_error_only_defers_art(self):
        q = Queue(art={"slot": "art:0", "style": "gazette", "scene": SCENE, "issue": "test"})
        with patch.object(provider, "image", side_effect=ai.Unavailable("limit")):
            self.assertEqual(main.tick(q), "queued")
        self.assertEqual(q.ops, ["claim", "art_defer"])
        self.assertNotIn("reason", q.calls[-1])

    def test_no_blind_retry_if_telegram_result_is_unknown(self):
        q = Queue(parts=[[FACT]], illustrations=False)
        def drop(payload):
            answer = q(payload)
            if payload["op"] == "finish":
                raise TimeoutError
            return answer
        with patch.object(ai, "run", side_effect=AssertionError), self.assertRaises(TimeoutError):
            main.tick(drop)
        self.assertEqual(q.ops, ["claim", "finish"])

    def test_stale_lease_and_changed_snapshot(self):
        q = Queue(expires=int(time.time())-1)
        with self.assertRaises(main.Stale):
            main.tick(q)
        self.assertEqual(q.ops, ["claim"])
        q = Queue()
        def change(payload):
            answer = q(payload)
            return {"status": "stale"} if payload["op"] == "checkpoint" else answer
        with patch.object(ai, "run", return_value=[FACT]), self.assertRaises(main.Stale):
            main.tick(change)
        self.assertNotIn("finish", q.ops)

    def test_preview_requires_opt_in_and_deduplicates(self):
        for enabled in (False, True):
            os.environ["CLOUD_PREVIEWS"] = str(enabled)
            q = Queue(illustrations=False)
            for row in q.job["messages"][:2]:
                row.update(media="photo", preview=True, version=5)
            answers = [[{"slot": 1, "description": "Пустая сцена"}], [FACT]] if enabled else [[FACT]]
            with patch.object(ai, "run", side_effect=answers) as engine:
                main.tick(q)
            self.assertEqual(q.ops.count("image"), 2 if enabled else 0)
            if enabled:
                self.assertEqual(len(engine.call_args_list[0].kwargs["previews"]), 1)
                self.assertEqual(engine.call_args.args[1].count("Пустая сцена"), 2)

    def test_invalid_facts_are_not_quiet_days(self):
        for invalid in [dict(FACT, quote="нет такой цитаты"), dict(FACT, id=98), dict(FACT, text="Дата 300")]:
            q = Queue()
            with patch.object(ai, "run", return_value=[invalid]):
                self.assertEqual(main.tick(q), "queued")
            self.assertEqual(q.ops, ["claim", "defer"])
        with patch.object(ai, "run", return_value=[]):
            q = Queue()
            self.assertEqual(main.tick(q), "sent")
            self.assertTrue(q.calls[-1]["quiet"])

    def test_context_retains_parent_but_not_its_media_id(self):
        parent = {"id": 1, "name": "Участник", "actor": 1, "text": "В 12", "version": 3}
        child = {"id": 2, "text": "Хорошо", "reply": 1}
        context = summary.conversation_context([child], {1: parent}, [[FACT]])
        self.assertNotIn("version", context["parents"][0])
        self.assertEqual(context["earlier"][FACT["topic"]], FACT["text"])
        answer = dict(FACT, id=2, quote="Хорошо", text="Встреча в 12.")
        self.assertTrue(summary.validate([answer], [child], context["parents"]))
        self.assertFalse(summary.validate([answer], [child]))

    def test_red_ink_and_gazette_prompts(self):
        self.assertFalse(gazette.clean_scene(SCENE, "red_ink"))
        self.assertFalse(gazette.clean_scene(SCENE + " https://example.invalid"))
        text = "A vampire hangs a large clock over the castle drawbridge."
        self.assertEqual(gazette.clean_scene(text, "red_ink"), text)
        self.assertIn("#F90101", gazette.illustration_prompt("issue", text, "red_ink"))
        name, color = gazette.issue_color("issue")
        self.assertIn(name + " " + color, gazette.illustration_prompt("issue", text, "gazette"))

    def test_malformed_provider_data_and_quota(self):
        with patch.object(provider, "api", return_value={"data": [{"url": "https://example.invalid/test"}]}):
            with self.assertRaises(ai.Unavailable):
                provider.image("test")
        for code, reason in [("insufficient_quota", "limit"), ("rate_limit_exceeded", "connection")]:
            raw = io.BytesIO(json.dumps({"error": {"code": code}}).encode())
            error = HTTPError("https://example.invalid", 429, "", {}, raw)
            with patch.object(provider, "secret", return_value="test"), \
                    patch.object(provider, "request_json", side_effect=error), \
                    self.assertRaises(ai.Unavailable) as caught:
                provider.api("/test", {})
            self.assertEqual(caught.exception.reason, reason)

    def test_transport_boundaries(self):
        for url in ("http://example.invalid", "https://example.invalid/?extra=value",
                    "https://example.invalid#part", "https://user@example.invalid"):
            os.environ["AI_BASE_URL"] = url
            with self.assertRaises(ValueError):
                provider.base_url()
        self.assertIsNone(provider.NoRedirect().redirect_request(None))
        with patch.object(main, "WORKER_URL", "http://example.invalid/api/worker"), self.assertRaises(ValueError):
            main.rpc({})

    def test_cli_receives_no_worker_secrets_and_keeps_prompt_off_argv(self):
        os.environ["WORKER_KEY"] = "unused"
        def execute(args, **kw):
            self.assertNotIn("WORKER_KEY", kw["env"])
            self.assertIn("--ephemeral", args)
            self.assertIn("features.shell_tool=false", args)
            self.assertIn("features.image_generation=false", args)
            self.assertIn("permissions.digest.network.enabled=false", args)
            self.assertNotIn(SOURCE, str(args))
            self.assertEqual(kw["input"], SOURCE.encode())
            items = {"items": [FACT]}
            line = {"type": "item.completed", "item": {"type": "agent_message", "text": json.dumps(items)}}
            out = json.dumps(line) + '\n{"type":"turn.completed"}'
            return subprocess.CompletedProcess(args, 0, out.encode(), b"")
        with patch.object(ai, "PROVIDER", "codex"), patch("shutil.which", return_value="codex"), \
                patch("subprocess.run", execute):
            self.assertEqual(ai.run("codex", SOURCE), [FACT])

    def test_cli_image_reencoded_and_removed(self):
        with tempfile.TemporaryDirectory() as work:
            os.environ["CODEX_HOME"] = work
            thread = str(uuid.uuid4())
            out = Path(work)/"generated_images"/thread
            def execute(args, **kw):
                self.assertIn("features.image_generation=true", args)
                out.mkdir(parents=True)
                (out/f"exec-{uuid.uuid4()}.png").write_bytes(picture())
                line = json.dumps({"type": "thread.started", "thread_id": thread})
                return subprocess.CompletedProcess(args, 0, line.encode(), b"")
            with patch.object(ai, "PROVIDER", "codex"), patch("shutil.which", return_value="codex"), \
                    patch("subprocess.run", execute):
                result = gazette.generate("codex", "issue", SCENE, Path(work)/"marker")
            self.assertTrue(result)
            self.assertFalse(out.exists())

    def test_long_blocks_do_not_carry_local_fields(self):
        many = [{"id": n, "text": SOURCE, "unrelated": "unused"} for n in range(100)]
        blocks = list(summary.blocks(many, budget=400))
        self.assertGreater(len(blocks), 2)
        self.assertEqual(sum(map(len, blocks)), len(many))
        self.assertNotIn("unrelated", summary.encode(blocks))
        self.assertTrue(all(len(summary.encode(b).encode()) <= 400 for b in blocks))

    def test_english_issue_preserves_original_evidence(self):
        os.environ["BOT_LANGUAGE"] = "en"
        os.environ["CLOUD_PREVIEWS"] = "true"
        q = Queue(meme_gallery=True, illustration_style="red_ink", illustrations=False)
        q.job["messages"][0].update(media="sticker", preview=True, version=1)
        fact = dict(FACT, topic="Saturday’s walk", text="The group will meet at 12.",
                    anchor="meet at 12")
        meme = {"sourceId": 1, "evidence": "встреча в 12", "score": 3,
                "caption": "A clock on a bridge", "scene": SCENE}
        def fake(cli, prompt, **options):
            if options.get("previews"):
                self.assertIn("each attachment in English", prompt)
                return [{"slot": 1, "description": "A large clock"}]
            if options.get("meme_plan"):
                self.assertIn("natural English caption", prompt)
                self.assertIn("original language", prompt)
                self.assertIn("Choose a composition", prompt)
                return [meme]
            self.assertIn("Write natural English", prompt)
            self.assertIn("A large clock", prompt)
            self.assertIn(SOURCE, prompt)
            return [fact]
        with patch.object(ai, "run", fake):
            self.assertEqual(main.tick(q), "sent")
        result = q.calls[-1]
        self.assertEqual(result["items"], [fact])
        self.assertEqual(result["memes"][0]["caption"], meme["caption"])

    def test_language_switch_invalidates_old_checkpoints(self):
        profiles = []
        for language in ("ru", "en"):
            os.environ["BOT_LANGUAGE"] = language
            q = Queue(illustrations=False)
            with patch.object(ai, "run", side_effect=[[dict(FACT, quote="not in source")], [FACT]]) as run:
                self.assertEqual(main.tick(q), "sent")
                prompt = run.call_args.args[1]
                self.assertIn("Перепроверь id" if language == "ru" else "Check every id", prompt)
            profiles.append(q.calls[0]["profile"])
        self.assertNotEqual(profiles[0], profiles[1])

    def test_english_evidence_must_not_be_a_translation(self):
        os.environ["BOT_LANGUAGE"] = "en"
        wrong = dict(FACT, quote="meet at 12", text="They will meet at 12.", topic="Saturday walk")
        with patch.object(ai, "run", return_value=[wrong]):
            self.assertEqual(main.tick(Queue()), "queued")
        joke = {"sourceId": 1, "evidence": "meet at 12", "score": 3,
                "caption": "Clock on a bridge", "scene": SCENE}
        self.assertEqual(gazette.select_memes(lambda _: [joke], [{"id": 1, "text": SOURCE}], []), [])


if __name__ == "__main__":
    unittest.main()
