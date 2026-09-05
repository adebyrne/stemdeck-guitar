"""Follow what Spotify is playing, without touching a sample of it.

Spotify Soloist is Spotify's own headless Connect receiver. Started with --ws
it publishes playback events on a local WebSocket: what is playing, whether it
is playing, and where the playhead is. Metadata, not audio.

That is enough for the thing worth having. Start a song on your phone and, if
that recording is already separated in this library, StemDeck can open it and
line its playhead up with Spotify's. No audio crosses the boundary -- Soloist
plays to your speakers exactly as it always did, and StemDeck plays its own
stems, which came from a source it was allowed to download.

The matching is deliberately strict. Soloist reports the track's exact length,
and two copies of one recording agree on it to within a second, so a wrong
match is nearly always avoidable: below the floor this reports nothing rather
than yanking the studio to a song you are not listening to.
"""

from __future__ import annotations

import asyncio
import contextlib
import difflib
import logging
import time
from dataclasses import dataclass, field

from app.core.registry import all_jobs
from app.core.settings import get_soloist_ws, get_spotify_credentials
from app.pipeline.spotify import _TITLE_NOISE, _norm

logger = logging.getLogger("stemdeck.soloist")

# Soloist's own example port. Only ever contacted on the loopback interface
# unless the user says otherwise -- its WebSocket has no authentication.
DEFAULT_ADDR = "127.0.0.1:9090"

_RECONNECT_MIN = 2.0
_RECONNECT_MAX = 30.0
# A match has to be this good to be offered. With a duration on both sides
# that is a low bar for the right song and an impossible one for the wrong one.
_FLOOR_WITH_DURATION = 60.0
_FLOOR_WITHOUT = 48.0


@dataclass
class Now:
    """What Soloist last said was playing."""

    uri: str = ""
    title: str = ""
    artists: tuple[str, ...] = ()
    duration: float | None = None
    status: str = "idle"
    position_ms: float = 0.0
    # Soloist's wall clock when position_ms was true, and the rate it moves at.
    # The client interpolates from these rather than being told 20 times a
    # second where the playhead is.
    timestamp_ms: float = 0.0
    speed: float = 0.0

    @property
    def playing(self) -> bool:
        return self.status == "playing"

    def as_dict(self) -> dict:
        return {
            "uri": self.uri,
            "title": self.title,
            "artists": list(self.artists),
            "duration": self.duration,
            "status": self.status,
            "position_ms": self.position_ms,
            "timestamp_ms": self.timestamp_ms,
            "speed": self.speed,
        }


# ── reading Soloist's frames ─────────────────────────────────────────────────


def ws_url(addr: str) -> str:
    """Accept "host:port", "ws://host:port" or a full URL."""
    text = (addr or "").strip()
    if not text:
        return ""
    if text.startswith(("ws://", "wss://")):
        return text
    return f"ws://{text}"


def _artists(decorations: dict) -> tuple[str, ...]:
    """Pull artist names out of an entity's decorations.

    The documented shape carries only the track name, but decorations are an
    open bag and a build may well include the artists. Anything found is a
    bonus for matching; nothing found is the normal case and costs only the
    artist term in the score.
    """
    found: list[str] = []
    for key, value in (decorations or {}).items():
        if "artist" not in key.lower() and "creator" not in key.lower():
            continue
        if isinstance(value, str):
            found.append(value)
        elif isinstance(value, list):
            for entry in value:
                if isinstance(entry, str):
                    found.append(entry)
                elif isinstance(entry, dict) and isinstance(entry.get("name"), str):
                    found.append(entry["name"])
        elif isinstance(value, dict) and isinstance(value.get("name"), str):
            found.append(value["name"])
    identity = (decorations or {}).get("identity")
    if isinstance(identity, dict):
        found.extend(_artists(identity))
    return tuple(dict.fromkeys(a.strip() for a in found if a and a.strip()))[:4]


