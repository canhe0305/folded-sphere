"""Entry point for FOLDED SPHERE: HTTP static server (8080) + WebSocket telemetry push (8765)."""

from __future__ import annotations

import argparse
import asyncio
import json
import signal
import sys
from pathlib import Path
from typing import Any, Optional

from aiohttp import web
import websockets
from websockets.server import WebSocketServerProtocol

# Ensure backend modules resolve regardless of working directory
BACKEND_DIR = Path(__file__).resolve().parent
PROJECT_ROOT = BACKEND_DIR.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from prober import BaseProber, build_prober  # noqa: E402
from recorder import JsonlRecorder  # noqa: E402


class TelemetryHub:
    def __init__(self, prober: BaseProber, recorder: Optional[JsonlRecorder]) -> None:
        self.prober = prober
        self.recorder = recorder
        self.clients: set[Any] = set()
        self.latest_frame: Optional[dict[str, Any]] = None
        self._wake_event = asyncio.Event()

    async def _send_text(self, client: Any, text: str) -> None:
        if isinstance(client, web.WebSocketResponse):
            await client.send_str(text)
        else:
            await client.send(text)

    def _handle_command(self, raw_msg: str) -> None:
        try:
            msg = json.loads(raw_msg)
        except Exception:
            return
        if msg.get("cmd") == "next_exit":
            if self.prober.trigger_next_exit():
                self._wake_event.set()

    async def handle_ws(self, ws: WebSocketServerProtocol) -> None:
        self.clients.add(ws)
        try:
            if self.latest_frame is not None:
                await ws.send(json.dumps(self.latest_frame, separators=(",", ":")))
            async for raw_msg in ws:
                if isinstance(raw_msg, str):
                    self._handle_command(raw_msg)
        except websockets.ConnectionClosed:
            pass
        finally:
            self.clients.discard(ws)

    async def handle_aiohttp_ws(self, request: web.Request) -> web.WebSocketResponse:
        ws = web.WebSocketResponse()
        await ws.prepare(request)
        self.clients.add(ws)
        try:
            if self.latest_frame is not None:
                await ws.send_str(json.dumps(self.latest_frame, separators=(",", ":")))
            async for msg in ws:
                if msg.type == web.WSMsgType.TEXT:
                    self._handle_command(msg.data)
        finally:
            self.clients.discard(ws)
        return ws

    async def broadcast_loop(self, stop_event: asyncio.Event) -> None:
        while not stop_event.is_set():
            frame, sleep_sec = await self.prober.next_frame()
            self.latest_frame = frame

            if self.recorder is not None:
                self.recorder.write(frame)

            if self.clients:
                payload = json.dumps(frame, separators=(",", ":"))
                dead: list[Any] = []
                for ws in list(self.clients):
                    try:
                        await self._send_text(ws, payload)
                    except Exception:
                        dead.append(ws)
                for ws in dead:
                    self.clients.discard(ws)

            self._wake_event.clear()
            try:
                await asyncio.wait_for(self._wake_event.wait(), timeout=sleep_sec)
            except asyncio.TimeoutError:
                pass


def create_http_app(frontend_dir: Path, hub: TelemetryHub) -> web.Application:
    app = web.Application()

    async def index_handler(_request: web.Request) -> web.FileResponse:
        return web.FileResponse(frontend_dir / "index.html")

    app.router.add_get("/", index_handler)
    app.router.add_get("/ws", hub.handle_aiohttp_ws)
    app.router.add_static("/", frontend_dir, show_index=False)
    return app


async def run_server(args: argparse.Namespace) -> None:
    config_dir = PROJECT_ROOT / "config"
    logs_dir = PROJECT_ROOT / "logs"
    frontend_dir = PROJECT_ROOT / "frontend"

    replay_file = Path(args.replay_file) if args.replay_file else None
    prober, recorder = build_prober(
        mode=args.mode,
        config_dir=config_dir,
        logs_dir=logs_dir,
        replay_file=replay_file,
    )
    if args.record and recorder is None:
        recorder = JsonlRecorder(logs_dir, prefix=args.mode)

    hub = TelemetryHub(prober=prober, recorder=recorder)
    stop_event = asyncio.Event()

    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, stop_event.set)
        except NotImplementedError:
            pass

    # Start HTTP static server (+ same-origin /ws endpoint)
    http_app = create_http_app(frontend_dir, hub)
    runner = web.AppRunner(http_app)
    await runner.setup()
    site = web.TCPSite(runner, args.host, args.http_port)
    await site.start()

    # Start WebSocket telemetry server
    ws_server = await websockets.serve(hub.handle_ws, args.host, args.ws_port)

    print(f"[FOLDED SPHERE] mode={args.mode}")
    print(f"[FOLDED SPHERE] HTTP  -> http://localhost:{args.http_port}")
    print(f"[FOLDED SPHERE] WS    -> ws://localhost:{args.ws_port}")
    if recorder is not None:
        print(f"[FOLDED SPHERE] LOG   -> {recorder.filepath}")

    loop_task = asyncio.create_task(hub.broadcast_loop(stop_event))
    try:
        await stop_event.wait()
    finally:
        loop_task.cancel()
        try:
            await loop_task
        except asyncio.CancelledError:
            pass
        ws_server.close()
        await ws_server.wait_closed()
        await runner.cleanup()
        await prober.close()
        if recorder is not None:
            recorder.close()


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="FOLDED SPHERE v2.0 backend server")
    parser.add_argument(
        "--mode",
        choices=["mock", "live-single", "live-multi", "replay"],
        default="mock",
        help="Telemetry source mode (default: mock)",
    )
    parser.add_argument("--host", default="0.0.0.0", help="Bind host (default: 0.0.0.0)")
    parser.add_argument("--http-port", type=int, default=8080, help="HTTP static port (default: 8080)")
    parser.add_argument("--ws-port", type=int, default=8765, help="WebSocket telemetry port (default: 8765)")
    parser.add_argument("--replay-file", default=None, help="Path to a specific .jsonl log file for replay mode")
    parser.add_argument("--record", action="store_true", help="Force JSONL recording in mock mode")
    return parser.parse_args()


if __name__ == "__main__":
    asyncio.run(run_server(parse_args()))
