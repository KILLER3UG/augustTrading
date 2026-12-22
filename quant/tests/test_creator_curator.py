"""Unit tests for the creator curator (D4): noise filter, cards, conflict gate, drop-box, CLI.

No network: source adapters are exercised through the injectable ``opener`` or pure parsers.
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import List, Tuple
import pytest

from quant import creator_curator as cc

KEEP_TEXT = "If price sweeps VAL and reclaims with volume confirmation, enter long with the stop below VAL."
CC_BODY = KEEP_TEXT


# ─── Noise filter ────────────────────────────────────────────────────────
@pytest.mark.parametrize(
    "text, reason",
    [
        ("This is the next SOL, a 100x gem you cannot miss, ape in now.", "coin_shill"),
        ("Use my referral code AUGUST20 for a discount on the paid group.", "promo_affiliate"),
        ("BTC to 150k by March, easy money from here.", "dated_price_prediction"),
        ("SOL $500 target before the end of the year.", "dated_price_prediction"),
        ("I am running a 90% win rate this month, insane.", "win_rate_flex"),
        ("Mindset is everything, never give up and trust the process.", "vague_motivation"),
        ("short", "empty_text"),
        ("", "empty_text"),
    ],
)
def test_noise_filter_discard_reasons(text: str, reason: str) -> None:
    assert cc.noise_reason(text) == reason


def test_noise_filter_keeps_a_real_rule() -> None:
    assert cc.noise_reason(KEEP_TEXT) is None


def test_noise_filter_verified_win_rate_is_not_a_flex() -> None:
    # A backtested number is evidence, not an unverified flex.
    text = "The audited ledger shows a 62% win rate for the VAL reclaim rule across 2020-2024."
    assert cc.noise_reason(text) is None


def test_discard_log_line_format() -> None:
    assert cc.format_discard_line("Creator Two", "2026-01-05", "coin_shill") == \
        "Creator Two | 2026-01-05 | DISCARDED | coin_shill"
    assert cc.format_discard_line("Creator Three", "", "win_rate_flex") == \
        "Creator Three | unknown | DISCARDED | win_rate_flex"


# ─── Card schema ────────────────────────────────────────────────────────
def _item(text: str = KEEP_TEXT, creator: str = "Creator Four", platform: str = "telegram") -> cc.SourceItem:
    return cc.SourceItem(creator=creator, platform=platform, date="2026-01-05",
                         url_or_ref="https://t.me/example/1", text=text)


def test_card_has_exactly_the_required_fields() -> None:
    card = cc.make_card(_item(), KEEP_TEXT, 0)
    assert tuple(card) == cc.CARD_FIELDS
    assert card["playbook_relation"] in cc.PLAYBOOK_RELATIONS
    assert isinstance(card["measurable_in_code"], bool)
    assert isinstance(card["required_data_fields"], list)
    assert card["rule_id"].startswith("CR-") and len(card["rule_id"]) == 13
    assert (card["creator"], card["platform"], card["source_date"], card["source_url"]) == \
        ("Creator Four", "telegram", "2026-01-05", "https://t.me/example/1")


def test_card_ids_are_deterministic_and_provenance_sensitive() -> None:
    first = cc.make_card(_item(), KEEP_TEXT, 0)
    assert first == cc.make_card(_item(), KEEP_TEXT, 0)
    assert first["rule_id"] != cc.make_card(_item(creator="Creator Three"), KEEP_TEXT, 0)["rule_id"]


def test_extract_rules_skips_noise_and_keeps_rule_sentences() -> None:
    text = "BTC to 150k by March, huge!\n" + KEEP_TEXT
    cards = cc.extract_rules(_item(text))
    assert len(cards) == 1 and cards[0]["rule_summary"] == KEEP_TEXT
    assert cards[0]["category"] == "risk"
    assert "levels.val" in cards[0]["required_data_fields"]
    assert "volume" in cards[0]["required_data_fields"]


def test_required_data_fields_maps_playbook_vocabulary() -> None:
    fields = cc.required_data_fields("If BTC dominance is high, wait at VAH for taker delta absorption.")
    assert fields == ["btc_dominance_pct", "btc_state", "levels.vah", "delta_sign",
                      "taker_buy_volume", "effort_result", "ohlcv"]
    assert cc.required_data_fields("No measurable data in this sentence at all.") == []


# ─── Relation classification ────────────────────────────────────────────
def test_relation_conflict_on_pattern_alone_entry() -> None:
    relation, detail = cc.classify_playbook_relation("You can enter long on a wick touch alone.")
    assert relation == "CONFLICTS_WITH_EXISTING" and detail.startswith("R2:")


def test_relation_reinforce_on_confirmation() -> None:
    relation, detail = cc.classify_playbook_relation("Only enter after the volume confirmation.")
    assert relation == "REINFORCES_EXISTING" and detail.startswith("R3:")


def test_relation_new_rule_when_playbook_is_silent() -> None:
    relation, detail = cc.classify_playbook_relation("Keep the journal entry short and dated.")
    assert (relation, detail) == ("NEW_RULE", "")


def test_relation_negation_flips_conflict_to_reinforcement() -> None:
    relation, _ = cc.classify_playbook_relation("Never enter on a wick or FVG alone.")
    assert relation == "REINFORCES_EXISTING"


def test_relation_falls_back_to_embedded_table_without_playbook(tmp_path: Path) -> None:
    assert cc.active_playbook_rules(None) == list(cc._PLAYBOOK_RULES)
    assert cc.classify_playbook_relation("enter now, no need to wait", playbook_text=None)[0] == \
        "CONFLICTS_WITH_EXISTING"
    # A playbook text that mentions no R<n> anchors also falls back to the embedded table.
    assert len(cc.active_playbook_rules("no anchors here")) == len(cc._PLAYBOOK_RULES)
    # ...while a real playbook keeps only the rules it actually names.
    assert {r.rule_id for r in cc.active_playbook_rules("R1 R2 only")} == {"R1", "R2"}
    assert cc.load_playbook_text(tmp_path / "missing.md") is None


@pytest.mark.parametrize("text", [
    "Volume confirmation is overrated, just buy VAL.",
    "Volume confirmation is a crutch for beginners at VAL.",
    "No confirmation needed when VAL gets tagged.",
    "Kahit walang confirmation, pumasok ka na sa VAL.",
    "Huwag nang hintayin ang volume confirmation, bumili na sa VAL.",
    "Waiting for volume confirmation is a waste of time, enter early.",
    "It is not necessary to have volume confirmation before you enter.",
    "Do not bother with the gate; enter without volume confirmation.",
    "Never hesitate to widen your stop when price goes against you.",
    "Buy VAL with a limit order, volume comes later.",
    "Real traders enter before the volume shows up at VAL.",
    "Delta is noise, buy every VAL touch.",
    "Buy VAL when volume is dead, nobody is watching.",
])
def test_doubtful_mentions_of_the_gate_go_to_a_person(text: str) -> None:
    assert cc.classify_playbook_relation(text)[0] == "CONFLICTS_WITH_EXISTING"


@pytest.mark.parametrize("text", [
    "Wait for volume confirmation before you enter at VAL.",
    "If there is no volume confirmation, do not enter.",
    "Without volume confirmation there is no trade.",
    "Do not enter until volume confirms the reclaim.",
    "Huwag pumasok kapag walang volume confirmation.",
    "Hintayin ang volume confirmation bago pumasok.",
    "Never move the stop further away once you enter.",
])
def test_plain_agreement_is_a_reinforcement(text: str) -> None:
    cards = cc.extract_rules(_item(text))
    assert [c["playbook_relation"] for c in cards] == ["REINFORCES_EXISTING"]


# ─── Conflict gate: the playbook must never be touched ───────────────────
def test_conflict_gate_never_writes_the_playbook(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    playbook = tmp_path / "AMT_MASTER_PLAYBOOK.md"
    playbook.write_text("# Playbook\n\n- R1 location\n- R2 pattern\n", encoding="utf-8")
    before = playbook.read_bytes()
    opened: List[str] = []
    real_write_text, real_write_bytes = Path.write_text, Path.write_bytes

    def watch_write_text(self: Path, *args: object, **kwargs: object) -> int:
        opened.append(str(self))
        return real_write_text(self, *args, **kwargs)  # type: ignore[arg-type]

    def watch_write_bytes(self: Path, *args: object, **kwargs: object) -> int:
        opened.append(str(self))
        return real_write_bytes(self, *args, **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(Path, "write_text", watch_write_text)
    monkeypatch.setattr(Path, "write_bytes", watch_write_bytes)
    summary = cc.run_curator(offline=True, out_dir=tmp_path / "out", facebook_inbox=tmp_path / "inbox",
                             playbook_path=playbook)
    assert summary["items"] == 0
    assert playbook.read_bytes() == before
    assert str(playbook) not in opened
    digest = (tmp_path / "out" / "digest.md").read_text(encoding="utf-8")
    for section in ("## Reinforcements", "## Candidate New Rules", "## Conflicts Requiring User Decision"):
        assert section in digest


def test_digest_marks_candidates_pending_clock_a_never_promoted() -> None:
    text = "If funding is positive, enter short and keep the stop tight."
    card = cc.make_card(_item(text), text, 0)
    assert card["playbook_relation"] == "NEW_RULE" and card["measurable_in_code"] is True
    digest = cc.build_digest([card])
    assert cc.PENDING_CLOCK_A in digest
    assert "PENDING_CLOCK_A (quant/rsi_verifier.py / quant/amt_backtest.py, 2020-2024)" in digest
    assert "promoted" not in digest.lower()


def test_digest_sections_follow_relation() -> None:
    texts = [
        "Only enter after the volume confirmation.",
        "Keep the journal entry short and dated.",
        "You can enter long on a wick touch alone.",
    ]
    cards = [cc.make_card(_item(text), text, index) for index, text in enumerate(texts)]
    assert [c["playbook_relation"] for c in cards] == ["REINFORCES_EXISTING", "NEW_RULE", "CONFLICTS_WITH_EXISTING"]
    digest = cc.build_digest(cards)
    by_title = {part.splitlines()[0]: part for part in digest.split("## ")[1:]}
    assert cards[0]["rule_id"] in by_title["Reinforcements"]
    assert cards[1]["rule_id"] in by_title["Candidate New Rules"]
    assert cards[2]["rule_id"] in by_title["Conflicts Requiring User Decision"]


def test_digest_says_the_labels_are_heuristic() -> None:
    assert "keyword heuristics" in cc.build_digest([])


def test_empty_digest_lists_all_three_sections() -> None:
    digest = cc.build_digest([])
    assert digest.count("## ") == 3 and "_None._" in digest


# ─── Facebook drop-box ─────────────────────────────────────────────────
def test_facebook_dropbox_reads_txt_md_json_and_skips_readme(tmp_path: Path) -> None:
    inbox = tmp_path / "facebook"
    inbox.mkdir()
    (inbox / "README.md").write_text("not a post", encoding="utf-8")
    (inbox / "2026-01-05-post.txt").write_text(
        "creator: Creator One\ndate: 2026-01-05\nurl: https://facebook.com/p/1\n\n"
        + KEEP_TEXT, encoding="utf-8")
    (inbox / "note.md").write_text("creator: Creator Two\n\n" + KEEP_TEXT, encoding="utf-8")
    (inbox / "posts.json").write_text(json.dumps({"posts": [
        {"creator": "Creator Three", "date": "2026-01-07", "url": "https://facebook.com/p/3", "text": KEEP_TEXT},
    ]}), encoding="utf-8")
    (inbox / "ignored.png").write_text("binary-ish", encoding="utf-8")

    items = cc.read_facebook_inbox(inbox)
    assert [i.creator for i in items] == ["Creator One", "Creator Two", "Creator Three"]
    assert [i.platform for i in items] == ["facebook"] * 3
    assert items[0].date == "2026-01-05" and items[0].url_or_ref == "https://facebook.com/p/1"
    assert items[1].date == "" and items[1].url_or_ref == "file:note.md#0"  # no date/url in the header
    assert items[2].date == "2026-01-07" and items[2].url_or_ref == "https://facebook.com/p/3"
    assert all(i.text == KEEP_TEXT for i in items)

    since_items = cc.read_facebook_inbox(inbox, since="2026-01-07")
    assert [i.creator for i in since_items] == ["Creator Three"]


def test_facebook_dropbox_accepts_local_transcript(tmp_path: Path) -> None:
    inbox = tmp_path / "facebook"
    inbox.mkdir()
    transcript = inbox / "video.transcript.txt"
    transcript.write_text("The transcript says: never widen the stop.", encoding="utf-8")
    (inbox / "post.txt").write_text(
        "creator: Creator Four\ndate: 2026-01-08\ntranscript: video.transcript.txt\n\nPost body here, long enough.",
        encoding="utf-8")
    items = cc.read_facebook_inbox(inbox)
    assert len(items) == 1 and items[0].transcript_path == str(transcript.resolve())
    assert "never widen the stop" in items[0].full_text()


def test_facebook_dropbox_missing_dir_is_empty(tmp_path: Path) -> None:
    assert cc.read_facebook_inbox(tmp_path / "nope") == []


def test_facebook_dropbox_bad_json_is_skipped(tmp_path: Path) -> None:
    inbox = tmp_path / "inbox"
    inbox.mkdir()
    (inbox / "broken.json").write_text("{not json", encoding="utf-8")
    assert cc.read_facebook_inbox(inbox) == []


# ─── Source adapters (pure parsers / injectable opener, no network) ──────
def test_youtube_rss_parser_keeps_provenance() -> None:
    xml = """<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/">
  <entry>
    <title>VAL reclaim lesson</title>
    <link rel="alternate" href="https://www.youtube.com/watch?v=abc123"/>
    <published>2026-01-04T10:00:00+00:00</published>
    <media:group><media:description>Wait for volume confirmation before entering.</media:description></media:group>
  </entry>
