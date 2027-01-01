"""Long-running local queue worker. Only fixed event codes go to stdout."""
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import tempfile
import threading
import time
from urllib.parse import urlsplit

import codex_digest as ai
import gazette
import provider
import summary


CLI = "codex"
WORKER_URL = os.getenv("WORKER_URL", "http://bot:8080/api/worker")
FAILURES = (ai.Unavailable, OSError, ValueError, TypeError, KeyError, RuntimeError,
            ImportError, AttributeError, IndexError, http.client.HTTPException)


class Stale(Exception):
    """The source or destination changed, or ownership of the task was lost."""


def flag(name, default=False):
    return os.getenv(name, str(default)).lower() == "true"


class ReadyIssues:
    """Keep only finished payloads in RAM between server-authorized attempts."""
    LIMIT = 4
    MAX_BYTES = 3 * 1024 * 1024
    MAX_AGE = 24 * 3600

    def __init__(self):
        self.entries = {}

    def prune(self, api=None):
        now = time.time()
        for key, (scope, expires, _) in list(self.entries.items()):
            if expires <= now:
                del self.entries[key]
            elif api is not None:
                # The queue can revoke an issue or confirm delivery while the
                # worker is offline. No message content is exchanged here.
                outcome = api({"op": "outcome", "id": key})
                if outcome.get("snapshot") != scope[0] or outcome.get("status") not in (
                        "queued", "running", "sending"):
                    del self.entries[key]

    @staticmethod
    def scope(job, profile):
        snapshot, generation = job.get("snapshot"), job.get("group_generation")
        style = job.get("illustration_style")
        if (not isinstance(snapshot, str) or not re.fullmatch(r"[a-f0-9]{64}", snapshot)
                or type(generation) is not int or style not in ("gazette", "red_ink")
                or type(job.get("illustrations")) is not bool or type(job.get("meme_gallery")) is not bool):
            return None
        return (snapshot, generation, profile, ai.IMAGE_MODEL, gazette.art_profile(style),
                job["illustrations"], job["meme_gallery"], flag("ILLUSTRATIONS", True), flag("MEMES", True))

    def load(self, job, scope):
        entry = self.entries.get(job["id"])
        if entry:
            previous, expires, payload = entry
            if previous == scope and time.time() < min(expires, job["expires"]):
                return json.loads(payload)
            self.discard(job)
        return None

    def keep(self, job, scope, payload):
        if scope is None or job["id"] in self.entries:
            return  # A retry cannot extend the original deadline.
        now = time.time()
        data = summary.encode(payload).encode()
        if job["expires"] <= now or len(data) > self.MAX_BYTES:
            return
        if len(self.entries) >= self.LIMIT:
            del self.entries[next(iter(self.entries))]
        self.entries[job["id"]] = (scope, min(job["expires"], now + self.MAX_AGE), data)

    def discard(self, job):
        self.entries.pop(job["id"], None)


ready = ReadyIssues()


def rpc(payload):
    dest = urlsplit(WORKER_URL)
    if (dest.scheme != "http" or dest.hostname not in ("bot", "localhost", "127.0.0.1", "::1")
            or dest.username is not None or dest.path != "/api/worker" or dest.query or dest.fragment):
        raise ValueError("Invalid worker endpoint")
    return provider.request_json(WORKER_URL, payload, provider.secret("worker_key"), 65, 4_194_304)


class Lease:
    """Renew the queue lease while a model is generating a reply."""
    def __init__(self, job, api):
        self.api = api
        self.handle = {"id": job["id"], "lease": job["lease"]}
        self.expires = job["expires"]
        self.heartbeat = "art_heartbeat" if job["status"] == "art" else "heartbeat"
        self.stale = threading.Event()
        self.stop = threading.Event()
        self.thread = threading.Thread(target=self.renew, daemon=True)

    def check(self):
        if self.stale.is_set() or self.expires <= time.time():
            raise Stale

    def call(self, op, **extra):
        self.check()
        result = self.api({**self.handle, "op": op, **extra})
        if result.get("status") == "stale":
            raise Stale
        return result

    def renew(self):
        while not self.stop.wait(45):
            try:
                if self.call(self.heartbeat)["status"] != "ok":
                    raise Stale
            except Exception:
                self.stale.set()
                return

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *exc):
        self.stop.set()
        self.thread.join(timeout=1)


