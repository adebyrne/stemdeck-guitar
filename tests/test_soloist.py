"""The Soloist bridge: reading its frames, and matching them to this library.

The end-to-end tests run a stand-in Soloist -- a WebSocket server speaking the
documented frames -- so the connection, the reconnect and the state machine are
exercised for real rather than mocked away.
"""

from __future__ import annotations

import asyncio
import json
from dataclasses import dataclass

import pytest

from app.pipeline import soloist
from app.pipeline.soloist import Bridge, Now, match_library, read_item, score_job, ws_url

TRACK = {
    "uri": "spotify:track:2JRo0gjbX4GrCqBYdRohoo",
    "entity_type": "track",
    "decorations": {
        "identity": {"name": "Still Ill"},
        "playback": {"duration_ms": 203000, "content_ratings": []},
    },
}


@dataclass
class FakeJob:
    status: str
    title: str | None
    duration_sec: float | None


def library(monkeypatch, **jobs):
    monkeypatch.setattr(soloist, "all_jobs", lambda: jobs)


def now(title="Still Ill", artists=("The Smiths",), duration=203.0):
    return Now(uri="spotify:track:x", title=title, artists=artists, duration=duration)


# ── addresses ────────────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "raw,expected",
    [
        ("127.0.0.1:9090", "ws://127.0.0.1:9090"),
        ("  127.0.0.1:9090  ", "ws://127.0.0.1:9090"),
        ("ws://pi.local:9090", "ws://pi.local:9090"),
        ("wss://pi.local:9090", "wss://pi.local:9090"),
        ("", ""),
        (None, ""),
    ],
)
def test_addresses_are_normalised(raw, expected):
    assert ws_url(raw) == expected


# ── frames ───────────────────────────────────────────────────────────────────


def test_reads_the_documented_entity():
    assert read_item(TRACK) == {
        "uri": "spotify:track:2JRo0gjbX4GrCqBYdRohoo",
        "title": "Still Ill",
        "artists": (),
        "duration": 203.0,
    }


def test_finds_artists_when_a_build_decorates_them():
    item = {
        "uri": "spotify:track:x",
        "decorations": {
            "identity": {"name": "Still Ill", "artists": [{"name": "The Smiths"}]},
            "playback": {"duration_ms": 203000},
        },
    }
    assert read_item(item)["artists"] == ("The Smiths",)


def test_an_entity_with_nothing_in_it_does_not_explode():
    assert read_item({}) == {"uri": "", "title": "", "artists": (), "duration": None}


# ── matching ─────────────────────────────────────────────────────────────────


def test_matches_the_library_entry_for_the_same_recording(monkeypatch):
    library(
        monkeypatch,
        a=FakeJob("done", "The Smiths - Still Ill (Official Audio)", 202.6),
        b=FakeJob("done", "The Smiths - This Charming Man", 163.0),
    )
    assert match_library(now())["job_id"] == "a"


def test_a_different_length_is_a_different_recording(monkeypatch):
    # Same title, live version: 38 seconds longer, so not what is playing.
    library(monkeypatch, live=FakeJob("done", "The Smiths - Still Ill (Live 1984)", 241.0))
    assert match_library(now()) is None


def test_a_track_still_separating_is_not_offered(monkeypatch):
    library(monkeypatch, a=FakeJob("separating", "The Smiths - Still Ill", 203.0))
    assert match_library(now()) is None


def test_an_unrelated_library_matches_nothing(monkeypatch):
    library(monkeypatch, a=FakeJob("done", "Ambient Rain For Sleep", 3600.0))
    assert match_library(now()) is None


def test_the_closest_length_wins_between_two_copies(monkeypatch):
    library(
        monkeypatch,
        near=FakeJob("done", "The Smiths - Still Ill", 203.2),
        far=FakeJob("done", "The Smiths - Still Ill", 208.0),
    )
    assert match_library(now())["job_id"] == "near"


def test_nothing_playing_matches_nothing(monkeypatch):
    library(monkeypatch, a=FakeJob("done", "The Smiths - Still Ill", 203.0))
    assert match_library(Now()) is None


def test_the_artist_helps_when_two_songs_share_a_title(monkeypatch):
    library(
        monkeypatch,
        smiths=FakeJob("done", "The Smiths - Still Ill", 203.0),
        other=FakeJob("done", "Barenaked Ladies - Still Ill", 203.0),
    )
    assert match_library(now())["job_id"] == "smiths"


