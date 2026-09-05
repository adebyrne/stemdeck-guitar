"""What Spotify is playing, and whether this library already has it.

Read-only and metadata-only. The client polls this a few times a minute while
the chip is showing; the playhead is interpolated on the client from the anchor
Soloist gives (position, the wall clock it was true at, and the rate), which is
what Soloist's own docs recommend and what keeps this from being a firehose.
"""

from __future__ import annotations

from fastapi import APIRouter

from app.pipeline.soloist import bridge

router = APIRouter(prefix="/soloist", tags=["soloist"])


@router.get("")
def now_playing() -> dict:
    return bridge.snapshot()
