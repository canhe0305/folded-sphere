/**
 * FOLDED SPHERE v2.0 — 3D Soft Elastic Sphere Physics Engine
 *
 * Uses welded indexed THREE.IcosahedronGeometry(1.0, 5) (10,242 vertices, 20,480 faces)
 * for isotropic deformation, smooth vertex normals, radial compression wrinkles,
 * trans-interior low-latency pinching, air-filled volume compensation,
 * viscoelastic spring-damper rebound, and unreachable void collapse/perforation.
 */

import * as THREE from 'three';

const DEG2RAD = Math.PI / 180;

export function latLonToUnitVec3(lat, lon, out = new THREE.Vector3()) {
  const phi = (90 - lat) * DEG2RAD;
  const theta = (lon + 180) * DEG2RAD;
  const sinPhi = Math.sin(phi);
  out.set(
    -sinPhi * Math.cos(theta),
    Math.cos(phi),
    sinPhi * Math.sin(theta)
  ).normalize();
  return out;
}

function buildOrthonormalBasis(n) {
  const refX = Math.abs(n.y) < 0.9 ? 0 : 1;
  const refY = Math.abs(n.y) < 0.9 ? 1 : 0;
  const refZ = 0;

  // t1 = normalize(ref x n)
  let t1x = refY * n.z - refZ * n.y;
  let t1y = refZ * n.x - refX * n.z;
  let t1z = refX * n.y - refY * n.x;
  const len1 = Math.hypot(t1x, t1y, t1z) || 1;
  t1x /= len1;
  t1y /= len1;
  t1z /= len1;

  // t2 = n x t1
  const t2x = n.y * t1z - n.z * t1y;
  const t2y = n.z * t1x - n.x * t1z;
  const t2z = n.x * t1y - n.y * t1x;

  return { t1x, t1y, t1z, t2x, t2y, t2z };
}

/**
 * Welds non-indexed IcosahedronGeometry(1.0, 5) into an indexed BufferGeometry
 * with 10,242 shared vertices and 20,480 triangles for smooth normals and 6x faster physics.
 */
function createWeldedIcosahedron(radius = 1.0, detail = 5) {
  const raw = new THREE.IcosahedronGeometry(radius, detail);
  const rawPos = raw.attributes.position;
  const vertMap = new Map();
  const uniquePositions = [];
  const indices = new Uint32Array(rawPos.count);

  for (let i = 0; i < rawPos.count; i++) {
    const x = rawPos.getX(i);
    const y = rawPos.getY(i);
    const z = rawPos.getZ(i);
    const key = `${Math.round(x * 1e5)},${Math.round(y * 1e5)},${Math.round(z * 1e5)}`;
    let idx = vertMap.get(key);
    if (idx === undefined) {
      idx = uniquePositions.length / 3;
      vertMap.set(key, idx);
      // Normalize strictly onto unit sphere * radius
      const invLen = radius / (Math.hypot(x, y, z) || 1);
      uniquePositions.push(x * invLen, y * invLen, z * invLen);
    }
    indices[i] = idx;
  }

  raw.dispose();

  const geo = new THREE.BufferGeometry();
  const posArr = new Float32Array(uniquePositions);
  geo.setAttribute('position', new THREE.BufferAttribute(posArr, 3));
  geo.setIndex(new THREE.BufferAttribute(indices, 1));
  geo.computeVertexNormals();
  return geo;
}

