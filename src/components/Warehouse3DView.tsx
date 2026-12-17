import React, { useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { Eye, EyeOff, Plus, RotateCcw } from 'lucide-react';
import type { Asset, Gateway, Zone } from '../types/index.js';

export type CameraPresetKey = 'isometric' | 'top' | 'aisle' | 'dispatch' | 'front';

interface CameraPreset {
  key: CameraPresetKey;
  label: string;
  position: [number, number, number];
  target: [number, number, number];
}

const CAMERA_PRESETS: CameraPreset[] = [
  { key: 'isometric', label: 'Isometric', position: [14.5, 11.2, 14.5], target: [0, 0.7, 0] },
  { key: 'top', label: 'Top-Down', position: [0.01, 18.5, 0.01], target: [0, 0, 0] },
  { key: 'aisle', label: 'Aisle Cam', position: [-14.2, 4.4, 0.2], target: [2.5, 1.0, 0.2] },
  { key: 'dispatch', label: 'Dispatch Side', position: [13.5, 9.2, -13.0], target: [0.5, 0.7, 0] },
  { key: 'front', label: 'Front Angle', position: [0, 8.8, 17.2], target: [0, 0.7, 0] },
];

// Warehouse physical dimensions in Three.js world units (centered at 0,0,0)
const WH_LEN = 18; // X: -9 .. +9 (Receiving -> Storage -> Dispatch)
const WH_DEP = 10.5; // Z: -5.25 .. +5.25
const WALL_H = 3.2;

// Bay slots inside each zone so carts sit clearly in aisles & staging bays without overlapping
const BAY_SLOTS: Array<{ xFrac: number; zPos: number }> = [
  { xFrac: 0.45, zPos: 0.15 }, // Main aisle center
  { xFrac: 0.68, zPos: 3.15 }, // Front-right staging
  { xFrac: 0.26, zPos: 3.05 }, // Front-left staging
  { xFrac: 0.75, zPos: -0.25 }, // Main aisle right
  { xFrac: 0.28, zPos: -2.45 }, // Back-left bay
  { xFrac: 0.66, zPos: -2.35 }, // Back-right bay
];

// Pre-allocated math helpers outside render loop
const _projVec = new THREE.Vector3();
const _targetPos = new THREE.Vector3();
const _targetLook = new THREE.Vector3();
const _cartTarget = new THREE.Vector3();

function detectSoftwareWebGL(): boolean {
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    if (!gl) return true;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
    const gpu = String(gl.getParameter(param) || '');
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
  } catch {
    return true;
  }
}

function disposeObject3D(root: THREE.Object3D) {
  root.traverse((obj) => {
    if (obj instanceof THREE.Mesh || obj instanceof THREE.Line) {
      obj.geometry?.dispose();
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const m of mats) {
        if (m) m.dispose();
      }
    }
  });
}

function zoneFloorColor(type: Zone['zone_type']): number {
  if (type === 'Receiving') return 0xd8e6f4;
  if (type === 'Dispatch') return 0xdcedea;
  if (type === 'Storage') return 0xe6edf5;
  return 0xefede8;
}

function buildRackGroup(width: number, depth: number): THREE.Group {
  const group = new THREE.Group();
  const steelMat = new THREE.MeshStandardMaterial({ color: 0x475569, metalness: 0.65, roughness: 0.35 });
  const shelfMat = new THREE.MeshStandardMaterial({ color: 0x0ea5e9, metalness: 0.25, roughness: 0.45 });
  const boxMatA = new THREE.MeshStandardMaterial({ color: 0xd99b66, roughness: 0.85, metalness: 0.02 });
  const boxMatB = new THREE.MeshStandardMaterial({ color: 0xc5834b, roughness: 0.88, metalness: 0.02 });

  const postGeo = new THREE.BoxGeometry(0.08, 2.05, 0.08);
  const xs = [-width / 2 + 0.06, width / 2 - 0.06];
  const zs = [-depth / 2 + 0.06, depth / 2 - 0.06];
  for (const px of xs) {
    for (const pz of zs) {
      const post = new THREE.Mesh(postGeo, steelMat);
      post.position.set(px, 1.025, pz);
      post.castShadow = true;
      post.receiveShadow = true;
      group.add(post);
    }
  }

  const shelfGeo = new THREE.BoxGeometry(width, 0.07, depth);
  const levels = [0.55, 1.38];
  levels.forEach((ly, lvlIdx) => {
    const shelf = new THREE.Mesh(shelfGeo, shelfMat);
    shelf.position.set(0, ly, 0);
    shelf.castShadow = true;
    shelf.receiveShadow = true;
    group.add(shelf);

    // 2 cartons per shelf
    const bw = width * 0.34;
    const bd = depth * 0.68;
    const bh1 = lvlIdx === 0 ? 0.5 : 0.45;
    const bh2 = lvlIdx === 0 ? 0.44 : 0.52;
    const b1 = new THREE.Mesh(new THREE.BoxGeometry(bw, bh1, bd), lvlIdx % 2 === 0 ? boxMatA : boxMatB);
    b1.position.set(-width * 0.22, ly + 0.035 + bh1 / 2, 0);
    b1.castShadow = true;
    group.add(b1);

    const b2 = new THREE.Mesh(new THREE.BoxGeometry(bw * 0.94, bh2, bd * 0.92), lvlIdx % 2 === 0 ? boxMatB : boxMatA);
    b2.position.set(width * 0.22, ly + 0.035 + bh2 / 2, 0);
    b2.castShadow = true;
    group.add(b2);
  });

  return group;
}

function buildPalletStackGroup(): THREE.Group {
  const group = new THREE.Group();
  const woodMat = new THREE.MeshStandardMaterial({ color: 0xb48a5a, roughness: 0.9, metalness: 0.0 });
  const boxMat = new THREE.MeshStandardMaterial({ color: 0xe0a96d, roughness: 0.84, metalness: 0.02 });
  const boxDarkMat = new THREE.MeshStandardMaterial({ color: 0xc2834b, roughness: 0.86, metalness: 0.02 });

  const pallet = new THREE.Mesh(new THREE.BoxGeometry(0.95, 0.1, 0.85), woodMat);
  pallet.position.y = 0.05;
  pallet.castShadow = true;
  pallet.receiveShadow = true;
  group.add(pallet);

  const b1 = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.42, 0.38), boxMat);
  b1.position.set(-0.21, 0.31, -0.18);
  b1.castShadow = true;
  group.add(b1);

  const b2 = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.36, 0.42), boxDarkMat);
  b2.position.set(0.22, 0.28, 0.16);
  b2.castShadow = true;
  group.add(b2);

  const b3 = new THREE.Mesh(new THREE.BoxGeometry(0.38, 0.32, 0.36), boxMat);
  b3.position.set(-0.14, 0.68, -0.1);
  b3.castShadow = true;
  group.add(b3);

  return group;
}

