"""Creator monitoring & rule curation CLI (HANDOFF D4).

Three deterministic steps over the creator watchlist: (1) a pure keyword+regex noise filter
(discards log as ``creator | date | DISCARDED | reason``), (2) rule extraction into JSON cards
(``CARD_FIELDS``), and (3) a conflict gate that emits a three-section markdown digest. The gate
NEVER edits ``docs/AMT_MASTER_PLAYBOOK.md`` and never promotes a rule: a code-measurable
candidate is only ``PENDING_CLOCK_A`` (``quant/rsi_verifier.py`` / ``quant/amt_backtest.py``,
2020-2024).

Sources (each item keeps ``creator``, ``platform``, ``date``, ``url_or_ref``): YouTube channel
RSS, the public Telegram preview page, a TradingView stub (no public feed exists), and the LOCAL
manual Facebook drop-box ``quant/inbox/facebook/`` (the user pastes posts by hand; Facebook is
NEVER logged into or scraped). Local transcript files next to an item are accepted; YouTube
transcripts are not scraped with unofficial APIs.

    python -m quant.creator_curator run [--offline] [--since YYYY-MM-DD] [--out quant/state/curator/]
    python -m quant.creator_curator filter --text "BTC to 150k by March"

``--offline`` reads only the Facebook drop-box and local files (zero network).
"""
from __future__ import annotations

import argparse
import hashlib
import html as html_lib
import json
import re
import shlex
import subprocess
import sys
import urllib.request
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from quant.paths import STATE_DIR  # noqa: E402

USER_AGENT = "august-creator-curator/1.0"
HTTP_TIMEOUT = 15
QUANT_DIR = Path(__file__).resolve().parent
WATCHLIST_PATH = QUANT_DIR / "creator_watchlist.json"
FACEBOOK_INBOX = QUANT_DIR / "inbox" / "facebook"
PLAYBOOK_PATH = ROOT / "docs" / "AMT_MASTER_PLAYBOOK.md"
DEFAULT_OUT_DIR = STATE_DIR / "curator"
YOUTUBE_RSS = "https://www.youtube.com/feeds/videos.xml?channel_id={}"
TELEGRAM_PREVIEW = "https://t.me/s/{}"
PLAYBOOK_RELATIONS = ("NEW_RULE", "REINFORCES_EXISTING", "CONFLICTS_WITH_EXISTING")
CONFLICT, REINFORCE, NEW = PLAYBOOK_RELATIONS[2], PLAYBOOK_RELATIONS[1], PLAYBOOK_RELATIONS[0]
PENDING_CLOCK_A = "PENDING_CLOCK_A (quant/rsi_verifier.py / quant/amt_backtest.py, 2020-2024)"
CARD_FIELDS = (
    "rule_id", "creator", "platform", "source_date", "source_url", "category", "rule_summary", "measurable_in_code",
    "required_data_fields", "condition", "trigger", "invalidation", "playbook_relation", "conflict_detail",
)
DISCARD_REASONS = ("coin_shill", "promo_affiliate", "dated_price_prediction", "win_rate_flex", "vague_motivation", "empty_text")
Opener = Callable[[str, int], str]
_DATE_RE = re.compile(r"\d{4}-\d{2}-\d{2}")
_DROPBOX_SUFFIXES = (".txt", ".md", ".json")
_TRANSCRIPT_NAME = re.compile(r"(?:\.|_)transcript\.(?:txt|md)$", re.I)


def _warn(message: str) -> None:
    print(f"[curator] {message}", file=sys.stderr)


def _passes_since(date: str, since: Optional[str]) -> bool:
    return not since or (bool(date) and date >= since)


def _normalise_date(value: Any) -> str:
    match = _DATE_RE.search(str(value or ""))
    return match.group(0) if match else ""


def _clean_opt(value: Any) -> Optional[str]:
    return (str(value).strip() or None) if value is not None else None


# ─── Watchlist config ──────────────────────────────────────────────────
@dataclass(frozen=True)
class Creator:
    """One watchlist row. Unknown handles stay ``None``: never invent an id."""

    name: str
    enabled: bool = True
    youtube_channel_id: Optional[str] = None
    telegram_public_channel: Optional[str] = None
    tradingview_username: Optional[str] = None


def load_watchlist(path: Path = WATCHLIST_PATH) -> List[Creator]:
    """Load ``creator_watchlist.json`` (``{"creators": [...]}`` or a bare list)."""
    doc = json.loads(Path(path).read_text(encoding="utf-8"))
    rows = doc.get("creators") if isinstance(doc, dict) else doc
    if not isinstance(rows, list):
        raise ValueError(f"watchlist {path} must contain a 'creators' list")
    return [
        Creator(name=str(row["name"]).strip(), enabled=bool(row.get("enabled", True)),
                youtube_channel_id=_clean_opt(row.get("youtube_channel_id")),
                telegram_public_channel=_clean_opt(row.get("telegram_public_channel")),
                tradingview_username=_clean_opt(row.get("tradingview_username")))
        for row in rows if isinstance(row, dict) and str(row.get("name") or "").strip()
    ]


# ─── Source items & HTTP ────────────────────────────────────────────────
@dataclass
class SourceItem:
    """Every source item keeps its provenance: creator, platform, date, url_or_ref."""

    creator: str
    platform: str
    date: str
    url_or_ref: str
    text: str
    transcript_path: Optional[str] = None

    def full_text(self) -> str:
        """Post body plus the local transcript, when one sits next to the item."""
        if not self.transcript_path:
            return self.text
        try:
            transcript = Path(self.transcript_path).read_text(encoding="utf-8")
        except OSError:
            return self.text
        return f"{self.text}\n{transcript}".strip()