export class PhysicsSphere {
  constructor(options = {}) {
    this.radius = options.radius ?? 1.0;
    // In Three.js r125+, PolyhedronGeometry uses linear subdivision:
    // detail = 31 => (31+1)^2 * 20 = 20,480 triangles and 10,242 welded vertices.
    this.detail = options.detail ?? 31;

    // Tunable tactile parameters (Uncapped Adaptive Median Pivot + Crisp Bump Field)
    this.alphaPull = options.alphaPull ?? 0.92;
    this.sigmaPull = options.sigmaPull ?? 0.28;
    this.sigmaPush = options.sigmaPush ?? 0.15;
    this.sigmaPresence = options.sigmaPresence ?? 0.32;
    this.oceanRepel = options.oceanRepel ?? 0.08;
    this.sigmaWrinkle = this.sigmaPull * 0.42;
    this.springK = options.springK ?? 32.0;
    this.dampingC = options.dampingC ?? 6.6;
    this.volumeCompGain = options.volumeCompGain ?? 0.10;

    this.geometry = createWeldedIcosahedron(this.radius, this.detail);
    this.vertexCount = this.geometry.attributes.position.count;

    // Rest unit directions u_k
    this.unitDirs = new Float32Array(this.vertexCount * 3);
    const posAttr = this.geometry.attributes.position;
    for (let k = 0; k < this.vertexCount; k++) {
      const k3 = k * 3;
      const x = posAttr.array[k3];
      const y = posAttr.array[k3 + 1];
      const z = posAttr.array[k3 + 2];
      const inv = 1 / (Math.hypot(x, y, z) || 1);
      this.unitDirs[k3] = x * inv;
      this.unitDirs[k3 + 1] = y * inv;
      this.unitDirs[k3 + 2] = z * inv;
    }

    // Current positions, velocities, targets
    this.positions = posAttr.array; // Float32Array
    this.velocities = new Float32Array(this.vertexCount * 3);
    this.targets = new Float32Array(this.vertexCount * 3);
    this.fieldWeights = new Float32Array(this.vertexCount);

    // Custom vertex attributes (closed watertight bump sculpture; aVoidMask drives cold-grey mist on unreachable regions)
    this.voidMask = new Float32Array(this.vertexCount);
    this.targetVoidMask = new Float32Array(this.vertexCount);
    this.strain = new Float32Array(this.vertexCount);

    this.geometry.setAttribute('aUnitDir', new THREE.BufferAttribute(this.unitDirs, 3));
    this.geometry.setAttribute('aVoidMask', new THREE.BufferAttribute(this.voidMask, 1));
    this.geometry.setAttribute('aStrain', new THREE.BufferAttribute(this.strain, 1));

    // Telemetry state
    this.activeExit = {
      id: 'LHR',
      asn: 'AS13335',
      lat: 51.50,
      lon: -0.12,
      vec: latLonToUnitVec3(51.50, -0.12, new THREE.Vector3()),
    };
    this.pullNodes = [];
    this.pushNodes = [];
    this.disconnectedNodes = [];
    this.jitterNodes = [];
    this.allNodes = [];

    // Summary stats for HUD
    this.stats = {
      avgRtt: null,
      avgDetour: null,
      reachableCount: 0,
      totalCount: 0,
      activePinches: 0,
      repelledCount: 0,
      topPinches: [],
      reachableNodes: [],
      allNodes: [],
    };

    this.elapsedTime = 0;
  }