function buildPackingStationGroup(): THREE.Group {
  const group = new THREE.Group();
  const legMat = new THREE.MeshStandardMaterial({ color: 0x475569, metalness: 0.7, roughness: 0.3 });
  const topMat = new THREE.MeshStandardMaterial({ color: 0xf1f5f9, roughness: 0.55, metalness: 0.1 });
  const parcelMat = new THREE.MeshStandardMaterial({ color: 0xd99b66, roughness: 0.85, metalness: 0.02 });

  const legGeo = new THREE.CylinderGeometry(0.035, 0.035, 0.75, 10);
  for (const lx of [-0.55, 0.55]) {
    for (const lz of [-0.32, 0.32]) {
      const leg = new THREE.Mesh(legGeo, legMat);
      leg.position.set(lx, 0.375, lz);
      leg.castShadow = true;
      group.add(leg);
    }
  }

  const top = new THREE.Mesh(new THREE.BoxGeometry(1.3, 0.07, 0.8), topMat);
  top.position.y = 0.785;
  top.castShadow = true;
  top.receiveShadow = true;
  group.add(top);

  const parcel = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.28, 0.34), parcelMat);
  parcel.position.set(-0.15, 0.96, 0.05);
  parcel.castShadow = true;
  group.add(parcel);

  return group;
}

function buildGatewayNodeGroup(statusColorHex: number, isOnline: boolean): THREE.Group {
  const group = new THREE.Group();
  const bodyMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.35, metalness: 0.15 });
  const darkMat = new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.4, metalness: 0.7 });
  const ledMat = new THREE.MeshStandardMaterial({
    color: statusColorHex,
    emissive: statusColorHex,
    emissiveIntensity: isOnline ? 0.9 : 0.35,
    roughness: 0.25,
  });

  const housing = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.18, 0.22), bodyMat);
  housing.castShadow = true;
  group.add(housing);

  const antGeo = new THREE.CylinderGeometry(0.015, 0.018, 0.28, 8);
  const antL = new THREE.Mesh(antGeo, darkMat);
  antL.position.set(-0.16, 0.2, 0);
  group.add(antL);

  const antR = new THREE.Mesh(antGeo, darkMat);
  antR.position.set(0.16, 0.2, 0);
  group.add(antR);

  const led = new THREE.Mesh(new THREE.SphereGeometry(0.055, 12, 12), ledMat);
  led.position.set(0, 0, 0.12);
  group.add(led);

  return group;
}

interface CartVisualHandle {
  group: THREE.Group;
  chassisMat: THREE.MeshStandardMaterial;
  trimMat: THREE.MeshStandardMaterial;
  pulseRing: THREE.Mesh;
  pulseMat: THREE.MeshBasicMaterial;
  targetPos: THREE.Vector3;
  stale: boolean;
  isAnomaly: boolean;
}

