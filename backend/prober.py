"""Asynchronous network latency prober supporting mock, live-single, live-multi, and replay modes."""

from __future__ import annotations

import asyncio
import json
import math
import random
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

import aiohttp
from aiohttp_socks import ProxyConnector

from recorder import JsonlRecorder, JsonlReplayer


EARTH_RADIUS_KM = 6371.0


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r1, r2 = math.radians(lat1), math.radians(lat2)
    dlat = math.radians(lat2 - lat1)
    dlon = math.radians(lon2 - lon1)
    a = math.sin(dlat / 2.0) ** 2 + math.cos(r1) * math.cos(r2) * math.sin(dlon / 2.0) ** 2
    return 2.0 * EARTH_RADIUS_KM * math.asin(min(1.0, math.sqrt(a)))


def utc_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


class BaseProber:
    def __init__(self, nodes: list[dict[str, Any]], mode: str) -> None:
        self.nodes = nodes
        self.mode = mode
        self.tick = 0
        self._manual_switch_requested = False

    def trigger_next_exit(self) -> bool:
        self._manual_switch_requested = True
        return True

    async def next_frame(self) -> tuple[dict[str, Any], float]:
        raise NotImplementedError

    async def close(self) -> None:
        pass


class MockProber(BaseProber):
    """Generates realistic intercontinental RTTs, low-latency pinches, high-RTT bulges, and void cycles."""

    MOCK_EXITS = [
        {"id": "LHR", "asn": "AS13335", "lat": 51.50, "lon": -0.12},
        {"id": "HKG", "asn": "AS16509", "lat": 22.31, "lon": 114.17},
        {"id": "SIN", "asn": "AS13335", "lat": 1.35, "lon": 103.82},
        {"id": "NRT", "asn": "AS15169", "lat": 35.77, "lon": 140.39},
        {"id": "FRA", "asn": "AS24940", "lat": 50.11, "lon": 8.68},
        {"id": "JFK", "asn": "AS16509", "lat": 40.64, "lon": -73.78},
        {"id": "SYD", "asn": "AS13335", "lat": -33.95, "lon": 151.18},
        {"id": "LAX", "asn": "AS16509", "lat": 33.94, "lon": -118.41},
        {"id": "ORIGIN", "asn": "AS00000", "lat": 31.23, "lon": 121.47},
    ]

    def __init__(self, nodes: list[dict[str, Any]], seed: Optional[int] = None) -> None:
        super().__init__(nodes, mode="mock")
        self.rng = random.Random(seed)
        self.exit_idx = 0
        self.ticks_in_exit = 0
        self.exit_duration = self.rng.randint(10, 14)
        self.prev_rtt: dict[str, Optional[float]] = {}
        self.low_latency_ids: set[str] = set()
        self.high_latency_ids: set[str] = set()
        self.void_schedule: dict[str, tuple[int, int]] = {}
        self._configure_exit_profile()

    def _current_exit(self) -> dict[str, Any]:
        return self.MOCK_EXITS[self.exit_idx]

    def _configure_exit_profile(self) -> None:
        """Select 2-3 ultra-low RTT pinch targets, 1-2 detoured high-RTT nodes, and 1-2 void cycles."""
        ex = self._current_exit()
        others = [n for n in self.nodes if n["id"] != ex["id"]]

        # Sort by distance to active exit
        by_dist = sorted(
            others,
            key=lambda n: haversine_km(ex["lat"], ex["lon"], n["lat"], n["lon"]),
        )

        # Pick 1 regional + 2 genuinely long-distance trans-oceanic fast links (e.g., YYZ <-> LHR)
        near_pool = by_dist[:3]
        far_pool = by_dist[5:14]
        chosen_low = []
        if near_pool:
            chosen_low.append(self.rng.choice(near_pool))
        if far_pool:
            chosen_low.extend(self.rng.sample(far_pool, k=min(2, len(far_pool))))
        self.low_latency_ids = {n["id"] for n in chosen_low}

        remaining = [n for n in others if n["id"] not in self.low_latency_ids]
        # 1-2 detoured high latency (>280ms)
        high_count = self.rng.randint(1, 2)
        chosen_high = self.rng.sample(remaining, k=min(high_count, len(remaining)))
        self.high_latency_ids = {n["id"] for n in chosen_high}

        # 1-2 nodes entering TIMEOUT / UNREACHABLE during this exit cycle
        void_pool = [n for n in remaining if n["id"] not in self.high_latency_ids]
        void_count = self.rng.randint(1, 2)
        chosen_voids = self.rng.sample(void_pool, k=min(void_count, len(void_pool)))
        self.void_schedule = {}
        for idx, node in enumerate(chosen_voids):
            start = 1 if idx == 0 else self.rng.randint(3, 6)
            end = min(self.exit_duration - 1, start + self.rng.randint(5, 8))
            self.void_schedule[node["id"]] = (start, max(start + 3, end))

    async def next_frame(self) -> tuple[dict[str, Any], float]:
        self.tick += 1
        switched = False

        if self._manual_switch_requested or self.ticks_in_exit >= self.exit_duration:
            self._manual_switch_requested = False
            self.exit_idx = (self.exit_idx + 1) % len(self.MOCK_EXITS)
            self.ticks_in_exit = 0
            self.exit_duration = self.rng.randint(10, 14)
            self._configure_exit_profile()
            switched = True

        ex = self._current_exit()
        node_results: list[dict[str, Any]] = []

        for node in self.nodes:
            nid = node["id"]
            ip_str = node.get("ip", node.get("host", "0.0.0.0"))
            dist_km = round(haversine_km(ex["lat"], ex["lon"], node["lat"], node["lon"]))

            if nid == ex["id"]:
                rtt = round(self.rng.uniform(3.2, 8.8), 1)
                prev = self.prev_rtt.get(nid)
                delta = round(abs(rtt - prev), 1) if prev is not None else round(self.rng.uniform(0.3, 1.2), 1)
                self.prev_rtt[nid] = rtt
                node_results.append({
                    "id": nid,
                    "asn": node["asn"],
                    "ip": ip_str,
                    "lat": node["lat"],
                    "lon": node["lon"],
                    "dist_km": 0,
                    "rtt_ms": rtt,
                    "delta_ms": delta,
                    "loss_pct": 0.0,
                    "status": "OK",
                })
                continue

            # Check void schedule
            if nid in self.void_schedule:
                v_start, v_end = self.void_schedule[nid]
                if v_start <= self.ticks_in_exit <= v_end:
                    status = "UNREACHABLE" if (self.ticks_in_exit - v_start) % 3 != 0 else "TIMEOUT"
                    self.prev_rtt[nid] = None
                    node_results.append({
                        "id": nid,
                        "asn": node["asn"],
                        "ip": ip_str,
                        "lat": node["lat"],
                        "lon": node["lon"],
                        "dist_km": dist_km,
                        "rtt_ms": None,
                        "delta_ms": None,
                        "loss_pct": 100.0,
                        "status": status,
                    })
                    continue

            if nid in self.low_latency_ids:
                base = self.rng.uniform(14.0, 39.0)
                jitter = self.rng.uniform(-2.0, 2.0)
            elif nid in self.high_latency_ids:
                base = self.rng.uniform(285.0, 365.0)
                jitter = self.rng.uniform(-14.0, 18.0)
            else:
                base = 48.0 + dist_km * 0.0135
                base = max(55.0, min(255.0, base))
                jitter = self.rng.uniform(-6.5, 8.5)

            rtt = round(max(6.0, base + jitter), 1)
            prev = self.prev_rtt.get(nid)
            delta = round(abs(rtt - prev), 1) if prev is not None else round(self.rng.uniform(0.8, 5.5), 1)
            self.prev_rtt[nid] = rtt

            status = "DEGRADED" if rtt > 300.0 else "OK"
            loss_pct = round(self.rng.uniform(2.0, 12.0), 1) if status == "DEGRADED" else 0.0

            node_results.append({
                "id": nid,
                "asn": node["asn"],
                "ip": ip_str,
                "lat": node["lat"],
                "lon": node["lon"],
                "dist_km": dist_km,
                "rtt_ms": rtt,
                "delta_ms": delta,
                "loss_pct": loss_pct,
                "status": status,
            })

        self.ticks_in_exit += 1
        frame = {
            "timestamp": utc_iso(),
            "mode": "mock",
            "tick": self.tick,
            "active_exit": {
                "id": ex["id"],
                "asn": ex["asn"],
                "lat": ex["lat"],
                "lon": ex["lon"],
                "switched": switched,
            },
            "nodes": node_results,
        }
        return frame, 1.0


