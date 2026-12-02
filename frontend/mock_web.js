/**
 * Standalone in-browser mock telemetry engine for static deployments (e.g. Vercel / GitHub Pages)
 * when no Python WebSocket backend is running.
 */

const DEG2RAD = Math.PI / 180;

const NODES = [
  { id: 'SIN', asn: 'AS13335', ip: '1.1.1.1',        lat: 1.35,   lon: 103.82 },
  { id: 'HKG', asn: 'AS16509', ip: '18.162.0.252',   lat: 22.31,  lon: 114.17 },
  { id: 'NRT', asn: 'AS15169', ip: '8.8.8.8',        lat: 35.77,  lon: 140.39 },
  { id: 'ICN', asn: 'AS4766',  ip: '168.126.63.1',   lat: 37.46,  lon: 126.44 },
  { id: 'SYD', asn: 'AS13335', ip: '1.0.0.1',        lat: -33.95, lon: 151.18 },
  { id: 'BOM', asn: 'AS16509', ip: '13.126.0.252',   lat: 19.09,  lon: 72.87 },
  { id: 'DXB', asn: 'AS16509', ip: '3.28.0.252',     lat: 25.25,  lon: 55.36 },
  { id: 'FRA', asn: 'AS24940', ip: '35.158.136.120', lat: 50.11,  lon: 8.68 },
  { id: 'LHR', asn: 'AS13335', ip: '35.176.0.252',   lat: 51.50,  lon: -0.12 },
  { id: 'AMS', asn: 'AS3333',  ip: '193.0.6.139',    lat: 52.31,  lon: 4.76 },
  { id: 'CDG', asn: 'AS16276', ip: '35.180.0.252',   lat: 49.01,  lon: 2.55 },
  { id: 'ARN', asn: 'AS16509', ip: '13.48.0.252',    lat: 59.65,  lon: 17.92 },
  { id: 'JNB', asn: 'AS16509', ip: '13.244.0.252',   lat: -26.14, lon: 28.25 },
  { id: 'JFK', asn: 'AS16509', ip: '54.239.28.85',   lat: 40.64,  lon: -73.78 },
  { id: 'ORD', asn: 'AS16509', ip: '52.14.0.252',    lat: 41.97,  lon: -87.91 },
  { id: 'LAX', asn: 'AS16509', ip: '54.176.0.252',   lat: 33.94,  lon: -118.41 },
  { id: 'SEA', asn: 'AS16509', ip: '54.240.253.128', lat: 47.45,  lon: -122.31 },
  { id: 'YYZ', asn: 'AS16509', ip: '35.182.0.252',   lat: 43.68,  lon: -79.62 },
  { id: 'GRU', asn: 'AS28573', ip: '54.233.0.252',   lat: -23.55, lon: -46.63 },
];

const EXITS = [
  { id: 'LHR', asn: 'AS13335', lat: 51.50,  lon: -0.12 },
  { id: 'HKG', asn: 'AS16509', lat: 22.31,  lon: 114.17 },
  { id: 'SIN', asn: 'AS13335', lat: 1.35,   lon: 103.82 },
  { id: 'NRT', asn: 'AS15169', lat: 35.77,  lon: 140.39 },
  { id: 'JFK', asn: 'AS16509', lat: 40.64,  lon: -73.78 },
  { id: 'FRA', asn: 'AS24940', lat: 50.11,  lon: 8.68 },
  { id: 'SYD', asn: 'AS13335', lat: -33.95, lon: 151.18 },
  { id: 'LAX', asn: 'AS16509', lat: 33.94,  lon: -118.41 },
  { id: 'ORIGIN', asn: 'AS00000', lat: 31.23, lon: 121.47 },
];

function haversineKm(a, b) {
  const r1 = a.lat * DEG2RAD;
  const r2 = b.lat * DEG2RAD;
  const dLat = (b.lat - a.lat) * DEG2RAD;
  const dLon = (b.lon - a.lon) * DEG2RAD;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(r1) * Math.cos(r2) * Math.sin(dLon / 2) ** 2;
  return Math.round(2 * 6371 * Math.asin(Math.min(1, Math.sqrt(s))));
}

