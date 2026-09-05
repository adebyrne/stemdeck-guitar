"""Resolving a Spotify link to something StemDeck can actually decode.

No network here: the metadata lookup and the search are both injected, so what
is under test is the part that decides *which* result is the same recording.
"""

from __future__ import annotations

import pytest

from app.pipeline import spotify
from app.pipeline.spotify import NoSourceFound, Track


def item(title, uploader, duration):
    return {
        "url": f"https://www.youtube.com/watch?v={abs(hash(title)) % 10**11:011d}",
        "title": title,
        "uploader": uploader,
        "duration": duration,
        "thumbnail": None,
        "too_long": False,
    }


STILL_ILL = Track(title="Still Ill - 2011 Remaster", artists=("The Smiths",), duration=203.0)


# ── the link ─────────────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "raw,expected",
    [
        (
            "https://open.spotify.com/track/6cKrw1ZfA0cLeiIXKBu7NF",
            ("track", "6cKrw1ZfA0cLeiIXKBu7NF"),
        ),
        (
            "https://open.spotify.com/intl-de/track/6cKrw1ZfA0cLeiIXKBu7NF",
            ("track", "6cKrw1ZfA0cLeiIXKBu7NF"),
        ),
        (
            "https://open.spotify.com/track/6cKrw1ZfA0cLeiIXKBu7NF?si=abc123",
            ("track", "6cKrw1ZfA0cLeiIXKBu7NF"),
        ),
        ("open.spotify.com/track/6cKrw1ZfA0cLeiIXKBu7NF", ("track", "6cKrw1ZfA0cLeiIXKBu7NF")),
        ("spotify:track:6cKrw1ZfA0cLeiIXKBu7NF", ("track", "6cKrw1ZfA0cLeiIXKBu7NF")),
        (
            "https://open.spotify.com/album/6cKrw1ZfA0cLeiIXKBu7NF",
            ("album", "6cKrw1ZfA0cLeiIXKBu7NF"),
        ),
    ],
)
def test_parses_every_shape_of_link(raw, expected):
    assert spotify.parse_link(raw) == expected


@pytest.mark.parametrize(
    "raw",
    [
        "",
        "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        "https://open.spotify.com/track/short",
        # A lookalike host must not be read as Spotify's.
        "https://open.spotify.com.evil.example/track/6cKrw1ZfA0cLeiIXKBu7NF",
        "not a url at all",
    ],
)
def test_rejects_everything_else(raw):
    assert spotify.parse_link(raw) is None
    assert not spotify.is_spotify_url(raw)


def test_album_and_playlist_links_are_refused_by_name(monkeypatch):
    monkeypatch.setattr(spotify, "get_spotify_credentials", lambda: (None, None))
    with pytest.raises(spotify.SpotifyLookupFailed, match="album"):
        spotify.resolve_track("https://open.spotify.com/album/6cKrw1ZfA0cLeiIXKBu7NF")


# ── the query ────────────────────────────────────────────────────────────────


def test_query_drops_the_remaster_suffix_and_leads_with_the_artist():
    assert STILL_ILL.query == "The Smiths Still Ill"
    assert Track(title="Bigmouth Strikes Again (2008 Remaster)", artists=("The Smiths",)).query == (
        "The Smiths Bigmouth Strikes Again"
    )


def test_query_survives_a_title_that_is_only_a_suffix():
    assert Track(title="Remastered", artists=("X",)).query == "X Remastered"


# ── the pick ─────────────────────────────────────────────────────────────────


def test_prefers_the_topic_channel_over_a_lyric_video(monkeypatch):
    monkeypatch.setattr(
        spotify,
        "search",
        lambda *a, **k: {
            "items": [
                item("Still Ill (Lyrics)", "Indie Lyrics", 203.0),
                item("Still Ill", "The Smiths - Topic", 203.0),
            ]
        },
    )
    assert spotify.find_source(STILL_ILL)["uploader"] == "The Smiths - Topic"


def test_duration_rules_out_the_live_take(monkeypatch):
    monkeypatch.setattr(
        spotify,
        "search",
        lambda *a, **k: {
            "items": [
                item("The Smiths - Still Ill (Live in London 1986)", "Smiths Live", 241.0),
                item("The Smiths - Still Ill", "Rough Trade", 202.4),
            ]
        },
    )
    assert spotify.find_source(STILL_ILL)["duration"] == 202.4


def test_a_live_link_is_allowed_to_match_a_live_upload(monkeypatch):
    live = Track(title="Still Ill - Live in London", artists=("The Smiths",), duration=241.0)
    monkeypatch.setattr(
        spotify,
        "search",
        lambda *a, **k: {
            "items": [
                item("The Smiths - Still Ill (Live in London 1986)", "Smiths Live", 241.0),
                item("The Smiths - Still Ill", "The Smiths - Topic", 203.0),
            ]
        },
    )
    assert "Live" in spotify.find_source(live)["title"]


def test_covers_and_karaoke_lose_to_the_real_thing(monkeypatch):
    monkeypatch.setattr(
        spotify,
        "search",
        lambda *a, **k: {
            "items": [
                item("Still Ill - The Smiths (Bass Cover)", "SomeBassist", 203.0),
                item("Still Ill KARAOKE The Smiths", "Karaoke Kingdom", 203.0),
                item("Still Ill", "The Smiths - Topic", 203.0),
            ]
        },
    )
    assert spotify.find_source(STILL_ILL)["uploader"] == "The Smiths - Topic"