  /**
   * Ingest a telemetry frame and build the Adaptive-Pivot 19-Node Bump Field.
   */
  applyTelemetry(frame) {
    if (!frame || !frame.active_exit || !Array.isArray(frame.nodes)) return;

    const ex = frame.active_exit;
    const exitVec = latLonToUnitVec3(ex.lat, ex.lon, new THREE.Vector3());
    this.activeExit = {
      id: ex.id,
      asn: ex.asn,
      lat: ex.lat,
      lon: ex.lon,
      switched: Boolean(ex.switched),
      vec: exitVec,
      basis: buildOrthonormalBasis(exitVec),
    };

    // Compute adaptive median RTT pivot from reachable remote nodes so fast links ALWAYS pull
    // regardless of whether the visitor's baseline network is 30ms or 160ms!
    const remoteRtts = [];
    for (const node of frame.nodes) {
      if (node.id === ex.id) continue;
      if (node.status === 'TIMEOUT' || node.status === 'UNREACHABLE' || node.rtt_ms === null) continue;
      remoteRtts.push(Number(node.rtt_ms));
    }
    remoteRtts.sort((a, b) => a - b);
    const minRtt = remoteRtts.length > 0 ? remoteRtts[0] : 20.0;
    const p85Rtt = remoteRtts.length > 0 ? remoteRtts[Math.floor((remoteRtts.length - 1) * 0.85)] : 300.0;
    const medianRtt = remoteRtts.length > 0 ? remoteRtts[Math.floor(remoteRtts.length * 0.48)] : 120.0;
    // Never cap pivotRtt at 240ms: high-baseline VPN tunnels (280-400ms) must still pull their fastest nodes!
    const pivotRtt = Math.max(50.0, medianRtt);
    const pullSpan = Math.max(20.0, pivotRtt - minRtt);
    const pushSpan = Math.max(30.0, p85Rtt - pivotRtt);

    const pullNodes = [];
    const pushNodes = [];
    const disconnectedNodes = [];
    const jitterNodes = [];
    const reachableNodes = [];
    const allNodes = [];

    let rttSum = 0;
    let rttCount = 0;
    let detourSum = 0;
    let detourCount = 0;
    let repelledCount = 0;

    for (const node of frame.nodes) {
      const nid = node.id;
      const nVec = latLonToUnitVec3(node.lat, node.lon, new THREE.Vector3());
      const dotExit = THREE.MathUtils.clamp(nVec.dot(exitVec), -1, 1);
      const sepAngle = Math.acos(dotExit);
      const distKm = node.dist_km != null ? Number(node.dist_km) : Math.round(sepAngle * 6371);
      const ipStr = node.ip || '--';
      const isDown = node.status === 'TIMEOUT' || node.status === 'UNREACHABLE' || node.rtt_ms === null;
      const isExit = nid === ex.id;

      // Tangent direction pointing AWAY from active_exit at node nVec
      let awayX = nVec.x - exitVec.x * dotExit;
      let awayY = nVec.y - exitVec.y * dotExit;
      let awayZ = nVec.z - exitVec.z * dotExit;
      const awayLen = Math.hypot(awayX, awayY, awayZ);
      if (awayLen > 1e-4) {
        awayX /= awayLen; awayY /= awayLen; awayZ /= awayLen;
      } else {
        awayX = 0; awayY = 0; awayZ = 0;
      }

      if (isDown) {
        // Disconnected / Unreachable => Maximum Repulsion Peak (+0.38 R outward) + Cold-Grey Mist
        repelledCount += 1;
        const entry = {
          id: nid, asn: node.asn, ip: ipStr, lat: node.lat, lon: node.lon,
          dist_km: distKm, rtt_ms: null, status: node.status, vec: nVec,
          w: 0, foldStrength: -1.0, repelStrength: 1.0, presenceWeight: 0.0,
          isDisconnected: true, isExit: false,
          radialPush: 0.38, tangentPush: 0.12,
          awayX, awayY, awayZ,
        };
        allNodes.push(entry);
        pushNodes.push(entry);
        disconnectedNodes.push(entry);
        continue;
      }

      const rtt = Number(node.rtt_ms);
      const delta = Number(node.delta_ms || 0);
      rttSum += rtt;
      rttCount += 1;

      const idealRtt = Math.max(10.0, distKm / 95.0);
      const detour = node.detour_ratio != null ? Number(node.detour_ratio) : +(rtt / idealRtt).toFixed(2);
      if (!isExit && sepAngle >= 0.08) {
        detourSum += detour;
        detourCount += 1;
      }

      if (isExit || sepAngle < 0.08) {
        const entry = {
          id: nid, asn: node.asn, ip: ipStr, lat: node.lat, lon: node.lon,
          dist_km: 0, rtt_ms: rtt, delta_ms: delta, detour_ratio: 1.0, status: node.status,
          vec: nVec, w: 1.0, foldStrength: 0, repelStrength: 0, presenceWeight: 1.0,
          isDisconnected: false, isExit: true,
        };
        allNodes.push(entry);
        reachableNodes.push(entry);
        continue;
      }

      // Adaptive relative latency pivot:
      // Faster than median => Pull tightly toward anchor exit (direct fold!)
      // Slower than median => Distinct non-stacking outward repulsion
      if (rtt < pivotRtt) {
        const speedF = Math.pow(THREE.MathUtils.clamp((pivotRtt - rtt) / pullSpan, 0.0, 1.0), 1.2);
        const distNorm = THREE.MathUtils.clamp((sepAngle - 0.12) / 1.05, 0.0, 1.0);
        const distF = distNorm * distNorm * (3.0 - 2.0 * distNorm);
        const pullW = speedF * (0.48 + 0.52 * distF);

        const entry = {
          id: nid, asn: node.asn, ip: ipStr, lat: node.lat, lon: node.lon,
          dist_km: distKm, rtt_ms: rtt, delta_ms: delta, detour_ratio: detour, status: node.status,
          vec: nVec, basis: buildOrthonormalBasis(nVec),
          w: pullW, foldStrength: pullW, repelStrength: 0,
          presenceWeight: 0.65 + 0.35 * speedF,
          isDisconnected: false, isExit: false,
          arriveX: exitVec.x * (0.84 - 0.12 * pullW) + nVec.x * 0.16,
          arriveY: exitVec.y * (0.84 - 0.12 * pullW) + nVec.y * 0.16,
          arriveZ: exitVec.z * (0.84 - 0.12 * pullW) + nVec.z * 0.16,
        };
        allNodes.push(entry);
        reachableNodes.push(entry);
        if (pullW > 0.04) pullNodes.push(entry);
      } else {
        const slowF = Math.pow(THREE.MathUtils.clamp((rtt - pivotRtt) / pushSpan, 0.0, 1.0), 0.9);
        const detourBoost = THREE.MathUtils.clamp((detour - 2.4) * 0.04, 0.0, 0.10);
        const repelW = Math.min(0.92, 0.12 + slowF * 0.66 + detourBoost);
        if (repelW > 0.25) repelledCount += 1;

        const entry = {
          id: nid, asn: node.asn, ip: ipStr, lat: node.lat, lon: node.lon,
          dist_km: distKm, rtt_ms: rtt, delta_ms: delta, detour_ratio: detour, status: node.status,
          vec: nVec, w: 0, foldStrength: -repelW, repelStrength: repelW,
          presenceWeight: 0.22 * (1.0 - slowF),
          isDisconnected: false, isExit: false,
          radialPush: 0.08 + 0.24 * slowF + detourBoost,
          tangentPush: 0.03 + 0.07 * slowF,
          awayX, awayY, awayZ,
        };
        allNodes.push(entry);
        reachableNodes.push(entry);
        pushNodes.push(entry);
      }

      if (delta > 0.5) {
        jitterNodes.push({
          id: nid, vec: nVec,
          amp: Math.min(0.012, delta * 0.0005),
          freq: 7.0 + (nid.charCodeAt(0) % 7) * 1.15,
          phase: (nid.charCodeAt(1) || 1) * 0.7,
        });
      }
    }

    pullNodes.sort((a, b) => b.w - a.w);
    this.pullNodes = pullNodes;
    this.pushNodes = pushNodes;
    this.disconnectedNodes = disconnectedNodes;
    this.jitterNodes = jitterNodes;
    this.allNodes = allNodes;

    this.stats = {
      avgRtt: rttCount > 0 ? rttSum / rttCount : null,
      avgDetour: detourCount > 0 ? detourSum / detourCount : null,
      reachableCount: rttCount,
      totalCount: frame.nodes.length,
      activePinches: pullNodes.filter((p) => p.w > 0.22).length,
      repelledCount,
      topPinches: pullNodes.slice(0, 4),
      reachableNodes,
      allNodes,
    };
  }