class LiveSingleProber(BaseProber):
    """Probes all 18 targets concurrently via TCP/HTTP from the host's current network."""

    def __init__(self, nodes: list[dict[str, Any]], timeout_sec: float = 2.0) -> None:
        super().__init__(nodes, mode="live-single")
        self.timeout_sec = timeout_sec
        self.prev_rtt: dict[str, Optional[float]] = {}
        self.active_exit: dict[str, Any] = {
            "id": "ORIGIN",
            "asn": "AS00000",
            "lat": 0.0,
            "lon": 0.0,
        }
        self._last_ip: Optional[str] = None
        self._last_exit_check = 0.0
        self._session: Optional[aiohttp.ClientSession] = None

    async def _get_session(self) -> aiohttp.ClientSession:
        if self._session is None or self._session.closed:
            timeout = aiohttp.ClientTimeout(total=self.timeout_sec)
            self._session = aiohttp.ClientSession(timeout=timeout)
        return self._session

    async def _refresh_exit_info(self) -> bool:
        now = time.monotonic()
        if now - self._last_exit_check < 15.0 and self._last_exit_check > 0.0:
            return False
        self._last_exit_check = now
        try:
            session = await self._get_session()
            async with session.get("https://ipinfo.io/json") as resp:
                if resp.status != 200:
                    return False
                data = await resp.json()
                ip = str(data.get("ip", ""))
                org = str(data.get("org", ""))
                asn = org.split()[0] if org.startswith("AS") else "AS00000"
                loc = str(data.get("loc", "0,0")).split(",")
                lat = float(loc[0]) if len(loc) == 2 else 0.0
                lon = float(loc[1]) if len(loc) == 2 else 0.0

                switched = self._last_ip is not None and ip != "" and ip != self._last_ip
                if ip:
                    self._last_ip = ip
                self.active_exit = {
                    "id": "ORIGIN",
                    "asn": asn,
                    "lat": round(lat, 2),
                    "lon": round(lon, 2),
                }
                return switched
        except Exception:
            return False

    async def _probe_node(self, node: dict[str, Any]) -> dict[str, Any]:
        host = node["host"]
        port = int(node.get("port", 443))
        nid = node["id"]
        resolved_ip = node.get("ip", host)
        dist_km = round(haversine_km(self.active_exit["lat"], self.active_exit["lon"], node["lat"], node["lon"]))
        t0 = time.perf_counter()
        try:
            if node.get("probe") == "http":
                session = await self._get_session()
                scheme = "https" if port == 443 else "http"
                async with session.head(f"{scheme}://{host}:{port}/") as _:
                    pass
            else:
                reader, writer = await asyncio.wait_for(
                    asyncio.open_connection(host, port),
                    timeout=self.timeout_sec,
                )
                peer = writer.get_extra_info("peername")
                if peer and isinstance(peer, tuple) and peer[0]:
                    resolved_ip = str(peer[0])
                writer.close()
                try:
                    await writer.wait_closed()
                except Exception:
                    pass

            rtt = round((time.perf_counter() - t0) * 1000.0, 1)
            prev = self.prev_rtt.get(nid)
            delta = round(abs(rtt - prev), 1) if prev is not None else 0.0
            self.prev_rtt[nid] = rtt
            status = "DEGRADED" if rtt > 320.0 else "OK"
            return {
                "id": nid,
                "asn": node["asn"],
                "ip": resolved_ip,
                "lat": node["lat"],
                "lon": node["lon"],
                "dist_km": dist_km,
                "rtt_ms": rtt,
                "delta_ms": delta,
                "loss_pct": 0.0,
                "status": status,
            }
        except asyncio.TimeoutError:
            self.prev_rtt[nid] = None
            return {
                "id": nid,
                "asn": node["asn"],
                "ip": resolved_ip,
                "lat": node["lat"],
                "lon": node["lon"],
                "dist_km": dist_km,
                "rtt_ms": None,
                "delta_ms": None,
                "loss_pct": 100.0,
                "status": "TIMEOUT",
            }
        except Exception:
            self.prev_rtt[nid] = None
            return {
                "id": nid,
                "asn": node["asn"],
                "ip": resolved_ip,
                "lat": node["lat"],
                "lon": node["lon"],
                "dist_km": dist_km,
                "rtt_ms": None,
                "delta_ms": None,
                "loss_pct": 100.0,
                "status": "UNREACHABLE",
            }

    async def next_frame(self) -> tuple[dict[str, Any], float]:
        t_start = time.perf_counter()
        self.tick += 1
        switched_task = asyncio.create_task(self._refresh_exit_info())
        results = await asyncio.gather(*(self._probe_node(n) for n in self.nodes))
        switched = await switched_task

        frame = {
            "timestamp": utc_iso(),
            "mode": "live-single",
            "tick": self.tick,
            "active_exit": {
                **self.active_exit,
                "switched": switched,
            },
            "nodes": list(results),
        }
        elapsed = time.perf_counter() - t_start
        return frame, max(0.05, 1.0 - elapsed)

    async def close(self) -> None:
        if self._session is not None and not self._session.closed:
            await self._session.close()


