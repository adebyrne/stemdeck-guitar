"""Renaming a track, and encoding a mix the browser rendered.

Both exist because of the same gap: the server is not the only place that knows
something. A name lives in the registry *and* in metadata.json, and a mix with
effects on it exists only in the browser until something encodes it.
"""

from __future__ import annotations

import json
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from app.core.models import Job
from app.core.registry import register as registry_register
from app.core.registry import reset_all


@pytest.fixture()
def client(tmp_path):
    with (
        patch("app.api.jobs.JOBS_DIR", tmp_path),
        patch("app.api.jobs.jobqueue.enqueue", lambda job_id: None),
        patch("app.api.jobs.registry_persist", lambda _dir: None),
    ):
        from app.main import app

        reset_all(tmp_path)
        with TestClient(app) as c:
            yield c
        reset_all(tmp_path)


@pytest.fixture()
def job(tmp_path):
    j = Job(id="a1b2c3d4e5f6", status="done", title="Recovered track a1b2c3")
    registry_register(j)
    (tmp_path / j.id).mkdir(parents=True, exist_ok=True)
    return j


def meta_of(tmp_path, job):
    path = tmp_path / job.id / "metadata.json"
    return json.loads(path.read_text(encoding="utf-8")) if path.is_file() else None


# ── renaming ─────────────────────────────────────────────────────────────────


def test_renaming_updates_both_the_registry_and_the_file(client, job, tmp_path):
    r = client.patch(f"/api/jobs/{job.id}", json={"title": "Cemetry Gates"})
    assert r.status_code == 200
    assert r.json()["title"] == "Cemetry Gates"
    # The registry is what every response reads...
    assert client.get(f"/api/jobs/{job.id}").json()["title"] == "Cemetry Gates"
    # ...and metadata.json is what a restart rebuilds from. Both, or the name
    # reverts the next time StemDeck starts.
    assert meta_of(tmp_path, job)["title"] == "Cemetry Gates"


def test_renaming_keeps_the_rest_of_the_metadata(client, job, tmp_path):
    path = tmp_path / job.id / "metadata.json"
    path.write_text(json.dumps({"title": "old", "bpm": 128, "key": "A min"}), encoding="utf-8")
    client.patch(f"/api/jobs/{job.id}", json={"title": "new"})
    meta = meta_of(tmp_path, job)
    assert meta == {"title": "new", "bpm": 128, "key": "A min"}


def test_whitespace_is_tidied_rather_than_stored(client, job):
    r = client.patch(f"/api/jobs/{job.id}", json={"title": "  Still   Ill  "})
    assert r.json()["title"] == "Still Ill"


@pytest.mark.parametrize("title", ["", "   ", "\t\n"])
def test_a_blank_name_is_refused(client, job, title):
    assert client.patch(f"/api/jobs/{job.id}", json={"title": title}).status_code == 422


def test_an_absurdly_long_name_is_refused(client, job):
    assert client.patch(f"/api/jobs/{job.id}", json={"title": "x" * 201}).status_code == 422


def test_renaming_an_unknown_job_is_a_404(client):
    assert client.patch("/api/jobs/000000000000", json={"title": "x"}).status_code == 404


@pytest.mark.parametrize("bad", ["not-a-job-id", "../../etc/passwd", "a" * 64, "job id"])
def test_an_id_that_is_not_a_job_id_never_reaches_the_filesystem(client, bad):
    # Anything that routes but does not match JOB_ID_RE is a 404; anything that
    # does not even route is a 404/405 from the router. Either way, no write.
    assert client.patch(f"/api/jobs/{bad}", json={"title": "x"}).status_code in (404, 405)


# ── encoding a browser render ────────────────────────────────────────────────


def test_an_unsupported_format_is_refused(client, job):
    r = client.post(f"/api/jobs/{job.id}/encode.exe", content=b"RIFFxxxx")
    assert r.status_code == 422


def test_an_empty_upload_is_refused(client, job):
    assert client.post(f"/api/jobs/{job.id}/encode.flac", content=b"").status_code == 422


def test_encoding_for_an_unknown_job_is_a_404(client):
    r = client.post("/api/jobs/000000000000/encode.flac", content=b"RIFFxxxx")
    assert r.status_code == 404


def test_an_oversized_upload_is_refused_by_size_not_by_decoding_it(client, job, monkeypatch):
    import app.api.stems as stems_api

    monkeypatch.setattr(stems_api, "MAX_ENCODE_UPLOAD_BYTES", 16)
    r = client.post(f"/api/jobs/{job.id}/encode.wav", content=b"x" * 64)
    assert r.status_code == 413
    assert "larger than" in r.json()["detail"]