def describe(rows, lease, directory):
    """Deduplicate normalized, metadata-free pictures within an issue."""
    if not flag("CLOUD_PREVIEWS"):
        return
    known = {}
    selected = [r for r in rows if r.get("media") and r.get("preview")]
    for start in range(0, len(selected), ai.VISION_BATCH_SIZE):
        batch, matches = {}, []
        for row in selected[start:start+ai.VISION_BATCH_SIZE]:
            response = lease.call("image", mid=row["id"], version=row["version"])
            if response["status"] != "image":
                continue
            jpeg = summary.preview_jpeg(response["data"], row["media"])
            if jpeg:
                key = (row["media"], hashlib.sha256(jpeg).digest())
                matches.append((row, key))
                if key not in known:
                    batch[key] = (row["media"], jpeg)
        if batch:
            lease.check()
            descriptions = summary.describe_batch(CLI, list(batch.values()), directory)
            known.update(zip(batch, descriptions, strict=True))
        for row, key in matches:
            row["visual"] = known[key]


def summarize(job, lease):
    rows = job["messages"]
    by_id = {row["id"]: row for row in rows}
    parts = job["parts"]
    for index, batch in enumerate(summary.blocks(rows)):
        if index < len(parts):
            continue
        context = summary.conversation_context(batch, by_id, parts)
        payload = summary.encode({**context, "messages": batch})
        prompt = summary.instructions()
        for attempt in range(2):
            lease.check()
            raw = ai.run(CLI, prompt + payload)
            facts = [x for x in raw if isinstance(x, dict) and type(x.get("id")) is int
                     and x.get("kind") in ai.FACT_KINDS and isinstance(x.get("topic"), str)
                     and 0 < len(x["topic"].strip()) <= 60]
            verified = summary.validate(facts, batch, context["parents"])
            if verified or not raw:
                break
            prompt += summary.repair()
        else:
            # An invalid response must not be interpreted as a quiet day.
            raise ai.Unavailable("invalid")
        if lease.call("checkpoint", index=index, items=verified)["status"] != "ok":
            raise Stale
        parts.append(verified)
    items = [item for part in parts for item in part]
    return summary.group_explicit_replies(summary.attach_explicit_subjects(items))[:40]


def memes(rows, style, lease):
    by_id = {row["id"]: row for row in rows}
    offset, chosen = 0, []
    while offset < len(rows):
        lease.check()
        batch, offset = gazette.meme_batch(rows, by_id, offset, ai.MEME_INPUT_BYTES)
        chosen = gazette.select_memes(
            lambda prompt: ai.run(CLI, prompt, meme_plan=True), batch, chosen, style=style,
        )
    return chosen


def draw(art, directory):
    """Render one image. The queue may already have the JPEG after a transport failure."""
    if art.get("jpeg"):
        return art["jpeg"]
    style = art["style"]
    if "subject" in art:
        # A retry after a planner outage has only an already published heading.
        subject = art["subject"]
        proposals = gazette.plan(CLI, [{"kind": "topic", "topic": subject, "text": subject}], style)
        if not proposals:
            raise ai.Unavailable("image_missing")
        scene = proposals[0]["scene"]
    else:
        scene = gazette.clean_scene(art["scene"], style)
    if not scene:
        raise ai.Unavailable("image_invalid")
    readings = (art["reading"], art["foil"]) if art.get("reading") and art.get("foil") else None
    jpeg = gazette.generate(
        CLI, art["issue"], scene, directory / "render", style,
        readings=readings, meme=art["slot"].startswith("meme:"),
    )
    if not jpeg:
        raise ai.Unavailable("image_missing")
    return jpeg


