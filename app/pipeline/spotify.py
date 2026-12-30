"""Spotify links as *identifiers*, not as a source of audio.

Spotify's own playback is decoded inside a DRM pipeline: there is no PCM to
read, so there is nothing for Demucs to separate, no waveform to draw and no
pitch to track. Their Developer Terms also prohibit derivative works of Spotify
content (SS IV.2.1) and limit what may be stored to metadata and cover art
(SS IV.3.1/3.2). So this module never touches Spotify audio.

What it does is the thing a link is actually good for: say *which song*. It
reads the track's metadata, hands the artist and title to the search StemDeck
already runs, and picks the result most likely to be the same recording. The
audio comes from a source StemDeck already supports, and every URL still goes
through validate_youtube_url on the way in -- the SSRF boundary is unchanged.

Metadata comes from one of two places:

  * The Web API, when a client ID and secret are configured. This is the
    sanctioned route and the only one that returns the artist and the exact
    duration, which is what makes matching reliable -- a duration inside a
    second or two of the master rules out the live cut, the radio edit and the
    fifteen-minute "extended" upload in one comparison.
  * The public oEmbed endpoint otherwise, which needs no credentials but
    returns a title and nothing else. Good enough to find a well-known song,
    poor at telling two versions of it apart, and it says so.
"""

from __future__ import annotations

import base64
import difflib
import json
import logging
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass

from app.core.settings import get_spotify_credentials
from app.pipeline.download import InvalidYouTubeURL, validate_youtube_url
from app.pipeline.search import search

logger = logging.getLogger("stemdeck.spotify")

_HOSTS = {"open.spotify.com", "play.spotify.com"}
# The country prefix Spotify adds when you copy a link from the app
# (/intl-de/track/...) is not part of the id.
_PATH = re.compile(
    r"^/(?:intl-[a-z-]{2,7}/)?(track|album|playlist|episode|show|artist)/([A-Za-z0-9]{22})"
)
_URI = re.compile(r"^spotify:(track|album|playlist|episode|show|artist):([A-Za-z0-9]{22})$")

_API = "https://api.spotify.com/v1"
_TOKEN_URL = "https://accounts.spotify.com/api/token"
_OEMBED = "https://open.spotify.com/oembed"
_TIMEOUT = 10.0
# Long enough that a name is recognisable, short enough that a pathological
# title cannot be used to build a giant search query.
_MAX_FIELD = 200

# Things that are almost never the recording on the album, unless the Spotify
# title says so too -- "Live in London" matches a live upload quite correctly.
_VARIANT_WORDS = (
    "live",
    "cover",
    "karaoke",
    "instrumental",
    "acoustic",
    "remix",
    "reaction",
    "sped up",
    "slowed",
    "nightcore",
    "8d audio",
    "lesson",
    "tutorial",
    "how to play",
    "bass tab",
    "guitar tab",
    "backing track",
    "mashup",
    "extended",
)
# Parenthetical noise on a Spotify title that would only confuse a search.
_TITLE_NOISE = re.compile(
    r"\s*[-(\[]\s*(?:\d{4}\s+)?(?:digital\s+)?(?:remaster(?:ed)?(?:\s+version)?|"
    r"remaster(?:ed)?\s+\d{4}|\d{4}\s+remaster|mono|stereo|deluxe|bonus track)"
    r"[^)\]]*[)\]]?\s*$",
    re.IGNORECASE,
)


class NotSpotifyURL(ValueError):
    """Not a Spotify link at all."""


class SpotifyLookupFailed(RuntimeError):
    """The link is Spotify's, but its metadata could not be read."""


class NoSourceFound(RuntimeError):
    """The song was identified, but nothing convincing turned up to import."""


@dataclass(frozen=True)
class Track:
    title: str
    artists: tuple[str, ...] = ()
    duration: float | None = None
    # "api" carries artist and duration; "oembed" is a title and a guess.
    origin: str = "api"

    @property
    def artist(self) -> str:
        return self.artists[0] if self.artists else ""

    @property
    def label(self) -> str:
        return f"{', '.join(self.artists)} - {self.title}" if self.artists else self.title

    @property
    def query(self) -> str:
        """What to type into the search box on the user's behalf.

        The remaster suffix comes off: it is how Spotify distinguishes two
        masters of one recording and how YouTube titles almost never read, so
        leaving it in costs matches and gains nothing.
        """
        title = _TITLE_NOISE.sub("", self.title).strip() or self.title
        return f"{self.artist} {title}".strip()[:_MAX_FIELD]


# -- the link ----------------------------------------------------------------