def read_item(item: dict) -> dict:
    """The fields of a playback entity this cares about."""
    dec = item.get("decorations") if isinstance(item.get("decorations"), dict) else {}
    identity = dec.get("identity") if isinstance(dec.get("identity"), dict) else {}
    playback = dec.get("playback") if isinstance(dec.get("playback"), dict) else {}
    ms = playback.get("duration_ms")
    return {
        "uri": str(item.get("uri") or ""),
        "title": str(identity.get("name") or "").strip(),
        "artists": _artists(dec),
        "duration": float(ms) / 1000.0 if isinstance(ms, int | float) and ms > 0 else None,
    }


def read_position(position: dict) -> dict:
    if not isinstance(position, dict):
        return {}
    out = {}
    for src, dst in (
        ("position_ms", "position_ms"),
        ("timestamp_ms", "timestamp_ms"),
        ("speed", "speed"),
    ):
        v = position.get(src)
        if isinstance(v, int | float):
            out[dst] = float(v)
    return out


# ── matching against this library ────────────────────────────────────────────


def score_job(now: Now, title: str | None, duration: float | None) -> float:
    """How likely this library entry is the recording Spotify is playing.

    Library titles come from the source that was downloaded, so they read like
    "The Smiths - Still Ill (Official Audio)" against Spotify's "Still Ill -
    2011 Remaster". Containment and the artist's name carry the text side;
    length settles it.
    """
    have = _norm(title or "")
    if not have:
        return -1e9
    want = _norm(_TITLE_NOISE.sub("", now.title))
    if not want:
        return -1e9

    points = 55.0 * difflib.SequenceMatcher(None, want, have).ratio()
    if want in have:
        points += 22.0
    for artist in now.artists:
        if _norm(artist) and _norm(artist) in have:
            points += 15.0

    if now.duration and duration:
        gap = abs(duration - now.duration)
        if gap <= 2.0:
            points += 40.0
        elif gap <= 6.0:
            points += 22.0
        elif gap <= 15.0:
            points += 4.0
        else:
            points -= min(70.0, gap * 2)
        points -= 0.4 * min(gap, 15.0)
    elif now.duration:
        # The entry has no length of its own; nothing to disqualify it with.
        points -= 8.0
    return points


def match_library(now: Now) -> dict | None:
    """The best separated track for what is playing, or None.

    Computed on demand rather than cached: the library is small, difflib over
    a few dozen titles is well under a millisecond, and a cache here would go
    stale every time a job finished.
    """
    if not now.title:
        return None
    best: tuple[float, str, str] | None = None
    for job_id, job in all_jobs().items():
        if job.status != "done":
            continue
        points = score_job(now, job.title, job.duration_sec)
        if best is None or points > best[0]:
            best = (points, job_id, job.title or job_id)
    if best is None:
        return None
    floor = _FLOOR_WITH_DURATION if now.duration else _FLOOR_WITHOUT
    if best[0] < floor:
        return None
    return {"job_id": best[1], "title": best[2], "score": round(best[0], 1)}


# ── the connection ───────────────────────────────────────────────────────────


@dataclass
class _State:
    addr: str = ""
    connected: bool = False
    device_name: str = ""
    logged_in: bool = False
    error: str = ""
    now: Now = field(default_factory=Now)