def _http_get(url: str, timeout: int = HTTP_TIMEOUT, opener: Optional[Opener] = None) -> str:
    """GET a public page as text. ``opener`` is injectable so tests never touch the network."""
    if opener is not None:
        return opener(url, timeout)
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(request, timeout=timeout) as response:  # noqa: S310 - fixed https sources
        return response.read().decode("utf-8", errors="replace")


# ─── YouTube channel RSS ────────────────────────────────────────────────
_ATOM = {"atom": "http://www.w3.org/2005/Atom", "media": "http://search.yahoo.com/mrss/"}


def parse_youtube_rss(xml_text: str, creator: str, since: Optional[str] = None) -> List[SourceItem]:
    """Parse a channel Atom feed; entries keep creator, platform, date and the video URL."""
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError:
        return []
    items: List[SourceItem] = []
    for entry in root.findall("atom:entry", _ATOM):
        title = (entry.findtext("atom:title", default="", namespaces=_ATOM) or "").strip()
        date = (entry.findtext("atom:published", default="", namespaces=_ATOM) or "").strip()[:10]
        link_el = entry.find("atom:link", _ATOM)
        link = link_el.get("href", "") if link_el is not None else ""
        description = entry.findtext("media:group/media:description", default="", namespaces=_ATOM) or ""
        if _passes_since(date, since):
            items.append(SourceItem(creator=creator, platform="youtube", date=date, url_or_ref=link or title,
                                    text=f"{title}\n{description}".strip()))
    return items

def fetch_youtube_channel(creator: Creator, since: Optional[str] = None,
                          opener: Optional[Opener] = None, timeout: int = HTTP_TIMEOUT,
                          failed: Optional[List[str]] = None) -> List[SourceItem]:
    """YouTube RSS adapter. Nothing is fetched without a configured channel id."""
    if not creator.youtube_channel_id:
        return []
    try:
        xml_text = _http_get(YOUTUBE_RSS.format(creator.youtube_channel_id), timeout=timeout, opener=opener)
    except OSError as exc:
        _warn(f"youtube fetch failed for {creator.name}: {exc}")
        if failed is not None:
            failed.append(f"youtube: {creator.name} ({exc})")
        return []
    return parse_youtube_rss(xml_text, creator.name, since=since)


# ─── Telegram public preview page ──────────────────────────────────────
_TG_POST = re.compile(r'data-post="([^"]+)"')
_TG_TIME = re.compile(r'<time[^>]*datetime="([^"]+)"')
_TG_TEXT = re.compile(r'<div class="tgme_widget_message_text[^"]*"[^>]*>(.*?)</div>', re.S)
_TAG = re.compile(r"<[^>]+>")


def _strip_html(fragment: str) -> str:
    text = _TAG.sub(" ", re.sub(r"<br\s*/?>", "\n", fragment))
    return re.sub(r"[ \t]+", " ", html_lib.unescape(text)).strip()


def parse_telegram_preview(page: str, creator: str, since: Optional[str] = None) -> List[SourceItem]:
    """Best-effort parse of the public ``t.me/s/<channel>`` page (no login, no API)."""
    items: List[SourceItem] = []
    for chunk in re.split(r'(?=<div[^>]*data-post=")', page):
        post, text_match = _TG_POST.search(chunk), _TG_TEXT.search(chunk)
        if not post or not text_match:
            continue
        time_match = _TG_TIME.search(chunk)
        date = time_match.group(1)[:10] if time_match else ""
        body = _strip_html(text_match.group(1))
        if body and _passes_since(date, since):
            items.append(SourceItem(creator=creator, platform="telegram", date=date,
                                    url_or_ref=f"https://t.me/{post.group(1)}", text=body))
    return items


def fetch_telegram_channel(creator: Creator, since: Optional[str] = None,
                           opener: Optional[Opener] = None, timeout: int = HTTP_TIMEOUT,
                           failed: Optional[List[str]] = None) -> List[SourceItem]:
    if not creator.telegram_public_channel:
        return []
    try:
        page = _http_get(TELEGRAM_PREVIEW.format(creator.telegram_public_channel.lstrip("@")),
                         timeout=timeout, opener=opener)
    except OSError as exc:
        _warn(f"telegram fetch failed for {creator.name}: {exc}")
        if failed is not None:
            failed.append(f"telegram: {creator.name} ({exc})")
        return []
    return parse_telegram_preview(page, creator.name, since=since)


# ─── TradingView public ideas (explicit stub) ──────────────────────────
def fetch_tradingview_ideas(creator: Creator, since: Optional[str] = None,
                            opener: Optional[Opener] = None, timeout: int = HTTP_TIMEOUT) -> List[SourceItem]:
    """TradingView adapter stub.

    TODO: no documented public RSS/JSON feed exists for a user's ideas (the profile page is
    JS-rendered), so this returns ``[]`` instead of scraping. Add a parser only if one appears.
    """
    _ = (creator, since, opener, timeout)
    return []


# ─── LOCAL manual Facebook drop-box ────────────────────────────────────
_HEADER_KEYS = ("creator", "platform", "date", "url", "url_or_ref", "transcript")


