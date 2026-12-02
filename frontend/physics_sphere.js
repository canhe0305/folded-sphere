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

    // Tunable tactile parameters (Section 5.2 & Section 7)
    this.alphaPinch = options.alphaPinch ?? 0.90;
    this.sigmaPinch = options.sigmaPinch ?? 0.27;
    this.sigmaWrinkle = this.sigmaPinch * 0.42;
    this.springK = options.springK ?? 34.0;
    this.dampingC = options.dampingC ?? 6.8;
    this.volumeCompGain = options.volumeCompGain ?? 0.35;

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
    this.pinchWeights = new Float32Array(this.vertexCount);

    // Custom vertex attributes
    this.voidMask = new Float32Array(this.vertexCount);
    this.targetVoidMask = new Float32Array(this.vertexCount);
    this.strain = new Float32Array(this.vertexCount);

    this.geometry.setAttribute('aUnitDir', new THREE.BufferAttribute(this.unitDirs, 3));
    this.geometry.setAttribute('aVoidMask', new THREE.BufferAttribute(this.voidMask, 1));
    this.geometry.setAttribute('aStrain', new THREE.BufferAttribute(this.strain, 1));

    // Telemetry state
    this.activeExit = {
      id: 'ORIGIN',
      asn: 'AS00000',
      lat: 0,
      lon: 0,
      vec: new THREE.Vector3(0, 1, 0),
    };
    this.pinchPairs = [];
    this.bulgeNodes = [];
    this.jitterNodes = [];
    this.voidNodes = [];
    this.failStreaks = new Map();

    // Summary stats for HUD
    this.stats = {
      avgRtt: null,
      activePinches: 0,
      voidCount: 0,
      topPinches: [],
      activeVoids: [],
      reachableNodes: [],
    };

    this.elapsedTime = 0;
  }

  /**
   * Ingest a 1 Hz telemetry frame from the WebSocket backend.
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

    const pinchCandidates = [];
    const bulgeNodes = [];
    const jitterNodes = [];
    const voidNodes = [];
    const reachableNodes = [];

    let rttSum = 0;
    let rttCount = 0;

    for (const node of frame.nodes) {
      const nid = node.id;
      const isDown = node.status === 'TIMEOUT' || node.status === 'UNREACHABLE' || node.rtt_ms === null;

      if (isDown) {
        const streak = (this.failStreaks.get(nid) || 0) + 1;
        this.failStreaks.set(nid, streak);
        if (streak >= 2) {
          const nVec = latLonToUnitVec3(node.lat, node.lon, new THREE.Vector3());
          voidNodes.push({
            id: nid,
            asn: node.asn,
            lat: node.lat,
            lon: node.lon,
            status: node.status,
            vec: nVec,
            streak,
          });
        }
        continue;
      }

      // Node recovered or OK
      this.failStreaks.set(nid, 0);
      const rtt = Number(node.rtt_ms);
      const delta = Number(node.delta_ms || 0);
      rttSum += rtt;
      rttCount += 1;

      const nVec = latLonToUnitVec3(node.lat, node.lon, new THREE.Vector3());
      const dotExit = THREE.MathUtils.clamp(nVec.dot(exitVec), -1, 1);
      const sepAngle = Math.acos(dotExit);

      const proximity = Math.pow(THREE.MathUtils.clamp(1.0 - rtt / 220.0, 0.0, 1.0), 1.8);
      reachableNodes.push({
        id: nid,
        asn: node.asn,
        lat: node.lat,
        lon: node.lon,
        rtt_ms: rtt,
        delta_ms: delta,
        status: node.status,
        vec: nVec,
        w: proximity,
      });

      // Avoid pinching active_exit onto itself
      if (nid !== ex.id && sepAngle > 0.12 && proximity > 0.05) {
        pinchCandidates.push({
          id: nid,
          asn: node.asn,
          lat: node.lat,
          lon: node.lon,
          rtt_ms: rtt,
          w: proximity,
          vec: nVec,
          basis: buildOrthonormalBasis(nVec),
        });
      }

      // High-latency outward tension bulge (> 220 ms)
      if (rtt > 220.0) {
        const bulgeFactor = THREE.MathUtils.clamp((rtt - 220.0) / 150.0, 0.0, 1.0);
        bulgeNodes.push({
          id: nid,
          vec: nVec,
          strength: 0.10 * bulgeFactor,
        });
      }

      // Jitter micro-pulse
      if (delta > 0.5) {
        jitterNodes.push({
          id: nid,
          vec: nVec,
          amp: Math.min(0.014, delta * 0.00055),
          freq: 7.0 + (nid.charCodeAt(0) % 7) * 1.15,
          phase: (nid.charCodeAt(1) || 1) * 0.7,
        });
      }
    }

    // Sort pinch candidates by lowest RTT (highest w)
    pinchCandidates.sort((a, b) => a.rtt_ms - b.rtt_ms);

    // Take top 4 strongest connections or any with w > 0.35 (capped at 5 for sculptural clarity)
    const selectedPinches = [];
    for (let i = 0; i < pinchCandidates.length; i++) {
      const c = pinchCandidates[i];
      if (i < 4 || c.w > 0.35) {
        if (selectedPinches.length < 5) {
          // Meeting point M_i = 0.5 * (n_exit + n_i) * (1 - 0.18 * w_i)
          const mx = 0.5 * (exitVec.x + c.vec.x) * (1.0 - 0.18 * c.w);
          const my = 0.5 * (exitVec.y + c.vec.y) * (1.0 - 0.18 * c.w);
          const mz = 0.5 * (exitVec.z + c.vec.z) * (1.0 - 0.18 * c.w);
          c.meetX = mx;
          c.meetY = my;
          c.meetZ = mz;
          selectedPinches.push(c);
        }
      }
    }

    this.pinchPairs = selectedPinches;
    this.bulgeNodes = bulgeNodes;
    this.jitterNodes = jitterNodes;
    this.voidNodes = voidNodes;

    this.stats = {
      avgRtt: rttCount > 0 ? rttSum / rttCount : null,
      activePinches: selectedPinches.filter((p) => p.w > 0.25).length,
      voidCount: voidNodes.length,
      topPinches: selectedPinches.slice(0, 3),
      activeVoids: voidNodes,
      reachableNodes,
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
    const pwArr = this.pinchWeights;
    const vmArr = this.voidMask;
    const tvmArr = this.targetVoidMask;
    const strainArr = this.strain;

    const inv2SigP2 = 1.0 / (2.0 * this.sigmaPinch * this.sigmaPinch);
    const inv2SigW2 = 1.0 / (2.0 * this.sigmaWrinkle * this.sigmaWrinkle);
    const wrMin = 0.8 * this.sigmaPinch;
    const wrMax = 2.4 * this.sigmaPinch;
    const wrCenter = 1.5 * this.sigmaPinch;
    const alphaPinch = this.alphaPinch;

    const ex = this.activeExit;
    const exVec = ex.vec;
    const exBasis = ex.basis || buildOrthonormalBasis(exVec);
    const pinches = this.pinchPairs;
    const numPinches = pinches.length;

    // Precompute aggregate exit-side meeting point so multiple pairs don't overshoot
    let exitMeetX = 0;
    let exitMeetY = 0;
    let exitMeetZ = 0;
    let exitWTotal = 0;
    let exitWMax = 0;
    for (let i = 0; i < numPinches; i++) {
      const p = pinches[i];
      exitMeetX += p.meetX * p.w;
      exitMeetY += p.meetY * p.w;
      exitMeetZ += p.meetZ * p.w;
      exitWTotal += p.w;
      if (p.w > exitWMax) exitWMax = p.w;
    }
    if (exitWTotal > 1e-6) {
      exitMeetX /= exitWTotal;
      exitMeetY /= exitWTotal;
      exitMeetZ /= exitWTotal;
    }

    const bulges = this.bulgeNodes;
    const numBulges = bulges.length;
    const jitters = this.jitterNodes;
    const numJitters = jitters.length;
    const voids = this.voidNodes;
    const numVoids = voids.length;

    let radialContractionSum = 0.0;

    // Pass 1: Compute target positions & target void masks
    for (let k = 0; k < N; k++) {
      const k3 = k * 3;
      const ux = uArr[k3];
      const uy = uArr[k3 + 1];
      const uz = uArr[k3 + 2];

      let tx = ux;
      let ty = uy;
      let tz = uz;
      let radialDelta = 0.0;
      let pinchInfluence = 0.0;
      let voidMaskTgt = 0.0;

      // 1A. Exit-side pinch & compression wrinkles
      if (numPinches > 0 && exitWMax > 0.02) {
        let dotE = ux * exVec.x + uy * exVec.y + uz * exVec.z;
        if (dotE > 1) dotE = 1;
        else if (dotE < -1) dotE = -1;
        if (dotE > 0.35) {
          const thetaE = Math.acos(dotE);
          const gE = Math.exp(-(thetaE * thetaE) * inv2SigP2);
          const pullE = alphaPinch * exitWMax * gE;
          tx += pullE * (exitMeetX - ux);
          ty += pullE * (exitMeetY - uy);
          tz += pullE * (exitMeetZ - uz);
          pinchInfluence += gE * exitWMax;

          if (thetaE >= wrMin && thetaE <= wrMax) {
            const c1 = ux * exBasis.t1x + uy * exBasis.t1y + uz * exBasis.t1z;
            const c2 = ux * exBasis.t2x + uy * exBasis.t2y + uz * exBasis.t2z;
            const phi = Math.atan2(c2, c1);
            const dT = thetaE - wrCenter;
            const env = Math.exp(-(dT * dT) * inv2SigW2);
            radialDelta += 0.028 * exitWMax * Math.sin(7.0 * phi + 0.5 * Math.sin(3.0 * phi)) * env;
          }
        }
      }

      // 1B. Remote node pinches & compression wrinkles
      for (let i = 0; i < numPinches; i++) {
        const p = pinches[i];
        const nv = p.vec;
        let dotN = ux * nv.x + uy * nv.y + uz * nv.z;
        if (dotN > 1) dotN = 1;
        else if (dotN < -1) dotN = -1;
        if (dotN > 0.35) {
          const thetaN = Math.acos(dotN);
          const gN = Math.exp(-(thetaN * thetaN) * inv2SigP2);
          const pullN = alphaPinch * p.w * gN;
          tx += pullN * (p.meetX - ux);
          ty += pullN * (p.meetY - uy);
          tz += pullN * (p.meetZ - uz);
          pinchInfluence += gN * p.w;

          if (thetaN >= wrMin && thetaN <= wrMax) {
            const b = p.basis;
            const c1 = ux * b.t1x + uy * b.t1y + uz * b.t1z;
            const c2 = ux * b.t2x + uy * b.t2y + uz * b.t2z;
            const phi = Math.atan2(c2, c1);
            const dT = thetaN - wrCenter;
            const env = Math.exp(-(dT * dT) * inv2SigW2);
            radialDelta += 0.028 * p.w * Math.sin(7.0 * phi + 0.5 * Math.sin(3.0 * phi)) * env;
          }
        }
      }

      // 2. High-latency outward bulge (> 220 ms)
      for (let i = 0; i < numBulges; i++) {
        const b = bulges[i];
        const bv = b.vec;
        let dotB = ux * bv.x + uy * bv.y + uz * bv.z;
        if (dotB > 0.72) {
          if (dotB > 1) dotB = 1;
          const thetaB = Math.acos(dotB);
          radialDelta += b.strength * Math.exp(-(thetaB * thetaB) / (2.0 * 0.24 * 0.24));
        }
      }

      // 3. Jitter micro-tremor
      for (let i = 0; i < numJitters; i++) {
        const j = jitters[i];
        const jv = j.vec;
        let dotJ = ux * jv.x + uy * jv.y + uz * jv.z;
        if (dotJ > 0.86) {
          if (dotJ > 1) dotJ = 1;
          const thetaJ = Math.acos(dotJ);
          const envJ = Math.exp(-(thetaJ * thetaJ) / (2.0 * 0.16 * 0.16));
          radialDelta += j.amp * envJ * Math.sin(this.elapsedTime * j.freq + j.phase);
        }
      }

      // 4. Unreachable / Timeout deflation collapse & void perforation
      for (let i = 0; i < numVoids; i++) {
        const vd = voids[i];
        const vv = vd.vec;
        let dotV = ux * vv.x + uy * vv.y + uz * vv.z;
        if (dotV > 0.85) {
          if (dotV > 1) dotV = 1;
          const thetaV = Math.acos(dotV);
          if (thetaV < 0.28) {
            // Sharp deflation collapse + curled-in rim
            const collapseEnv = Math.exp(-(thetaV * thetaV) / (2.0 * 0.14 * 0.14));
            radialDelta -= 0.34 * collapseEnv;
            pinchInfluence += collapseEnv;

            // Void perforation mask (> 0.58 discarded in shader -> ~0.145 rad clean hole)
            const maskVal = Math.exp(-(thetaV * thetaV) / (2.0 * 0.14 * 0.14));
            if (maskVal > voidMaskTgt) voidMaskTgt = maskVal;
          }
        }
      }

      tx += ux * radialDelta;
      ty += uy * radialDelta;
      tz += uz * radialDelta;

      tArr[k3] = tx;
      tArr[k3 + 1] = ty;
      tArr[k3 + 2] = tz;
      pwArr[k] = pinchInfluence > 1.0 ? 1.0 : pinchInfluence;
      tvmArr[k] = voidMaskTgt;

      const rNew = Math.hypot(tx, ty, tz);
      radialContractionSum += (rNew - this.radius);
    }

    // Pass 2: Air-filled volume conservation compensation + spring-damper integration
    const meanDeltaR = radialContractionSum / N;
    const compScale = meanDeltaR < 0 ? this.volumeCompGain * Math.abs(meanDeltaR) : 0.0;
    const K = this.springK;
    const C = this.dampingC;
    const maskLerp = Math.min(1.0, dt * 4.5);

    for (let k = 0; k < N; k++) {
      const k3 = k * 3;
      const ux = uArr[k3];
      const uy = uArr[k3 + 1];
      const uz = uArr[k3 + 2];

      const freeFactor = 1.0 - pwArr[k];
      const comp = compScale * freeFactor;

      const tx = tArr[k3] + ux * comp;
      const ty = tArr[k3 + 1] + uy * comp;
      const tz = tArr[k3 + 2] + uz * comp;

      const px = pArr[k3];
      const py = pArr[k3 + 1];
      const pz = pArr[k3 + 2];

      let vx = vArr[k3];
      let vy = vArr[k3 + 1];
      let vz = vArr[k3 + 2];

      const ax = K * (tx - px) - C * vx;
      const ay = K * (ty - py) - C * vy;
      const az = K * (tz - pz) - C * vz;

      vx += ax * dt;
      vy += ay * dt;
      vz += az * dt;

      const nx = px + vx * dt;
      const ny = py + vy * dt;
      const nz = pz + vz * dt;

      vArr[k3] = vx;
      vArr[k3 + 1] = vy;
      vArr[k3 + 2] = vz;

      pArr[k3] = nx;
      pArr[k3 + 1] = ny;
      pArr[k3 + 2] = nz;

      // Smoothly transition void mask for perforation & healing
      vmArr[k] += (tvmArr[k] - vmArr[k]) * maskLerp;

      // Local strain magnitude for subtle sculptural crease shading
      const dx = nx - ux;
      const dy = ny - uy;
      const dz = nz - uz;
      strainArr[k] = Math.min(1.0, Math.hypot(dx, dy, dz) * 1.45);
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