export class WebMockProber {
  constructor() {
    this.tick = 0;
    this.exitIdx = 0;
    this.ticksInExit = 0;
    this.exitDur = 12;
    this.prevRtt = new Map();
    this._setupProfile();
  }

  _setupProfile() {
    const ex = EXITS[this.exitIdx];
    const others = NODES
      .filter((n) => n.id !== ex.id)
      .sort((a, b) => haversineKm(ex, a) - haversineKm(ex, b));

    let low;
    if (ex.id === 'LHR') {
      low = [
        NODES.find((n) => n.id === 'YYZ'),
        NODES.find((n) => n.id === 'JFK'),
        NODES.find((n) => n.id === 'DXB'),
      ];
    } else {
      const farPool = others.slice(5, 14);
      const f1 = farPool[Math.floor(Math.random() * farPool.length)];
      const f2Pool = farPool.filter((n) => n.id !== f1.id);
      const f2 = f2Pool[Math.floor(Math.random() * f2Pool.length)];
      low = [others[0], f1, f2];
    }
    this.lowIds = new Set(low.map((n) => n.id));
    const rem = others.filter((n) => !this.lowIds.has(n.id));
    this.highIds = new Set([rem[Math.floor(Math.random() * rem.length)].id]);
    const vPool = rem.filter((n) => !this.highIds.has(n.id));
    this.voidMap = new Map([[vPool[Math.floor(Math.random() * vPool.length)].id, [1, 8]]]);
  }

  nextFrame(forceSwitch = false) {
    this.tick += 1;
    let switched = false;
    if (forceSwitch || this.ticksInExit >= this.exitDur) {
      this.exitIdx = (this.exitIdx + 1) % EXITS.length;
      this.ticksInExit = 0;
      this.exitDur = 11 + Math.floor(Math.random() * 4);
      this._setupProfile();
      switched = true;
    }

    const ex = EXITS[this.exitIdx];
    const nodes = NODES.map((n) => {
      const dist_km = n.id === ex.id ? 0 : haversineKm(ex, n);
      if (n.id === ex.id) {
        return { ...n, dist_km, rtt_ms: +(4 + Math.random() * 4).toFixed(1), delta_ms: 0.7, loss_pct: 0, status: 'OK' };
      }
      if (this.voidMap.has(n.id)) {
        const [s, e] = this.voidMap.get(n.id);
        if (this.ticksInExit >= s && this.ticksInExit <= e) {
          this.prevRtt.set(n.id, null);
          return {
            ...n, dist_km, rtt_ms: null, delta_ms: null, loss_pct: 100,
            status: this.ticksInExit % 3 === 0 ? 'TIMEOUT' : 'UNREACHABLE',
          };
        }
      }
      let base;
      if (this.lowIds.has(n.id)) base = 15 + Math.random() * 22;
      else if (this.highIds.has(n.id)) base = 285 + Math.random() * 75;
      else base = Math.min(250, Math.max(60, 48 + dist_km * 0.0135)) + (Math.random() - 0.5) * 12;

      const rtt = +Math.max(6, base).toFixed(1);
      const prev = this.prevRtt.get(n.id);
      const delta = prev != null ? +Math.abs(rtt - prev).toFixed(1) : +(1 + Math.random() * 4).toFixed(1);
      this.prevRtt.set(n.id, rtt);
      return {
        ...n, dist_km, rtt_ms: rtt, delta_ms: delta,
        loss_pct: rtt > 300 ? 5 : 0,
        status: rtt > 300 ? 'DEGRADED' : 'OK',
      };
    });

    this.ticksInExit += 1;
    return {
      timestamp: new Date().toISOString(),
      mode: 'mock-web',
      tick: this.tick,
      active_exit: { ...ex, switched },
      nodes,
    };
  }
}