def _parse_header_block(text: str) -> Tuple[Dict[str, str], str]:
    lines, meta, index = text.splitlines(), {}, 0
    while index < len(lines):
        line = lines[index].strip()
        if not line:
            index += 1
            break
        match = re.match(r"^([A-Za-z_]+)\s*:\s*(.+)$", line)
        if not match or match.group(1).lower() not in _HEADER_KEYS:
            break
        meta[match.group(1).lower()] = match.group(2).strip()
        index += 1
    return meta, "\n".join(lines[index:]).strip()


def _resolve_inside(base: Path, candidate: Optional[str]) -> Optional[str]:
    """Resolve a transcript path and accept it ONLY inside the drop-box folder."""
    if not candidate:
        return None
    try:
        root = base.resolve()
        resolved = (Path(candidate) if Path(candidate).is_absolute() else root / candidate).resolve()
    except OSError:
        return None
    if not resolved.is_file():
        return None
    if resolved == root or root not in resolved.parents:
        _warn(f"ignoring transcript outside the drop-box: {candidate}")
        return None
    return str(resolved)

def _find_transcript(path: Path, declared: Optional[str]) -> Optional[str]:
    """A transcript is a LOCAL file inside the drop-box; never fetched from YouTube."""
    names = [declared] if declared else []
    names += [path.stem + ".transcript.txt", path.stem + ".transcript.md", path.stem + "_transcript.txt"]
    found = map(lambda n: _resolve_inside(path.parent, n), names)
    return next((name for name in found if name), None)

def _dropbox_rows(path: Path, raw: str) -> Any:
    """Normalise a dropped file into a list of row dicts (JSON payload, or one header + body)."""
    if path.suffix.lower() != ".json":
        meta, body = _parse_header_block(raw)
        found = _find_transcript(path, meta.get("transcript"))
        return [{"creator": meta.get("creator"), "date": meta.get("date") or path.name,
                 "url": meta.get("url") or meta.get("url_or_ref"), "text": body, "transcript_path": found}]
    try:
        doc = json.loads(raw)
    except json.JSONDecodeError:
        _warn(f"skipping invalid JSON in {path.name}")
        return []
    if isinstance(doc, list):
        return doc
    if isinstance(doc, dict) and isinstance(doc.get("posts"), list):
        return doc["posts"]
    return [doc]


def _rows_to_items(path: Path, rows: Sequence[Any], since: Optional[str]) -> List[SourceItem]:
    """Drop-box rows -> items; keeps creator, platform, date and url_or_ref on each."""
    items: List[SourceItem] = []
    for index, row in enumerate(rows):
        if not isinstance(row, dict):
            continue
        text = str(row.get("text") or row.get("content") or row.get("message") or "").strip()
        date = _normalise_date(row.get("date") or row.get("source_date"))
        if not text or not _passes_since(date, since):
            continue
        transcript = _resolve_inside(path.parent, _clean_opt(row.get("transcript_path")))
        items.append(SourceItem(
            creator=str(row.get("creator") or "Facebook drop-box"), platform="facebook", date=date,
            url_or_ref=str(row.get("url") or row.get("url_or_ref") or f"file:{path.name}#{index}"),
            text=text, transcript_path=transcript))
    return items


def read_facebook_inbox(inbox_dir: Path = FACEBOOK_INBOX, since: Optional[str] = None) -> List[SourceItem]:
    """Read the LOCAL manual Facebook drop-box. Facebook is never logged into or scraped."""
    inbox = Path(inbox_dir)
    if not inbox.is_dir():
        return []
    items: List[SourceItem] = []
    for path in sorted(inbox.iterdir()):
        if (not path.is_file() or path.suffix.lower() not in _DROPBOX_SUFFIXES
                or path.name.lower() in ("readme.md", "readme.txt") or _TRANSCRIPT_NAME.search(path.name)):
            continue
        try:
            raw = path.read_text(encoding="utf-8")
        except OSError:
            continue
        items.extend(_rows_to_items(path, _dropbox_rows(path, raw), since))
    return items


# ─── Step 1: noise filter (pure, deterministic, keyword + regex) ────────
_NOISE_RULES: Tuple[Tuple[str, "re.Pattern[str]"], ...] = (
    ("coin_shill", re.compile(
        r"\b(?:next\s+(?:sol|eth|btc|100x)|100x\s+gem|1000x|hidden\s+gem|low[- ]cap\s+gem|moonshot|ape\s+in|"
        r"this\s+(?:coin|token)\s+(?:will|is\s+going\s+to)|shill|gem\s+alert)\b", re.I)),
    ("promo_affiliate", re.compile(
        r"\b(?:referral|affiliate|promo\s+code|discount\s+code|use\s+(?:my\s+)?code|sponsored|link\s+in\s+bio|"
        r"join\s+(?:my\s+)?(?:vip|group|signals)|vip\s+(?:group|signals)|paid\s+group|dm\s+me|subscribe\s+to\s+my|buy\s+now)\b",
        re.I)),
    ("dated_price_prediction", re.compile(
        # Only a DATED call or a bare prediction (see noise_reason: a conditional target passes).
        r"(?:\b(?:btc|eth|sol|xrp|doge|bnb|ada|avax|link)\s+to\s+\$?\d+(?:\.\d+)?\s*[km]?\b|"
        r"\$\d+(?:\.\d+)?\s*[km]?\s*(?:target|by)\b|\b(?:price\s+)?target\s+(?:of\s+)?\$?\d+(?:\.\d+)?\s*[km]?\b|"
        r"\b\d+(?:\.\d+)?\s*[km]?\s+by\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*)",
        re.I)),
    ("win_rate_flex", re.compile(
        r"\b(?:\d{1,3}(?:\.\d+)?\s*%\s*(?:win\s*(?:rate|ratio)|accuracy|strike\s*rate)|"
        r"win\s*rate\s*(?:of\s*)?\d{1,3}(?:\.\d+)?\s*%|\d+\s*(?:out\s+of|/)\s*\d+\s+wins?|never\s+lost)\b",
        re.I)),
    ("vague_motivation", re.compile(
        r"\b(?:mindset|discipline\s+pays|never\s+give\s+up|trust\s+the\s+process|believe\s+in\s+yourself|stay\s+hungry|"
        r"winners\s+never\s+quit|keep\s+grinding|hard\s+work\s+pays|success\s+is\s+a)\b", re.I)),
)
_VERIFICATION_CUES = re.compile(r"\b(?:backtest\w*|verified|audited|ledger|tracked|journal)\b", re.I)
_DATED = re.compile(
    r"\b(?:by|before|end\s+of|this)\s+(?:the\s+)?(?:end\s+of\s+)?(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|q[1-4]\b|"
    r"20\d\d|year|month|week|christmas|eoy)", re.I)
