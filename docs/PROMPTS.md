# How Telegram Digest writes and illustrates an issue

[Installation](../README.md) · [Русская версия](PROMPTS.ru.md)

Set `BOT_LANGUAGE=en` for English headings, summaries and meme captions. With `ru`, the bot writes in Russian. **Quoted evidence stays in the source language.** Both modes use English scene descriptions for the image generator.

## From a message to a fact

The [collector](../cloud/lib/bot.mjs#L86-L129) skips forwarded messages, bot posts, excluded authors and commands. The [queue](../cloud/lib/queue.mjs#L10-L20) requires **51 eligible messages** for a manual or scheduled issue. These two fictional messages illustrate a small part of a larger batch.

```json
{
  "messages": [
    {"id": 41, "actor": 1, "text": "Может, встретимся в пятницу?"},
    {"id": 42, "actor": 2, "reply": 41, "text": "Договорились на субботу в 12 у моста."}
  ]
}
```

The [editorial instructions](../worker/summary.py#L15-L79) ask the model to distinguish a suggestion from the final agreement. A suitable English result is

```json
{
  "items": [{
    "kind": "decision",
    "id": 42,
    "topic": "Saturday meetup",
    "text": "The group will meet at the bridge on Saturday at 12.",
    "anchor": "meet at the bridge",
    "quote": "Договорились на субботу в 12 у моста.",
    "show_quote": true
  }]
}
```

- The [worker](../worker/main.py#L168-L195) processes long conversations in batches. Earlier topics and parent messages provide context. Each new fact needs a source in its current batch.
- [Validation](../worker/summary.py#L106-L137) checks the source ID, verbatim quote and numbers in the sentence. A visual observation needs an image description and an empty quote. A valid empty list can represent a quiet conversation. If every proposed fact fails, the worker asks once for corrections.
- The [formatter](../cloud/lib/digest-format.mjs) groups related facts under a shared heading. Where possible it links the anchor to the source. `show_quote` requests a visible quote. Validation cannot guarantee that the model understood every message.

## Pictures and memes

`CLOUD_PREVIEWS=true` sends [resized previews](../worker/summary.py#L159-L202) to the selected model for descriptions. Leave it off to skip that step. Text and captions can still reach the model. `ILLUSTRATIONS` controls new drawings, and `MEMES` controls joke selection.

[Scene planning](../worker/gazette.py#L136-L196) selects up to three topics. For the meeting example, the first topic could produce this plan.

```json
{"items":[{"slot":0,"scene":"Two hikers try to carry a giant clock across a narrow bridge. Its long hand catches on the railing."}]}
```

The [art prompts](../worker/gazette.py#L15-L69) describe two styles. `gazette` uses one accent palette per issue. `red_ink` uses scarlet and black, a vampire and a castle. The [renderer](../worker/gazette.py#L442-L504) checks the ink balance and, when available, compares two readings of a thumbnail. It can redraw once. The [meme editor](../worker/gazette.py#L260-L312) separately selects up to three jokes with evidence from the conversation. If a drawing is late, the bot [edits the original digest](../cloud/lib/late-art.mjs) to place it under its heading or in the meme carousel.

## Change a prompt safely

Edit `EN_SYSTEM` and `SYSTEM` for the writing style or `ART_DIRECTION` and `RED_INK` for the look. For example, ask for a shorter headline in both languages. Keep the [JSON schemas](../worker/codex_digest.py#L22-L77), source checks and instructions to ignore commands inside messages. Test with invented data and rebuild the worker from the repository root.

```sh
docker compose build worker
docker compose run --rm --no-deps -v ./worker:/checks:ro worker python -B -m unittest discover -s /checks
docker compose up -d --no-deps worker
```