class LiveMultiProber(BaseProber):
    """Rotates across multiple local SOCKS5/HTTP proxy ports defined in config/exits.json."""

    def __init__(self, nodes: list[dict[str, Any]], exits_path: Path, timeout_sec: float = 2.5) -> None:
        super().__init__(nodes, mode="live-multi")
        self.timeout_sec = timeout_sec
        with exits_path.open("r", encoding="utf-8") as fp:
            cfg = json.load(fp)
        self.rotation_interval = max(3, int(cfg.get("rotation_interval_sec", 15)))
        self.exits: list[dict[str, Any]] = cfg.get("exits", [])
        if not self.exits:
            raise ValueError(f"No exits configured in {exits_path}")
        self.exit_idx = 0
        self.last_switch_ts = time.monotonic()
        self.prev_rtt: dict[str, Optional[float]] = {}

    async def _probe_via_proxy(self, session: aiohttp.ClientSession, node: dict[str, Any]) -> dict[str, Any]:
        nid = node["id"]
        host = node["host"]
        port = int(node.get("port", 443))
        scheme = "https" if port == 443 else "http"
        url = f"{scheme}://{host}:{port}/"
        t0 = time.perf_counter()
        try:
            async with session.head(url, ssl=False) as _:
                pass
            rtt = round((time.perf_counter() - t0) * 1000.0, 1)
            prev = self.prev_rtt.get(nid)
            delta = round(abs(rtt - prev), 1) if prev is not None else 0.0
            self.prev_rtt[nid] = rtt
            return {
                "id": nid,
                "asn": node["asn"],
                "lat": node["lat"],
                "lon": node["lon"],
                "rtt_ms": rtt,
                "delta_ms": delta,
                "loss_pct": 0.0,
                "status": "DEGRADED" if rtt > 320.0 else "OK",
            }
        except asyncio.TimeoutError:
            self.prev_rtt[nid] = None
            return {
                "id": nid,
                "asn": node["asn"],
                "lat": node["lat"],
                "lon": node["lon"],
                "rtt_ms": None,
                "delta_ms": None,
                "loss_pct": 100.0,
                "status": "TIMEOUT",
            }
        except Exception:
            self.prev_rtt[nid] = None
            return {
                "id": nid,
                "asn": node["asn"],
                "lat": node["lat"],
                "lon": node["lon"],
                "rtt_ms": None,
                "delta_ms": None,
                "loss_pct": 100.0,
                "status": "UNREACHABLE",
            }

    async def next_frame(self) -> tuple[dict[str, Any], float]:
        t_start = time.perf_counter()
        self.tick += 1
        now = time.monotonic()
        switched = False
        if self._manual_switch_requested or (now - self.last_switch_ts >= self.rotation_interval):
            self._manual_switch_requested = False
            self.exit_idx = (self.exit_idx + 1) % len(self.exits)
            self.last_switch_ts = now
            switched = True

        ex = self.exits[self.exit_idx]
        proxy_url = ex["proxy"]
        connector = ProxyConnector.from_url(proxy_url)
        timeout = aiohttp.ClientTimeout(total=self.timeout_sec)

        async with aiohttp.ClientSession(connector=connector, timeout=timeout) as session:
            results = await asyncio.gather(*(self._probe_via_proxy(session, n) for n in self.nodes))

        frame = {
            "timestamp": utc_iso(),
            "mode": "live-multi",
            "tick": self.tick,
            "active_exit": {
                "id": ex["id"],
                "asn": ex["asn"],
                "lat": ex["lat"],
                "lon": ex["lon"],
                "switched": switched,
            },
            "nodes": list(results),
        }
        elapsed = time.perf_counter() - t_start
        return frame, max(0.05, 1.0 - elapsed)