_TARGET_CONDITIONAL = re.compile(r"\b(?:if|when|only|after|once|kung|kapag)\b", re.I)
_RULE_VOCAB = re.compile(
    r"\b(?:if|when|only|entry|enter|stop|invalidate|invalidat|confirm|volume|val|poc|vah|risk|target)\b", re.I)


def noise_reason(text: str) -> Optional[str]:
    """Return a DISCARD reason, or ``None`` when the text is worth curating."""
    clean = re.sub(r"\s+", " ", text or "").strip()
    if len(clean) < 20:
        return "empty_text"
    for reason, pattern in _NOISE_RULES:
        if not pattern.search(clean):
            continue
        if reason == "win_rate_flex" and _VERIFICATION_CUES.search(clean):
            continue
        if reason == "vague_motivation" and _RULE_VOCAB.search(clean):
            continue
        if reason == "dated_price_prediction" and _TARGET_CONDITIONAL.search(clean) \
                and not _DATED.search(clean):
            continue  # a conditional rule with an undated target is a rule, not a price call
        return reason
    return None


def format_discard_line(creator: str, date: str, reason: str) -> str:
    """Exactly ``creator | date | DISCARDED | reason``."""
    return f"{creator} | {date or 'unknown'} | DISCARDED | {reason}"


# ─── Step 2: playbook relation table (hand-coded core rules) ───────────
@dataclass(frozen=True)
class PlaybookRule:
    rule_id: str
    name: str
    pattern: "re.Pattern[str]"
    relation: str
    detail: str


def _pb(rule_id: str, name: str, pattern: str, relation: str, detail: str) -> PlaybookRule:
    return PlaybookRule(rule_id, name, re.compile(pattern, re.I), relation, detail)


_PLAYBOOK_RULES: Tuple[PlaybookRule, ...] = (
    _pb("R2", "pattern_alone", r"\b(?:enter|entry|buy|long|short)\b[^.]{0,60}\b(?:on|at)\b[^.]{0,30}\b(?:wick|fvg|fair\s+value\s+gap|order\s+block|ob|double\s+(?:bottom|top)|trendline|choch)\b",
        CONFLICT, "Playbook R2: never enter on a wick, FVG touch, order-block touch, double bottom/top, trendline break or CHoCH alone."),
    _pb("R5", "widen_stop", r"\b(?:widen|move|loosen)\b[^.]{0,25}\bstop\b|\b(?:average\s+down|averaging\s+down|add\s+to\s+(?:a\s+)?loser)\b",
        CONFLICT, "Playbook R5: the stop is structural and moves one way; never widen it, never average down."),
    _pb("R4", "chase", r"\b(?:chase\s+(?:it|the\s+(?:move|price))|enter\s+now|market\s+order\s+entry)\b",
        CONFLICT, "Playbook R4: never chase; after a missed VAL wait for the POC retest."),
    _pb("R7", "assume_null_feed", r"\b(?:assume|just\s+assume|probably)\b[^.]{0,40}\b(?:btc\.?d|dominance|total\s+(?:mcap|market))\b",
        CONFLICT, "Playbook R7: a null feed is WAIT, never an assumption."),
    _pb("R3", "confirmation", r"\b(?:wait|only\s+enter|enter\s+only|need|require)\b[^.]{0,50}\b(?:confirm\w*|volume|delta)\b|\b(?:volume|delta)\s+confirm\w*",
        REINFORCE, "Playbook R3: the 2-step gate (anomaly at location + aggressive confirmation) is mandatory."),
    _pb("R1", "location", r"\b(?:buy|long|enter)\b[^.]{0,40}\b(?:discount|below\s+(?:the\s+)?poc|val\b)|\b(?:sell|short|enter)\b[^.]{0,40}\b(?:premium|above\s+(?:the\s+)?poc|vah\b)",
        REINFORCE, "Playbook R1: no discount, no pressure, no entry (longs below POC, shorts above)."),
)
# A sentence counts as agreement only in one of the forms below. Everything else that mentions the
# gate goes to the user, because a wrong "agrees" hides a contradiction and a wrong "conflict" costs a glance.
_CONCEPT = r"(?:confirm\w*|volume|delta|gate)"
_ENTER = r"(?:enter\w*|entry|buy\w*|sell\w*|long|short|trade\w*|pumasok|bumili|ibenta)"
_NEG = r"(?:never|not|no|avoid|don'?t|cannot|can'?t|huwag|wag|hindi)"
_GATE_MENTION = re.compile(r"\bconfirm\w*|\bgate\b|\bwait\w*|\bhintay\w*", re.I)
_GATE_WORD = re.compile(rf"\b{_CONCEPT}\b", re.I)
_NEGATORS = re.compile(rf"\b(?:{_NEG}|without|skip\w*|ignor\w*|forget|ditch|drop|walang|nor|unless)\b|n't\b", re.I)
_DISMISSIVE = re.compile(
    r"\b(?:overrated|useless|waste|myth|losers?|pointless|unnecessary|necessary|needed|optional|bother|"
    r"early|earlier|late|kahit|even\s+(?:if|without)|no\s+need|instead)\b", re.I)