def test_an_hour_long_upload_never_wins_on_title_alone(monkeypatch):
    monkeypatch.setattr(
        spotify,
        "search",
        lambda *a, **k: {
            "items": [
                item("Still Ill", "The Smiths - Topic", 3600.0),
                item("The Smiths - Still Ill (audio)", "someone", 204.0),
            ]
        },
    )
    assert spotify.find_source(STILL_ILL)["duration"] == 204.0


def test_nothing_relevant_is_refused_rather_than_guessed(monkeypatch):
    monkeypatch.setattr(
        spotify,
        "search",
        lambda *a, **k: {
            "items": [
                item("Ambient Rain Sounds 10 Hours", "SleepChannel", 36000.0),
                item("How To Play Bass For Beginners", "BassSchool", 900.0),
            ]
        },
    )
    with pytest.raises(NoSourceFound):
        spotify.find_source(STILL_ILL)


def test_an_empty_search_is_refused(monkeypatch):
    monkeypatch.setattr(spotify, "search", lambda *a, **k: {"items": []})
    with pytest.raises(NoSourceFound):
        spotify.find_source(STILL_ILL)


def test_results_over_the_duration_ceiling_are_dropped_before_scoring(monkeypatch):
    too_long = item("Still Ill", "The Smiths - Topic", 203.0)
    too_long["too_long"] = True
    monkeypatch.setattr(spotify, "search", lambda *a, **k: {"items": [too_long]})
    with pytest.raises(NoSourceFound):
        spotify.find_source(STILL_ILL)


def test_without_a_duration_the_bar_is_lower_but_still_real(monkeypatch):
    # The oEmbed path: a title and nothing else.
    bare = Track(title="Still Ill - 2011 Remaster", origin="oembed")
    monkeypatch.setattr(
        spotify,
        "search",
        lambda *a, **k: {
            "items": [
                item("Still Ill", "The Smiths - Topic", 203.0),
            ]
        },
    )
    assert spotify.find_source(bare)["uploader"] == "The Smiths - Topic"

    monkeypatch.setattr(
        spotify,
        "search",
        lambda *a, **k: {
            "items": [
                item("Completely Different Song", "Nobody", 200.0),
            ]
        },
    )
    with pytest.raises(NoSourceFound):
        spotify.find_source(bare)


# ── end to end, with both network calls stubbed ──────────────────────────────


def test_resolve_reports_what_it_matched(monkeypatch):
    monkeypatch.setattr(spotify, "resolve_track", lambda raw: STILL_ILL)
    monkeypatch.setattr(
        spotify,
        "search",
        lambda *a, **k: {
            "items": [
                item("Still Ill", "The Smiths - Topic", 203.0),
            ]
        },
    )
    out = spotify.resolve("https://open.spotify.com/track/6cKrw1ZfA0cLeiIXKBu7NF")
    assert out["url"].startswith("https://www.youtube.com/watch?v=")
    assert out["spotify"]["artists"] == ["The Smiths"]
    assert out["match"]["uploader"] == "The Smiths - Topic"
    assert out["match"]["url"] == out["url"]


# ── through the API ──────────────────────────────────────────────────────────


@pytest.fixture()
def client(monkeypatch, tmp_path):
    from unittest.mock import patch

    from fastapi.testclient import TestClient

    with (
        patch("app.api.jobs.JOBS_DIR", tmp_path),
        patch("app.api.jobs.jobqueue.enqueue", lambda job_id: None),
    ):
        from app.main import app

        with TestClient(app) as c:
            yield c


def test_a_spotify_link_is_resolved_and_the_match_reported(client, monkeypatch):
    import app.api.jobs as jobs_api

    monkeypatch.setattr(
        jobs_api,
        "resolve_spotify",
        lambda raw: {
            "url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            "spotify": {
                "title": "Still Ill",
                "artists": ["The Smiths"],
                "duration": 203.0,
                "origin": "api",
            },
            "match": {
                "url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
                "title": "Still Ill (2008 Remaster)",
                "uploader": "The Smiths - Topic",
                "duration": 203.0,
                "score": 125.3,
            },
        },
    )
    r = client.post(
        "/api/jobs", json={"url": "https://open.spotify.com/track/6cKrw1ZfA0cLeiIXKBu7NF"}
    )
    assert r.status_code == 200
    body = r.json()
    assert len(body["job_id"]) == 12
    # The client needs the resolved URL: the library keys tracks by source.
    assert body["match"]["url"].startswith("https://www.youtube.com/watch")
    assert body["spotify"]["artists"] == ["The Smiths"]


def test_a_spotify_link_that_cannot_be_matched_is_a_422_not_a_job(client, monkeypatch):
    import app.api.jobs as jobs_api

    def boom(raw):
        raise NoSourceFound("Found nothing that convincingly matches that")

    monkeypatch.setattr(jobs_api, "resolve_spotify", boom)
    r = client.post(
        "/api/jobs", json={"url": "https://open.spotify.com/track/6cKrw1ZfA0cLeiIXKBu7NF"}
    )
    assert r.status_code == 422
    assert "convincingly" in r.json()["detail"]


def test_an_ordinary_youtube_link_still_answers_with_only_a_job_id(client):
    r = client.post("/api/jobs", json={"url": "https://youtu.be/dQw4w9WgXcQ"})
    assert r.status_code == 200
    assert set(r.json()) == {"job_id"}