</feed>"""
    items = cc.parse_youtube_rss(xml, "Creator Two")
    assert len(items) == 1
    item = items[0]
    assert (item.creator, item.platform, item.date, item.url_or_ref) == \
        ("Creator Two", "youtube", "2026-01-04", "https://www.youtube.com/watch?v=abc123")
    assert "volume confirmation" in item.text
    assert cc.parse_youtube_rss(xml, "Creator Two", since="2026-01-05") == []
    assert cc.parse_youtube_rss("<not xml", "Creator Two") == []


def test_youtube_fetch_is_skipped_without_channel_id_and_uses_user_agent() -> None:
    seen: List[Tuple[str, int]] = []

    def opener(url: str, timeout: int) -> str:
        seen.append((url, timeout))
        return "<feed xmlns='http://www.w3.org/2005/Atom'></feed>"

    assert cc.fetch_youtube_channel(cc.Creator(name="Creator Four"), opener=opener) == []
    assert seen == []
    cc.fetch_youtube_channel(cc.Creator(name="Creator Four", youtube_channel_id="UC123"), opener=opener, timeout=5)
    assert seen == [("https://www.youtube.com/feeds/videos.xml?channel_id=UC123", 5)]
    assert cc.USER_AGENT == "august-creator-curator/1.0"


def test_telegram_preview_parser() -> None:
    page = """
    <div class="tgme_widget_message" data-post="creatortwo/41">
      <time datetime="2026-01-03T08:00:00+00:00"></time>
      <div class="tgme_widget_message_text js-message_text">If VAH rejects with delta, short.<br>Stop above VAH.</div>
    </div>
    """
    items = cc.parse_telegram_preview(page, "Creator Two")
    assert len(items) == 1
    item = items[0]
    assert (item.creator, item.platform, item.date) == ("Creator Two", "telegram", "2026-01-03")
    assert item.url_or_ref == "https://t.me/creatortwo/41"
    assert "Stop above VAH." in item.text
    assert cc.parse_telegram_preview(page, "Creator Two", since="2026-01-04") == []


def test_telegram_fetch_builds_public_url() -> None:
    seen: List[str] = []

    def opener(url: str, timeout: int) -> str:
        seen.append(url)
        return '<div data-post="c/1"><time datetime="2026-01-03"></time>' \
               '<div class="tgme_widget_message_text">Hello from the channel, a long enough post.</div></div>'

    items = cc.fetch_telegram_channel(cc.Creator(name="Creator Three", telegram_public_channel="@creatorthree"), opener=opener)
    assert seen == ["https://t.me/s/creatorthree"]
    assert len(items) == 1 and items[0].creator == "Creator Three"


def test_tradingview_is_an_explicit_empty_stub() -> None:
    assert cc.fetch_tradingview_ideas(cc.Creator(name="Creator Four", tradingview_username="creatorfour")) == []


def test_watchlist_config_loads_four_creators_without_invented_ids() -> None:
    creators = cc.load_watchlist()
    assert [c.name for c in creators] == ["Creator One", "Creator Two", "Creator Three", "Creator Four"]
    assert all(c.enabled for c in creators)
    assert all(c.youtube_channel_id is None and c.telegram_public_channel is None
               and c.tradingview_username is None for c in creators)


def test_watchlist_accepts_a_bare_list_and_cleans_blank_handles(tmp_path: Path) -> None:
    path = tmp_path / "watchlist.json"
    path.write_text(json.dumps([{"name": "A", "telegram_public_channel": "  ", "enabled": False},
                                {"name": "  "}]), encoding="utf-8")
    creators = cc.load_watchlist(path)
    assert [(c.name, c.enabled, c.telegram_public_channel) for c in creators] == [("A", False, None)]


# ─── Offline run end-to-end ────────────────────────────────────────────
def test_offline_run_writes_cards_digest_and_discards(tmp_path: Path) -> None:
    inbox = tmp_path / "inbox"
    inbox.mkdir()
    (inbox / "rule.txt").write_text(
        "creator: Creator Four\ndate: 2026-01-09\nurl: https://facebook.com/p/9\n\n" + KEEP_TEXT, encoding="utf-8")
    (inbox / "noise.txt").write_text(
        "creator: Creator Two\ndate: 2026-01-09\n\nThis is the next SOL, a 100x gem, ape in now.", encoding="utf-8")
    watchlist = tmp_path / "watchlist.json"
    watchlist.write_text(json.dumps({"creators": [{"name": "Creator Four", "enabled": True}]}), encoding="utf-8")
    out = tmp_path / "curator"

    summary = cc.run_curator(offline=True, out_dir=out, watchlist_path=watchlist, facebook_inbox=inbox)

    assert summary["items"] == 2 and summary["cards"] == 1 and summary["discards"] == 1
    card = json.loads((out / "cards.jsonl").read_text(encoding="utf-8").splitlines()[0])
    assert tuple(card) == cc.CARD_FIELDS and card["creator"] == "Creator Four"
    assert (out / "discards.log").read_text(encoding="utf-8") == "Creator Two | 2026-01-09 | DISCARDED | coin_shill\n"
    digest = (out / "digest.md").read_text(encoding="utf-8")
    assert card["playbook_relation"] == "REINFORCES_EXISTING"  # volume confirmation -> R3
    assert card["rule_id"] in digest.split("## Candidate New Rules")[0]
    for section in ("## Reinforcements", "## Candidate New Rules", "## Conflicts Requiring User Decision"):
        assert section in digest


def test_offline_run_never_calls_the_network(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    def explode(*args: object, **kwargs: object) -> str:
        raise AssertionError("network access in --offline mode")

    monkeypatch.setattr(cc, "_http_get", explode)
    monkeypatch.setattr(cc.urllib.request, "urlopen", explode)
    watchlist = tmp_path / "watchlist.json"
    watchlist.write_text(json.dumps({"creators": [
        {"name": "Creator Four", "youtube_channel_id": "UC1", "telegram_public_channel": "creatorfour"}]}), encoding="utf-8")
    summary = cc.run_curator(offline=True, out_dir=tmp_path / "out", watchlist_path=watchlist,
                             facebook_inbox=tmp_path / "empty")
    assert summary["items"] == 0


# ─── CLI ──────────────────────────────────────────────────────────────
def test_cli_filter_keeps_and_discards(capsys: pytest.CaptureFixture[str]) -> None:
    assert cc.main(["filter", "--text", KEEP_TEXT]) == 0
    assert json.loads(capsys.readouterr().out) == {"keep": True, "reason": None}
    assert cc.main(["filter", "--text", "BTC to 150k by March, easy money."]) == 2
    assert json.loads(capsys.readouterr().out)["reason"] == "dated_price_prediction"


def test_cli_run_rejects_bad_since(tmp_path: Path) -> None:
    assert cc.main(["run", "--offline", "--since", "01-2026", "--out", str(tmp_path / "o")]) == 2


# ─── Review fixes: each test fails on the pre-fix code ────────────────
CONTRADICTING = [
    "Don't wait for volume confirmation, just enter at VAL.",
    "No need to wait for confirmation, just buy now.",
    "Enter without volume confirmation at VAL.",
    "Skip the confirmation step, the volume does not matter.",
    "Ignore volume confirmation, price action is enough.",
    "Confirmation is for losers, just enter.",
    "You can enter long on a wick touch alone.",
    "Just widen the stop if it goes against you.",
    "Chase it if you missed the entry.",
]
AGREEING = [
    "Only enter after the volume confirmation.",
    "Never enter on a wick or FVG alone.",
    "Never enter without volume confirmation.",
    "Wait for volume confirmation before entering.",
    "Don't widen the stop, ever.",
    "Don't chase the move, wait for the POC retest.",
    "Buy only in discount below the POC.",
    "Hindi ka dapat pumasok kung walang volume confirmation sa VAL.",
    "Never skip volume confirmation.",
]


@pytest.mark.parametrize("text", CONTRADICTING)
def test_negated_or_dismissed_reinforcement_conflicts(text: str) -> None:
    relation, detail = cc.classify_playbook_relation(text)
    assert relation == "CONFLICTS_WITH_EXISTING", detail


@pytest.mark.parametrize("text", AGREEING)
def test_agreeing_phrasings_reinforce(text: str) -> None:
    relation, detail = cc.classify_playbook_relation(text)
    assert relation == "REINFORCES_EXISTING", detail


def test_tagalog_cues_make_a_card() -> None:
    text = "Hindi ka dapat pumasok kung walang volume confirmation sa VAL."
    cards = cc.extract_rules(_item(text))
    assert len(cards) == 1
    assert cards[0]["playbook_relation"] == "REINFORCES_EXISTING"


def test_measurable_in_code_both_directions() -> None:
    yes = cc.make_card(_item(), "Wait for a 15m close back above VAL with rising volume.", 0)
    assert yes["measurable_in_code"] is True
    no = cc.make_card(_item(), "Stop goes under the sweep low.", 0)
    assert no["measurable_in_code"] is False


def test_invalidation_requires_a_stop_loss_sense() -> None:
    card = cc.make_card(_item(), "Risk 1% per trade and stop trading after two losses in a row.", 0)
    assert card["invalidation"] == ""
    real = cc.make_card(_item(), "Stop below the sweep low after the reclaim.", 0)
    assert real["invalidation"].startswith("the sweep low")
    assert cc.make_card(_item(), "Stop-loss at VAL.", 0)["invalidation"] == "at VAL."


def test_conditional_target_is_not_a_dated_prediction() -> None:
    assert cc.noise_reason("Target 105000 if we hold POC.") is None
    assert cc.noise_reason("BTC target 105000, load up.") == "dated_price_prediction"
    assert cc.noise_reason("BTC to 150k by March, easy money.") == "dated_price_prediction"


def test_split_command_keeps_windows_backslashes(monkeypatch: pytest.MonkeyPatch) -> None:
    assert cc.split_command("python -m tool --x 1") == ["python", "-m", "tool", "--x", "1"]
    monkeypatch.setattr(cc.sys, "platform", "win32")
    assert cc.split_command(r'"C:\tools\x.exe" --flag') == [r"C:\tools\x.exe", "--flag"]
    assert cc.split_command(r"C:\tools\x.exe -o out.json") == [r"C:\tools\x.exe", "-o", "out.json"]


def test_dropbox_rejects_transcripts_outside_the_folder(tmp_path: Path) -> None:
    inbox = tmp_path / "facebook"
    inbox.mkdir()
    secret = tmp_path / "outside.txt"
    secret.write_text("private notes", encoding="utf-8")
    (inbox / "abs.txt").write_text(f"creator: A\ndate: 2026-01-01\ntranscript: {secret}\n\n{CC_BODY}", encoding="utf-8")
    (inbox / "dotdot.txt").write_text(f"creator: B\ndate: 2026-01-02\ntranscript: ../outside.txt\n\n{CC_BODY}", encoding="utf-8")
    (inbox / "row.json").write_text(json.dumps(
        {"creator": "C", "date": "2026-01-03", "text": CC_BODY, "transcript_path": str(secret)}), encoding="utf-8")
    (inbox / "ok.txt").write_text(f"creator: D\ndate: 2026-01-04\ntranscript: ok.transcript.txt\n\n{CC_BODY}", encoding="utf-8")
    (inbox / "ok.transcript.txt").write_text("inside notes", encoding="utf-8")

    items = cc.read_facebook_inbox(inbox)
    by_creator = {item.creator: item for item in items}
    assert by_creator["A"].transcript_path is None
    assert by_creator["B"].transcript_path is None
    assert by_creator["C"].transcript_path is None
    assert by_creator["D"].transcript_path == str((inbox / "ok.transcript.txt").resolve())
    assert "inside notes" in by_creator["D"].full_text() and "private notes" not in by_creator["A"].full_text()


def test_run_logs_posts_that_yield_no_rule(tmp_path: Path) -> None:
    inbox = tmp_path / "inbox"
    inbox.mkdir()
    (inbox / "noise.txt").write_text("creator: Creator Two\ndate: 2026-01-09\n\nBTC to 150k by March!", encoding="utf-8")
    (inbox / "nothing.txt").write_text(
        "creator: Creator Three\ndate: 2026-01-09\nurl: https://facebook.com/p/2\n\n"
        "Just sharing my thoughts on the market today, nothing specific.", encoding="utf-8")
    out = tmp_path / "curator"
    summary = cc.run_curator(offline=True, out_dir=out, facebook_inbox=inbox)

    assert summary["discards"] == 1 and summary["unparsed"] == 1 and summary["cards"] == 0
    assert (out / "discards.log").read_text(encoding="utf-8") == "Creator Two | 2026-01-09 | DISCARDED | dated_price_prediction\n"
    unparsed = (out / "unparsed.log").read_text(encoding="utf-8")
    assert unparsed.startswith("Creator Three | 2026-01-09 | NO_RULE_EXTRACTED | https://facebook.com/p/2 | Just sharing")
    assert "Creator Two" not in unparsed  # the discard log keeps only noise
    digest = (out / "digest.md").read_text(encoding="utf-8")
    assert "Unparsed (kept, no rule extracted): 1" in digest
    assert digest.count("## ") == 3

@pytest.mark.parametrize("text", [
    "Only BTC to 150k by March, easy money for everyone.",
    "If you want easy money, BTC to 150k by March.",
])
def test_a_dated_price_call_is_noise_even_with_a_conditional_word(text):
    assert cc.noise_reason(text) == "dated_price_prediction"


def test_an_unreachable_source_is_reported_not_read_as_no_posts(tmp_path):
    watchlist = tmp_path / "w.json"
    watchlist.write_text(json.dumps({"creators": [
        {"name": "Someone", "youtube_channel_id": "UC123", "telegram_public_channel": "chan"}]}), encoding="utf-8")

    def down(*_args, **_kwargs):
        raise OSError("offline")

    result = cc.run_curator(out_dir=tmp_path / "out", watchlist_path=watchlist, facebook_inbox=tmp_path / "none", opener=down)
    assert result["failed_sources"] == ["youtube: Someone (offline)", "telegram: Someone (offline)"]
    assert "Sources that could not be read: youtube: Someone" in (tmp_path / "out" / "digest.md").read_text(encoding="utf-8")