_AFFIRM = re.compile(
    rf"\b(?:wait(?:ing)?\s+for|only|need|require|must\s+have|hintayin)\b[^.,;]{{0,50}}\b{_CONCEPT}\b"
    r"|\b(?:after|with|when|once|if)\b[^.,;]{0,50}\bconfirm\w*", re.I)
_AGREES = (  # negated forms that still agree: "never enter without X", "without X no trade", "never skip X"
    re.compile(rf"\b{_NEG}\b[^.,;:]{{0,15}}\b{_ENTER}\b[^.,;:]{{0,30}}\b(?:without|until|unless|before|no|walang)\b[^.,;:]{{0,30}}\b{_CONCEPT}\b", re.I),
    re.compile(rf"\b(?:without|no|walang)\b[^.,;:]{{0,20}}\b{_CONCEPT}\b[^.;:]{{0,20}}\b{_NEG}\b[^.,;:]{{0,10}}\b{_ENTER}\b", re.I),
    re.compile(rf"\b{_NEG}\s+(?:ever\s+)?(?:skip|ignore|forget)\b[^.,;:]{{0,20}}\b{_CONCEPT}\b", re.I),
)
_DIRECT_NEGATION = re.compile(rf"\b{_NEG}\s+(?:ever\s+)?$", re.I)


def load_playbook_text(path: Path = PLAYBOOK_PATH) -> Optional[str]:
    try:
        return Path(path).read_text(encoding="utf-8")
    except OSError:
        return None


def active_playbook_rules(playbook_text: Optional[str]) -> List[PlaybookRule]:
    """Rules whose ``R<n>`` anchor appears in the playbook; the embedded table if none do."""
    if not playbook_text:
        return list(_PLAYBOOK_RULES)
    present = set(re.findall(r"\bR([1-8])\b", playbook_text))
    return [rule for rule in _PLAYBOOK_RULES if rule.rule_id[1:] in present] or list(_PLAYBOOK_RULES)


def classify_playbook_relation(text: str, playbook_text: Optional[str] = None) -> Tuple[str, str]:
    """Map one sentence onto the playbook core rules. Returns ``(relation, conflict_detail)``.

    REINFORCES needs a recognised agreeing form; NEW_RULE needs silence about the core rules.
    Any other mention is CONFLICTS, so a person reads it.
    """
    dismissive = bool(_DISMISSIVE.search(text))
    agrees = any(form.search(text) for form in _AGREES)
    negated = bool(_NEGATORS.search(text))
    # "Buy VAL, volume comes later" is right about location and wrong about the gate: any mention of
    # volume, delta or confirmation has to agree in its own right.
    gate_ok = agrees or not _GATE_WORD.search(text) or bool(_AFFIRM.search(text))
    reinforce: Optional[str] = None
    doubt: Optional[str] = None
    for rule in active_playbook_rules(playbook_text):
        match = rule.pattern.search(text)
        if not match:
            continue
        if rule.relation == CONFLICT:
            if not _DIRECT_NEGATION.search(text[:match.start()]):
                return CONFLICT, f"{rule.rule_id}: {rule.detail}"
            reinforce = reinforce or f"{rule.rule_id}: Restates {rule.rule_id} ({rule.name}) by negation. {rule.detail}"
        elif not dismissive and gate_ok and (agrees or not negated):
            reinforce = reinforce or f"{rule.rule_id}: {rule.detail}"
        else:
            doubt = doubt or f"{rule.rule_id}: Unclear or dismissive about {rule.rule_id} ({rule.name}); needs your reading. {rule.detail}"
    if doubt is None and reinforce is None and _GATE_MENTION.search(text):
        if agrees and not dismissive:
            return REINFORCE, "R3: agrees with the 2-step confirmation gate."
        doubt = "R3: Mentions waiting or confirmation in a form that is not clearly agreement; needs your reading."
    if doubt:
        return CONFLICT, doubt
    return (REINFORCE, reinforce) if reinforce else (NEW, "")


# ─── Step 2: rule extraction -> JSON card ───────────────────────────────
_SENTENCE_SPLIT = re.compile(r"(?<=[.!?])\s+|\n+")
_RULE_CUE = re.compile(
    r"\b(?:entry|enter|buy|sell|long|short|stop|sl|target|exit|invalidate|invalidat|confirm|wait|"
    r"only|if|when|after|before|risk|size|avoid|never|always|must|should|rule|setup|"
    r"kung|kapag|pag|dapat|huwag|wag|walang|hintayin|pumasok|bumili|ibenta|no\s+trade|without)\b", re.I)
