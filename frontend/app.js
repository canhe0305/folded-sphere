/**
 * FOLDED SPHERE v2.0 — Three.js Sculpture Renderer, Studio Lighting,
 * Three Material Modes, WebSocket Telemetry, 2D Callout Projection & STL Export.
 */

import * as THREE from 'three';
import { OrbitControls } from './vendor/OrbitControls.js';
import { STLExporter } from './vendor/STLExporter.js';
import { PhysicsSphere } from './physics_sphere.js';
import { WebMockProber } from './mock_web.js';
import { BrowserLiveProber } from './browser_prober.js';

const THEMES = {
  dark: {
    bg: 0x0A0A0A,
    latex: 0xE6E4DF,
    inner: new THREE.Color(0x070707),
    wire: 0xE6E4DF,
    occluder: 0x0A0A0A,
    membrane: 0xD8D6D0,
    chordHigh: new THREE.Color(0xFFFFFF),
    chordLow: new THREE.Color(0x555555),
    labelText: '#E6E4DF',
    labelMuted: 'rgba(230,228,223,0.65)',
    labelLine: 'rgba(230,228,223,0.55)',
    labelBg: 'rgba(10,10,10,0.78)',
    labelBorder: 'rgba(230,228,223,0.38)',
  },
  light: {
    bg: 0xF4F3EF,
    latex: 0xD7D4CC,
    inner: new THREE.Color(0x141414),
    wire: 0x161616,
    occluder: 0xF4F3EF,
    membrane: 0x8F8C84,
    chordHigh: new THREE.Color(0x111111),
    chordLow: new THREE.Color(0x9A9891),
    labelText: '#111111',
    labelMuted: 'rgba(17,17,17,0.62)',
    labelLine: 'rgba(17,17,17,0.52)',
    labelBg: 'rgba(244,243,239,0.86)',
    labelBorder: 'rgba(17,17,17,0.34)',
  },
};

const MODE_LABELS = {
  1: '1:LATEX',
  2: '2:WIRE',
  3: '3:CHORDS',
  4: '4:EARTH',
};

function formatLatLon(lat, lon) {
  const ns = lat >= 0 ? 'N' : 'S';
  const ew = lon >= 0 ? 'E' : 'W';
  return `${Math.abs(lat).toFixed(2)}${ns} ${Math.abs(lon).toFixed(2)}${ew}`;
}

/**
 * Injects void perforation (vVoidMask > 0.58 => discard), dark hollow interior backface,
 * subtle procedural lat/lon engineering graticule (zero landmasses), and crease strain shading.
 */
function enhanceLatexMaterial(material, uniforms) {
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uInnerColor = uniforms.uInnerColor;
    shader.uniforms.uGraticuleStrength = uniforms.uGraticuleStrength;

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        attribute vec3 aUnitDir;
        attribute float aVoidMask;
        attribute float aStrain;
        varying vec3 vUnitDir;
        varying float vVoidMask;
        varying float vStrain;`
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        vUnitDir = aUnitDir;
        vVoidMask = aVoidMask;
        vStrain = aStrain;`
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform vec3 uInnerColor;
        uniform float uGraticuleStrength;
        varying vec3 vUnitDir;
        varying float vVoidMask;
        varying float vStrain;`
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        if (!gl_FrontFacing) {
          diffuseColor.rgb = uInnerColor;
        } else {
          vec3 u = normalize(vUnitDir);
          float latDeg = asin(clamp(u.y, -1.0, 1.0)) * 57.2957795;
          float lonDeg = atan(-u.z, u.x) * 57.2957795;

          float latMod = abs(fract((latDeg + 15.0) / 30.0) - 0.5) * 30.0;
          float lonScale = max(0.22, cos(radians(latDeg)));
          float lonMod = abs(fract((lonDeg + 15.0) / 30.0) - 0.5) * 30.0 * lonScale;

          float latLine = 1.0 - smoothstep(0.08, 0.24, latMod);
          float lonLine = 1.0 - smoothstep(0.08, 0.24, lonMod);
          float grat = max(latLine, lonLine) * uGraticuleStrength;

          float mistDark = smoothstep(0.10, 0.80, vVoidMask) * 0.22;
          float strainDark = vStrain * 0.08;
          diffuseColor.rgb *= (1.0 - grat - strainDark - mistDark);
        }`
      )
      .replace(
        '#include <dithering_fragment>',
        `if (!gl_FrontFacing) {
          gl_FragColor.rgb = uInnerColor;
        }
        #include <dithering_fragment>`
      );
  };
  material.customProgramCacheKey = () => 'folded-sphere-latex-v3';
}

function enhanceVoidDiscardMaterial(_material, _cacheKey) {
  // Watertight closed surface mode: no fragment discard
}