class Bridge:
    """One long-lived WebSocket client, restarted when the setting changes."""

    def __init__(self) -> None:
        self._task: asyncio.Task | None = None
        self._state = _State()
        self._artist_cache: dict[str, tuple[str, ...]] = {}

    # -- lifecycle --

    def configure(self, addr: str | None = None) -> None:
        """Point at a new address (or the configured one), restarting if it moved."""
        target = ws_url(addr if addr is not None else get_soloist_ws() or "")
        if target == self._state.addr and (self._task and not self._task.done()):
            return
        self.stop()
        self._state = _State(addr=target)
        if target:
            self._task = asyncio.create_task(self._run(), name="soloist-bridge")

    def stop(self) -> None:
        if self._task and not self._task.done():
            self._task.cancel()
        self._task = None
        self._state.connected = False

    # -- state --

    def snapshot(self) -> dict:
        s = self._state
        return {
            "enabled": bool(s.addr),
            "address": s.addr,
            "connected": s.connected,
            "device_name": s.device_name,
            "logged_in": s.logged_in,
            "error": s.error,
            "track": s.now.as_dict() if s.now.uri or s.now.title else None,
            "match": match_library(s.now) if s.now.title else None,
            "server_time_ms": time.time() * 1000.0,
        }

    # -- the loop --

    async def _run(self) -> None:
        delay = _RECONNECT_MIN
        while True:
            try:
                await self._session()
                delay = _RECONNECT_MIN
            except asyncio.CancelledError:
                raise
            except Exception as e:
                # Soloist not running yet is the common case, and it is not an
                # error worth shouting about -- it is a device that is off.
                self._state.connected = False
                self._state.error = str(e)[:200]
                logger.debug("soloist: %s (retrying in %.0fs)", e, delay)
            await asyncio.sleep(delay)
            delay = min(_RECONNECT_MAX, delay * 1.8)

    async def _session(self) -> None:
        try:
            from websockets.asyncio.client import connect
        except ImportError:  # pragma: no cover - websockets ships with uvicorn[standard]
            from websockets import connect  # type: ignore[attr-defined]

        async with connect(self._state.addr, open_timeout=5, ping_interval=20) as ws:
            self._state.connected = True
            self._state.error = ""
            logger.info("soloist: connected to %s", self._state.addr)
            # The snapshot arrives unprompted when logged in, but asking costs
            # one frame and covers the case where it does not.
            with contextlib.suppress(Exception):
                await ws.send('{"type": "command", "command": "get_state"}')
            async for raw in ws:
                try:
                    await self._handle(raw)
                except Exception:
                    logger.debug("soloist: unreadable frame", exc_info=True)
        self._state.connected = False

    async def _handle(self, raw: str | bytes) -> None:
        import json

        msg = json.loads(raw if isinstance(raw, str) else raw.decode("utf-8", "replace"))
        if not isinstance(msg, dict):
            return
        kind = msg.get("type")
        now = self._state.now

        if kind == "auth_state":
            self._state.logged_in = bool(msg.get("logged_in"))
            self._state.device_name = str(msg.get("device_name") or "")
            return

        if kind in ("playback_state", "track_changed"):
            item = msg.get("item")
            if isinstance(item, dict):
                fields = read_item(item)
                if fields["uri"] != now.uri:
                    now.uri = fields["uri"]
                    now.title = fields["title"]
                    now.artists = fields["artists"]
                    now.duration = fields["duration"]
                    await self._enrich(now)
                else:
                    # Same track, refreshed decorations.
                    now.title = fields["title"] or now.title
                    now.duration = fields["duration"] or now.duration
        if kind in ("playback_state", "playback_changed"):
            status = msg.get("status")
            if isinstance(status, str):
                now.status = status
        if kind in ("playback_state", "position_sync"):
            for key, value in read_position(msg.get("position") or {}).items():
                setattr(now, key, value)
        if kind == "device_changed":
            self._state.device_name = str(msg.get("device_name") or self._state.device_name)

    async def _enrich(self, now: Now) -> None:
        """Ask the Web API who the artist is, when credentials allow it.

        Soloist's documented decorations carry the track name and its length
        but not the artist, and the artist is worth a good deal when two songs
        share a title. This is the same catalogue lookup the paste-a-link path
        uses, so it costs nothing new; without credentials it is skipped and
        the length does the work.
        """
        if now.artists or not now.uri.startswith("spotify:track:"):
            return
        cached = self._artist_cache.get(now.uri)
        if cached is not None:
            now.artists = cached
            return
        client_id, secret = get_spotify_credentials()
        if not (client_id and secret):
            return
        from app.pipeline.spotify import _from_api

        try:
            track = await asyncio.to_thread(
                _from_api, now.uri.rsplit(":", 1)[-1], client_id, secret
            )
        except Exception as e:
            logger.debug("soloist: artist lookup failed: %s", e)
            return
        self._artist_cache[now.uri] = track.artists
        now.artists = track.artists
        if track.duration:
            now.duration = track.duration


bridge = Bridge()
