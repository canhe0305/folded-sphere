"""JSONL telemetry recorder and offline replayer for FOLDED SPHERE."""

from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator, Optional


class JsonlRecorder:
    """Appends 1 Hz telemetry frames as newline-delimited JSON in logs/."""

    def __init__(self, logs_dir: Path, prefix: str = "probe") -> None:
        self.logs_dir = Path(logs_dir)
        self.logs_dir.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")
        self.filepath = self.logs_dir / f"{prefix}_{stamp}.jsonl"
        self._fp = self.filepath.open("a", encoding="utf-8")

    def write(self, payload: dict[str, Any]) -> None:
        line = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
        self._fp.write(line + "\n")
        self._fp.flush()

    def close(self) -> None:
        if not self._fp.closed:
            self._fp.close()


class JsonlReplayer:
    """Replays recorded JSONL telemetry frames preserving original intervals."""

    def __init__(self, logs_dir: Path, replay_file: Optional[Path] = None) -> None:
        self.logs_dir = Path(logs_dir)
        if replay_file is not None:
            self.filepath = Path(replay_file)
        else:
            candidates = sorted(self.logs_dir.glob("*.jsonl"), key=lambda p: p.stat().st_mtime, reverse=True)
            if not candidates:
                raise FileNotFoundError(f"No .jsonl recording files found in {self.logs_dir}")
            self.filepath = candidates[0]

        self.frames: list[dict[str, Any]] = []
        with self.filepath.open("r", encoding="utf-8") as fp:
            for raw in fp:
                raw = raw.strip()
                if not raw:
                    continue
                self.frames.append(json.loads(raw))

        if not self.frames:
            raise ValueError(f"Recording file is empty: {self.filepath}")

    @staticmethod
    def _parse_ts(ts: str) -> Optional[float]:
        try:
            return datetime.fromisoformat(ts.replace("Z", "+00:00")).timestamp()
        except Exception:
            return None

    def iter_frames(self) -> Iterator[tuple[dict[str, Any], float]]:
        """Yields (frame, sleep_seconds_before_next) in an endless loop."""
        idx = 0
        n = len(self.frames)
        while True:
            current = dict(self.frames[idx])
            nxt = self.frames[(idx + 1) % n]
            delay = 1.0
            if idx + 1 < n:
                t0 = self._parse_ts(str(current.get("timestamp", "")))
                t1 = self._parse_ts(str(nxt.get("timestamp", "")))
                if t0 is not None and t1 is not None:
                    delay = max(0.15, min(5.0, t1 - t0))
            current["mode"] = "replay"
            yield current, delay
            idx = (idx + 1) % n