_CONDITION_CUE = re.compile(r"\b(?:if|when|only|after|before|once|until|as\s+long\s+as|kung|kapag|pag)\b", re.I)
_ENTRY_CUE = re.compile(r"\b(?:enter|entry|buy|sell|long|short|trigger|pumasok|bumili|ibenta)\b", re.I)
_STOP_CUE = re.compile(
    r"\b(?:stop[\s-]*loss|sl|invalidate\w*|invalidat\w*|exit\w*)\b"
    r"|\bstop\s+(?:goes\s+|is\s+|at\s+|below\b|above\b|under\b)", re.I)
_CATEGORY_CUES: Tuple[Tuple[str, "re.Pattern[str]"], ...] = (
    ("risk", re.compile(r"\b(?:stop|sl|risk|size|position|invalidate|invalidat|drawdown|leverage)\b", re.I)),
    ("confirmation", re.compile(r"\b(?:confirm|volume|delta|absorption|exhaustion|close|reclaim|retest)\b", re.I)),
    ("regime", re.compile(r"\b(?:btc|dominance|regime|session|funding|macro|trend)\b", re.I)),
    ("structure", re.compile(r"\b(?:val|poc|vah|value|hvn|lvn|zone|discount|premium|support|resistance|range)\b", re.I)),
    ("entry", re.compile(r"\b(?:enter|entry|buy|sell|long|short|trigger|breakout|sweep)\b", re.I)),
)
_FIELD_PATTERNS: Tuple[Tuple[str, str], ...] = (
    (r"\bdominance\b|\bbtc\.d\b", "btc_dominance_pct"), (r"\bbtc\b", "btc_state"),
    (r"\bval\b|value\s+area\s+low", "levels.val"), (r"\bvah\b|value\s+area\s+high", "levels.vah"),
    (r"\bpoc\b|point\s+of\s+control", "levels.poc"), (r"\bvolume\b", "volume"),
    (r"\bdelta\b", "delta_sign"), (r"\btaker\b", "taker_buy_volume"),
    (r"\b(?:absorb\w*|absorpt\w*|exhaust\w*)", "effort_result"), (r"\bopen\s+interest\b|\boi\b", "open_interest"),
    (r"\bfunding\b", "funding"), (r"\bsession\b", "session"),
    (r"\brsi\b", "rsi"), (r"\batr\b", "atr"), (r"\bema\b", "ema"),
    (r"\b(?:wick|fvg|fair\s+value\s+gap|order\s+block|price|close|high|low|candle)\b", "ohlcv"),
)
_FIELD_KEYWORDS = tuple((re.compile(pattern, re.I), name) for pattern, name in _FIELD_PATTERNS)


def required_data_fields(text: str) -> List[str]:
    """Which snapshot-style data fields a rule would need in order to be measured in code."""
    fields: List[str] = []
    for pattern, name in _FIELD_KEYWORDS:
        if pattern.search(text) and name not in fields:
            fields.append(name)
    return fields


def _category(text: str) -> str:
    return next((name for name, pattern in _CATEGORY_CUES if pattern.search(text)), "other")


def _clause(text: str, pattern: "re.Pattern[str]") -> str:
    match = pattern.search(text)
    return text[match.end():].strip(" ,:;-")[:200] if match else ""


def _rule_sentences(text: str) -> List[str]:
    sentences: List[str] = []
    for raw in _SENTENCE_SPLIT.split(text or ""):
        sentence = re.sub(r"\s+", " ", raw).strip()
        if len(sentence) >= 20 and _RULE_CUE.search(sentence) and noise_reason(sentence) is None:
            sentences.append(sentence)
    return sentences


_COMPARISON_CUE = re.compile(
    r"\b(?:above|below|under|over|sweep\w*|reclaim\w*|cross\w*|rising|falling|increas\w*|decreas\w*|"
    r"greater|less|exceed\w*|break\w*|hold\w*|retest\w*|close[sd]?|touch\w*|\d+(?:\.\d+)?\s*%)\b", re.I)


def _measurable(sentence: str, fields: Sequence[str]) -> bool:
    """True only with a market data field AND a condition/trigger/comparison using it.

    The comparison must sit outside the stop clause: "Stop goes under the sweep low." is a bare
    stop instruction (no rule to measure), while an explicit if/when always counts.
    """
    stop = _STOP_CUE.search(sentence)
    head = sentence[: stop.start()] if stop else sentence
    return bool(fields) and bool(_CONDITION_CUE.search(sentence) or _ENTRY_CUE.search(head)
                                or _COMPARISON_CUE.search(head))


def make_card(item: SourceItem, sentence: str, index: int, playbook_text: Optional[str] = None) -> Dict[str, Any]:
    """One rule card; ``playbook_relation`` comes from the hand-coded rule table."""
    relation, detail = classify_playbook_relation(sentence, playbook_text)
    fields = required_data_fields(sentence)
    key = f"{item.creator}|{item.date}|{item.url_or_ref}|{index}|{sentence}"
    return {
        "rule_id": "CR-" + hashlib.sha1(key.encode("utf-8")).hexdigest()[:10],
        "creator": item.creator, "platform": item.platform, "source_date": item.date,
        "source_url": item.url_or_ref, "category": _category(sentence),
        "rule_summary": sentence[:280],
        "measurable_in_code": _measurable(sentence, fields),
        "required_data_fields": fields,
        "condition": _clause(sentence, _CONDITION_CUE), "trigger": _clause(sentence, _ENTRY_CUE),
        "invalidation": _clause(sentence, _STOP_CUE),
        "playbook_relation": relation, "conflict_detail": detail,
    }