class FoldedSphereApp {
  constructor() {
    this.container = document.getElementById('canvas-container');
    this.labelCanvas = document.getElementById('label-canvas');
    this.labelCtx = this.labelCanvas.getContext('2d');

    // HUD elements
    this.hudExit = document.getElementById('hud-exit');
    this.hudCoord = document.getElementById('hud-coord');
    this.hudSource = document.getElementById('hud-source');
    this.hudMode = document.getElementById('hud-mode');
    this.hudReachable = document.getElementById('hud-reachable');
    this.hudAvgRtt = document.getElementById('hud-avg-rtt');
    this.hudDetour = document.getElementById('hud-detour');
    this.hudVoids = document.getElementById('hud-voids');
    this.hudLogList = document.getElementById('hud-log-list');
    this.freezeIndicator = document.getElementById('freeze-indicator');
    this.nodesTbody = document.getElementById('nodes-tbody');
    this.btnToggleNodes = document.getElementById('btn-toggle-nodes');
    this.btnLiveMode = document.getElementById('btn-live-mode');

    // App state
    this.themeName = 'dark';
    this.materialMode = 4;
    this.hudVisible = true;
    this.nodesVisible = true;
    this.hoveredNodeId = null;
    this.frozen = false;
    this.sourceMode = 'live-browser'; // 'ws' | 'live-browser' | 'mock-web'
    this.liveProber = null;
    this.liveLoopTimer = null;
    this.isProbing = false;
    this.logs = [];
    this.latestTick = 0;
    this.ws = null;

    // Camera interaction state
    this.isUserDragging = false;
    this.lastInteractionTs = 0;
    this.desiredCameraDir = null;
    this.cameraBiasTimer = 0;

    this._initScene();
    this._initSphereMeshes();
    this._initChords();
    this._initControls();
    this._bindEvents();
    this._resize();
    this._connectWebSocket();

    this.lastFrameTime = performance.now();
    this._animate();
  }

  _initScene() {
    const theme = THEMES[this.themeName];

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(theme.bg);

    this.camera = new THREE.PerspectiveCamera(
      38,
      window.innerWidth / window.innerHeight,
      0.1,
      50
    );
    this.camera.position.set(0, 0.45, 4.35);

    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: false,
      preserveDrawingBuffer: true,
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.04;
    this.container.appendChild(this.renderer.domElement);

    // Raking Studio Lighting (Section 2):
    // Sharp primary DirectionalLight from ~35 deg oblique elevation for deep wrinkle self-shadows
    this.keyLight = new THREE.DirectionalLight(0xFFFDF8, 2.35);
    this.keyLight.position.set(3.2, 2.55, 2.3);
    this.keyLight.castShadow = true;
    this.keyLight.shadow.mapSize.width = 2048;
    this.keyLight.shadow.mapSize.height = 2048;
    this.keyLight.shadow.camera.near = 0.5;
    this.keyLight.shadow.camera.far = 10.0;
    const d = 1.45;
    this.keyLight.shadow.camera.left = -d;
    this.keyLight.shadow.camera.right = d;
    this.keyLight.shadow.camera.top = d;
    this.keyLight.shadow.camera.bottom = -d;
    this.keyLight.shadow.bias = -0.0005;
    this.keyLight.shadow.normalBias = 0.016;
    this.scene.add(this.keyLight);

    // Subtle cool Rim Light
    this.rimLight = new THREE.DirectionalLight(0xCFE0F5, 0.52);
    this.rimLight.position.set(-3.4, -0.8, -2.6);
    this.scene.add(this.rimLight);

    // Soft HemisphereLight for subtle sculptural fill
    this.hemiLight = new THREE.HemisphereLight(0xF2F4F8, 0x1A1A1E, 0.36);
    this.scene.add(this.hemiLight);
  }

