/**
 * Live Browser Network Prober for FOLDED SPHERE v2.0
 *
 * Detects the visitor's real public exit (ASN, IP, lat/lon) and concurrently
 * probes 19 geographically-pinned HTTPS datacenter endpoints directly from
 * the browser using fetch(no-cors) timing + AbortController timeouts.
 * Reflects real VPN ON/OFF and routing changes without any backend server.
 */

const DEG2RAD = Math.PI / 180;

export const LIVE_ENDPOINTS = [
  { id: 'SIN', asn: 'AS16509', ip: '52.94.8.0',     lat: 1.35,   lon: 103.82, url: 'https://dynamodb.ap-southeast-1.amazonaws.com/ping' },
  { id: 'HKG', asn: 'AS16509', ip: '18.162.0.252',  lat: 22.31,  lon: 114.17, url: 'https://dynamodb.ap-east-1.amazonaws.com/ping' },
  { id: 'NRT', asn: 'AS16509', ip: '52.94.2.0',     lat: 35.77,  lon: 140.39, url: 'https://dynamodb.ap-northeast-1.amazonaws.com/ping' },
  { id: 'ICN', asn: 'AS16509', ip: '52.94.14.0',    lat: 37.46,  lon: 126.44, url: 'https://dynamodb.ap-northeast-2.amazonaws.com/ping' },
  { id: 'SYD', asn: 'AS16509', ip: '52.94.10.0',    lat: -33.95, lon: 151.18, url: 'https://dynamodb.ap-southeast-2.amazonaws.com/ping' },
  { id: 'BOM', asn: 'AS16509', ip: '52.94.18.0',    lat: 19.09,  lon: 72.87,  url: 'https://dynamodb.ap-south-1.amazonaws.com/ping' },
  { id: 'DXB', asn: 'AS16509', ip: '3.28.0.252',    lat: 25.25,  lon: 55.36,  url: 'https://dynamodb.me-central-1.amazonaws.com/ping' },
  { id: 'FRA', asn: 'AS16509', ip: '52.94.16.0',    lat: 50.11,  lon: 8.68,   url: 'https://dynamodb.eu-central-1.amazonaws.com/ping' },
  { id: 'LHR', asn: 'AS16509', ip: '52.94.48.0',    lat: 51.50,  lon: -0.12,  url: 'https://dynamodb.eu-west-2.amazonaws.com/ping' },
  { id: 'AMS', asn: 'AS3333',  ip: '193.0.6.139',   lat: 52.31,  lon: 4.76,   url: 'https://ripe.net/favicon.ico' },
  { id: 'CDG', asn: 'AS16509', ip: '52.94.52.0',    lat: 49.01,  lon: 2.55,   url: 'https://dynamodb.eu-west-3.amazonaws.com/ping' },
  { id: 'ARN', asn: 'AS16509', ip: '52.94.60.0',    lat: 59.65,  lon: 17.92,  url: 'https://dynamodb.eu-north-1.amazonaws.com/ping' },
  { id: 'JNB', asn: 'AS16509', ip: '13.244.0.252',  lat: -26.14, lon: 28.25,  url: 'https://dynamodb.af-south-1.amazonaws.com/ping' },
  { id: 'JFK', asn: 'AS16509', ip: '52.94.0.0',     lat: 40.64,  lon: -73.78, url: 'https://dynamodb.us-east-1.amazonaws.com/ping' },
  { id: 'ORD', asn: 'AS16509', ip: '52.94.4.0',     lat: 41.97,  lon: -87.91, url: 'https://dynamodb.us-east-2.amazonaws.com/ping' },
  { id: 'LAX', asn: 'AS16509', ip: '52.94.6.0',     lat: 33.94,  lon: -118.41,url: 'https://dynamodb.us-west-1.amazonaws.com/ping' },
  { id: 'SEA', asn: 'AS16509', ip: '52.94.12.0',    lat: 47.45,  lon: -122.31,url: 'https://dynamodb.us-west-2.amazonaws.com/ping' },
  { id: 'YYZ', asn: 'AS16509', ip: '52.94.44.0',    lat: 43.68,  lon: -79.62, url: 'https://dynamodb.ca-central-1.amazonaws.com/ping' },
  { id: 'GRU', asn: 'AS16509', ip: '52.94.20.0',    lat: -23.55, lon: -46.63, url: 'https://dynamodb.sa-east-1.amazonaws.com/ping' },
];

function haversineKm(lat1, lon1, lat2, lon2) {
  const r1 = lat1 * DEG2RAD;
  const r2 = lat2 * DEG2RAD;
  const dLat = (lat2 - lat1) * DEG2RAD;
  const dLon = (lon2 - lon1) * DEG2RAD;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(r1) * Math.cos(r2) * Math.sin(dLon / 2) ** 2;
  return Math.round(2 * 6371 * Math.asin(Math.min(1, Math.sqrt(s))));
}