function buildCartGroup(): CartVisualHandle {
  const group = new THREE.Group();

  const wheelMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.75, metalness: 0.2 });
  const frameMat = new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.4, metalness: 0.75 });
  const chassisMat = new THREE.MeshStandardMaterial({ color: 0x0d597c, roughness: 0.38, metalness: 0.18 });
  const trimMat = new THREE.MeshStandardMaterial({ color: 0x4dc0eb, roughness: 0.35, metalness: 0.2 });
  const cargoMat = new THREE.MeshStandardMaterial({ color: 0xe2a86b, roughness: 0.85, metalness: 0.02 });
  const tapeMat = new THREE.MeshStandardMaterial({ color: 0xfef3c7, roughness: 0.6, metalness: 0.05 });

  // 4 caster wheels resting cleanly at y = 0
  const wheelGeo = new THREE.CylinderGeometry(0.075, 0.075, 0.05, 14);
  wheelGeo.rotateZ(Math.PI / 2);
  for (const wx of [-0.32, 0.32]) {
    for (const wz of [-0.24, 0.24]) {
      const wheel = new THREE.Mesh(wheelGeo, wheelMat);
      wheel.position.set(wx, 0.075, wz);
      wheel.castShadow = true;
      group.add(wheel);
    }
  }

  // Lower deck chassis
  const deck = new THREE.Mesh(new THREE.BoxGeometry(0.84, 0.08, 0.62), frameMat);
  deck.position.y = 0.18;
  deck.castShadow = true;
  deck.receiveShadow = true;
  group.add(deck);

  // Colored cart body tray
  const body = new THREE.Mesh(new THREE.BoxGeometry(0.78, 0.26, 0.56), chassisMat);
  body.position.y = 0.35;
  body.castShadow = true;
  body.receiveShadow = true;
  group.add(body);

  // Top bumper rim
  const rim = new THREE.Mesh(new THREE.BoxGeometry(0.82, 0.045, 0.6), trimMat);
  rim.position.y = 0.49;
  group.add(rim);

  // Push handle bars
  const handlePostGeo = new THREE.CylinderGeometry(0.02, 0.02, 0.42, 10);
  for (const hz of [-0.22, 0.22]) {
    const hp = new THREE.Mesh(handlePostGeo, frameMat);
    hp.position.set(-0.4, 0.66, hz);
    hp.castShadow = true;
    group.add(hp);
  }
  const crossbar = new THREE.Mesh(new THREE.CylinderGeometry(0.022, 0.022, 0.48, 10), frameMat);
  crossbar.rotation.x = Math.PI / 2;
  crossbar.position.set(-0.4, 0.87, 0);
  crossbar.castShadow = true;
  group.add(crossbar);

  // Cargo box sitting inside tray
  const cargo = new THREE.Mesh(new THREE.BoxGeometry(0.52, 0.32, 0.4), cargoMat);
  cargo.position.set(0.04, 0.64, 0);
  cargo.castShadow = true;
  group.add(cargo);

  const tape = new THREE.Mesh(new THREE.BoxGeometry(0.53, 0.02, 0.08), tapeMat);
  tape.position.set(0.04, 0.805, 0);
  group.add(tape);

  // Floor contact pulse ring (for active BLE signal visualization)
  const pulseGeo = new THREE.RingGeometry(0.54, 0.66, 32);
  pulseGeo.rotateX(-Math.PI / 2);
  const pulseMat = new THREE.MeshBasicMaterial({
    color: 0x33a7d2,
    transparent: true,
    opacity: 0.45,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const pulseRing = new THREE.Mesh(pulseGeo, pulseMat);
  pulseRing.position.y = 0.028;
  group.add(pulseRing);

  return {
    group,
    chassisMat,
    trimMat,
    pulseRing,
    pulseMat,
    targetPos: new THREE.Vector3(),
    stale: false,
    isAnomaly: false,
  };
}

export interface Warehouse3DViewProps {
  zones: Zone[];
  gateways: Gateway[];
  assets: Asset[];
  dataMode: 'LIVE' | 'DEMO';
  selectedAssetId: string | null;
  focusedZoneId: 'ALL' | number;
  onSelectAsset: (id: string) => void;
  onSelectZone: (zoneId: 'ALL' | number) => void;
  onOpenZoneModal?: (zone: Zone) => void;
}

export const Warehouse3DView: React.FC<Warehouse3DViewProps> = ({
  zones,
  gateways,
  assets,
  dataMode,
  selectedAssetId,
  focusedZoneId,
  onSelectAsset,
  onSelectZone,
  onOpenZoneModal,
}) => {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const staticLayoutRef = useRef('');
  const [cameraPreset, setCameraPreset] = useState<CameraPresetKey>('isometric');
  const [hudCollapsed, setHudCollapsed] = useState(false);
  const [webglError, setWebglError] = useState<string | null>(null);

  // Latest callbacks & state in refs so WebGL scene never tears down on clicks/telemetry ticks
  const onSelectAssetRef = useRef(onSelectAsset);
  onSelectAssetRef.current = onSelectAsset;
  const onSelectZoneRef = useRef(onSelectZone);
  onSelectZoneRef.current = onSelectZone;
  const selectedAssetIdRef = useRef(selectedAssetId);
  selectedAssetIdRef.current = selectedAssetId;

  // Map from asset_id -> HTML button ref and zone_id -> HTML badge ref for zero-rerender 3D projection
  const assetLabelRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const zoneLabelRefs = useRef<Map<number, HTMLDivElement>>(new Map());

  const orderedZones = useMemo(
    () => [...zones].sort((a, b) => a.layout_x - b.layout_x || a.layout_y - b.layout_y || a.id - b.id),
    [zones]
  );
  const sortedAssets = useMemo(
    () => [...assets].sort((a, b) => a.asset_id.localeCompare(b.asset_id)),
    [assets]
  );

  const gatewayIdsFor = (g: Gateway) => (g.assigned_zone_ids?.length ? g.assigned_zone_ids : [g.assigned_zone_id]);
  const gatewaysForZone = (zoneId: number) => gateways.filter((g) => gatewayIdsFor(g).includes(zoneId));

  // Scene controller ref shared across data updates and camera preset triggers
  const sceneCtrlRef = useRef<{
    scene: THREE.Scene;
    camera: THREE.PerspectiveCamera;
    controls: OrbitControls;
    staticGroup: THREE.Group;
    cartsGroup: THREE.Group;
    cartHandles: Map<string, CartVisualHandle>;
    zoneAnchors: Map<number, THREE.Vector3>;
    requestRender: () => void;
    transitionCamera: (pos: [number, number, number], look: [number, number, number]) => void;
  } | null>(null);

  // 1. Initialize WebGL renderer, Studio lighting, RoomEnvironment, and OrbitControls once
  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    const isSoftwareGl = detectSoftwareWebGL();
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({
        antialias: !isSoftwareGl,
        powerPreference: 'high-performance',
      });
    } catch {
      setWebglError('3D WebGL view is unavailable in this browser context.');
      return;
    }

    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    renderer.setPixelRatio(isSoftwareGl ? 1 : Math.min(window.devicePixelRatio || 1, 2));
    renderer.shadowMap.enabled = !isSoftwareGl;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.domElement.style.display = 'block';
    renderer.domElement.style.width = '100%';
    renderer.domElement.style.height = '100%';
    container.innerHTML = '';
    container.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    const bgColor = 0xedf3f9;
    scene.background = new THREE.Color(bgColor);
    scene.fog = new THREE.Fog(bgColor, 28, 52);

    const width = Math.max(container.clientWidth, 320);
    const height = Math.max(container.clientHeight, 320);
    const camera = new THREE.PerspectiveCamera(40, width / height, 0.2, 90);
    camera.position.set(...CAMERA_PRESETS[0].position);
    renderer.setSize(width, height);

    // Mandatory procedural RoomEnvironment for PBR steel & plastic speculars
    const pmrem = new THREE.PMREMGenerator(renderer);
    const envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environment = envTex;
    pmrem.dispose();

    // 3-point studio lighting rig
    const hemi = new THREE.HemisphereLight(0xf0f7ff, 0xcbd5e1, 0.72);
    hemi.position.set(0, 18, 0);
    scene.add(hemi);

    const keyLight = new THREE.DirectionalLight(0xfff8ee, 1.35);
    keyLight.position.set(11, 16, 10);
    keyLight.castShadow = !isSoftwareGl;
    keyLight.shadow.mapSize.set(1024, 1024);
    keyLight.shadow.camera.near = 1;
    keyLight.shadow.camera.far = 42;
    keyLight.shadow.camera.left = -13;
    keyLight.shadow.camera.right = 13;
    keyLight.shadow.camera.top = 10;
    keyLight.shadow.camera.bottom = -10;
    keyLight.shadow.bias = -0.0005;
    keyLight.shadow.normalBias = 0.02;
    scene.add(keyLight);

    const rimLight = new THREE.DirectionalLight(0xe0f2fe, 0.45);
    rimLight.position.set(-12, 9, -11);
    scene.add(rimLight);

    // Static ground plane outside warehouse
    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(80, 80),
      new THREE.MeshStandardMaterial({ color: bgColor, roughness: 0.95, metalness: 0.0 })
    );
    ground.rotation.x = -Math.PI / 2;
    ground.position.y = -0.34;
    ground.receiveShadow = true;
    scene.add(ground);

    const staticGroup = new THREE.Group();
    const cartsGroup = new THREE.Group();
    scene.add(staticGroup);
    scene.add(cartsGroup);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = !isSoftwareGl;
    controls.dampingFactor = 0.07;
    controls.minPolarAngle = 0.05;
    controls.maxPolarAngle = Math.PI / 2.15;
    controls.minDistance = 6.5;
    controls.maxDistance = 30;
    controls.target.set(...CAMERA_PRESETS[0].target);
    controls.update();

    const cartHandles = new Map<string, CartVisualHandle>();
    const zoneAnchors = new Map<number, THREE.Vector3>();

    let cameraTransitionActive = false;
    _targetPos.set(...CAMERA_PRESETS[0].position);
    _targetLook.set(...CAMERA_PRESETS[0].target);

    const cancelTransition = () => {
      cameraTransitionActive = false;
    };
    controls.addEventListener('start', cancelTransition);

    let disposed = false;
    let frameId = 0;
    let renderBusy = false;
    let renderDirty = false;
    let lastTime = performance.now();
    const prefersReducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

    const projectOverlays = () => {
      const w = container.clientWidth;
      const h = container.clientHeight;
      if (!w || !h) return;

      for (const [assetId, handle] of cartHandles) {
        const btn = assetLabelRefs.current.get(assetId);
        if (!btn) continue;
        _projVec.copy(handle.group.position);
        _projVec.y += 1.15;
        _projVec.project(camera);
        if (_projVec.z > 1 || _projVec.z < -1) {
          btn.style.opacity = '0';
          btn.style.pointerEvents = 'none';
        } else {
          const sx = (_projVec.x * 0.5 + 0.5) * w;
          const sy = (-_projVec.y * 0.5 + 0.5) * h;
          btn.style.opacity = '1';
          btn.style.pointerEvents = 'auto';
          btn.style.transform = `translate3d(${sx.toFixed(1)}px, ${sy.toFixed(1)}px, 0) translate(-50%, -100%)`;
        }
      }

      for (const [zoneId, anchor] of zoneAnchors) {
        const el = zoneLabelRefs.current.get(zoneId);
        if (!el) continue;
        _projVec.copy(anchor);
        _projVec.project(camera);
        if (_projVec.z > 1 || _projVec.z < -1) {
          el.style.opacity = '0';
          el.style.pointerEvents = 'none';
        } else {
          const sx = (_projVec.x * 0.5 + 0.5) * w;
          const sy = (-_projVec.y * 0.5 + 0.5) * h;
          el.style.opacity = '1';
          el.style.pointerEvents = 'auto';
          el.style.transform = `translate3d(${sx.toFixed(1)}px, ${sy.toFixed(1)}px, 0) translate(-50%, -100%)`;
        }
      }
    };

    const afterDraw = (cb: () => void) => {
      try {
        const gl = renderer.getContext() as WebGL2RenderingContext;
        if (!gl || typeof gl.fenceSync !== 'function') {
          frameId = window.setTimeout(cb, 80);
          return;
        }
        const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
        gl.flush();
        const poll = () => {
          if (disposed) return;
          const state = sync && gl.getSyncParameter(sync, gl.SYNC_STATUS);
          if (state === gl.UNSIGNALED) {
            frameId = window.setTimeout(poll, 5);
          } else {
            if (sync) gl.deleteSync(sync);
            frameId = window.setTimeout(cb, 80);
          }
        };
        frameId = window.setTimeout(poll, 5);
      } catch {
        frameId = window.setTimeout(cb, 80);
      }
    };

    const requestRender = () => {
      if (disposed) return;
      if (renderBusy) {
        renderDirty = true;
        return;
      }
      renderBusy = true;
      frameId = requestAnimationFrame((now) => {
        if (disposed) return;
        const delta = Math.min(0.1, Math.max(0.001, (now - lastTime) / 1000));
        lastTime = now;
        renderDirty = false;

        let needsMoreFrames = false;

        // Smooth camera preset / zone focus transition
        if (cameraTransitionActive) {
          const lambda = prefersReducedMotion ? 40 : 6.5;
          camera.position.x = THREE.MathUtils.damp(camera.position.x, _targetPos.x, lambda, delta);
          camera.position.y = THREE.MathUtils.damp(camera.position.y, _targetPos.y, lambda, delta);
          camera.position.z = THREE.MathUtils.damp(camera.position.z, _targetPos.z, lambda, delta);
          controls.target.x = THREE.MathUtils.damp(controls.target.x, _targetLook.x, lambda, delta);
          controls.target.y = THREE.MathUtils.damp(controls.target.y, _targetLook.y, lambda, delta);
          controls.target.z = THREE.MathUtils.damp(controls.target.z, _targetLook.z, lambda, delta);

          if (
            camera.position.distanceToSquared(_targetPos) < 0.002 &&
            controls.target.distanceToSquared(_targetLook) < 0.002
          ) {
            camera.position.copy(_targetPos);
            controls.target.copy(_targetLook);
            cameraTransitionActive = false;
          } else {
            needsMoreFrames = true;
          }
        }

        // Smooth cart movement between zone bays
        for (const [assetId, handle] of cartHandles) {
          const distSq = handle.group.position.distanceToSquared(handle.targetPos);
          if (distSq > 0.0005) {
            const k = prefersReducedMotion ? 40 : 5.5;
            handle.group.position.x = THREE.MathUtils.damp(handle.group.position.x, handle.targetPos.x, k, delta);
            handle.group.position.z = THREE.MathUtils.damp(handle.group.position.z, handle.targetPos.z, k, delta);
            // Face travel direction when gliding
            const dx = handle.targetPos.x - handle.group.position.x;
            const dz = handle.targetPos.z - handle.group.position.z;
            if (dx * dx + dz * dz > 0.001) {
              handle.group.rotation.y = Math.atan2(-dz, dx);
            }
            needsMoreFrames = true;
          }

          // Subtle ring highlight on selected or fresh cart
          const isSel = assetId === selectedAssetIdRef.current;
          if (!handle.stale && !prefersReducedMotion && !isSoftwareGl) {
            const phase = (now * 0.0025) % 1;
            const scale = isSel ? 1.15 + phase * 0.45 : 0.95 + phase * 0.35;
            handle.pulseRing.scale.set(scale, 1, scale);
            handle.pulseMat.opacity = (isSel ? 0.55 : 0.35) * (1 - phase * 0.75);
            needsMoreFrames = true;
          } else {
            handle.pulseRing.scale.setScalar(isSel ? 1.2 : 1.0);
            handle.pulseMat.opacity = handle.stale ? 0.12 : isSel ? 0.55 : 0.32;
          }
        }

        const changed = controls.update();
        if (changed) needsMoreFrames = true;

        renderer.render(scene, camera);
        projectOverlays();

        const done = () => {
          renderBusy = false;
          if (renderDirty || needsMoreFrames) {
            requestRender();
          }
        };

        if (isSoftwareGl) {
          afterDraw(done);
        } else {
          done();
        }
      });
    };

    const onControlsChange = () => requestRender();
    controls.addEventListener('change', onControlsChange);

    // Raycast click on 3D carts so users can click directly on any 3D cart mesh
    const raycaster = new THREE.Raycaster();
    const pointerNdc = new THREE.Vector2();
    let downX = 0;
    let downY = 0;
    const onPointerDown = (e: PointerEvent) => {
      downX = e.clientX;
      downY = e.clientY;
    };
    const onPointerUp = (e: PointerEvent) => {
      if (Math.hypot(e.clientX - downX, e.clientY - downY) > 6) return;
      const rect = renderer.domElement.getBoundingClientRect();
      pointerNdc.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      pointerNdc.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(pointerNdc, camera);
      const hits = raycaster.intersectObjects(cartsGroup.children, true);
      for (const hit of hits) {
        let cur: THREE.Object3D | null = hit.object;
        while (cur && !cur.userData?.assetId) {
          cur = cur.parent;
        }
        if (cur?.userData?.assetId) {
          onSelectAssetRef.current(String(cur.userData.assetId));
          return;
        }
      }
    };
    renderer.domElement.addEventListener('pointerdown', onPointerDown);
    renderer.domElement.addEventListener('pointerup', onPointerUp);

    const onContextLost = (e: Event) => {
      e.preventDefault();
      setWebglError('3D WebGL context lost. Switch to Zone list or reload.');
    };
    const onContextRestored = () => {
      setWebglError(null);
      requestRender();
    };
    renderer.domElement.addEventListener('webglcontextlost', onContextLost);
    renderer.domElement.addEventListener('webglcontextrestored', onContextRestored);

    const resizeObs = new ResizeObserver(() => {
      if (disposed) return;
      const nw = Math.max(container.clientWidth, 300);
      const nh = Math.max(container.clientHeight, 300);
      camera.aspect = nw / nh;
      camera.updateProjectionMatrix();
      renderer.setSize(nw, nh);
      requestRender();
    });
    resizeObs.observe(container);

    if (!isSoftwareGl) {
      try {
        renderer.compile(scene, camera);
      } catch {
        // Ignore non-fatal shader pre-warm issues
      }
    }

    sceneCtrlRef.current = {
      scene,
      camera,
      controls,
      staticGroup,
      cartsGroup,
      cartHandles,
      zoneAnchors,
      requestRender,
      transitionCamera: (pos, look) => {
        _targetPos.set(pos[0], pos[1], pos[2]);
        _targetLook.set(look[0], look[1], look[2]);
        cameraTransitionActive = true;
        requestRender();
      },
    };

    requestRender();

    return () => {
      disposed = true;
      cancelAnimationFrame(frameId);
      clearTimeout(frameId);
      resizeObs.disconnect();
      controls.removeEventListener('start', cancelTransition);
      controls.removeEventListener('change', onControlsChange);
      controls.dispose();
      renderer.domElement.removeEventListener('pointerdown', onPointerDown);
      renderer.domElement.removeEventListener('pointerup', onPointerUp);
      renderer.domElement.removeEventListener('webglcontextlost', onContextLost);
      renderer.domElement.removeEventListener('webglcontextrestored', onContextRestored);
      disposeObject3D(scene);
      envTex.dispose();
      renderer.dispose();
      sceneCtrlRef.current = null;
      staticLayoutRef.current = '';
    };
  }, []);

  // 2. Rebuild warehouse bays, walls, docks, racks, and gateway beacons when zones/gateways/focus change
  useEffect(() => {
    const ctrl = sceneCtrlRef.current;
    if (!ctrl) return;
    const { staticGroup, zoneAnchors, requestRender } = ctrl;
    const coverage = new Map<number, boolean>();
    for (const gateway of gateways) {
      const online = String(gateway.status).toUpperCase() === 'ONLINE';
      for (const id of gatewayIdsFor(gateway)) {
        if (id != null) coverage.set(id, online || coverage.get(id) === true);
      }
    }
    // Live polling replaces zone and gateway objects even when the scene has not changed.
    const layoutKey = JSON.stringify([focusedZoneId, orderedZones.map(({ id, zone_type }) => [
      id, zone_type, coverage.get(id),
    ])]);
    if (layoutKey === staticLayoutRef.current) return;

    disposeObject3D(staticGroup);
    staticGroup.clear();
    zoneAnchors.clear();

    // Concrete facility base slab
    const slab = new THREE.Mesh(
      new THREE.BoxGeometry(WH_LEN, 0.34, WH_DEP),
      new THREE.MeshStandardMaterial({ color: 0xcbd5e1, roughness: 0.88, metalness: 0.05 })
    );
    slab.position.set(0, -0.17, 0);
    slab.receiveShadow = true;
    staticGroup.add(slab);

    // Back wall (Z = -WH_DEP/2) & Left wall (X = -WH_LEN/2)
    const wallMat = new THREE.MeshStandardMaterial({ color: 0xbfcce0, roughness: 0.78, metalness: 0.1 });
    const backWall = new THREE.Mesh(new THREE.BoxGeometry(WH_LEN, WALL_H, 0.18), wallMat);
    backWall.position.set(0, WALL_H / 2, -WH_DEP / 2 + 0.09);
    backWall.receiveShadow = true;
    backWall.castShadow = true;
    staticGroup.add(backWall);

    const leftWall = new THREE.Mesh(new THREE.BoxGeometry(0.18, WALL_H, WH_DEP), wallMat);
    leftWall.position.set(-WH_LEN / 2 + 0.09, WALL_H / 2, 0);
    leftWall.receiveShadow = true;
    leftWall.castShadow = true;
    staticGroup.add(leftWall);

    // Subtle cutaway front & right perimeter glass rails
    const glassMat = new THREE.MeshStandardMaterial({
      color: 0x94a3b8,
      transparent: true,
      opacity: 0.28,
      roughness: 0.25,
      depthWrite: false,
    });
    const frontRim = new THREE.Mesh(new THREE.BoxGeometry(WH_LEN, 0.45, 0.08), glassMat);
    frontRim.position.set(0, 0.225, WH_DEP / 2 - 0.04);
    staticGroup.add(frontRim);

    const rightRim = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.45, WH_DEP), glassMat);
    rightRim.position.set(WH_LEN / 2 - 0.04, 0.225, 0);
    staticGroup.add(rightRim);

    // Wall columns
    const colMat = new THREE.MeshStandardMaterial({ color: 0x64748b, roughness: 0.5, metalness: 0.6 });
    const colGeo = new THREE.BoxGeometry(0.14, WALL_H + 0.06, 0.24);
    for (let i = 0; i <= 6; i++) {
      const cx = -WH_LEN / 2 + (WH_LEN / 6) * i;
      const col = new THREE.Mesh(colGeo, colMat);
      col.position.set(cx, WALL_H / 2, -WH_DEP / 2 + 0.12);
      staticGroup.add(col);
    }

    // Continuous central Main Aisle roadway connecting every zone
    const aisleMat = new THREE.MeshStandardMaterial({
      color: 0xfef3d6,
      roughness: 0.9,
      metalness: 0.0,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    const aisle = new THREE.Mesh(new THREE.PlaneGeometry(WH_LEN - 0.6, 1.95), aisleMat);
    aisle.rotation.x = -Math.PI / 2;
    aisle.position.set(0, 0.022, 0);
    aisle.receiveShadow = true;
    staticGroup.add(aisle);

    // Dashed centerline markings down the Main Aisle
    const dashMat = new THREE.MeshBasicMaterial({ color: 0xd97706, transparent: true, opacity: 0.55 });
    const dashGeo = new THREE.PlaneGeometry(0.65, 0.07);
    for (let dx = -WH_LEN / 2 + 0.8; dx < WH_LEN / 2 - 0.6; dx += 1.25) {
      const dash = new THREE.Mesh(dashGeo, dashMat);
      dash.rotation.x = -Math.PI / 2;
      dash.position.set(dx, 0.025, 0);
      staticGroup.add(dash);
    }

    const bayCount = Math.max(1, orderedZones.length);
    const bayW = WH_LEN / bayCount;
    const dockDoorMat = new THREE.MeshStandardMaterial({ color: 0x64748b, roughness: 0.55, metalness: 0.45 });

    orderedZones.forEach((zone, idx) => {
      const xStart = -WH_LEN / 2 + idx * bayW;
      const xMid = xStart + bayW / 2;
      const isFocused = focusedZoneId === 'ALL' || focusedZoneId === zone.id;

      // Zone floor pad (offset +0.01 above concrete slab)
      const padMat = new THREE.MeshStandardMaterial({
        color: zoneFloorColor(zone.zone_type),
        roughness: 0.88,
        metalness: 0.02,
        transparent: !isFocused,
        opacity: isFocused ? 1 : 0.48,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -1,
      });
      const pad = new THREE.Mesh(new THREE.PlaneGeometry(bayW - 0.08, WH_DEP - 0.25), padMat);
      pad.rotation.x = -Math.PI / 2;
      pad.position.set(xMid, 0.012, 0);
      pad.receiveShadow = true;
      staticGroup.add(pad);

      // Dashed bay separator line between zones
      if (idx > 0) {
        const sep = new THREE.Mesh(
          new THREE.PlaneGeometry(0.06, WH_DEP - 0.4),
          new THREE.MeshBasicMaterial({ color: 0x94a3b8, transparent: true, opacity: 0.65 })
        );
        sep.rotation.x = -Math.PI / 2;
        sep.position.set(xStart, 0.018, 0);
        staticGroup.add(sep);
      }

      // Highlight trim around focused or active asset's zone
      if (focusedZoneId === zone.id) {
        const edgeMat = new THREE.LineBasicMaterial({ color: 0x33a7d2 });
        const rectPts = [
          new THREE.Vector3(xStart + 0.08, 0.04, -WH_DEP / 2 + 0.2),
          new THREE.Vector3(xStart + bayW - 0.08, 0.04, -WH_DEP / 2 + 0.2),
          new THREE.Vector3(xStart + bayW - 0.08, 0.04, WH_DEP / 2 - 0.2),
          new THREE.Vector3(xStart + 0.08, 0.04, WH_DEP / 2 - 0.2),
          new THREE.Vector3(xStart + 0.08, 0.04, -WH_DEP / 2 + 0.2),
        ];
        staticGroup.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(rectPts), edgeMat));
      }

      // Zone interior props
      if (zone.zone_type === 'Receiving') {
        for (const offset of [-bayW * 0.26, bayW * 0.24]) {
          const door = new THREE.Mesh(new THREE.BoxGeometry(1.5, 2.25, 0.08), dockDoorMat);
          door.position.set(xMid + offset, 1.125, -WH_DEP / 2 + 0.2);
          staticGroup.add(door);
        }
        const p1 = buildPalletStackGroup();
        p1.position.set(xStart + bayW * 0.24, 0, -3.1);
        staticGroup.add(p1);
        const p2 = buildPalletStackGroup();
        p2.position.set(xStart + bayW * 0.72, 0, 2.4);
        staticGroup.add(p2);
      } else if (zone.zone_type === 'Storage') {
        const rackW = Math.min(2.15, bayW * 0.36);
        const rackCoords: Array<[number, number]> = [
          [xStart + bayW * 0.26, -3.55],
          [xStart + bayW * 0.72, -3.55],
          [xStart + bayW * 0.28, -1.85],
          [xStart + bayW * 0.72, -1.85],
          [xStart + bayW * 0.28, 2.15],
          [xStart + bayW * 0.72, 2.15],
        ];
        for (const [rx, rz] of rackCoords) {
          const rack = buildRackGroup(rackW, 0.92);
          rack.position.set(rx, 0, rz);
          staticGroup.add(rack);
        }
      } else if (zone.zone_type === 'Dispatch') {
        for (const offset of [-bayW * 0.24, bayW * 0.26]) {
          const door = new THREE.Mesh(new THREE.BoxGeometry(1.5, 2.25, 0.08), dockDoorMat);
          door.position.set(xMid + offset, 1.125, -WH_DEP / 2 + 0.2);
          staticGroup.add(door);
        }
        const t1 = buildPackingStationGroup();
        t1.position.set(xStart + bayW * 0.3, 0, 2.35);
        staticGroup.add(t1);
        const t2 = buildPackingStationGroup();
        t2.position.set(xStart + bayW * 0.72, 0, 2.35);
        staticGroup.add(t2);
      } else {
        const rack = buildRackGroup(Math.min(2.0, bayW * 0.45), 0.9);
        rack.position.set(xMid, 0, -2.8);
        staticGroup.add(rack);
      }

      // Mounted BLE Gateway Antenna Node on back wall
      const isOnline = coverage.get(zone.id) === true;
      const isCovered = coverage.has(zone.id);
      const gwColor = isOnline ? 0x16a34a : isCovered ? 0xd97706 : 0x94a3b8;
      const gwMesh = buildGatewayNodeGroup(gwColor, isOnline);
      gwMesh.position.set(xMid, 2.65, -WH_DEP / 2 + 0.28);
      staticGroup.add(gwMesh);

      // Anchor point for floating HTML zone header chip above wall
      zoneAnchors.set(zone.id, new THREE.Vector3(xMid, 3.65, -WH_DEP / 2 + 0.25));
    });

    staticLayoutRef.current = layoutKey;
    requestRender();
  }, [orderedZones, gateways, focusedZoneId]);

  // 3. Synchronize tracked carts smoothly with current zone telemetry & selection state
  useEffect(() => {
    const ctrl = sceneCtrlRef.current;
    if (!ctrl) return;
    const { cartsGroup, cartHandles, requestRender } = ctrl;

    const bayCount = Math.max(1, orderedZones.length);
    const bayW = WH_LEN / bayCount;
    const zoneIndexById = new Map(orderedZones.map((z, i) => [z.id, i]));
    const activeIds = new Set<string>();

    // Group positioned assets by zone to assign distinct non-overlapping bay slots
    const countPerZone = new Map<number, number>();
    for (const asset of sortedAssets) {
      if (asset.current_zone_id == null || !zoneIndexById.has(asset.current_zone_id)) continue;
      activeIds.add(asset.asset_id);

      const zoneIdx = zoneIndexById.get(asset.current_zone_id)!;
      const slotIdx = countPerZone.get(asset.current_zone_id) ?? 0;
      countPerZone.set(asset.current_zone_id, slotIdx + 1);

      const slot = BAY_SLOTS[slotIdx % BAY_SLOTS.length];
      const tx = -WH_LEN / 2 + zoneIdx * bayW + bayW * slot.xFrac;
      const tz = slot.zPos;
      const stale = !asset.last_seen_utc || Date.now() - Date.parse(asset.last_seen_utc) > 30_000;
      const isAnomaly = !stale && asset.anomaly_status !== 'Normal';
      const isSelected = asset.asset_id === selectedAssetId;

      let handle = cartHandles.get(asset.asset_id);
      if (!handle) {
        handle = buildCartGroup();
        handle.group.userData.assetId = asset.asset_id;
        handle.group.position.set(tx, 0, tz);
        cartsGroup.add(handle.group);
        cartHandles.set(asset.asset_id, handle);
      }

      handle.targetPos.set(tx, 0, tz);
      handle.stale = stale;
      handle.isAnomaly = isAnomaly;

      const bodyColor = stale ? 0x64748b : isAnomaly ? 0xd97706 : 0x0d597c;
      const trimColor = isSelected ? 0xfef08a : stale ? 0x94a3b8 : isAnomaly ? 0xfbbf24 : 0x4dc0eb;
      handle.chassisMat.color.setHex(bodyColor);
      handle.trimMat.color.setHex(trimColor);
      handle.pulseMat.color.setHex(isAnomaly ? 0xd97706 : 0x33a7d2);
      handle.group.scale.setScalar(isSelected ? 1.12 : 1.0);
    }

    // Remove carts no longer visible on the floor
    for (const [id, handle] of cartHandles) {
      if (!activeIds.has(id)) {
        disposeObject3D(handle.group);
        cartsGroup.remove(handle.group);
        cartHandles.delete(id);
      }
    }

    requestRender();
  }, [orderedZones, sortedAssets, selectedAssetId]);

  // 4. Focus camera smoothly when zone filter changes
  useEffect(() => {
    const ctrl = sceneCtrlRef.current;
    if (!ctrl) return;
    if (focusedZoneId === 'ALL') {
      const preset = CAMERA_PRESETS.find((p) => p.key === cameraPreset) || CAMERA_PRESETS[0];
      ctrl.transitionCamera(preset.position, preset.target);
      return;
    }
    const idx = orderedZones.findIndex((z) => z.id === focusedZoneId);
    if (idx === -1) return;
    const bayW = WH_LEN / Math.max(1, orderedZones.length);
    const xMid = -WH_LEN / 2 + idx * bayW + bayW / 2;
    ctrl.transitionCamera([xMid + 4.8, 7.6, 8.8], [xMid, 0.7, 0.2]);
  }, [focusedZoneId]);

  const handleSelectCameraPreset = (preset: CameraPreset) => {
    setCameraPreset(preset.key);
    onSelectZone('ALL');
    sceneCtrlRef.current?.transitionCamera(preset.position, preset.target);
  };

  const handleResetView = () => {
    setCameraPreset('isometric');
    onSelectZone('ALL');
    sceneCtrlRef.current?.transitionCamera(CAMERA_PRESETS[0].position, CAMERA_PRESETS[0].target);
  };

  const positionedAssets = useMemo(() => {
    const zoneMap = new Map(orderedZones.map((z) => [z.id, z]));
    return sortedAssets
      .filter((a) => a.current_zone_id != null && zoneMap.has(a.current_zone_id))
      .map((asset, idx) => ({ asset, zone: zoneMap.get(asset.current_zone_id!)!, globalIndex: idx + 1 }));
  }, [orderedZones, sortedAssets]);

  return (
    <div className="relative overflow-hidden rounded-xl border border-slate-200 bg-[#edf3f9]">
      {/* Interactive WebGL Container */}
      <div className="relative h-[380px] w-full sm:h-[440px]">
        <div
          ref={mountRef}
          className="h-full w-full cursor-grab active:cursor-grabbing"
          aria-label="Live 3D warehouse twin canvas — drag to orbit, scroll to zoom"
        />

        {webglError && (
          <div className="absolute inset-0 z-30 flex flex-col items-center justify-center bg-slate-50 p-6 text-center">
            <p className="text-sm font-semibold text-slate-900">{webglError}</p>
            <p className="mt-1 text-xs text-slate-600">Use Zone list view above or enable hardware WebGL acceleration.</p>
          </div>
        )}

        {/* Minimal Top-Left Navigation Hint */}
        <div className="pointer-events-none absolute left-3 top-3 z-10 rounded-lg border border-slate-200/90 bg-white/95 px-2.5 py-1 text-[11px] font-medium text-slate-700 shadow-2xs">
          Drag to rotate · Scroll to zoom · Right-drag to pan
        </div>

        {/* Projected Semantic Zone Header Buttons */}
        <div className="pointer-events-none absolute inset-0 z-10 overflow-hidden">
          {orderedZones.map((zone) => {
            const zGws = gatewaysForZone(zone.id);
            const isOnline = zGws.some((g) => String(g.status).toUpperCase() === 'ONLINE');
            const isCovered = zGws.length > 0;
            const zoneAssetCount = positionedAssets.filter((p) => p.zone.id === zone.id).length;
            const activeZone = focusedZoneId === zone.id;

            return (
              <div
                key={zone.id}
                ref={(el) => {
                  if (el) zoneLabelRefs.current.set(zone.id, el);
                  else zoneLabelRefs.current.delete(zone.id);
                }}
                style={{ left: 0, top: 0, opacity: 0 }}
                className="pointer-events-auto absolute flex items-center gap-1 transition-opacity duration-150"
              >
                <button
                  type="button"
                  onClick={() => onSelectZone(activeZone ? 'ALL' : zone.id)}
                  className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11px] font-semibold shadow-xs whitespace-nowrap transition-colors ${
                    activeZone
                      ? 'border-[#0D597C] bg-[#0D597C] text-white'
                      : 'border-slate-200 bg-white/95 text-slate-800 hover:border-[#33A7D2]'
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className={`h-1.5 w-1.5 rounded-full shrink-0 ${
                      isOnline ? 'bg-emerald-500' : isCovered ? 'bg-amber-500' : 'bg-slate-400'
                    }`}
                  />
                  <span>{zone.name}</span>
                  <span className={`font-mono text-[10px] tabular-nums ${activeZone ? 'text-[#EBF6FB]' : 'text-slate-500'}`}>
                    · {zoneAssetCount}
                  </span>
                </button>
                {!isCovered && onOpenZoneModal && dataMode === 'LIVE' && (
                  <button
                    type="button"
                    onClick={() => onOpenZoneModal(zone)}
                    title={`Assign gateway to ${zone.name}`}
                    className="inline-flex items-center gap-0.5 rounded-md border border-dashed border-amber-400 bg-amber-50 px-1.5 py-1 text-[10px] font-semibold text-amber-800 shadow-xs hover:bg-amber-100 whitespace-nowrap"
                  >
                    <Plus className="h-2.5 w-2.5" /> GW
                  </button>
                )}
              </div>
            );
          })}

          {/* Projected Semantic Clickable Asset Badges */}
          {positionedAssets.map(({ asset, zone, globalIndex }) => {
            const active = asset.asset_id === selectedAssetId;
            const stale = !asset.last_seen_utc || Date.now() - Date.parse(asset.last_seen_utc) > 30_000;
            const isAnomaly = !stale && asset.anomaly_status !== 'Normal';
            return (
              <button
                key={asset.asset_id}
                ref={(el) => {
                  if (el) assetLabelRefs.current.set(asset.asset_id, el);
                  else assetLabelRefs.current.delete(asset.asset_id);
                }}
                type="button"
                data-asset={asset.asset_id}
                data-zone={zone.name}
                aria-pressed={active}
                aria-label={`${asset.name} in ${zone.name}`}
                onClick={() => onSelectAsset(asset.asset_id)}
                style={{ left: 0, top: 0, opacity: 0 }}
                className={`pointer-events-auto absolute inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11px] font-bold shadow-sm whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C] ${
                  active
                    ? 'border-[#09415B] bg-[#0D597C] text-white'
                    : isAnomaly
                    ? 'border-amber-700 bg-amber-950 text-amber-100 hover:bg-amber-900'
                    : 'border-slate-800 bg-slate-900/95 text-white hover:border-[#33A7D2] hover:bg-slate-800'
                }`}
              >
                <span className="font-mono text-[10px] opacity-80">{globalIndex}</span>
                <span>{asset.asset_id}</span>
              </button>
            );
          })}
        </div>

        {/* Sleek Collapsible Bottom Camera Angle Dock (Zero Viewport Center Occlusion) */}
        <div className="pointer-events-none absolute inset-x-3 bottom-3 z-20 flex flex-col items-center gap-1.5">
          <button
            type="button"
            onClick={() => setHudCollapsed((v) => !v)}
            className="pointer-events-auto inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white/95 px-2.5 py-1 text-[11px] font-semibold text-slate-700 shadow-xs hover:bg-slate-50"
          >
            {hudCollapsed ? <Eye className="h-3 w-3" /> : <EyeOff className="h-3 w-3" />}
            {hudCollapsed ? 'Show Camera Angles' : 'Hide Controls'}
          </button>

          {!hudCollapsed && (
            <div
              className="pointer-events-auto flex max-w-full flex-wrap items-center justify-center gap-1 rounded-xl border border-slate-200 bg-white/95 p-1.5 shadow-sm"
              role="group"
              aria-label="3D camera angles"
            >
              {CAMERA_PRESETS.map((preset) => {
                const active = cameraPreset === preset.key && focusedZoneId === 'ALL';
                return (
                  <button
                    key={preset.key}
                    type="button"
                    aria-pressed={active}
                    onClick={() => handleSelectCameraPreset(preset)}
                    className={`rounded-lg px-2.5 py-1.5 text-xs font-semibold whitespace-nowrap transition-colors ${
                      active
                        ? 'bg-[#0D597C] text-white shadow-2xs'
                        : 'text-slate-700 hover:bg-[#EBF6FB] hover:text-[#0A4662]'
                    }`}
                  >
                    {preset.label}
                  </button>
                );
              })}
              <span className="mx-0.5 h-4 w-px bg-slate-200" aria-hidden="true" />
              <button
                type="button"
                onClick={handleResetView}
                title="Reset camera angle"
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-100 hover:text-slate-900 whitespace-nowrap"
              >
                <RotateCcw className="h-3.5 w-3.5" /> Reset
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