  _initSphereMeshes() {
    const theme = THEMES[this.themeName];
    this.physics = new PhysicsSphere({ radius: 1.0, detail: 31 });

    this.shaderUniforms = {
      uInnerColor: { value: theme.inner.clone() },
      uGraticuleStrength: { value: 0.065 },
    };

    // Custom depth material so shadows also pass through void holes
    this.customDepthMaterial = new THREE.MeshDepthMaterial({
      depthPacking: THREE.RGBADepthPacking,
      side: THREE.DoubleSide,
    });
    enhanceVoidDiscardMaterial(this.customDepthMaterial, 'folded-sphere-depth-v2');

    // Mode 1: Matte Porcelain / White Latex Solid
    this.latexMaterial = new THREE.MeshStandardMaterial({
      color: theme.latex,
      roughness: 0.88,
      metalness: 0.0,
      side: THREE.DoubleSide,
    });
    enhanceLatexMaterial(this.latexMaterial, this.shaderUniforms);

    this.latexMesh = new THREE.Mesh(this.physics.geometry, this.latexMaterial);
    this.latexMesh.castShadow = true;
    this.latexMesh.receiveShadow = true;
    this.latexMesh.customDepthMaterial = this.customDepthMaterial;
    this.latexMesh.visible = false;
    this.scene.add(this.latexMesh);

    // Mode 2: High-Density Monochrome Wireframe + Inset Opaque Occluder Core
    this.wireGroup = new THREE.Group();
    this.wireMaterial = new THREE.MeshBasicMaterial({
      color: theme.wire,
      wireframe: true,
    });
    enhanceVoidDiscardMaterial(this.wireMaterial, 'folded-sphere-wire-v2');
    this.wireMesh = new THREE.Mesh(this.physics.geometry, this.wireMaterial);

    this.occluderMaterial = new THREE.MeshBasicMaterial({
      color: theme.occluder,
      side: THREE.FrontSide,
      polygonOffset: true,
      polygonOffsetFactor: 2,
      polygonOffsetUnits: 2,
    });
    enhanceVoidDiscardMaterial(this.occluderMaterial, 'folded-sphere-occ-v2');
    this.occluderMesh = new THREE.Mesh(this.physics.geometry, this.occluderMaterial);
    this.occluderMesh.scale.setScalar(0.992);

    this.wireGroup.add(this.occluderMesh);
    this.wireGroup.add(this.wireMesh);
    this.wireGroup.visible = false;
    this.scene.add(this.wireGroup);

    // Mode 3: Translucent Frosted Membrane
    this.membraneMaterial = new THREE.MeshStandardMaterial({
      color: theme.membrane,
      roughness: 0.90,
      metalness: 0.0,
      transparent: true,
      opacity: 0.22,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    enhanceVoidDiscardMaterial(this.membraneMaterial, 'folded-sphere-membrane-v2');
    this.membraneMesh = new THREE.Mesh(this.physics.geometry, this.membraneMaterial);
    this.membraneMesh.visible = false;
    this.scene.add(this.membraneMesh);

    // Mode 4: Unlit Natural Physical Earth (equirectangular texture mapped per-fragment from rest aUnitDir)
    const earthTex = new THREE.TextureLoader().load('./assets/earth_natural.jpg');
    earthTex.colorSpace = THREE.NoColorSpace;
    earthTex.wrapS = THREE.RepeatWrapping;
    earthTex.wrapT = THREE.ClampToEdgeWrapping;
    earthTex.minFilter = THREE.LinearFilter;
    earthTex.magFilter = THREE.LinearFilter;
    earthTex.generateMipmaps = false;

    this.earthMaterial = new THREE.ShaderMaterial({
      uniforms: {
        uEarthMap: { value: earthTex },
        uInnerColor: this.shaderUniforms.uInnerColor,
      },
      vertexShader: `
        attribute vec3 aUnitDir;
        attribute float aVoidMask;
        varying vec3 vUnitDir;
        varying float vVoidMask;
        void main() {
          vUnitDir = aUnitDir;
          vVoidMask = aVoidMask;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform sampler2D uEarthMap;
        uniform vec3 uInnerColor;
        varying vec3 vUnitDir;
        varying float vVoidMask;
        void main() {
          if (!gl_FrontFacing) {
            gl_FragColor = vec4(uInnerColor, 1.0);
            return;
          }
          vec3 u = normalize(vUnitDir);
          float lat = asin(clamp(u.y, -1.0, 1.0));
          float lon = atan(-u.z, u.x);
          vec2 uv = vec2(lon / 6.28318530718 + 0.5, lat / 3.14159265359 + 0.5);
          vec3 tex = texture2D(uEarthMap, uv).rgb;

          // Unreachable / NO LINK regions drain of natural color into desaturated cold-grey mist
          float luma = dot(tex, vec3(0.299, 0.587, 0.114));
          vec3 mist = mix(vec3(luma * 0.72), vec3(0.38, 0.41, 0.45), 0.48);
          float mistFactor = smoothstep(0.08, 0.72, vVoidMask);
          vec3 finalCol = mix(tex, mist, mistFactor);
          gl_FragColor = vec4(finalCol, 1.0);
        }
      `,
      side: THREE.DoubleSide,
    });
    this.earthMesh = new THREE.Mesh(this.physics.geometry, this.earthMaterial);
    this.earthMesh.visible = true;
    this.scene.add(this.earthMesh);
  }

  _initChords() {
    // Mode 3 Internal Tension Chords: thin cylinder meshes for variable thickness (RTT -> width & brightness)
    this.chordsGroup = new THREE.Group();
    this.chordsGroup.visible = false;
    this.scene.add(this.chordsGroup);

    this.chordPool = [];
    this.chordBaseGeo = new THREE.CylinderGeometry(1, 1, 1, 6, 1, true);
    const maxChords = 20;
    for (let i = 0; i < maxChords; i++) {
      const mat = new THREE.MeshBasicMaterial({
        color: 0xFFFFFF,
        transparent: true,
        opacity: 0.85,
      });
      const mesh = new THREE.Mesh(this.chordBaseGeo, mat);
      mesh.visible = false;
      this.chordsGroup.add(mesh);
      this.chordPool.push(mesh);
    }

    this._tmpStart = new THREE.Vector3();
    this._tmpEnd = new THREE.Vector3();
    this._tmpMid = new THREE.Vector3();
    this._tmpDir = new THREE.Vector3();
    this._upAxis = new THREE.Vector3(0, 1, 0);
  }

  _updateInternalChords() {
    if (this.materialMode !== 3) return;
    const theme = THEMES[this.themeName];
    const ex = this.physics.activeExit;
    const reachable = this.physics.stats.reachableNodes || [];

    this.physics.getDeformedPointForUnitVec(ex.vec, this._tmpStart);

    let used = 0;
    for (let i = 0; i < reachable.length && used < this.chordPool.length; i++) {
      const node = reachable[i];
      if (node.id === ex.id) continue;

      this.physics.getDeformedPointForUnitVec(node.vec, this._tmpEnd);
      this._tmpDir.subVectors(this._tmpEnd, this._tmpStart);
      const len = this._tmpDir.length();
      if (len < 0.01) continue;

      const mesh = this.chordPool[used++];
      mesh.visible = true;

      this._tmpMid.addVectors(this._tmpStart, this._tmpEnd).multiplyScalar(0.5);
      mesh.position.copy(this._tmpMid);
      mesh.quaternion.setFromUnitVectors(this._upAxis, this._tmpDir.normalize());

      // Lower RTT => thicker & brighter chord
      const thickness = 0.0018 + node.w * 0.0075;
      mesh.scale.set(thickness, len, thickness);
      mesh.material.color.copy(theme.chordLow).lerp(theme.chordHigh, node.w);
      mesh.material.opacity = 0.20 + node.w * 0.78;
    }

    for (let i = used; i < this.chordPool.length; i++) {
      this.chordPool[i].visible = false;
    }
  }

  _initControls() {
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.06;
    this.controls.enablePan = false;
    this.controls.minDistance = 1.9;
    this.controls.maxDistance = 6.0;

    this.controls.addEventListener('start', () => {
      this.isUserDragging = true;
      this.lastInteractionTs = performance.now();
      this.cameraBiasTimer = 0;
    });
    this.controls.addEventListener('end', () => {
      this.isUserDragging = false;
      this.lastInteractionTs = performance.now();
    });
  }

  _bindEvents() {
    window.addEventListener('resize', () => this._resize());
    window.addEventListener('keydown', (e) => this._onKeyDown(e));
    if (this.btnToggleNodes) {
      this.btnToggleNodes.addEventListener('click', () => this._toggleNodes());
    }
    document.querySelectorAll('.hud-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const act = btn.dataset.act;
        if (act === 'm1') this._setMaterialMode(1);
        else if (act === 'm2') this._setMaterialMode(2);
        else if (act === 'm3') this._setMaterialMode(3);
        else if (act === 'm4') this._setMaterialMode(4);
        else if (act === 'live') this._toggleLiveDemo();
        else if (act === 'probe') this._triggerManualProbe();
        else if (act === 'nodes') this._toggleNodes();
        else if (act === 'next') this._requestNextExit();
        else if (act === 'theme') this._toggleTheme();
        else if (act === 'freeze') this._toggleFreeze();
        else if (act === 'png') this._exportPNG();
        else if (act === 'stl') this._exportSTL();
      });
    });
  }

  _resize() {
    const w = window.innerWidth;
    const h = window.innerHeight;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);

    const dpr = Math.min(window.devicePixelRatio, 2);
    this.labelCanvas.width = Math.floor(w * dpr);
    this.labelCanvas.height = Math.floor(h * dpr);
    this.labelCanvas.style.width = `${w}px`;
    this.labelCanvas.style.height = `${h}px`;
    this.labelCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  _onKeyDown(e) {
    if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
    const key = e.key.toLowerCase();

    if (key === '1') this._setMaterialMode(1);
    else if (key === '2') this._setMaterialMode(2);
    else if (key === '3') this._setMaterialMode(3);
    else if (key === '4') this._setMaterialMode(4);
    else if (key === 'm') this._toggleLiveDemo();
    else if (key === 'r') this._triggerManualProbe();
    else if (key === 't') this._toggleNodes();
    else if (key === 'i') this._toggleTheme();
    else if (key === 'h') this._toggleHud();
    else if (e.code === 'Space') {
      e.preventDefault();
      this._toggleFreeze();
    } else if (key === 'n') {
      this._requestNextExit();
    } else if (key === 's') {
      this._exportPNG();
    } else if (key === 'e') {
      this._exportSTL();
    }
  }

  _toggleLiveDemo() {
    if (this.sourceMode === 'live-browser') {
      this._stopLocalTimers();
      this._startWebMockFallback();
    } else {
      this._stopLocalTimers();
      this._startBrowserLiveProbe();
    }
  }

  _triggerManualProbe() {
    if (this.sourceMode !== 'live-browser') {
      this._stopLocalTimers();
      this._startBrowserLiveProbe();
      return;
    }
    this._runLiveProbeTick(true);
  }

  _stopLocalTimers() {
    if (this._webMockTimer) {
      clearInterval(this._webMockTimer);
      this._webMockTimer = null;
    }
    if (this.liveLoopTimer) {
      clearInterval(this.liveLoopTimer);
      this.liveLoopTimer = null;
    }
  }

  _toggleNodes() {
    this.nodesVisible = !this.nodesVisible;
    document.body.classList.toggle('nodes-hidden', !this.nodesVisible);
    const btn = document.querySelector('.hud-btn[data-act="nodes"]');
    if (btn) btn.classList.toggle('active', this.nodesVisible);
    this._pushLog(this.nodesVisible ? 'NODES_PANEL -> VISIBLE' : 'NODES_PANEL -> HIDDEN');
  }

  _setMaterialMode(mode) {
    this.materialMode = mode;
    this.latexMesh.visible = mode === 1;
    this.wireGroup.visible = mode === 2;
    this.membraneMesh.visible = mode === 3;
    this.chordsGroup.visible = mode === 3;
    this.earthMesh.visible = mode === 4;
    this.hudMode.textContent = MODE_LABELS[mode];
    document.querySelectorAll('.hud-btn[data-act^="m"]').forEach((b) => {
      b.classList.toggle('active', b.dataset.act === `m${mode}`);
    });
    this._pushLog(`MAT_MODE -> ${MODE_LABELS[mode]}`);
  }

  _toggleTheme() {
    this.themeName = this.themeName === 'dark' ? 'light' : 'dark';
    document.body.classList.toggle('theme-light', this.themeName === 'light');
    document.body.classList.toggle('theme-dark', this.themeName === 'dark');

    const theme = THEMES[this.themeName];
    this.scene.background.setHex(theme.bg);
    this.latexMaterial.color.setHex(theme.latex);
    this.shaderUniforms.uInnerColor.value.copy(theme.inner);
    this.wireMaterial.color.setHex(theme.wire);
    this.occluderMaterial.color.setHex(theme.occluder);
    this.membraneMaterial.color.setHex(theme.membrane);
    this._pushLog(`THEME -> ${this.themeName.toUpperCase()}`);
  }

  _toggleHud() {
    this.hudVisible = !this.hudVisible;
    document.body.classList.toggle('hud-hidden', !this.hudVisible);
  }

  _toggleFreeze() {
    this.frozen = !this.frozen;
    this.freezeIndicator.classList.toggle('hidden', !this.frozen);
    const btn = document.querySelector('.hud-btn[data-act="freeze"]');
    if (btn) btn.classList.toggle('active', this.frozen);
    this._pushLog(this.frozen ? 'PHYSICS -> FROZEN' : 'PHYSICS -> LIVE');
  }

  _requestNextExit() {
    if (this.webMock) {
      this._handleTelemetryFrame(this.webMock.nextFrame(true));
      return;
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ cmd: 'next_exit' }));
      this._pushLog('CMD -> NEXT_EXIT');
    }
  }

  _exportPNG() {
    this.renderer.render(this.scene, this.camera);
    const dataUrl = this.renderer.domElement.toDataURL('image/png');
    const a = document.createElement('a');
    a.href = dataUrl;
    a.download = `folded-sphere-${this.physics.activeExit.id}-${this.latestTick}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    this._pushLog(`EXPORT -> PNG (TICK ${this.latestTick})`);
  }

  _exportSTL() {
    const exporter = new STLExporter();
    const exportGeo = this.physics.buildExportGeometry();
    const exportMesh = new THREE.Mesh(exportGeo);
    const stlBuffer = exporter.parse(exportMesh, { binary: true });
    exportGeo.dispose();

    const blob = new Blob([stlBuffer], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `folded-sphere-${this.physics.activeExit.id}-${this.latestTick}.stl`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    this._pushLog(`EXPORT -> STL (${Math.round(blob.size / 1024)} KB)`);
  }

  _pushLog(text) {
    const now = new Date();
    const ts = now.toISOString().slice(11, 19);
    this.logs.unshift(`${ts}  ${text}`);
    if (this.logs.length > 5) this.logs.length = 5;

    this.hudLogList.innerHTML = '';
    for (const line of this.logs) {
      const li = document.createElement('li');
      li.textContent = line;
      this.hudLogList.appendChild(li);
    }
  }

  async _runLiveProbeTick(forceExitCheck = false) {
    if (this.isProbing || !this.liveProber) return;
    this.isProbing = true;
    this.hudSource.textContent = 'PROBING...';
    try {
      const frame = await this.liveProber.probeFrame(forceExitCheck);
      if (this.sourceMode === 'live-browser') {
        this._handleTelemetryFrame(frame);
      }
    } catch (err) {
      console.error('Live browser probe error:', err);
    } finally {
      this.isProbing = false;
    }
  }

  _startBrowserLiveProbe() {
    this._stopLocalTimers();
    this.webMock = null;
    this.sourceMode = 'live-browser';
    if (!this.liveProber) this.liveProber = new BrowserLiveProber(2800);
    if (this.btnLiveMode) {
      this.btnLiveMode.textContent = '[M] LIVE';
      this.btnLiveMode.classList.add('active');
    }
    this._pushLog('LIVE BROWSER PROBE -> MEASURING YOUR NETWORK');
    this._runLiveProbeTick(true);
    this.liveLoopTimer = setInterval(() => {
      if (!this.frozen && this.sourceMode === 'live-browser') {
        this._runLiveProbeTick(false);
      }
    }, 4500);
  }

  _startWebMockFallback() {
    this._stopLocalTimers();
    this.sourceMode = 'mock-web';
    this.webMock = new WebMockProber();
    if (this.btnLiveMode) {
      this.btnLiveMode.textContent = '[M] DEMO';
      this.btnLiveMode.classList.remove('active');
    }
    this._pushLog('DEMO MODE -> IN-BROWSER SIMULATION');
    this._handleTelemetryFrame(this.webMock.nextFrame(false));
    this._handleTelemetryFrame(this.webMock.nextFrame(false));
    this._webMockTimer = setInterval(() => {
      if (!this.frozen && this.sourceMode === 'mock-web') {
        this._handleTelemetryFrame(this.webMock.nextFrame(false));
      }
    }, 1000);
  }

  _connectWebSocket(useSameOriginFallback = false) {
    const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const host = window.location.hostname || 'localhost';
    const isLocal = host === 'localhost' || host === '127.0.0.1';

    // On static hosts (GitHub Pages, Vercel, file://), launch real BrowserLiveProber immediately!
    if (!isLocal && (host.endsWith('.vercel.app') || host.endsWith('.github.io') || window.location.protocol === 'file:')) {
      this._startBrowserLiveProbe();
      return;
    }

    const wsUrl = (!isLocal || useSameOriginFallback)
      ? `${proto}://${window.location.host}/ws`
      : `${proto}://${host}:8765`;

    const ws = new WebSocket(wsUrl);
    this.ws = ws;
    let opened = false;

    const fallbackTimer = setTimeout(() => {
      if (!opened && this.sourceMode !== 'ws') {
        ws.close();
        this._startBrowserLiveProbe();
      }
    }, 1800);

    ws.addEventListener('open', () => {
      opened = true;
      this.sourceMode = 'ws';
      clearTimeout(fallbackTimer);
      this._pushLog(`WS CONNECTED -> ${wsUrl}`);
    });

    ws.addEventListener('message', (event) => {
      try {
        const frame = JSON.parse(event.data);
        this._handleTelemetryFrame(frame);
      } catch (err) {
        console.error('Malformed telemetry frame:', err);
      }
    });

    ws.addEventListener('close', () => {
      clearTimeout(fallbackTimer);
      if (this.sourceMode !== 'ws' && !opened) {
        if (!useSameOriginFallback && isLocal) {
          this._connectWebSocket(true);
          return;
        }
        this._startBrowserLiveProbe();
        return;
      }
      if (this.sourceMode !== 'ws') return;
      this.hudSource.textContent = 'RECONNECTING';
      this._pushLog('WS CLOSED — RETRY 2S');
      setTimeout(() => this._connectWebSocket(useSameOriginFallback), 2000);
    });

    ws.addEventListener('error', () => {
      ws.close();
    });
  }

  _handleTelemetryFrame(frame) {
    this.latestTick = frame.tick || this.latestTick + 1;
    this.physics.applyTelemetry(frame);

    const ex = frame.active_exit;
    this.hudExit.textContent = `${ex.id} (${ex.asn})`;
    if (this.hudCoord) this.hudCoord.textContent = formatLatLon(ex.lat, ex.lon);
    this.hudSource.textContent = frame.mode === 'live-browser'
      ? 'LIVE (BROWSER)'
      : String(frame.mode || 'DEMO').toUpperCase();

    const stats = this.physics.stats;
    if (this.hudReachable) this.hudReachable.textContent = `${stats.reachableCount}/${stats.totalCount || 19}`;
    this.hudAvgRtt.textContent = stats.avgRtt !== null ? `${stats.avgRtt.toFixed(1)} ms` : '-- ms';
    if (this.hudDetour) this.hudDetour.textContent = stats.avgDetour !== null ? `${stats.avgDetour.toFixed(1)}x` : '--';
    this.hudVoids.textContent = String(stats.repelledCount ?? 0);
    this._renderNodesTable();

    const disconnected = (stats.allNodes || []).filter((n) => n.isDisconnected);
    if (ex.switched || this.latestTick === 1) {
      this._pushLog(`EXIT DETECTED -> ${ex.id} ${ex.asn} (${formatLatLon(ex.lat, ex.lon)})`);
      this.desiredCameraDir = this.physics.activeExit.vec.clone().normalize();
      this.cameraBiasTimer = 2.6;
    } else if (disconnected.length > 0 && this.latestTick % 3 === 0) {
      const d = disconnected[0];
      this._pushLog(`NO LINK ${d.id} -> ${d.status} (REPEL + MIST)`);
    } else if (stats.topPinches.length > 0 && this.latestTick % 2 === 0) {
      const p = stats.topPinches[0];
      this._pushLog(`PULL ${p.id}->${ex.id} ${p.rtt_ms.toFixed(1)}ms (${p.dist_km}km)`);
    }
  }

  _renderNodesTable() {
    if (!this.nodesTbody) return;
    const list = [...(this.physics.stats.allNodes || [])].sort((a, b) => {
      if (a.isExit !== b.isExit) return a.isExit ? -1 : 1;
      return (b.foldStrength || 0) - (a.foldStrength || 0);
    });
    this.nodesTbody.innerHTML = '';
    for (const nd of list) {
      const tr = document.createElement('tr');
      if (nd.isExit) tr.className = 'is-exit';
      else if (nd.isDisconnected || nd.rtt_ms === null) tr.className = 'is-void';

      const rttTxt = nd.rtt_ms !== null ? `${Math.round(nd.rtt_ms)}ms` : nd.status;
      let dispTxt;
      if (nd.isExit) dispTxt = 'ANCHOR';
      else if (nd.isDisconnected) dispTxt = 'PUSH +100%';
      else if (nd.foldStrength >= 0) dispTxt = `PULL ${Math.round(nd.foldStrength * 100)}%`;
      else dispTxt = `PUSH +${Math.round(Math.abs(nd.foldStrength) * 100)}%`;

      tr.innerHTML = `<td>${nd.id}</td><td>${nd.ip}</td><td>${nd.dist_km}k</td><td>${rttTxt}</td><td>${dispTxt}</td>`;
      tr.addEventListener('mouseenter', () => { this.hoveredNodeId = nd.id; });
      tr.addEventListener('mouseleave', () => { if (this.hoveredNodeId === nd.id) this.hoveredNodeId = null; });
      this.nodesTbody.appendChild(tr);
    }
  }

  _updateCameraMotion(dt) {
    const now = performance.now();
    const idleMs = now - this.lastInteractionTs;
    const dist = this.camera.position.length();

    // Smoothly orient toward new active_exit hemisphere when switched (if not dragging)
    if (!this.isUserDragging && this.desiredCameraDir && this.cameraBiasTimer > 0 && idleMs > 2500) {
      this.cameraBiasTimer -= dt;
      const targetPos = this.desiredCameraDir.clone().multiplyScalar(dist);
      targetPos.y = THREE.MathUtils.clamp(targetPos.y, -dist * 0.55, dist * 0.55);
      targetPos.setLength(dist);
      this.camera.position.lerp(targetPos, Math.min(1.0, dt * 1.6));
      if (this.camera.position.lengthSq() > 1e-4) {
        this.camera.position.setLength(dist);
      }
    } else if (!this.isUserDragging && idleMs > 8000) {
      const angle = dt * 0.085;
      const cosA = Math.cos(angle);
      const sinA = Math.sin(angle);
      const x = this.camera.position.x;
      const z = this.camera.position.z;
      this.camera.position.x = x * cosA - z * sinA;
      this.camera.position.z = x * sinA + z * cosA;
    }

    this.controls.update();
  }

  _drawCallouts() {
    const ctx = this.labelCtx;
    const w = window.innerWidth;
    const h = window.innerHeight;
    ctx.clearRect(0, 0, w, h);

    if (!this.hudVisible) return;

    const theme = THEMES[this.themeName];
    const camDir = this.camera.position.clone().normalize();
    const surfacePos = new THREE.Vector3();
    const projected = new THREE.Vector3();

    // Draw all 19 deformed surface coordinate anchors (toggleable via T / H)
    if (this.nodesVisible) {
      for (const nd of this.physics.stats.allNodes || []) {
        this.physics.getDeformedPointForUnitVec(nd.vec, surfacePos);
        const facing = surfacePos.clone().normalize().dot(camDir);
        if (facing < -0.05 && nd.id !== this.hoveredNodeId) continue;

        projected.copy(surfacePos).project(this.camera);
        const sx = (projected.x * 0.5 + 0.5) * w;
        const sy = (-projected.y * 0.5 + 0.5) * h;

        const isHovered = nd.id === this.hoveredNodeId;
        ctx.save();
        ctx.strokeStyle = isHovered ? theme.labelText : theme.labelLine;
        ctx.fillStyle = isHovered ? theme.labelText : theme.labelMuted;
        ctx.lineWidth = isHovered ? 1.5 : 1;

        if (nd.isExit) {
          ctx.beginPath(); ctx.arc(sx, sy, 5.5, 0, Math.PI * 2); ctx.stroke();
        } else if (nd.isDisconnected) {
          // Diamond marker for repelled disconnected peak
          ctx.beginPath();
          ctx.moveTo(sx, sy - 4.5); ctx.lineTo(sx + 4.5, sy);
          ctx.lineTo(sx, sy + 4.5); ctx.lineTo(sx - 4.5, sy);
          ctx.closePath(); ctx.stroke();
        } else {
          const r = isHovered ? 5 : 3;
          ctx.beginPath();
          ctx.moveTo(sx - r, sy); ctx.lineTo(sx + r, sy);
          ctx.moveTo(sx, sy - r); ctx.lineTo(sx, sy + r);
          ctx.stroke();
        }
        ctx.restore();
      }
    }

    const items = [];
    const seen = new Set();

    const ex = this.physics.activeExit;
    if (ex && ex.vec) {
      seen.add(ex.id);
      items.push({ unitVec: ex.vec, text: `${ex.id} [EXIT]`, force: true });
    }

    const sortedAll = [...(this.physics.stats.allNodes || [])].sort((a, b) => Math.abs(b.foldStrength || 0) - Math.abs(a.foldStrength || 0));
    for (const nd of sortedAll) {
      if (seen.has(nd.id)) continue;
      seen.add(nd.id);
      let label;
      if (nd.id === this.hoveredNodeId) label = `${nd.id} · ${nd.ip}`;
      else if (nd.isDisconnected || nd.rtt_ms === null) label = `${nd.id} · NO LINK`;
      else label = `${nd.id} · ${Math.round(nd.rtt_ms)}ms`;
      items.push({
        unitVec: nd.vec,
        text: label,
        force: nd.id === this.hoveredNodeId || Math.abs(nd.foldStrength || 0) > 0.25,
      });
    }

    ctx.font = '10.5px "JetBrains Mono", "IBM Plex Mono", Menlo, Consolas, monospace';
    ctx.textBaseline = 'middle';
    const placedBoxes = [];

    for (const item of items) {
      this.physics.getDeformedPointForUnitVec(item.unitVec, surfacePos);
      // Use deformed surface direction so dragged nodes arriving near exit stay labeled!
      const deformedDir = surfacePos.clone().normalize();
      if (!item.force && deformedDir.dot(camDir) < 0.05) continue;
      if (item.force && deformedDir.dot(camDir) < -0.15) continue;

      projected.copy(surfacePos).project(this.camera);

      const sx = (projected.x * 0.5 + 0.5) * w;
      const sy = (-projected.y * 0.5 + 0.5) * h;

      // Radial outward offset for crisp leader line
      const dx = sx - w * 0.5;
      const dy = sy - h * 0.5;
      const len = Math.hypot(dx, dy) || 1;
      const ux = dx / len;
      const uy = dy / len;

      let lx = sx + ux * 46;
      let ly = sy + uy * 34;

      const textW = ctx.measureText(item.text).width;
      const boxW = textW + 12;
      const boxH = 19;

      // Avoid overlapping labels (3 passes)
      for (let pass = 0; pass < 3; pass++) {
        for (const prev of placedBoxes) {
          if (Math.abs(lx - prev.x) < (boxW + prev.w) * 0.5 + 5 && Math.abs(ly - prev.y) < boxH + 3) {
            ly += ly >= prev.y ? boxH + 5 : -(boxH + 5);
          }
        }
      }

      lx = THREE.MathUtils.clamp(lx, boxW * 0.5 + 14, w - boxW * 0.5 - 14);
      ly = THREE.MathUtils.clamp(ly, boxH * 0.5 + 14, h - boxH * 0.5 - 14);
      placedBoxes.push({ x: lx, y: ly, w: boxW, h: boxH });

      // Anchor point on surface
      ctx.fillStyle = theme.labelText;
      ctx.beginPath();
      ctx.arc(sx, sy, 2.2, 0, Math.PI * 2);
      ctx.fill();

      // Hairline leader line
      const edgeX = lx + (sx < lx ? -boxW * 0.5 : boxW * 0.5);
      ctx.strokeStyle = theme.labelLine;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      ctx.lineTo(edgeX, ly);
      ctx.stroke();

      // Monospace callout box
      ctx.fillStyle = theme.labelBg;
      ctx.fillRect(lx - boxW * 0.5, ly - boxH * 0.5, boxW, boxH);
      ctx.strokeStyle = theme.labelBorder;
      ctx.strokeRect(lx - boxW * 0.5 + 0.5, ly - boxH * 0.5 + 0.5, boxW - 1, boxH - 1);

      ctx.fillStyle = theme.labelText;
      ctx.fillText(item.text, lx - textW * 0.5, ly + 0.5);
    }
  }

  _animate() {
    requestAnimationFrame(() => this._animate());

    const now = performance.now();
    const dt = (now - this.lastFrameTime) / 1000;
    this.lastFrameTime = now;

    if (!this.frozen) {
      this.physics.step(dt);
    }

    this._updateInternalChords();
    this._updateCameraMotion(Math.min(dt, 0.05));
    this.renderer.render(this.scene, this.camera);
    this._drawCallouts();
  }
}

window.addEventListener('DOMContentLoaded', () => {
  window.__foldedSphere = new FoldedSphereApp();
});