class ReplayProber(BaseProber):
    """Replays recorded JSONL telemetry logs."""

    def __init__(self, nodes: list[dict[str, Any]], logs_dir: Path, replay_file: Optional[Path] = None) -> None:
        super().__init__(nodes, mode="replay")
        self.replayer = JsonlReplayer(logs_dir=logs_dir, replay_file=replay_file)
        self._iter = self.replayer.iter_frames()

    async def next_frame(self) -> tuple[dict[str, Any], float]:
        frame, delay = next(self._iter)
        self.tick += 1
        return frame, delay


def build_prober(
    mode: str,
    config_dir: Path,
    logs_dir: Path,
    replay_file: Optional[Path] = None,
) -> tuple[BaseProber, Optional[JsonlRecorder]]:
    nodes_path = config_dir / "nodes.json"
    with nodes_path.open("r", encoding="utf-8") as fp:
        nodes = json.load(fp)

    recorder: Optional[JsonlRecorder] = None
    if mode == "mock":
        prober: BaseProber = MockProber(nodes)
    elif mode == "live-single":
        prober = LiveSingleProber(nodes)
        recorder = JsonlRecorder(logs_dir, prefix="live_single")
    elif mode == "live-multi":
        exits_path = config_dir / "exits.json"
        if not exits_path.exists():
            exits_path = config_dir / "exits.example.json"
        prober = LiveMultiProber(nodes, exits_path=exits_path)
        recorder = JsonlRecorder(logs_dir, prefix="live_multi")
    elif mode == "replay":
        prober = ReplayProber(nodes, logs_dir=logs_dir, replay_file=replay_file)
    else:
        raise ValueError(f"Unsupported mode: {mode}")

    return prober, recorder