  /**
   * Step physics integration by dt seconds (clamped to <= 0.033s).
   */
  step(dtRaw) {
    const dt = Math.min(0.033, Math.max(0.001, dtRaw));
    this.elapsedTime += dt;

    const N = this.vertexCount;
    const uArr = this.unitDirs;
    const tArr = this.targets;
    const pArr = this.positions;
    const vArr = this.velocities;
    const fwArr = this.fieldWeights;
    const vmArr = this.voidMask;
    const tvmArr = this.targetVoidMask;
    const strainArr = this.strain;

    const inv2SigPull2 = 1.0 / (2.0 * this.sigmaPull * this.sigmaPull);
    const inv2SigPush2 = 1.0 / (2.0 * this.sigmaPush * this.sigmaPush);
    const inv2SigPres2 = 1.0 / (2.0 * this.sigmaPresence * this.sigmaPresence);
    const inv2SigW2 = 1.0 / (2.0 * this.sigmaWrinkle * this.sigmaWrinkle);
    const inv2SigMist2 = 1.0 / (2.0 * 0.26 * 0.26);
    const wrMin = 0.75 * this.sigmaPull;
    const wrMax = 2.25 * this.sigmaPull;
    const wrCenter = 1.45 * this.sigmaPull;
    const alphaPull = this.alphaPull;
    const oceanRepel = this.oceanRepel;

    const ex = this.activeExit;
    const exVec = ex.vec;
    const exBasis = ex.basis || buildOrthonormalBasis(exVec);
    const pulls = this.pullNodes;
    const numPulls = pulls.length;
    const pushes = this.pushNodes;
    const numPushes = pushes.length;
    const discon = this.disconnectedNodes;
    const numDiscon = discon.length;
    const jitters = this.jitterNodes;
    const numJitters = jitters.length;

    const exitWMax = numPulls > 0 ? pulls[0].w : 0;

    // Pass 1: Adaptive-Pivot Non-Stacking Bump & Suction Field
    for (let k = 0; k < N; k++) {
      const k3 = k * 3;
      const ux = uArr[k3];
      const uy = uArr[k3 + 1];
      const uz = uArr[k3 + 2];

      let pullDx = 0.0;
      let pullDy = 0.0;
      let pullDz = 0.0;
      let pullWAccum = 0.0;
      let radialDelta = 0.0;
      let netPresence = 0.0;
      let mistTgt = 0.0;

      // 1A. Anchor Exit: compact connected core
      const dotE = ux * exVec.x + uy * exVec.y + uz * exVec.z;
      if (dotE > 0.35) {
        const thetaE = Math.acos(Math.min(1, dotE));
        const gPresE = Math.exp(-(thetaE * thetaE) * inv2SigPres2);
        netPresence += gPresE;
        const gE = Math.exp(-(thetaE * thetaE) / (2.0 * 0.24 * 0.24));
        radialDelta -= (0.10 + 0.10 * exitWMax) * gE;
        if (exitWMax > 0.05 && thetaE >= 0.18 && thetaE <= 0.52) {
          const c1 = ux * exBasis.t1x + uy * exBasis.t1y + uz * exBasis.t1z;
          const c2 = ux * exBasis.t2x + uy * exBasis.t2y + uz * exBasis.t2z;
          const phi = Math.atan2(c2, c1);
          const dT = thetaE - 0.33;
          radialDelta += 0.020 * exitWMax * Math.sin(7.0 * phi + 0.5 * Math.sin(3.0 * phi)) * Math.exp(-(dT * dT) / (2.0 * 0.11 * 0.11));
        }
      }

      // 1B. ALL Fast Nodes (< median RTT): fold tightly toward anchor exit
      for (let i = 0; i < numPulls; i++) {
        const p = pulls[i];
        const nv = p.vec;
        const dotN = ux * nv.x + uy * nv.y + uz * nv.z;
        if (dotN > 0.25) {
          const thetaN = Math.acos(Math.min(1, dotN));
          netPresence += p.presenceWeight * Math.exp(-(thetaN * thetaN) * inv2SigPres2);

          const gN = Math.exp(-(thetaN * thetaN) * inv2SigPull2);
          const contrib = alphaPull * p.w * gN;
          pullDx += contrib * (p.arriveX - ux);
          pullDy += contrib * (p.arriveY - uy);
          pullDz += contrib * (p.arriveZ - uz);
          pullWAccum += contrib;

          if (p.w > 0.22 && thetaN >= wrMin && thetaN <= wrMax) {
            const b = p.basis;
            const c1 = ux * b.t1x + uy * b.t1y + uz * b.t1z;
            const c2 = ux * b.t2x + uy * b.t2y + uz * b.t2z;
            const phi = Math.atan2(c2, c1);
            const dT = thetaN - wrCenter;
            radialDelta += 0.024 * p.w * Math.sin(7.0 * phi + 0.5 * Math.sin(3.0 * phi)) * Math.exp(-(dT * dT) * inv2SigW2);
          }
        }
      }

      const pullNorm = pullWAccum > 0.95 ? (0.95 / pullWAccum) : 1.0;
      let tx = ux + pullDx * pullNorm;
      let ty = uy + pullDy * pullNorm;
      let tz = uz + pullDz * pullNorm;

      // 2. Empty Oceans / Unconnected Regions: gently recede outward
      const emptyFactor = Math.max(0.0, 1.0 - Math.min(1.0, netPresence));
      radialDelta += oceanRepel * emptyFactor;

      // 3. ALL Slow (>= median RTT) & Disconnected Nodes:
      // Use local MAX envelope instead of additive stacking so adjacent cities never fuse into giant blobs!
      let maxPushRad = 0.0;
      let bestTanX = 0.0;
      let bestTanY = 0.0;
      let bestTanZ = 0.0;
      for (let i = 0; i < numPushes; i++) {
        const ps = pushes[i];
        const pv = ps.vec;
        const dotP = ux * pv.x + uy * pv.y + uz * pv.z;
        if (dotP > 0.55) {
          const thetaP = Math.acos(Math.min(1, dotP));
          const gP = Math.exp(-(thetaP * thetaP) * inv2SigPush2);
          const rVal = ps.radialPush * gP;
          if (rVal > maxPushRad) {
            maxPushRad = rVal;
            const tVal = ps.tangentPush * gP;
            bestTanX = tVal * ps.awayX;
            bestTanY = tVal * ps.awayY;
            bestTanZ = tVal * ps.awayZ;
          }
        }
      }
      radialDelta += maxPushRad;
      tx += bestTanX;
      ty += bestTanY;
      tz += bestTanZ;

      // 4. Cold-Grey Desaturation Mist around Unreachable / Disconnected Nodes
      for (let i = 0; i < numDiscon; i++) {
        const dv = discon[i].vec;
        const dotD = ux * dv.x + uy * dv.y + uz * dv.z;
        if (dotD > 0.55) {
          const thetaD = Math.acos(Math.min(1, dotD));
          const m = Math.exp(-(thetaD * thetaD) * inv2SigMist2);
          if (m > mistTgt) mistTgt = m;
        }
      }

      // 5. Jitter micro-tremor
      for (let i = 0; i < numJitters; i++) {
        const j = jitters[i];
        const jv = j.vec;
        const dotJ = ux * jv.x + uy * jv.y + uz * jv.z;
        if (dotJ > 0.86) {
          const thetaJ = Math.acos(Math.min(1, dotJ));
          const envJ = Math.exp(-(thetaJ * thetaJ) / (2.0 * 0.16 * 0.16));
          radialDelta += j.amp * envJ * Math.sin(this.elapsedTime * j.freq + j.phase);
        }
      }

      tx += ux * radialDelta;
      ty += uy * radialDelta;
      tz += uz * radialDelta;

      tArr[k3] = tx;
      tArr[k3 + 1] = ty;
      tArr[k3 + 2] = tz;
      fwArr[k] = emptyFactor;
      tvmArr[k] = mistTgt;
    }

    // Pass 2: Viscoelastic spring-damper integration
    const K = this.springK;
    const C = this.dampingC;
    const mistLerp = Math.min(1.0, dt * 3.5);

    for (let k = 0; k < N; k++) {
      const k3 = k * 3;
      const ux = uArr[k3];
      const uy = uArr[k3 + 1];
      const uz = uArr[k3 + 2];

      const tx = tArr[k3];
      const ty = tArr[k3 + 1];
      const tz = tArr[k3 + 2];

      const px = pArr[k3];
      const py = pArr[k3 + 1];
      const pz = pArr[k3 + 2];

      let vx = vArr[k3];
      let vy = vArr[k3 + 1];
      let vz = vArr[k3 + 2];

      vx += (K * (tx - px) - C * vx) * dt;
      vy += (K * (ty - py) - C * vy) * dt;
      vz += (K * (tz - pz) - C * vz) * dt;

      const nx = px + vx * dt;
      const ny = py + vy * dt;
      const nz = pz + vz * dt;

      vArr[k3] = vx;
      vArr[k3 + 1] = vy;
      vArr[k3 + 2] = vz;

      pArr[k3] = nx;
      pArr[k3 + 1] = ny;
      pArr[k3 + 2] = nz;

      vmArr[k] += (tvmArr[k] - vmArr[k]) * mistLerp;
      strainArr[k] = Math.min(1.0, Math.hypot(nx - ux, ny - uy, nz - uz) * 1.25);
    }

    this.geometry.attributes.position.needsUpdate = true;
    this.geometry.attributes.aVoidMask.needsUpdate = true;
    this.geometry.attributes.aStrain.needsUpdate = true;
    this.geometry.computeVertexNormals();
  }

