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

    // Tunable tactile parameters (Option A: Asymmetrical Suction / Drag)
    this.alphaPinch = options.alphaPinch ?? 0.92;
    this.sigmaPinch = options.sigmaPinch ?? 0.34;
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
    this.allNodes = [];
    this.failStreaks = new Map();

    // Summary stats for HUD
    this.stats = {
      avgRtt: null,
      activePinches: 0,
      voidCount: 0,
      topPinches: [],
      activeVoids: [],
      reachableNodes: [],
      allNodes: [],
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
    const allNodes = [];

    let rttSum = 0;
    let rttCount = 0;

    for (const node of frame.nodes) {
      const nid = node.id;
      const nVec = latLonToUnitVec3(node.lat, node.lon, new THREE.Vector3());
      const dotExit = THREE.MathUtils.clamp(nVec.dot(exitVec), -1, 1);
      const sepAngle = Math.acos(dotExit);
      const distKm = node.dist_km != null ? Number(node.dist_km) : Math.round(sepAngle * 6371);
      const ipStr = node.ip || '--';
      const isDown = node.status === 'TIMEOUT' || node.status === 'UNREACHABLE' || node.rtt_ms === null;

      if (isDown) {
        const streak = (this.failStreaks.get(nid) || 0) + 1;
        this.failStreaks.set(nid, streak);
        const isVoid = streak >= 2;
        const entry = {
          id: nid, asn: node.asn, ip: ipStr, lat: node.lat, lon: node.lon,
          dist_km: distKm, rtt_ms: null, status: node.status, vec: nVec,
          w: 0, foldStrength: 0, isVoid, isExit: nid === ex.id, streak,
        };
        allNodes.push(entry);
        if (isVoid) voidNodes.push(entry);
        continue;
      }

      // Node recovered or OK
      this.failStreaks.set(nid, 0);
      const rtt = Number(node.rtt_ms);
      const delta = Number(node.delta_ms || 0);
      rttSum += rtt;
      rttCount += 1;

      // Distance x Speed Compression Ratio:
      // Nearby nodes barely fold; physically distant fast nodes trigger dramatic asymmetrical drag!
      const speedFactor = Math.pow(THREE.MathUtils.clamp(1.0 - rtt / 220.0, 0.0, 1.0), 1.6);
      const distNorm = THREE.MathUtils.clamp((sepAngle - 0.25) / 1.15, 0.0, 1.0);
      const distFactor = distNorm * distNorm * (3.0 - 2.0 * distNorm); // smoothstep
      const foldStrength = speedFactor * (0.22 + 0.78 * distFactor);

      const entry = {
        id: nid, asn: node.asn, ip: ipStr, lat: node.lat, lon: node.lon,
        dist_km: distKm, rtt_ms: rtt, delta_ms: delta, status: node.status,
        vec: nVec, w: foldStrength, foldStrength, isVoid: false, isExit: nid === ex.id,
      };
      allNodes.push(entry);
      reachableNodes.push(entry);

      if (nid !== ex.id && sepAngle > 0.16 && foldStrength > 0.10) {
        pinchCandidates.push({
          ...entry,
          basis: buildOrthonormalBasis(nVec),
        });
      }

      if (rtt > 220.0) {
        const bulgeFactor = THREE.MathUtils.clamp((rtt - 220.0) / 150.0, 0.0, 1.0);
        bulgeNodes.push({ id: nid, vec: nVec, strength: 0.10 * bulgeFactor });
      }

      if (delta > 0.5) {
        jitterNodes.push({
          id: nid, vec: nVec,
          amp: Math.min(0.014, delta * 0.00055),
          freq: 7.0 + (nid.charCodeAt(0) % 7) * 1.15,
          phase: (nid.charCodeAt(1) || 1) * 0.7,
        });
      }
    }

    // Sort by strongest spatial compression (far + fast first)
    pinchCandidates.sort((a, b) => b.w - a.w);

    // Top 3 strongest asymmetrical suction folds keep the sculptural silhouette super legible
    const selectedPinches = [];
    for (let i = 0; i < pinchCandidates.length && selectedPinches.length < 3; i++) {
      const c = pinchCandidates[i];
      // Option A Arrival Target: lands right beside active_exit with slight inward tuck
      // so the remote region visibly travels across the sphere and sticks to the exit anchor
      c.arriveX = exitVec.x * (0.86 - 0.14 * c.w) + c.vec.x * 0.18;
      c.arriveY = exitVec.y * (0.86 - 0.14 * c.w) + c.vec.y * 0.18;
      c.arriveZ = exitVec.z * (0.86 - 0.14 * c.w) + c.vec.z * 0.18;
      selectedPinches.push(c);
    }

    this.pinchPairs = selectedPinches;
    this.bulgeNodes = bulgeNodes;
    this.jitterNodes = jitterNodes;
    this.voidNodes = voidNodes;
    this.allNodes = allNodes;

    this.stats = {
      avgRtt: rttCount > 0 ? rttSum / rttCount : null,
      activePinches: selectedPinches.filter((p) => p.w > 0.25).length,
      voidCount: voidNodes.length,
      topPinches: selectedPinches,
      activeVoids: voidNodes,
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
    const pwArr = this.pinchWeights;
    const vmArr = this.voidMask;
    const tvmArr = this.targetVoidMask;
    const strainArr = this.strain;

    const inv2SigP2 = 1.0 / (2.0 * this.sigmaPinch * this.sigmaPinch);
    const inv2SigW2 = 1.0 / (2.0 * this.sigmaWrinkle * this.sigmaWrinkle);
    const wrMin = 0.75 * this.sigmaPinch;
    const wrMax = 2.35 * this.sigmaPinch;
    const wrCenter = 1.45 * this.sigmaPinch;
    const alphaPinch = this.alphaPinch;

    const ex = this.activeExit;
    const exVec = ex.vec;
    const exBasis = ex.basis || buildOrthonormalBasis(exVec);
    const pinches = this.pinchPairs;
    const numPinches = pinches.length;

    let exitWMax = 0;
    for (let i = 0; i < numPinches; i++) {
      if (pinches[i].w > exitWMax) exitWMax = pinches[i].w;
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

      // 1A. Anchor Exit: gentle receptive dimple + subtle collar wrinkles (stays anchored)
      if (numPinches > 0 && exitWMax > 0.05) {
        let dotE = ux * exVec.x + uy * exVec.y + uz * exVec.z;
        if (dotE > 0.45) {
          if (dotE > 1) dotE = 1;
          const thetaE = Math.acos(dotE);
          const gE = Math.exp(-(thetaE * thetaE) / (2.0 * 0.24 * 0.24));
          radialDelta -= 0.16 * exitWMax * gE;
          pinchInfluence += gE * exitWMax * 0.5;

          if (thetaE >= 0.18 && thetaE <= 0.55) {
            const c1 = ux * exBasis.t1x + uy * exBasis.t1y + uz * exBasis.t1z;
            const c2 = ux * exBasis.t2x + uy * exBasis.t2y + uz * exBasis.t2z;
            const phi = Math.atan2(c2, c1);
            const dT = thetaE - 0.34;
            const env = Math.exp(-(dT * dT) / (2.0 * 0.11 * 0.11));
            radialDelta += 0.022 * exitWMax * Math.sin(7.0 * phi + 0.5 * Math.sin(3.0 * phi)) * env;
          }
        }
      }

      // 1B. Option A Asymmetrical Suction: remote fast region gets dragged across to stick beside exit
      for (let i = 0; i < numPinches; i++) {
        const p = pinches[i];
        const nv = p.vec;
        let dotN = ux * nv.x + uy * nv.y + uz * nv.z;
        if (dotN > 0.20) {
          if (dotN > 1) dotN = 1;
          const thetaN = Math.acos(dotN);
          const gN = Math.exp(-(thetaN * thetaN) * inv2SigP2);
          const pullN = alphaPinch * p.w * gN;
          tx += pullN * (p.arriveX - ux);
          ty += pullN * (p.arriveY - uy);
          tz += pullN * (p.arriveZ - uz);
          pinchInfluence += gN * p.w;

          if (thetaN >= wrMin && thetaN <= wrMax) {
            const b = p.basis;
            const c1 = ux * b.t1x + uy * b.t1y + uz * b.t1z;
            const c2 = ux * b.t2x + uy * b.t2y + uz * b.t2z;
            const phi = Math.atan2(c2, c1);
            const dT = thetaN - wrCenter;
            const env = Math.exp(-(dT * dT) * inv2SigW2);
            radialDelta += 0.032 * p.w * Math.sin(7.0 * phi + 0.5 * Math.sin(3.0 * phi)) * env;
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