def test_a_scoreless_entry_is_not_a_crash(monkeypatch):
    library(monkeypatch, blank=FakeJob("done", None, None))
    assert score_job(now(), None, None) < 0
    assert match_library(now()) is None


# ── the connection, against a stand-in Soloist ───────────────────────────────


class FakeSoloist:
    """A WebSocket server that speaks the frames Soloist documents."""

    def __init__(self, frames):
        self.frames = frames
        self.received: list[dict] = []
        self._server = None
        self.port = 0

    async def __aenter__(self):
        from websockets.asyncio.server import serve

        async def handler(ws):
            async for raw in ws:
                self.received.append(json.loads(raw))
                for frame in self.frames:
                    await ws.send(json.dumps(frame))

        self._server = await serve(handler, "127.0.0.1", 0)
        self.port = next(iter(self._server.sockets)).getsockname()[1]
        return self

    async def __aexit__(self, *exc):
        self._server.close()
        await self._server.wait_closed()


async def settle(check, timeout=5.0):
    """Wait for an asynchronous fact rather than sleeping and hoping."""
    deadline = asyncio.get_running_loop().time() + timeout
    while asyncio.get_running_loop().time() < deadline:
        if check():
            return True
        await asyncio.sleep(0.02)
    return False


async def test_reads_what_is_playing_from_a_live_connection(monkeypatch):
    library(monkeypatch, a=FakeJob("done", "The Smiths - Still Ill (Official Audio)", 202.6))
    frames = [
        {"type": "auth_state", "logged_in": True, "is_active": True, "device_name": "Pi"},
        {
            "type": "playback_state",
            "status": "playing",
            "item": TRACK,
            "position": {"position_ms": 45000, "timestamp_ms": 1747654321000, "speed": 1.0},
        },
    ]
    async with FakeSoloist(frames) as server:
        bridge = Bridge()
        bridge.configure(f"127.0.0.1:{server.port}")
        try:
            assert await settle(lambda: bridge.snapshot()["connected"])
            assert await settle(lambda: bridge.snapshot()["track"] is not None)
            snap = bridge.snapshot()
            assert snap["device_name"] == "Pi"
            assert snap["logged_in"] is True
            assert snap["track"]["title"] == "Still Ill"
            assert snap["track"]["status"] == "playing"
            assert snap["track"]["position_ms"] == 45000
            assert snap["match"]["job_id"] == "a"
            # It asks for the snapshot rather than waiting to be told.
            assert server.received[0] == {"type": "command", "command": "get_state"}
        finally:
            bridge.stop()


async def test_a_track_change_replaces_what_is_playing(monkeypatch):
    library(monkeypatch)
    second = {
        "uri": "spotify:track:other",
        "decorations": {
            "identity": {"name": "This Charming Man"},
            "playback": {"duration_ms": 163000},
        },
    }
    frames = [
        {"type": "playback_state", "status": "playing", "item": TRACK},
        {"type": "track_changed", "item": second},
        {"type": "playback_changed", "status": "paused"},
    ]
    async with FakeSoloist(frames) as server:
        bridge = Bridge()
        bridge.configure(f"127.0.0.1:{server.port}")
        try:
            assert await settle(
                lambda: (bridge.snapshot()["track"] or {}).get("status") == "paused"
            )
            snap = bridge.snapshot()
            assert snap["track"]["title"] == "This Charming Man"
            assert snap["track"]["duration"] == 163.0
        finally:
            bridge.stop()


async def test_a_soloist_that_is_not_running_is_not_an_error():
    bridge = Bridge()
    # Nothing listens here; the bridge must stay alive and simply not connect.
    bridge.configure("127.0.0.1:9")
    try:
        await asyncio.sleep(0.3)
        snap = bridge.snapshot()
        assert snap["enabled"] is True
        assert snap["connected"] is False
        assert snap["track"] is None
    finally:
        bridge.stop()


async def test_an_empty_address_runs_nothing():
    bridge = Bridge()
    bridge.configure("")
    snap = bridge.snapshot()
    assert (snap["enabled"], snap["connected"], snap["track"], snap["match"]) == (
        False,
        False,
        None,
        None,
    )
    bridge.stop()
