# Facebook drop-box (manual, local only)

Paste Facebook posts here **by hand**. `quant/creator_curator.py` reads this folder as plain
files; it never logs into Facebook, never uses your cookies or session, and never bypasses an
anti-bot wall. If a post is not pasted here, the curator cannot see it.

## Supported files

`.txt`, `.md` and `.json` (`.json` may be one post, a list of posts, or `{"posts": [...]}`).
`README.md` (this file) is ignored.

## Text / markdown format

An optional header block first, then the post body:

```text
creator: Example Creator
date: 2026-01-05
url: https://www.facebook.com/example/posts/123
transcript: 2026-01-05-video.transcript.txt

If price sweeps VAL and reclaims with volume confirmation, enter long with the stop below VAL.
```

- `creator`, `date`, `url` are optional; `date` also falls back to a `YYYY-MM-DD` in the file name.
  Every item is `platform: facebook` (this folder is the Facebook drop-box).
- `transcript` (optional) points to a **local** transcript text file. Without it, the curator
  looks for `<file>.transcript.txt`, `<file>.transcript.md` or `<file>_transcript.txt` next to
  the post. Transcripts are only ever read from disk - YouTube transcripts are not scraped.

## JSON format

```json
{"creator": "Example Creator", "date": "2026-01-06", "url": "https://www.facebook.com/example/posts/9",
 "text": "Never widen a stop; take the loss and re-read the next snapshot."}
```

Keys: `creator`, `date` (or `source_date`), `url` (or `url_or_ref`), `text` (or `content` /
`message`), `transcript_path` (optional).

## What happens next

Each pasted item goes through the noise filter (shills, promos, dated price predictions,
win-rate flexes and vague motivation are discarded with one log line), then rule extraction,
then the conflict digest. The digest is advisory: `docs/AMT_MASTER_PLAYBOOK.md` is never
edited automatically and a code-measurable candidate stays `PENDING_CLOCK_A` until
`quant/rsi_verifier.py` / `quant/amt_backtest.py` prove it on 2020-2024 data.

Quick check: `python -m quant.creator_curator run --offline`