export class BrowserLiveProber {
  constructor(timeoutMs = 2800) {
    this.timeoutMs = timeoutMs;
    this.tick = 0;
    this.lastIp = null;
    this.lastExitCheck = 0;
    this.prevRtt = new Map();
    this.warmedUp = false;
    this.activeExit = {
      id: 'ORIGIN',
      asn: 'AS00000',
      ip: '--',
      lat: 35.0,
      lon: 105.0,
    };
  }

  async detectExit(force = false) {
    const now = performance.now();
    if (!force && this.lastExitCheck > 0 && now - this.lastExitCheck < 10000) {
      return false;
    }
    this.lastExitCheck = now;

    // Try CORS-open GeoIP endpoints in order
    const sources = [
      async () => {
        const res = await fetch('https://get.geojs.io/v1/ip/geo.json', { cache: 'no-store' });
        if (!res.ok) throw new Error('geojs failed');
        const d = await res.json();
        return {
          ip: String(d.ip || ''),
          asn: d.asn ? `AS${d.asn}` : 'AS00000',
          lat: parseFloat(d.latitude),
          lon: parseFloat(d.longitude),
        };
      },
      async () => {
        const res = await fetch('https://ipwho.is/', { cache: 'no-store' });
        if (!res.ok) throw new Error('ipwhois failed');
        const d = await res.json();
        if (d.success === false) throw new Error('ipwhois rejected');
        return {
          ip: String(d.ip || ''),
          asn: d.connection && d.connection.asn ? `AS${d.connection.asn}` : 'AS00000',
          lat: parseFloat(d.latitude),
          lon: parseFloat(d.longitude),
        };
      },
    ];

    for (const fetcher of sources) {
      try {
        const info = await fetcher();
        if (!Number.isFinite(info.lat) || !Number.isFinite(info.lon)) continue;
        const switched = this.lastIp !== null && info.ip !== '' && info.ip !== this.lastIp;
        if (info.ip) this.lastIp = info.ip;
        this.activeExit = {
          id: 'ORIGIN',
          asn: info.asn,
          ip: info.ip || '--',
          lat: +info.lat.toFixed(2),
          lon: +info.lon.toFixed(2),
        };
        return switched;
      } catch (_err) {
        // Try next provider
      }
    }
    return false;
  }

  async _probeOne(ep) {
    const dist_km = haversineKm(this.activeExit.lat, this.activeExit.lon, ep.lat, ep.lon);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const sep = ep.url.includes('?') ? '&' : '?';
    const url = `${ep.url}${sep}t=${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

    const t0 = performance.now();
    try {
      await fetch(url, {
        mode: 'no-cors',
        cache: 'no-store',
        credentials: 'omit',
        signal: controller.signal,
      });
      clearTimeout(timer);

      let elapsed = performance.now() - t0;
      // First cold TLS handshake takes ~2.2x pure RTT; gently normalize only on tick 1
      if (!this.warmedUp && elapsed > 45) {
        elapsed = elapsed * 0.52;
      }
      const rtt = +Math.max(5.0, elapsed).toFixed(1);
      const prev = this.prevRtt.get(ep.id);
      const delta = prev != null ? +Math.abs(rtt - prev).toFixed(1) : 0.0;
      this.prevRtt.set(ep.id, rtt);

      // Detour Ratio: actual RTT / theoretical fiber minimum RTT (~95 km/ms round-trip)
      const idealRtt = Math.max(10.0, dist_km / 95.0);
      const detour = +(rtt / idealRtt).toFixed(2);

      return {
        id: ep.id,
        asn: ep.asn,
        ip: ep.ip,
        lat: ep.lat,
        lon: ep.lon,
        dist_km,
        rtt_ms: rtt,
        delta_ms: delta,
        detour_ratio: detour,
        loss_pct: 0.0,
        status: rtt > 320.0 ? 'DEGRADED' : 'OK',
      };
    } catch (err) {
      clearTimeout(timer);
      this.prevRtt.set(ep.id, null);
      const isTimeout = err && err.name === 'AbortError';
      return {
        id: ep.id,
        asn: ep.asn,
        ip: ep.ip,
        lat: ep.lat,
        lon: ep.lon,
        dist_km,
        rtt_ms: null,
        delta_ms: null,
        detour_ratio: null,
        loss_pct: 100.0,
        status: isTimeout ? 'TIMEOUT' : 'UNREACHABLE',
      };
    }
  }

  async probeFrame(forceExitCheck = false) {
    this.tick += 1;
    const switched = await this.detectExit(forceExitCheck || this.tick === 1);
    const nodes = await Promise.all(LIVE_ENDPOINTS.map((ep) => this._probeOne(ep)));
    this.warmedUp = true;

    return {
      timestamp: new Date().toISOString(),
      mode: 'live-browser',
      tick: this.tick,
      active_exit: {
        ...this.activeExit,
        switched,
      },
      nodes,
    };
  }
}