_LLM_OWNED = ("rule_id", "creator", "platform", "source_date", "source_url", "playbook_relation", "conflict_detail")


def split_command(cmd: str) -> List[str]:
    """Split a command line without eating Windows backslashes (``C:\\tools\\x.exe``).

    ``posix=False`` keeps ``C:\\tools\\x.exe`` intact but leaves surrounding quotes on, so they are
    stripped here.
    """
    argv = shlex.split(cmd, posix=sys.platform != "win32")
    return [part[1:-1] if len(part) >= 2 and part[0] == part[-1] and part[0] in "\"'" else part
            for part in argv]


def _extract_with_llm(cmd: str, text: str, item: SourceItem, playbook_text: Optional[str]) -> List[Dict[str, Any]]:
    """Optional external extraction hook (``--llm-cmd``). Off by default; the heuristic is the default."""
    try:
        argv = split_command(cmd)
    except ValueError as exc:
        _warn(f"llm-cmd is not a valid command line ({exc}); using heuristic")
        return []
    try:
        proc = subprocess.run(argv, input=text, capture_output=True, text=True, encoding="utf-8",
                              timeout=120, check=False)
    except (OSError, subprocess.SubprocessError) as exc:
        _warn(f"llm-cmd failed: {exc}")
        return []
    if proc.returncode != 0:
        return []
    try:
        doc = json.loads(proc.stdout)
    except json.JSONDecodeError:
        return []
    cards: List[Dict[str, Any]] = []
    for index, row in enumerate(doc if isinstance(doc, list) else [doc]):
        if not isinstance(row, dict) or not row.get("rule_summary"):
            continue
        card = make_card(item, str(row["rule_summary"]), index, playbook_text)
        card.update({k: row[k] for k in CARD_FIELDS if k in row and k not in _LLM_OWNED})
        if isinstance(row.get("required_data_fields"), list):
            card["required_data_fields"] = [str(f) for f in row["required_data_fields"]]
        card["measurable_in_code"] = bool(row.get("measurable_in_code", card["measurable_in_code"]))
        cards.append(card)
    return cards


def extract_rules(item: SourceItem, playbook_text: Optional[str] = None,
                  llm_cmd: Optional[str] = None, max_rules: int = 5) -> List[Dict[str, Any]]:
    """Step 2: deterministic sentence heuristics; ``--llm-cmd`` is an optional override."""
    if llm_cmd:
        llm_cards = _extract_with_llm(llm_cmd, item.full_text(), item, playbook_text)
        if llm_cards:
            return llm_cards
        _warn(f"llm-cmd returned no usable cards for {item.url_or_ref}; using heuristic")
    return [make_card(item, sentence, index, playbook_text)
            for index, sentence in enumerate(_rule_sentences(item.full_text())[:max_rules])]


# ─── Step 3: conflict gate -> digest (never writes the playbook) ───────
def _digest_section(title: str, cards: Sequence[Dict[str, Any]], mark_pending: bool) -> List[str]:
    lines = [f"## {title}", ""]
    if not cards:
        return lines + ["_None._", ""]
    for card in cards:
        lines.append(f"- `{card['rule_id']}` **{card['creator']}** ({card['platform']}, {card['source_date'] or 'undated'}) - {card['rule_summary']}")
        lines.append(f"  - Source: {card['source_url']} | Category: {card['category']}")
        if card.get("playbook_relation") == CONFLICT:
            lines.append(f"  - Conflict: {card.get('conflict_detail') or 'needs a human read'}")
        elif card.get("playbook_relation") == REINFORCE:
            lines.append(f"  - Reinforces: {card.get('conflict_detail')}")
        if mark_pending and card.get("measurable_in_code"):
            lines.append(f"  - Status: **{PENDING_CLOCK_A}** - a human decides after the Clock A proof.")
        elif mark_pending:
            lines.append("  - Status: candidate (not code-measurable yet) - manual review only.")
    return lines + [""]


def build_digest(cards: Sequence[Dict[str, Any]], unparsed: int = 0, failed_sources: Sequence[str] = ()) -> str:
    """Step 3 conflict gate output: three sections, no promotion, no playbook edit.

    ``unparsed`` (kept posts that yielded no rule, listed in ``unparsed.log``) is one header
    line, never a fourth section.
    """
    groups: Dict[str, List[Dict[str, Any]]] = {relation: [] for relation in PLAYBOOK_RELATIONS}
    for card in cards:
        groups.setdefault(card.get("playbook_relation", NEW), []).append(card)
    lines = [
        "# Creator Rule Curation Digest", "",
        "Read-only curation output. The conflict gate never edits `docs/AMT_MASTER_PLAYBOOK.md`; a human decides every conflict. Relation labels are keyword heuristics: read the sentence before relying on one.", "",
        f"Cards: {len(cards)} | Reinforcements: {len(groups[REINFORCE])} | Candidate new rules: {len(groups[NEW])} | Conflicts: {len(groups[CONFLICT])}", "",
        f"Unparsed (kept, no rule extracted): {unparsed} - see `unparsed.log`.", "",
    ]
    if failed_sources:
        lines += [f"Sources that could not be read: {'; '.join(failed_sources)}", ""]
    lines += _digest_section("Reinforcements", groups[REINFORCE], mark_pending=False)
    lines += _digest_section("Candidate New Rules", groups[NEW], mark_pending=True)
    lines += _digest_section("Conflicts Requiring User Decision", groups[CONFLICT], mark_pending=False)
    return "\n".join(lines).rstrip() + "\n"