def issue(job, lease, directory):
    while job.get("next") is not None:
        offset = job["next"]
        page = lease.call("page", offset=offset)
        if page["status"] != "page" or (page.get("next") is not None and page["next"] <= offset):
            raise Stale
        job["messages"].extend(page["messages"])
        job["parts"].extend(page["parts"])
        job["next"] = page.get("next")

    describe(job["messages"], lease, directory)
    items = summarize(job, lease)
    style = "red_ink" if job.get("illustration_style") == "red_ink" else "gazette"
    payload = {"items": items, "quiet": not items, "memes": [], "illustrations": [], "pending_art": []}
    jokes, stories = [], []
    if job.get("meme_gallery") and flag("MEMES", True):
        try:
            jokes = memes(job["messages"], style, lease)
        except FAILURES:
            if not items:
                raise
            print("meme_plan_unavailable", flush=True)
    payload["memes"] = [{k: entry[k] for k in ("sourceId", "caption")} for entry in jokes]
    if not job.get("illustrations") or not flag("ILLUSTRATIONS", True):
        return payload
    if items:
        lease.check()
        try:
            stories = gazette.plan(CLI, items, style)
        except FAILURES:
            # Keep only a plain heading. Do not retain source messages or quotes.
            titles = (fact.get("topic", "").strip() for fact in items if fact.get("kind") != "extract")
            title = next((s for s in titles if any(ch.isalpha() for ch in s)
                          and re.fullmatch(r"[\w ,.+()'/«»‘’“”&–—‑?!:-]{1,60}", s)
                          and not re.search(r"\d{5}|www\.|[a-z\d-]+\.[a-z]{2,}", s, re.I)), "")
            if title:
                payload["pending_art"].append({
                    "slot": "art:0", "style": style, "issue": job["id"], "subject": title, "topic": title,
                })
            print("art_plan_unavailable", flush=True)
    if style == "red_ink" and (stories or jokes):
        lease.check()
        try:
            gazette.review_stories(CLI, stories + jokes, items)
        except FAILURES:
            print("art_review_unavailable", flush=True)

    # One failed render is enough to release the text. Remaining scenes get separate leases.
    for kind, entries in (("art", stories), ("meme", jokes)):
        for index, entry in enumerate(entries):
            if not entry.get("scene"):
                continue
            lease.check()
            art = {"slot": f"{kind}:{index}", "style": style, "issue": job["id"]}
            # Story slots follow the planner's selection, not the order of
            # headings in the final post. Meme slots index the captions above.
            if kind == "art":
                art["topic"] = entry["topic"]
            art.update({k: entry[k] for k in ("scene", "reading", "foil") if k in entry})
            if not payload["pending_art"]:
                try:
                    jpeg = draw(art, directory)
                    if kind == "art":
                        payload["illustrations"].append({"topic": entry["topic"], "jpeg": jpeg})
                    else:
                        payload["memes"][index]["jpeg"] = jpeg
                    continue
                except FAILURES:
                    print("art_pending", flush=True)
            payload["pending_art"].append(art)
    return payload


def tick(api=rpc):
    ready.prune()
    if ai.PROVIDER not in ("codex", "openai"):
        raise ValueError("Unsupported provider")
    profile = hashlib.sha256(summary.encode([
        summary.language(), summary.instructions(), ai.PROVIDER, ai.MODEL, ai.VISION_MODEL,
        provider.base_url() if ai.PROVIDER == "openai" else "", flag("CLOUD_PREVIEWS"),
    ]).encode()).hexdigest()
    job = api({"op": "claim", "claim_key": secrets.token_hex(16),
               "profile": profile, "paged": True, "cloudOnly": True})
    if job["status"] not in ("job", "art"):
        ready.prune(api)
        return "idle"
    late = job["status"] == "art"
    with Lease(job, api) as lease, tempfile.TemporaryDirectory(prefix="issue-") as work:
        lease.check()
        try:
            if late:
                payload = {"jpeg": draw(job["art"], Path(work))}
            else:
                scope = ready.scope(job, profile)
                payload = ready.load(job, scope)
                if payload is None:
                    payload = issue(job, lease, Path(work))
        except FAILURES as error:
            if late:
                return lease.call("art_defer")["status"]
            limited = isinstance(error, ai.Unavailable) and error.reason == "limit"
            return lease.call("defer", reason="quota" if limited else "engine_error")["status"]
        # A heartbeat after the queue starts delivery could report a stale
        # lease. Only the queue decides if another attempt is safe.
        lease.stop.set()
        if late:
            return lease.call("art_finish", **payload)["status"]
        try:
            status = lease.call("finish", **payload)["status"]
        except Stale:
            ready.discard(job)
            raise
        except FAILURES:
            ready.keep(job, scope, payload)
            raise
        if status == "queued":
            ready.keep(job, scope, payload)
        else:
            ready.discard(job)
        return status


def main():
    os.umask(0o077)
    while True:
        try:
            result = tick()
            if result != "idle":
                print(result if result in ("sent", "queued", "empty", "unknown", "failed", "stale")
                      else "worker_event", flush=True)
            time.sleep(20 if result == "idle" else 1)
        except Stale:
            print("stale", flush=True)
            time.sleep(2)
        except Exception:
            print("worker_unavailable", flush=True)
            time.sleep(20)


if __name__ == "__main__":
    main()