def parse_link(raw: str) -> tuple[str, str] | None:
    """(kind, id) for a Spotify link or URI, else None."""
    text = (raw or "").strip()
    if not text:
        return None
    m = _URI.match(text)
    if m:
        return m.group(1), m.group(2)
    try:
        parsed = urllib.parse.urlsplit(text if "//" in text else f"https://{text}")
    except ValueError:
        return None
    if (parsed.hostname or "").lower().removeprefix("www.") not in _HOSTS:
        return None
    m = _PATH.match(parsed.path or "")
    return (m.group(1), m.group(2)) if m else None


def is_spotify_url(raw: str) -> bool:
    return parse_link(raw) is not None


# -- metadata ----------------------------------------------------------------


def _get_json(url: str, *, headers: dict | None = None, data: bytes | None = None) -> dict:
    """GET/POST JSON from one of Spotify's own endpoints.

    The URL is always built here from a module constant plus, at most, a
    22-character catalogue id, so it can never carry a scheme urlopen should
    not follow. The check below enforces that rather than asserting it: a
    future caller that passes something else fails here instead of opening a
    file:// or custom-scheme URL.
    """
    if not url.startswith(
        ("https://api.spotify.com/", "https://accounts.spotify.com/", "https://open.spotify.com/")
    ):
        raise SpotifyLookupFailed("refusing to fetch a non-Spotify URL")
    req = urllib.request.Request(url, data=data, headers=headers or {})
    req.add_header("Accept", "application/json")
    # The suppressions must sit on this line: bandit reads `# nosec` only there.
    with urllib.request.urlopen(req, timeout=_TIMEOUT) as resp:  # noqa: S310 # nosec B310
        body = resp.read(1 << 20)
    return json.loads(body.decode("utf-8", "replace"))


_token: tuple[str, float] | None = None
_token_lock = threading.Lock()


def _access_token(client_id: str, secret: str) -> str:
    """Client-credentials token, cached until shortly before it expires.

    Client credentials, not a user login: this reads public catalogue metadata
    and never asks for an account, so there is no user data in play.
    """
    global _token
    with _token_lock:
        if _token and _token[1] > time.monotonic():
            return _token[0]
        basic = base64.b64encode(f"{client_id}:{secret}".encode()).decode()
        payload = urllib.parse.urlencode({"grant_type": "client_credentials"}).encode()
        data = _get_json(
            _TOKEN_URL,
            headers={
                "Authorization": f"Basic {basic}",
                "Content-Type": "application/x-www-form-urlencoded",
            },
            data=payload,
        )
        token = data.get("access_token")
        if not isinstance(token, str) or not token:
            raise SpotifyLookupFailed("Spotify did not return an access token")
        ttl = float(data.get("expires_in") or 3600)
        _token = (token, time.monotonic() + max(60.0, ttl - 60.0))
        return token


def _from_api(track_id: str, client_id: str, secret: str) -> Track:
    data = _get_json(
        f"{_API}/tracks/{track_id}",
        headers={"Authorization": f"Bearer {_access_token(client_id, secret)}"},
    )
    title = str(data.get("name") or "").strip()[:_MAX_FIELD]
    if not title:
        raise SpotifyLookupFailed("Spotify returned a track with no name")
    artists = tuple(
        str(a.get("name") or "").strip()[:_MAX_FIELD]
        for a in (data.get("artists") or [])
        if isinstance(a, dict) and a.get("name")
    )[:4]
    ms = data.get("duration_ms")
    duration = float(ms) / 1000.0 if isinstance(ms, int | float) and ms > 0 else None
    return Track(title=title, artists=artists, duration=duration, origin="api")


def _from_oembed(track_id: str) -> Track:
    url = f"https://open.spotify.com/track/{track_id}"
    data = _get_json(f"{_OEMBED}?{urllib.parse.urlencode({'url': url})}")
    title = str(data.get("title") or "").strip()[:_MAX_FIELD]
    if not title:
        raise SpotifyLookupFailed("Spotify returned no title for that link")
    return Track(title=title, origin="oembed")


def resolve_track(raw: str) -> Track:
    """Read what the link points at. Tracks only."""
    link = parse_link(raw)
    if link is None:
        raise NotSpotifyURL("not a Spotify link")
    kind, track_id = link
    if kind != "track":
        raise SpotifyLookupFailed(
            f"That is a Spotify {kind} link. Paste a link to a single track - "
            "right-click the song, Share, Copy Song Link."
        )
    client_id, secret = get_spotify_credentials()
    try:
        if client_id and secret:
            return _from_api(track_id, client_id, secret)
        return _from_oembed(track_id)
    except SpotifyLookupFailed:
        raise
    except urllib.error.HTTPError as e:
        if e.code in (401, 403) and client_id:
            raise SpotifyLookupFailed("Spotify rejected the configured client ID and secret") from e
        if e.code == 404:
            raise SpotifyLookupFailed("Spotify has no track at that link") from e
        raise SpotifyLookupFailed(f"Spotify returned HTTP {e.code}") from e
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, OSError) as e:
        raise SpotifyLookupFailed(f"Could not reach Spotify: {e}") from e