# ─── Run pipeline & CLI ────────────────────────────────────────────────
def _write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def collect_items(creators: Sequence[Creator], offline: bool = False, since: Optional[str] = None,
                  facebook_inbox: Path = FACEBOOK_INBOX, opener: Optional[Opener] = None,
                  timeout: int = HTTP_TIMEOUT, failed: Optional[List[str]] = None) -> List[SourceItem]:
    """The Facebook drop-box always runs; the network adapters only when not offline."""
    items = read_facebook_inbox(facebook_inbox, since=since)
    if offline:
        return items
    for creator in creators:
        if creator.enabled:
            items += fetch_youtube_channel(creator, since=since, opener=opener, timeout=timeout, failed=failed)
            items += fetch_telegram_channel(creator, since=since, opener=opener, timeout=timeout, failed=failed)
            items += fetch_tradingview_ideas(creator, since=since, opener=opener, timeout=timeout)
    return items


def run_curator(offline: bool = False, since: Optional[str] = None, out_dir: Path = DEFAULT_OUT_DIR,
                watchlist_path: Path = WATCHLIST_PATH, facebook_inbox: Path = FACEBOOK_INBOX,
                playbook_path: Path = PLAYBOOK_PATH, llm_cmd: Optional[str] = None,
                opener: Optional[Opener] = None, timeout: int = HTTP_TIMEOUT) -> Dict[str, Any]:
    """Full 3-step run; writes cards.jsonl, digest.md, discards.log and unparsed.log - never the playbook."""
    failed: List[str] = []
    items = collect_items(load_watchlist(watchlist_path), offline=offline, since=since,
                          facebook_inbox=facebook_inbox, opener=opener, timeout=timeout, failed=failed)
    playbook_text = load_playbook_text(playbook_path)
    cards: List[Dict[str, Any]] = []
    discards: List[str] = []
    unparsed: List[str] = []
    for item in items:
        reason = noise_reason(item.full_text())
        if reason is not None:
            discards.append(format_discard_line(item.creator, item.date, reason))
            continue
        item_cards = extract_rules(item, playbook_text=playbook_text, llm_cmd=llm_cmd)
        if not item_cards:
            snippet = re.sub(r"\s+", " ", item.full_text())[:160]
            unparsed.append(f"{item.creator} | {item.date or 'unknown'} | NO_RULE_EXTRACTED | "
                            f"{item.url_or_ref} | {snippet}")
        cards.extend(item_cards)
    out = Path(out_dir)
    _write_text(out / "cards.jsonl", "".join(json.dumps(card, ensure_ascii=False) + "\n" for card in cards))
    _write_text(out / "digest.md", build_digest(cards, unparsed=len(unparsed), failed_sources=failed))
    _write_text(out / "discards.log", "".join(line + "\n" for line in discards))
    _write_text(out / "unparsed.log", "".join(line + "\n" for line in unparsed))
    return {
        "items": len(items), "cards": len(cards), "discards": len(discards), "unparsed": len(unparsed),
        "failed_sources": failed,
        "out_dir": str(out), "cards_path": str(out / "cards.jsonl"), "digest_path": str(out / "digest.md"),
        "discard_log_path": str(out / "discards.log"), "unparsed_log_path": str(out / "unparsed.log"),
    }


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m quant.creator_curator",
        description="Creator monitoring & rule curation (D4): noise filter -> rule cards -> conflict digest.")
    sub = parser.add_subparsers(dest="cmd", required=True)
    run_p = sub.add_parser("run", help="run the 3-step curation pipeline")
    run_p.add_argument("--offline", action="store_true", help="only the local Facebook drop-box (no network)")
    run_p.add_argument("--since", default=None, help="only items dated YYYY-MM-DD or later")
    run_p.add_argument("--out", type=Path, default=DEFAULT_OUT_DIR, help="output dir for cards/digest/logs")
    run_p.add_argument("--watchlist", type=Path, default=WATCHLIST_PATH)
    run_p.add_argument("--facebook-inbox", type=Path, default=FACEBOOK_INBOX)
    run_p.add_argument("--playbook", type=Path, default=PLAYBOOK_PATH)
    run_p.add_argument("--llm-cmd", default=None, help="optional external extraction command (off by default)")
    filter_p = sub.add_parser("filter", help="check one text against the noise filter")
    filter_p.add_argument("--text", required=True, help="text to classify")
    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = build_parser().parse_args(argv)
    if args.cmd == "filter":
        reason = noise_reason(args.text)
        print(json.dumps({"keep": reason is None, "reason": reason}, ensure_ascii=False))
        return 0 if reason is None else 2
    if args.cmd != "run":
        return 1
    if args.since and not _DATE_RE.fullmatch(args.since):
        _warn(f"--since must be YYYY-MM-DD, got {args.since!r}")
        return 2
    print(json.dumps(run_curator(offline=args.offline, since=args.since, out_dir=args.out,
                                watchlist_path=args.watchlist, facebook_inbox=args.facebook_inbox,
                                playbook_path=args.playbook, llm_cmd=args.llm_cmd), indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