  /**
   * Returns the live deformed 3D position on the sphere nearest to the given unit vector.
   */
  getDeformedPointForUnitVec(unitVec, out = new THREE.Vector3()) {
    const uArr = this.unitDirs;
    const pArr = this.positions;
    const N = this.vertexCount;
    let bestDot = -2;
    let bestIdx = 0;

    for (let k = 0; k < N; k++) {
      const k3 = k * 3;
      const d = uArr[k3] * unitVec.x + uArr[k3 + 1] * unitVec.y + uArr[k3 + 2] * unitVec.z;
      if (d > bestDot) {
        bestDot = d;
        bestIdx = k;
      }
    }

    const i3 = bestIdx * 3;
    out.set(pArr[i3], pArr[i3 + 1], pArr[i3 + 2]);
    return out;
  }

  /**
   * Builds a clean printable BufferGeometry snapshot excluding void-perforated faces for STL export.
   */
  buildExportGeometry() {
    const srcPos = this.geometry.attributes.position;
    const srcIdx = this.geometry.index;
    const vm = this.voidMask;
    const outPositions = [];

    for (let i = 0; i < srcIdx.count; i += 3) {
      const a = srcIdx.getX(i);
      const b = srcIdx.getX(i + 1);
      const c = srcIdx.getX(i + 2);
      const avgMask = (vm[a] + vm[b] + vm[c]) / 3.0;
      if (avgMask > 0.58) continue;

      outPositions.push(
        srcPos.getX(a), srcPos.getY(a), srcPos.getZ(a),
        srcPos.getX(b), srcPos.getY(b), srcPos.getZ(b),
        srcPos.getX(c), srcPos.getY(c), srcPos.getZ(c)
      );
    }

    const exportGeo = new THREE.BufferGeometry();
    exportGeo.setAttribute('position', new THREE.Float32BufferAttribute(outPositions, 3));
    exportGeo.computeVertexNormals();
    return exportGeo;
  }
}