# -- matching ----------------------------------------------------------------

_PUNCT = re.compile(r"[^\w\s]+")
_SPACE = re.compile(r"\s+")


def _norm(text: str) -> str:
    return _SPACE.sub(" ", _PUNCT.sub(" ", (text or "").lower())).strip()


def score(track: Track, item: dict) -> float:
    """How likely this search result is the recording the link points at.

    Duration does most of the work when it is known: two uploads of the same
    master agree to within a second or two, and nothing else -- not the live
    take, not the edit, not the hour-long loop -- comes close enough to fake it.
    Without a duration (the oEmbed path) the title is all there is, which is
    exactly why the API route is worth configuring.
    """
    title = _norm(item.get("title") or "")
    uploader = _norm(item.get("uploader") or "")
    if not title:
        return -1e9

    wanted = _norm(_TITLE_NOISE.sub("", track.title))
    points = 45.0 * difflib.SequenceMatcher(None, wanted, title).ratio()
    if wanted and wanted in title:
        points += 12.0

    for artist in track.artists:
        a = _norm(artist)
        if not a:
            continue
        if a in uploader:
            points += 20.0
        elif a in title:
            points += 14.0

    # YouTube's auto-generated "<Artist> - Topic" channels carry the label's own
    # upload of the master. When one turns up it is nearly always the right
    # answer, and it is the closest thing to the audio the Spotify link plays.
    if uploader.endswith(" topic"):
        points += 28.0
    # An "official audio" upload is the master with nothing in front of it; the
    # video of the same song can carry a cold open, a fade or an outro.
    if "official audio" in title:
        points += 8.0
    elif "official" in title:
        points += 3.0

    if track.duration:
        gap = abs((item.get("duration") or 0.0) - track.duration)
        if not item.get("duration"):
            points -= 10.0
        elif gap <= 2.0:
            points += 40.0
        elif gap <= 6.0:
            points += 24.0
        elif gap <= 15.0:
            points += 6.0
        else:
            points -= min(60.0, gap)
        # Inside a band, closer still wins: two uploads of one master differ by
        # a second, and without this the tie falls to search order.
        if gap <= 15.0:
            points -= 0.4 * gap

    said = _norm(track.title + " " + " ".join(track.artists))
    for word in _VARIANT_WORDS:
        if word in title and word not in said:
            points -= 30.0

    if item.get("too_long"):
        points -= 1000.0
    return points


def find_source(track: Track, *, limit: int = 8) -> dict:
    """Search for the recording and return the best candidate."""
    results = search(track.query, "youtube", "track", limit=limit)
    items = [i for i in results.get("items", []) if not i.get("too_long")]
    if not items:
        raise NoSourceFound(f"Nothing importable turned up for “{track.label}”")
    ranked = sorted(items, key=lambda i: score(track, i), reverse=True)
    best = ranked[0]
    best_score = score(track, best)
    # A floor, not a formality: below this the top result is something that
    # merely shares a word with the title, and importing it would mean minutes
    # of separation on the wrong song.
    floor = 45.0 if track.duration else 30.0
    if best_score < floor:
        raise NoSourceFound(
            f"Found nothing that convincingly matches “{track.label}”. "
            "Search for it in the box instead and pick the right result."
        )
    return {**best, "score": round(best_score, 1)}


def resolve(raw: str) -> dict:
    """Spotify link in, importable source out.

    Returns the validated URL plus what it was matched from and to, so the UI
    can say which recording it actually queued rather than leaving the user to
    discover it minutes later.
    """
    track = resolve_track(raw)
    pick = find_source(track)
    try:
        url = validate_youtube_url(pick["url"])
    except InvalidYouTubeURL as e:  # pragma: no cover - search already validates
        raise NoSourceFound(f"The best match was not importable: {e}") from e
    logger.info(
        "spotify link resolved: %r -> %r (%s, score %.1f)",
        track.label,
        pick.get("title"),
        pick.get("uploader"),
        pick.get("score", 0.0),
    )
    return {
        "url": url,
        "spotify": {
            "title": track.title,
            "artists": list(track.artists),
            "duration": track.duration,
            "origin": track.origin,
        },
        "match": {
            "url": url,
            "title": pick.get("title"),
            "uploader": pick.get("uploader"),
            "duration": pick.get("duration"),
            "score": pick.get("score"),
        },
    }
