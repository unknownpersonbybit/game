import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import type { BuildingSpec, WorldData } from "./worldData";
import { computeBuildingOpenings, rebuildCollisionGrids, groundHeightAt } from "./worldData";
import { FURNITURE_META } from "./worldData";
import type { Effects } from "./effects";
import { mulberry32, clamp } from "./math";

interface FacadeSet {
  mat: THREE.MeshStandardMaterial;
  map: THREE.CanvasTexture;
  emissiveMap: THREE.CanvasTexture;
}

interface GlassPane {
  x: number; y: number; z: number;
  w: number; h: number;
  nx: number; nz: number;
  broken: boolean;
  buildingId: number;
}

interface MajorSlab {
  active: boolean;
  mesh: THREE.Mesh;
  x: number; y: number; z: number;
  vx: number; vy: number; vz: number;
  rx: number; rz: number; ry: number;
  avx: number; avz: number;
  w: number; h: number; d: number;
  life: number;
  hitGround: boolean;
  groundTimer: number;
  colorHex: number;
}

const STYLE_KEYS = ["deco", "glass", "brick", "timber", "stone", "japan"] as const;
type StyleKey = typeof STYLE_KEYS[number];

const TIER_REF = [
  { u: 2.0, v: 2.0 }, // tier 0 small
  { u: 3.2, v: 4.2 },
  { u: 4.4, v: 7.0 },
  { u: 5.2, v: 12.0 },
];

function tintGeo(g: THREE.BufferGeometry, hex: number, boost = 1): THREE.BufferGeometry {
  const ng = g.index ? g.toNonIndexed() : g;
  ng.deleteAttribute("uv");
  const n = ng.attributes.position.count;
  const c = new THREE.Color(hex).multiplyScalar(boost);
  const arr = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    arr[i * 3] = c.r;
    arr[i * 3 + 1] = c.g;
    arr[i * 3 + 2] = c.b;
  }
  ng.setAttribute("color", new THREE.BufferAttribute(arr, 3));
  return ng;
}

function box(w: number, h: number, d: number, x: number, y: number, z: number, hex: number, ry = 0, boost = 1): THREE.BufferGeometry {
  const g = new THREE.BoxGeometry(w, h, d);
  if (ry) g.rotateY(ry);
  g.translate(x, y, z);
  return tintGeo(g, hex, boost);
}

function cyl(rt: number, rb: number, h: number, x: number, y: number, z: number, hex: number, seg = 10, boost = 1): THREE.BufferGeometry {
  const g = new THREE.CylinderGeometry(rt, rb, h, seg);
  g.translate(x, y, z);
  return tintGeo(g, hex, boost);
}

function mergeParts(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const m = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  if (!m) throw new Error("mergeParts failed");
  m.computeBoundingSphere();
  return m;
}

function roomCeilLocal(b: BuildingSpec, effH: number): number {
  return Math.max(2.6, Math.min(b.interiorH, effH - 0.15));
}

export function buildingTopHeight(b: BuildingSpec): number {
  return b.yBase + (b.destroyed ? 0 : (b.sliceY > 0 ? b.sliceY : b.h));
}

export class Buildings {
  readonly group = new THREE.Group();
  rebuildNeeded = false;

  onCollapse?: (b: BuildingSpec) => void;
  onSlabImpact?: (x: number, z: number, radius: number, force: number) => void;
  onGlass?: (x: number, y: number, z: number) => void;

  private rng = mulberry32(7331);
  private R(): number { return this.rng(); }
  private facades = new Map<StyleKey, FacadeSet>();
  private extMeshes = new Map<string, THREE.InstancedMesh>();
  private roofMesh: THREE.InstancedMesh;
  private trimMesh: THREE.InstancedMesh; // neon roofline frames
  private awningMesh: THREE.InstancedMesh;
  private doorFrameMesh: THREE.InstancedMesh;
  private chimneyMesh: THREE.InstancedMesh;
  private towerMesh: THREE.InstancedMesh;
  private spireMesh: THREE.InstancedMesh;
  private cutGlowMesh: THREE.InstancedMesh;
  private glassMesh: THREE.InstancedMesh;
  private glassPanes: GlassPane[] = [];

  // Interiors
  private floorMeshes: THREE.InstancedMesh[] = [];
  private ceilMesh: THREE.InstancedMesh;
  private furnMeshes = new Map<string, THREE.InstancedMesh>();
  private wallInnerMesh!: THREE.InstancedMesh;
  private interiorPaint: Record<string, number> = {
    diner: 0xf3e2c7, modern: 0xe8e4dc, marble: 0xe5e7eb, royal: 0x7f1d1d, medieval: 0xd6c7a9,
    cozy: 0xe7d7bd, forge: 0x6b625c, potion: 0x4c1d95, club: 0x1e1b38, dojo: 0xece3ce, industrial: 0x9ca3af,
  };
  private glowMesh: THREE.InstancedMesh;
  private interiorLight: THREE.PointLight;

  private slabs: MajorSlab[] = [];
  private slabIdx = 0;

  private guildCrystal = new THREE.Group();
  private dummy = new THREE.Object3D();
  private cTmp = new THREE.Color();
  private time = 0;
  private smokeTimer = 0;
  private fireTimer = 0;

  constructor(private world: WorldData, private effects: Effects) {
    for (const s of STYLE_KEYS) this.facades.set(s, makeFacade(s));

    // Exterior geometry per tier (unit box centered, base shifted so origin at bottom)
    for (const s of STYLE_KEYS) {
      const f = this.facades.get(s)!;
      for (let t = 0; t < 4; t++) {
        const geo = new THREE.BoxGeometry(1, 1, 1);
        geo.translate(0, 0.5, 0);
        const uv = geo.attributes.uv as THREE.BufferAttribute;
        // Scale UVs per face to approximate window aspect per tier (side faces swapped u)
        const ref = TIER_REF[t];
        for (let i = 0; i < uv.count; i++) {
          const face = Math.floor(i / 4);
          const uScale = face < 4 ? (face < 2 ? ref.u * 0.85 : ref.u) : 1;
          const vScale = face < 4 ? ref.v : 0.5;
          uv.setXY(i, uv.getX(i) * uScale, uv.getY(i) * vScale);
        }
        geo.clearGroups();
        const im = new THREE.InstancedMesh(geo, f.mat, world.buildings.length + 20);
        im.castShadow = true;
        im.receiveShadow = true;
        im.frustumCulled = false;
        im.count = 0;
        im.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        this.extMeshes.set(`${s}_${t}`, im);
        this.group.add(im);
      }
    }

    // Roof materials with tile texture
    const roofTex = makeRoofTexture();
    const roofMat = new THREE.MeshStandardMaterial({ map: roofTex, roughness: 0.85, color: 0xffffff });
    this.roofMesh = new THREE.InstancedMesh(makePitchedRoofGeo(), roofMat, world.buildings.length + 10);
    this.roofMesh.castShadow = true;
    this.roofMesh.receiveShadow = true;
    this.roofMesh.frustumCulled = false;
    this.roofMesh.count = 0;
    this.group.add(this.roofMesh);

    // Neon roofline frame (4 thin bars merged)
    const frameGeo = mergeParts([
      box(1, 0.14, 0.14, 0, 0, -0.5, 0xffffff),
      box(1, 0.14, 0.14, 0, 0, 0.5, 0xffffff),
      box(0.14, 0.14, 1, -0.5, 0, 0, 0xffffff),
      box(0.14, 0.14, 1, 0.5, 0, 0, 0xffffff),
    ]);
    this.trimMesh = new THREE.InstancedMesh(frameGeo, new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false }), world.buildings.length * 2 + 40);
    this.trimMesh.frustumCulled = false;
    this.trimMesh.count = 0;
    this.group.add(this.trimMesh);

    // Awnings over doorways
    const awnGeo = new THREE.BoxGeometry(1, 0.12, 1);
    awnGeo.translate(0, 0, 0.5);
    this.awningMesh = new THREE.InstancedMesh(awnGeo, new THREE.MeshStandardMaterial({ roughness: 0.7, color: 0xffffff }), world.buildings.length + 10);
    this.awningMesh.castShadow = true;
    this.awningMesh.frustumCulled = false;
    this.awningMesh.count = 0;
    this.group.add(this.awningMesh);

    // Door frames with swung-open wooden door leaf (origin at threshold center, faces +Z out)
    const doorGeo = mergeParts([
      box(0.18, 3.2, 0.55, -1.55, 1.6, 0, 0x3b2a1e),
      box(0.18, 3.2, 0.55, 1.55, 1.6, 0, 0x3b2a1e),
      box(3.28, 0.18, 0.55, 0, 3.25, 0, 0x3b2a1e),
      box(0.1, 3.0, 1.45, -1.45, 1.5, -0.55, 0x5c3d28, -1.25),
    ]);
    this.doorFrameMesh = new THREE.InstancedMesh(doorGeo, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.8 }), world.buildings.length + 10);
    this.doorFrameMesh.frustumCulled = false;
    this.doorFrameMesh.count = 0;
    this.group.add(this.doorFrameMesh);

    this.chimneyMesh = new THREE.InstancedMesh(new THREE.BoxGeometry(0.8, 2.2, 0.8), new THREE.MeshStandardMaterial({ color: 0x7a4b3a, roughness: 0.9 }), 160);
    this.chimneyMesh.castShadow = true;
    this.chimneyMesh.frustumCulled = false;
    this.chimneyMesh.count = 0;
    this.group.add(this.chimneyMesh);

    // Medieval stone towers & conical spires
    const twGeo = new THREE.CylinderGeometry(0.5, 0.55, 1, 12);
    twGeo.translate(0, 0.5, 0);
    this.towerMesh = new THREE.InstancedMesh(twGeo, new THREE.MeshStandardMaterial({ color: 0xbfb8cc, roughness: 0.9 }), 40);
    this.towerMesh.castShadow = true;
    this.towerMesh.receiveShadow = true;
    this.towerMesh.frustumCulled = false;
    this.towerMesh.count = 0;
    this.group.add(this.towerMesh);

    const spGeo = new THREE.ConeGeometry(0.62, 1, 12);
    spGeo.translate(0, 0.5, 0);
    this.spireMesh = new THREE.InstancedMesh(spGeo, new THREE.MeshStandardMaterial({ color: 0x3c2d59, roughness: 0.75 }), 40);
    this.spireMesh.castShadow = true;
    this.spireMesh.frustumCulled = false;
    this.spireMesh.count = 0;
    this.group.add(this.spireMesh);

    // Glowing cut caps on sliced buildings
    const capGeo = new THREE.BoxGeometry(1, 0.22, 1);
    this.cutGlowMesh = new THREE.InstancedMesh(capGeo, new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }), 80);
    this.cutGlowMesh.frustumCulled = false;
    this.cutGlowMesh.count = 0;
    this.group.add(this.cutGlowMesh);

    // Glass panes
    for (const b of world.buildings) {
      const effH = b.h;
      const sides = computeBuildingOpenings(b, effH);
      for (const sw of sides) {
        for (const op of sw.ops) {
          if (op.y0 < 0.5) continue; // skip doorways
          const w = op.halfW * 2;
          const h = op.y1 - op.y0;
          if (h < 0.5) continue;
          const wy = b.yBase + (op.y0 + op.y1) * 0.5;
          let x = 0, z = 0, nx = 0, nz = 0;
          if (sw.side === "z-") { x = op.c; z = sw.fixed; nz = -1; }
          else if (sw.side === "z+") { x = op.c; z = sw.fixed; nz = 1; }
          else if (sw.side === "x-") { x = sw.fixed; z = op.c; nx = -1; }
          else { x = sw.fixed; z = op.c; nx = 1; }
          this.glassPanes.push({ x, y: wy, z, w, h, nx, nz, broken: false, buildingId: b.id });
        }
      }
    }
    this.glassMesh = new THREE.InstancedMesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.MeshStandardMaterial({ color: 0x8fd8ff, metalness: 0.65, roughness: 0.12, transparent: true, opacity: 0.32, depthWrite: false, side: THREE.DoubleSide }),
      this.glassPanes.length + 10,
    );
    this.glassMesh.frustumCulled = false;
    this.glassMesh.count = 0;
    this.group.add(this.glassMesh);

    // Interior floors & ceilings
    const woodTex = makeWoodFloorTexture();
    const marbleTex = makeMarbleFloorTexture();
    const tileTex = makeTileFloorTexture();
    const floorMats = [
      new THREE.MeshStandardMaterial({ map: woodTex, roughness: 0.75 }), // wood
      new THREE.MeshStandardMaterial({ map: marbleTex, roughness: 0.35, metalness: 0.1 }), // marble
      new THREE.MeshStandardMaterial({ map: tileTex, roughness: 0.6 }), // tile/diner
      new THREE.MeshStandardMaterial({ color: 0x232032, roughness: 0.35, metalness: 0.3 }), // dark club/guild
    ];
    const fGeo = new THREE.BoxGeometry(1, 0.08, 1);
    for (const fm of floorMats) {
      const im = new THREE.InstancedMesh(fGeo, fm, 80);
      im.receiveShadow = true;
      im.frustumCulled = false;
      im.count = 0;
      this.floorMeshes.push(im);
      this.group.add(im);
    }
    this.ceilMesh = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 0.16, 1), new THREE.MeshStandardMaterial({ color: 0xf0ebe2, roughness: 0.9 }), 80);
    this.ceilMesh.frustumCulled = false;
    this.ceilMesh.count = 0;
    this.group.add(this.ceilMesh);

    this.wallInnerMesh = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.86, metalness: 0.02 }), 1600);
    this.wallInnerMesh.receiveShadow = true;
    this.wallInnerMesh.frustumCulled = false;
    this.wallInnerMesh.count = 0;
    this.wallInnerMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.group.add(this.wallInnerMesh);

    // Furniture archetype InstancedMeshes
    const furnMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.78, metalness: 0.06 });
    for (const type of Object.keys(FURNITURE_META)) {
      const geo = buildFurnitureGeo(type);
      const im = new THREE.InstancedMesh(geo, furnMat, 480);
      im.receiveShadow = true;
      im.frustumCulled = false;
      im.count = 0;
      im.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      this.furnMeshes.set(type, im);
      this.group.add(im);
    }

    this.glowMesh = new THREE.InstancedMesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false }),
      2200,
    );
    this.glowMesh.frustumCulled = false;
    this.glowMesh.count = 0;
    this.group.add(this.glowMesh);

    this.interiorLight = new THREE.PointLight(0xffd9a0, 0, 32, 1.6);
    this.group.add(this.interiorLight);

    // Major slab pool for sliced-off building tops
    for (let i = 0; i < 16; i++) {
      const geo = new THREE.BoxGeometry(1, 1, 1);
      const su = geo.attributes.uv as THREE.BufferAttribute;
      for (let k = 0; k < su.count; k++) su.setXY(k, su.getX(k) * 3.5, su.getY(k) * 4.0);
      geo.translate(0, -0.5, 0); // origin at top-center of slab so it slides from cut line cleanly
      const mat = new THREE.MeshStandardMaterial({ map: this.facades.get("brick")!.map, roughness: 0.8 });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.visible = false;
      this.group.add(mesh);
      this.slabs.push({ active: false, mesh, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, rx: 0, rz: 0, ry: 0, avx: 0, avz: 0, w: 1, h: 1, d: 1, life: 0, hitGround: false, groundTimer: 0, colorHex: 0xffffff });
    }

    // Floating cursed crystal above Jujutsu Guild (26, -292)
    const guild = world.buildings.find((b) => b.kind === "guild");
    if (guild) {
      const core = new THREE.Mesh(new THREE.OctahedronGeometry(1.7, 0), new THREE.MeshStandardMaterial({ color: 0x9d4edd, emissive: 0x9d4edd, emissiveIntensity: 1.8, roughness: 0.2, metalness: 0.4 }));
      this.guildCrystal.add(core);
      const r1 = new THREE.Mesh(new THREE.TorusGeometry(3.1, 0.08, 8, 40), new THREE.MeshBasicMaterial({ color: 0xc77dff, toneMapped: false }));
      const r2 = new THREE.Mesh(new THREE.TorusGeometry(4.1, 0.06, 8, 40), new THREE.MeshBasicMaterial({ color: 0x2de2e6, toneMapped: false }));
      r2.rotation.x = Math.PI / 2.4;
      this.guildCrystal.add(r1, r2);
      this.guildCrystal.position.set(guild.x, guild.yBase + guild.h + 9, guild.z);
      this.group.add(this.guildCrystal);
    }
  }

  // ---------------- Queries ----------------

  findInteriorBuilding(x: number, y: number, z: number): BuildingSpec | null {
    for (const b of this.world.buildings) {
      if (b.destroyed) continue;
      const effH = b.sliceY > 0 ? b.sliceY : b.h;
      if (effH < 2) continue;
      if (x > b.x - b.w / 2 + 0.2 && x < b.x + b.w / 2 - 0.2 && z > b.z - b.d / 2 + 0.2 && z < b.z + b.d / 2 - 0.2 && y >= b.yBase - 0.6 && y < b.yBase + effH) {
        return b;
      }
    }
    return null;
  }

  doorPosition(b: BuildingSpec): { x: number; z: number; nx: number; nz: number } {
    let nx = 0, nz = 0;
    if (b.doorSide === "z-") nz = -1;
    else if (b.doorSide === "z+") nz = 1;
    else if (b.doorSide === "x-") nx = -1;
    else nx = 1;
    // local along wall axis
    const alongX = b.doorSide === "z-" || b.doorSide === "z+";
    const x = b.x + (alongX ? b.doorOffset : 0) + nx * (b.w / 2 + 0.3);
    const z = b.z + (alongX ? 0 : b.doorOffset) + nz * (b.d / 2 + 0.3);
    return { x, z, nx, nz };
  }

  shatterGlassAlongRay(x1: number, y1: number, z1: number, x2: number, y2: number, z2: number, maxT = 1): number {
    let count = 0;
    const mx = (x1 + x2) * 0.5, mz = (z1 + z2) * 0.5;
    const mr = Math.hypot(x2 - x1, z2 - z1) * 0.5 + 3;
    for (let i = 0; i < this.glassPanes.length; i++) {
      const p = this.glassPanes[i];
      if (p.broken) continue;
      if (Math.abs(p.x - mx) > mr || Math.abs(p.z - mz) > mr) continue;
      const b = this.world.buildings[p.buildingId];
      if (!b || b.destroyed) continue;
      // Plane normal (nx, 0, nz)
      const denom = (x2 - x1) * p.nx + (z2 - z1) * p.nz;
      if (Math.abs(denom) < 1e-6) continue;
      const t = ((p.x - x1) * p.nx + (p.z - z1) * p.nz) / denom;
      if (t < 0 || t > maxT || t > 1) continue;
      const hx = x1 + (x2 - x1) * t;
      const hy = y1 + (y2 - y1) * t;
      const hz = z1 + (z2 - z1) * t;
      // Tangent along pane width: (-nz, nx)
      const lx = (hx - p.x) * (-p.nz) + (hz - p.z) * p.nx;
      if (Math.abs(lx) > p.w * 0.5 || Math.abs(hy - p.y) > p.h * 0.5) continue;
      this.shatterPane(i, hx, hy, hz);
      count++;
    }
    return count;
  }

  private shatterPane(i: number, x: number, y: number, z: number): void {
    const p = this.glassPanes[i];
    if (p.broken) return;
    p.broken = true;
    for (let k = 0; k < 8; k++) {
      this.effects.spawnDebris(
        x, y, z,
        (this.R() - 0.5) * 4, 1 + this.R() * 4, (this.R() - 0.5) * 4,
        0.16, 0.02, 0.2, 0xbdefff,
      );
    }
    this.effects.cursed(x, y, z, 0x9beeff, 14, 5, 0.28);
    this.onGlass?.(x, y, z);
  }

  // ---------------- Damage, slicing & collapse ----------------

  damageBuilding(b: BuildingSpec, dmg: number, hx: number, hy: number, hz: number, nx = 0, ny = 0, nz = 1, heavy = false): void {
    if (b.destroyed) return;
    b.hp -= dmg;
    b.charAmount = clamp((1 - Math.max(0, b.hp) / b.maxHp) * 0.6, 0, 0.55);
    b.lastDamageTime = this.time;
    this.effects.concreteDust(hx, hy, hz, heavy ? 14 : 4, heavy ? 1.4 : 0.6);
    if (!heavy) {
      this.effects.sparks(hx, hy, hz, nx, ny, nz, 4);
      this.effects.addBulletHole(hx, hy, hz, nx, ny, nz, 0.32);
    } else {
      for (let i = 0; i < 6; i++) {
        this.effects.spawnDebris(hx, hy, hz, nx * 4 + (this.R() - 0.5) * 9, 2 + this.R() * 7, nz * 4 + (this.R() - 0.5) * 9, 0.35, 0.3, 0.4, b.color);
      }
    }
    if (b.hp <= 0) this.collapseBuilding(b);
  }

  /** Cleanly sever building above cutWorldY; top half detaches and topples as a heavy physics slab. */
  sliceBuilding(b: BuildingSpec, cutWorldY: number, dirX: number, dirZ: number): boolean {
    if (b.destroyed) return false;
    const effH = b.sliceY > 0 ? b.sliceY : b.h;
    let localCut = cutWorldY - b.yBase;
    localCut = Math.min(localCut, effH - 1.0);
    localCut = Math.max(2.2, localCut);
    // Cottages / already short: slice near top so roofs slide off cleanly
    if (effH < 10) localCut = Math.max(2.4, effH * 0.72);
    if (localCut < 3.4 || effH - localCut < 0.8) {
      // Cut too low to leave structure: crush into collapse
      this.collapseBuilding(b);
      return true;
    }

    const cutYWorld = b.yBase + localCut;
    // Spawn detached top slab originating with top-center at top of building
    const topH = effH - localCut;
    this.spawnSlab(
      b.x, cutYWorld + topH, b.z,
      b.w, topH, b.d,
      dirX * 11 + (this.R() - 0.5) * 3, 3.2, dirZ * 11 + (this.R() - 0.5) * 3,
      (this.R() - 0.5) * 0.8, b.color, b.style === "timber" ? "timber" : (b.style as StyleKey),
    );

    // Visual slice sweep lines (glowing cursed violet streaks across cut plane)
    const hw = b.w * 0.6, hd = b.d * 0.6;
    for (let s = -1; s <= 1; s++) {
      this.effects.addBolt(
        b.x - hw * Math.sign(dirX || 1), cutYWorld + s * 0.4, b.z - hd * 0.9,
        b.x + hw * Math.sign(dirX || 1), cutYWorld + s * 0.4, b.z + hd * 0.9,
        0xd18cff, 0.28, 0.45, 4,
      );
      this.effects.addBolt(
        b.x - hw * 0.8, cutYWorld + 0.15, b.z + hd * Math.sign(dirZ || 1) * s * 0.5,
        b.x + hw * 0.8, cutYWorld + 0.15, b.z - hd * 0.4 * s,
        0xff4fd8, 0.14, 0.35, 3,
      );
    }
    this.effects.cursed(b.x, cutYWorld, b.z, 0xc77dff, 40, 16, 0.75);
    this.effects.concreteDust(b.x, cutYWorld, b.z, 20, 2);

    // Shatter glass above cut
    for (let i = 0; i < this.glassPanes.length; i++) {
      const p = this.glassPanes[i];
      if (!p.broken && p.buildingId === b.id && p.y > cutYWorld - 0.5) this.shatterPane(i, p.x, p.y, p.z);
    }

    b.sliceY = localCut;
    b.cutGlow = 12;
    b.hp = Math.max(b.hp, b.maxHp * 0.3);
    this.rebuildNeeded = true;
    return true;
  }

  collapseBuilding(b: BuildingSpec): boolean {
    if (b.destroyed) return false;
    const effH = b.sliceY > 0 ? b.sliceY : b.h;
    b.destroyed = true;
    b.hp = 0;
    b.charAmount = 0.6;
    this.rebuildNeeded = true;

    // Shatter all remaining glass
    for (let i = 0; i < this.glassPanes.length; i++) {
      const p = this.glassPanes[i];
      if (!p.broken && p.buildingId === b.id) p.broken = true;
    }

    const baseY = b.yBase;
    this.effects.dustPlume(b.x, baseY, b.z, Math.max(1.5, Math.max(b.w, b.d) / 12));
    this.effects.dustPlume(b.x, baseY + effH * 0.5, b.z, 2);
    this.effects.cursed(b.x, baseY + 4, b.z, 0xff6b35, 45, 22, 1.2);
    this.effects.decalScorch(b.x, b.z, Math.max(b.w, b.d) * 1.2);

    // Cascade of large & small rubble blocks
    const cols = Math.ceil(b.w / 3.5);
    const rows = Math.ceil(b.d / 3.5);
    for (let i = 0; i < cols; i++) {
      for (let j = 0; j < rows; j++) {
        const cx = b.x - b.w / 2 + (i + 0.5) * (b.w / cols);
        const cz = b.z - b.d / 2 + (j + 0.5) * (b.d / rows);
        const hIdx = Math.floor(this.R() * 3);
        const sx = (b.w / cols) * 0.75, sz = (b.d / rows) * 0.75, sy = effH * (0.16 + this.R() * 0.1);
        this.spawnSlab(
          cx, baseY + effH * (0.35 + hIdx * 0.24), cz,
          sx, sy, sz,
          (cx - b.x) * 1.4 + (this.R() - 0.5) * 8, 4 + this.R() * 8, (cz - b.z) * 1.4 + (this.R() - 0.5) * 8,
          (this.R() - 0.5) * 1.6, b.color, b.style === "timber" ? "timber" : (b.style as StyleKey),
        );
      }
    }
    for (let k = 0; k < 28; k++) {
      const a = this.R() * Math.PI * 2;
      const sp = 4 + this.R() * 16;
      this.effects.spawnDebris(
        b.x + (this.R() - 0.5) * b.w * 0.8, baseY + 2 + this.R() * effH * 0.7, b.z + (this.R() - 0.5) * b.d * 0.8,
        Math.cos(a) * sp, 5 + this.R() * 16, Math.sin(a) * sp,
        0.8 + this.R() * 2.2, 0.6 + this.R() * 1.8, 0.8 + this.R() * 2.2,
        this.R() > 0.35 ? b.color : b.roofColor,
      );
    }

    this.onCollapse?.(b);
    return true;
  }

  private spawnSlab(x: number, topY: number, z: number, w: number, h: number, d: number, vx: number, vy: number, vz: number, spin: number, colorHex: number, style: string): void {
    const s = this.slabs[this.slabIdx];
    this.slabIdx = (this.slabIdx + 1) % this.slabs.length;
    s.active = true;
    s.x = x; s.y = topY; s.z = z;
    s.w = w; s.h = h; s.d = d;
    s.vx = vx; s.vy = vy; s.vz = vz;
    s.rx = 0; s.rz = 0; s.ry = 0;
    s.avx = spin * 0.7; s.avz = spin;
    s.life = 8.5;
    s.hitGround = false;
    s.groundTimer = 0;
    s.colorHex = colorHex;
    s.mesh.visible = true;
    const f = this.facades.get((STYLE_KEYS.includes(style as StyleKey) ? style : "brick") as StyleKey) || this.facades.get("brick")!;
    const mat = s.mesh.material as THREE.MeshStandardMaterial;
    mat.map = f.map;
    mat.emissiveMap = f.emissiveMap;
    mat.emissive.setHex(0xffb86b);
    mat.emissiveIntensity = 0.25;
    mat.color.setHex(colorHex);
    s.mesh.scale.set(w, h, d);
    s.mesh.position.set(x, topY, z);
  }

  restoreAll(): void {
    for (const b of this.world.buildings) {
      b.destroyed = false;
      b.sliceY = 0;
      b.hp = b.maxHp;
      b.charAmount = 0;
      b.cutGlow = 0;
    }
    for (const p of this.glassPanes) p.broken = false;
    for (const s of this.slabs) { s.active = false; s.mesh.visible = false; }
    rebuildCollisionGrids(this.world);
    this.rebuildNeeded = false;
  }

  // ---------------- Per-frame packing & animation ----------------

  update(dt: number, px: number, py: number, pz: number, nightFactor: number, drawDistance: number): void {
    this.time += dt;
    // Decay cut glow timers
    for (const b of this.world.buildings) {
      if (b.cutGlow > 0) b.cutGlow = Math.max(0, b.cutGlow - dt);
    }

    // Emissive window intensity rises at night / dusk
    for (const s of STYLE_KEYS) {
      const f = this.facades.get(s)!;
      f.mat.emissiveIntensity = 0.05 + nightFactor * (s === "glass" ? 0.78 : 1.05);
    }

    const counts = new Map<string, number>();
    for (const key of this.extMeshes.keys()) counts.set(key, 0);
    let roofCount = 0;
    let trimCount = 0;
    let awnCount = 0;
    let doorCount = 0;
    let chimneyCount = 0;
    let towerCount = 0;
    let spireCount = 0;
    let cutCount = 0;
    let glassCount = 0;

    const maxD2 = drawDistance * drawDistance;
    const trimGlow = 0.35 + nightFactor * 2.4;

    for (const b of this.world.buildings) {
      const dx = b.x - px, dz = b.z - pz;
      const d2 = dx * dx + dz * dz;
      if (d2 > maxD2 || b.destroyed) continue;

      const effH = b.sliceY > 0 ? b.sliceY : b.h;
      if (effH < 0.6) continue;
      const styleKey: StyleKey = STYLE_KEYS.includes(b.style as StyleKey) ? (b.style as StyleKey) : "brick";
      const key = `${styleKey}_${b.tier}`;
      const im = this.extMeshes.get(key)!;
      let idx = counts.get(key)!;

      const shade = 1 - b.charAmount;
      const pushBox = (x: number, y0: number, z: number, w: number, h: number, d: number, tint: number) => {
        if (idx >= worldCap(this.world)) return;
        this.dummy.position.set(x, y0, z);
        this.dummy.rotation.set(0, 0, 0);
        this.dummy.scale.set(w, h, d);
        this.dummy.updateMatrix();
        im.setMatrixAt(idx, this.dummy.matrix);
        this.cTmp.setHex(tint).multiplyScalar(shade);
        im.setColorAt(idx, this.cTmp);
        idx++;
      };

      const roomCeil = roomCeilLocal(b, effH);
      if (d2 < 118 * 118 && roomCeil >= 2.4) {
        // Real ground-floor walls with open doorways & window openings (exterior LOD near player)
        const t = 0.45;
        const x0 = b.x - b.w / 2, x1 = b.x + b.w / 2;
        const z0 = b.z - b.d / 2, z1 = b.z + b.d / 2;
        const sides = computeBuildingOpenings(b, effH);
        const emitSeg = (axis: "x" | "z", fixed: number, a: number, bb: number, minY: number, maxY: number) => {
          if (bb - a < 0.08 || maxY - minY < 0.08) return;
          if (axis === "x") pushBox((a + bb) * 0.5, minY, fixed, bb - a, maxY - minY, t, b.color);
          else pushBox(fixed, minY, (a + bb) * 0.5, t, maxY - minY, bb - a, b.color);
        };
        const emitSide = (axis: "x" | "z", fixed: number, from: number, to: number, ops: { c: number; halfW: number; y0: number; y1: number }[]) => {
          const sorted = ops.slice().sort((p, q) => p.c - q.c);
          let cur = from;
          for (const op of sorted) {
            const l = Math.max(from, op.c - op.halfW), r = Math.min(to, op.c + op.halfW);
            if (r <= l) continue;
            emitSeg(axis, fixed, cur, l, b.yBase, b.yBase + roomCeil);
            if (op.y0 > 0.05) emitSeg(axis, fixed, l, r, b.yBase, b.yBase + Math.min(roomCeil, op.y0));
            if (op.y1 < roomCeil - 0.05) emitSeg(axis, fixed, l, r, b.yBase + op.y1, b.yBase + roomCeil);
            cur = Math.max(cur, r);
          }
          emitSeg(axis, fixed, cur, to, b.yBase, b.yBase + roomCeil);
        };
        emitSide("x", z0 + t / 2, x0, x1, sides[0].ops);
        emitSide("x", z1 - t / 2, x0, x1, sides[1].ops);
        emitSide("z", x0 + t / 2, z0 + t, z1 - t, sides[2].ops);
        emitSide("z", x1 - t / 2, z0 + t, z1 - t, sides[3].ops);
        // Upper building body above room ceiling
        if (effH - roomCeil > 0.1) pushBox(b.x, b.yBase + roomCeil, b.z, b.w, effH - roomCeil, b.d, b.color);
      } else {
        pushBox(b.x, b.yBase, b.z, b.w, effH, b.d, b.color);
      }

      // Stepped penthouse / parapet on tall modern buildings (only if uncut)
      if (b.sliceY === 0 && (b.style === "glass" || b.style === "deco") && b.h > 18) {
        const sh = Math.min(6, b.h * 0.14);
        pushBox(b.x, b.yBase + b.h, b.z, b.w * 0.72, sh, b.d * 0.72, b.color);
        if (b.style === "glass" && b.h > 45) pushBox(b.x, b.yBase + b.h + sh, b.z, b.w * 0.42, 4, b.d * 0.42, b.color);
      }
      counts.set(key, idx);

      // Neon roof trim frame
      if ((b.style === "deco" || b.style === "glass" || b.kind === "club") && trimCount < this.trimMesh.instanceMatrix.count && b.sliceY === 0) {
        this.dummy.position.set(b.x, b.yBase + b.h + 0.12, b.z);
        this.dummy.rotation.set(0, 0, 0);
        this.dummy.scale.set(b.w + 0.2, 1, b.d + 0.2);
        this.dummy.updateMatrix();
        this.trimMesh.setMatrixAt(trimCount, this.dummy.matrix);
        this.cTmp.setHex(b.accentColor).multiplyScalar(trimGlow);
        this.trimMesh.setColorAt(trimCount, this.cTmp);
        trimCount++;
      }

      // Pitched roofs (uncut only) + chimneys
      if (b.sliceY === 0 && (b.style === "timber" || b.kind === "house" || b.kind === "tavern" || b.kind === "cottage" || b.kind === "motel")) {
        const ridgeAlongX = b.w >= b.d;
        const span = ridgeAlongX ? b.d : b.w;
        const len = ridgeAlongX ? b.w : b.d;
        const rh = Math.min(6.5, span * 0.55);
        this.dummy.position.set(b.x, b.yBase + effH, b.z);
        this.dummy.rotation.set(0, ridgeAlongX ? 0 : Math.PI / 2, 0);
        this.dummy.scale.set(len + 0.8, rh, span + 0.8);
        this.dummy.updateMatrix();
        if (roofCount < this.roofMesh.instanceMatrix.count) {
          this.roofMesh.setMatrixAt(roofCount, this.dummy.matrix);
          this.cTmp.setHex(b.roofColor);
          this.roofMesh.setColorAt(roofCount, this.cTmp);
          roofCount++;
        }
        if (chimneyCount < 160) {
          this.dummy.position.set(b.x + (ridgeAlongX ? b.w * 0.25 : b.w * 0.15), b.yBase + effH + rh * 0.6, b.z - (ridgeAlongX ? b.d * 0.1 : b.d * 0.2));
          this.dummy.rotation.set(0, 0, 0);
          this.dummy.scale.set(1, 1, 1);
          this.dummy.updateMatrix();
          this.chimneyMesh.setMatrixAt(chimneyCount++, this.dummy.matrix);
        }
      }

      // Guild & castle hip-style roofs (stacked tier roofs for Japan style)
      if (b.sliceY === 0 && b.style === "japan") {
        if (roofCount + 2 < this.roofMesh.instanceMatrix.count) {
          for (let tier = 0; tier < 2; tier++) {
            const tw = b.w * (1 - tier * 0.28) + 2.2;
            const td = b.d * (1 - tier * 0.28) + 2.2;
            this.dummy.position.set(b.x, b.yBase + b.h - tier * 2.2, b.z);
            this.dummy.rotation.set(0, 0, 0);
            this.dummy.scale.set(tw, 3.4, td);
            this.dummy.updateMatrix();
            this.roofMesh.setMatrixAt(roofCount, this.dummy.matrix);
            this.cTmp.setHex(b.roofColor);
            this.roofMesh.setColorAt(roofCount, this.cTmp);
            roofCount++;
          }
        }
      }

      // Awning above front door & door frame
      const dp = this.doorPosition(b);
      if (doorCount < worldCap(this.world)) {
        this.dummy.position.set(dp.x - dp.nx * 0.3, b.yBase, dp.z - dp.nz * 0.3);
        this.dummy.rotation.set(0, Math.atan2(dp.nx, dp.nz), 0);
        this.dummy.scale.set(Math.min(b.doorWidth / 3.1, 2.1), b.garageDoor ? 1.4 : 1, 1);
        this.dummy.updateMatrix();
        this.doorFrameMesh.setMatrixAt(doorCount++, this.dummy.matrix);
      }
      if (!b.garageDoor && awnCount < worldCap(this.world)) {
        this.dummy.position.set(dp.x + dp.nx * 0.1, b.yBase + 3.55, dp.z + dp.nz * 0.1);
        const yaw = Math.atan2(dp.nx, dp.nz);
        this.dummy.rotation.set(0.25, yaw, 0, "YXZ");
        this.dummy.scale.set(Math.min(b.doorWidth + 2, 7), 1, 1.8);
        this.dummy.updateMatrix();
        this.awningMesh.setMatrixAt(awnCount, this.dummy.matrix);
        this.cTmp.setHex(b.accentColor);
        this.awningMesh.setColorAt(awnCount, this.cTmp);
        awnCount++;
      }

      // Sliced cut glow cap
      if (b.cutGlow > 0.02 && cutCount < 80) {
        const k = Math.min(1, b.cutGlow / 6);
        this.dummy.position.set(b.x, b.yBase + effH + 0.06, b.z);
        this.dummy.rotation.set(0, 0, 0);
        this.dummy.scale.set(b.w * 0.98, 1, b.d * 0.98);
        this.dummy.updateMatrix();
        this.cutGlowMesh.setMatrixAt(cutCount, this.dummy.matrix);
        this.cTmp.setRGB(1.8 * k + 0.2, 0.25 * k, 2.2 * k);
        this.cutGlowMesh.setColorAt(cutCount, this.cTmp);
        cutCount++;
      }
    }

    // Scenic medieval stone watchtowers + castle towers
    for (const p of this.world.propsSolid) {
      if (p.tag === "watchtower" && towerCount < 40) {
        this.dummy.position.set(p.x, 0, p.z);
        this.dummy.rotation.set(0, 0, 0);
        this.dummy.scale.set(p.w, p.h, p.d);
        this.dummy.updateMatrix();
        this.towerMesh.setMatrixAt(towerCount++, this.dummy.matrix);
        if (spireCount < 40) {
          this.dummy.position.set(p.x, p.h, p.z);
          this.dummy.scale.set(p.w * 1.2, p.w * 1.5, p.d * 1.2);
          this.dummy.updateMatrix();
          this.spireMesh.setMatrixAt(spireCount++, this.dummy.matrix);
        }
      }
    }
    // Castle keep corner towers
    const castle = this.world.buildings.find((b) => b.kind === "castle");
    if (castle && !castle.destroyed && towerCount + 4 <= 40) {
      for (const ox of [-1, 1]) {
        for (const oz of [-1, 1]) {
          const tx = castle.x + ox * (castle.w * 0.47);
          const tz = castle.z + oz * (castle.d * 0.47);
          this.dummy.position.set(tx, castle.yBase, tz);
          this.dummy.rotation.set(0, 0, 0);
          this.dummy.scale.set(6.5, castle.h + 5, 6.5);
          this.dummy.updateMatrix();
          this.towerMesh.setMatrixAt(towerCount++, this.dummy.matrix);
          if (spireCount < 40) {
            this.dummy.position.set(tx, castle.yBase + castle.h + 5, tz);
            this.dummy.scale.set(8.2, 12, 8.2);
            this.dummy.updateMatrix();
            this.spireMesh.setMatrixAt(spireCount++, this.dummy.matrix);
          }
        }
      }
    }

    // Glass panes (unbroken, near player)
    for (let i = 0; i < this.glassPanes.length; i++) {
      const p = this.glassPanes[i];
      if (p.broken) continue;
      const dx = p.x - px, dz = p.z - pz;
      if (dx * dx + dz * dz > 160 * 160) continue;
      this.dummy.position.set(p.x, p.y, p.z);
      this.dummy.rotation.set(0, Math.atan2(p.nx, p.nz), 0);
      this.dummy.scale.set(p.w, p.h, 1);
      this.dummy.updateMatrix();
      this.glassMesh.setMatrixAt(glassCount++, this.dummy.matrix);
    }

    // Commit counts
    for (const [key, im] of this.extMeshes) {
      im.count = counts.get(key) || 0;
      if (im.count > 0) {
        im.instanceMatrix.needsUpdate = true;
        if (im.instanceColor) im.instanceColor.needsUpdate = true;
      }
    }
    this.roofMesh.count = roofCount;
    if (roofCount > 0) { this.roofMesh.instanceMatrix.needsUpdate = true; if (this.roofMesh.instanceColor) this.roofMesh.instanceColor.needsUpdate = true; }
    this.trimMesh.count = trimCount;
    if (trimCount > 0) { this.trimMesh.instanceMatrix.needsUpdate = true; if (this.trimMesh.instanceColor) this.trimMesh.instanceColor.needsUpdate = true; }
    this.awningMesh.count = awnCount;
    if (awnCount > 0) { this.awningMesh.instanceMatrix.needsUpdate = true; if (this.awningMesh.instanceColor) this.awningMesh.instanceColor.needsUpdate = true; }
    this.doorFrameMesh.count = doorCount;
    if (doorCount > 0) this.doorFrameMesh.instanceMatrix.needsUpdate = true;
    this.chimneyMesh.count = chimneyCount;
    if (chimneyCount > 0) this.chimneyMesh.instanceMatrix.needsUpdate = true;
    this.towerMesh.count = towerCount;
    if (towerCount > 0) this.towerMesh.instanceMatrix.needsUpdate = true;
    this.spireMesh.count = spireCount;
    if (spireCount > 0) this.spireMesh.instanceMatrix.needsUpdate = true;
    this.cutGlowMesh.count = cutCount;
    if (cutCount > 0) { this.cutGlowMesh.instanceMatrix.needsUpdate = true; if (this.cutGlowMesh.instanceColor) this.cutGlowMesh.instanceColor.needsUpdate = true; }
    this.glassMesh.count = glassCount;
    if (glassCount > 0) this.glassMesh.instanceMatrix.needsUpdate = true;

    // ---------------- Interiors (near player only) ----------------
    this.packInteriors(px, py, pz, nightFactor, dt);

    // Major slabs physics
    this.updateSlabs(dt);

    // Floating guild crystal rotation
    this.guildCrystal.rotation.y += dt * 0.8;
    this.guildCrystal.children[0].rotation.y -= dt * 1.4;
    this.guildCrystal.children[0].rotation.x = Math.sin(this.time) * 0.3;
    this.guildCrystal.children[1].rotation.z += dt * 0.9;
    this.guildCrystal.position.y += Math.sin(this.time * 1.6) * 0.008;
    if (this.R() < dt * 8) {
      const p = this.guildCrystal.position;
      this.effects.cursed(p.x, p.y, p.z, 0xb14eff, 2, 4, 0.45);
    }
  }

  private packInteriors(px: number, py: number, pz: number, nightFactor: number, dt: number): void {
    const fCounts = new Map<string, number>();
    const fCaps = new Map<string, number>();
    for (const [type, m] of this.furnMeshes) {
      fCounts.set(type, 0);
      fCaps.set(type, 480);
      void m;
    }
    const fIdx = [0, 0, 0, 0];
    let cCount = 0;
    let gCount = 0;
    let wCount = 0;
    const wallCap = 1600;
    const glowScale = 1.4 + nightFactor * 1.5;

    const insideB = this.findInteriorBuilding(px, py, pz);

    for (const b of this.world.buildings) {
      const dx = b.x - px, dz = b.z - pz;
      const dist = Math.hypot(dx, dz);
      if (dist > 115 || b.destroyed) continue;
      const effH = b.sliceY > 0 ? b.sliceY : b.h;
      const roomCeil = roomCeilLocal(b, effH);
      if (roomCeil < 2.2) continue;

      // Floor & ceiling
      const fi = b.interiorStyle === "medieval" || b.interiorStyle === "cozy" || b.interiorStyle === "forge" || b.interiorStyle === "potion" ? 0
        : b.interiorStyle === "marble" || b.interiorStyle === "royal" ? 1
        : b.interiorStyle === "diner" || b.interiorStyle === "industrial" || b.interiorStyle === "modern" ? 2 : 3;
      const fim = this.floorMeshes[fi];
      if (fIdx[fi] < 80) {
        this.dummy.position.set(b.x, b.yBase + 0.04, b.z);
        this.dummy.rotation.set(0, 0, 0);
        this.dummy.scale.set(b.w - 0.5, 1, b.d - 0.5);
        this.dummy.updateMatrix();
        fim.setMatrixAt(fIdx[fi]++, this.dummy.matrix);
      }
      if (cCount < 80) {
        this.dummy.position.set(b.x, b.yBase + roomCeil, b.z);
        this.dummy.rotation.set(0, 0, 0);
        this.dummy.scale.set(b.w, 1, b.d);
        this.dummy.updateMatrix();
        this.ceilMesh.setMatrixAt(cCount++, this.dummy.matrix);
      }

      // Painted interior wall liners with matching door & window openings
      if (dist < 88) {
        const paint = this.interiorPaint[b.interiorStyle] ?? 0xe8e4dc;
        const t = 0.45;
        const x0 = b.x - b.w / 2, x1 = b.x + b.w / 2;
        const z0 = b.z - b.d / 2, z1 = b.z + b.d / 2;
        const sides = computeBuildingOpenings(b, effH);
        const pushLiner = (cx: number, cy: number, cz: number, sx: number, sy: number, sz: number, col: number) => {
          if (wCount >= wallCap || sx < 0.03 || sy < 0.03 || sz < 0.03) return;
          this.dummy.position.set(cx, cy, cz);
          this.dummy.rotation.set(0, 0, 0);
          this.dummy.scale.set(sx, sy, sz);
          this.dummy.updateMatrix();
          this.wallInnerMesh.setMatrixAt(wCount, this.dummy.matrix);
          this.cTmp.setHex(col);
          this.wallInnerMesh.setColorAt(wCount, this.cTmp);
          wCount++;
        };
        const linerSeg = (sideIdx: number, a: number, bb: number, minY: number, maxY: number) => {
          if (bb - a < 0.08 || maxY - minY < 0.06) return;
          const my = (minY + maxY) * 0.5, mh = maxY - minY, mw = bb - a, mx = (a + bb) * 0.5;
          if (sideIdx === 0) pushLiner(mx, my, z0 + t + 0.03, mw, mh, 0.06, paint);
          else if (sideIdx === 1) pushLiner(mx, my, z1 - t - 0.03, mw, mh, 0.06, paint);
          else if (sideIdx === 2) pushLiner(x0 + t + 0.03, my, mx, 0.06, mh, mw, paint);
          else pushLiner(x1 - t - 0.03, my, mx, 0.06, mh, mw, paint);
          // Dark baseboard at floor contact
          if (minY < b.yBase + 0.05 && mh > 0.4) {
            if (sideIdx === 0) pushLiner(mx, b.yBase + 0.07, z0 + t + 0.065, mw, 0.14, 0.03, 0x2b2420);
            else if (sideIdx === 1) pushLiner(mx, b.yBase + 0.07, z1 - t - 0.065, mw, 0.14, 0.03, 0x2b2420);
            else if (sideIdx === 2) pushLiner(x0 + t + 0.065, b.yBase + 0.07, mx, 0.03, 0.14, mw, 0x2b2420);
            else pushLiner(x1 - t - 0.065, b.yBase + 0.07, mx, 0.03, 0.14, mw, 0x2b2420);
          }
        };
        for (let si = 0; si < 4; si++) {
          const side = sides[si];
          const isX = si < 2;
          const fixedFrom = isX ? (si === 0 ? x0 : x0) : z0 + t;
          const fixedTo = isX ? x1 : z1 - t;
          const sorted = side.ops.slice().sort((p, q) => p.c - q.c);
          let cur = fixedFrom;
          const roomTopY = b.yBase + roomCeil;
          for (const op of sorted) {
            const l = Math.max(fixedFrom, op.c - op.halfW), r = Math.min(fixedTo, op.c + op.halfW);
            if (r <= l) continue;
            linerSeg(si, cur, l, b.yBase, roomTopY);
            if (op.y0 > 0.05) linerSeg(si, l, r, b.yBase, Math.min(roomTopY, b.yBase + op.y0));
            if (op.y1 < roomCeil - 0.05) linerSeg(si, l, r, b.yBase + op.y1, roomTopY);
            cur = Math.max(cur, r);
          }
          linerSeg(si, cur, fixedTo, b.yBase, roomTopY);
        }
        // Ceiling light panels (warm glowing fixtures on room ceiling)
        const lx = b.w * 0.25, lz = b.d * 0.25;
        for (const [ox, oz] of [[-lx, -lz], [lx, -lz], [-lx, lz], [lx, lz]]) {
          if (gCount >= 2195) break;
          this.dummy.position.set(b.x + ox, b.yBase + roomCeil - 0.09, b.z + oz);
          this.dummy.rotation.set(0, 0, 0);
          this.dummy.scale.set(Math.min(1.5, b.w * 0.08), 0.05, Math.min(1.5, b.d * 0.08));
          this.dummy.updateMatrix();
          this.glowMesh.setMatrixAt(gCount, this.dummy.matrix);
          this.cTmp.setHex(b.interiorStyle === "club" ? 0xff4fd8 : b.interiorStyle === "potion" ? 0xd8b4fe : 0xffe6b8).multiplyScalar(1.25);
          this.glowMesh.setColorAt(gCount, this.cTmp);
          gCount++;
        }
      }

      // Furniture pieces
      for (const f of b.furniture) {
        const meta = FURNITURE_META[f.type];
        if (!meta) continue;
        if (f.y - b.yBase > roomCeil - 0.15) continue; // above sliced room
        const im = this.furnMeshes.get(f.type);
        if (!im) continue;
        const idx = fCounts.get(f.type)!;
        if (idx >= fCaps.get(f.type)!) continue;
        this.dummy.position.set(f.x, f.y, f.z);
        this.dummy.rotation.set(0, f.rot, 0);
        this.dummy.scale.set(f.s, f.s, f.s);
        this.dummy.updateMatrix();
        im.setMatrixAt(idx, this.dummy.matrix);
        fCounts.set(f.type, idx + 1);

        // Glow details (emissive bits)
        const bits = GLOW_BITS[f.type];
        if (bits) {
          const cr = Math.cos(f.rot), sr = Math.sin(f.rot);
          for (const gb of bits) {
            if (gCount >= 2200) break;
            if (f.y + gb.y * f.s - b.yBase > roomCeil + 0.3) continue;
            const lx = gb.x * f.s, lz = gb.z * f.s;
            this.dummy.position.set(f.x + lx * cr + lz * sr, f.y + gb.y * f.s, f.z - lx * sr + lz * cr);
            this.dummy.rotation.set(0, f.rot, 0);
            this.dummy.scale.set(gb.sx * f.s, gb.sy * f.s, gb.sz * f.s);
            this.dummy.updateMatrix();
            this.glowMesh.setMatrixAt(gCount, this.dummy.matrix);
            this.cTmp.setHex(gb.color).multiplyScalar(glowScale);
            this.glowMesh.setColorAt(gCount, this.cTmp);
            gCount++;
          }
        }
      }

      // Interior light in the building player is inside
      if (insideB === b) {
        this.interiorLight.position.set(b.x, b.yBase + roomCeil - 0.5, b.z);
        const lc = b.interiorStyle === "forge" ? 0xff8c3a
          : b.interiorStyle === "potion" ? 0xb86bff
          : b.interiorStyle === "club" ? 0xff4fd8
          : b.interiorStyle === "dojo" ? 0xd9b8ff
          : b.interiorStyle === "medieval" ? 0xffb868 : 0xffe4b5;
        this.interiorLight.color.setHex(lc);
        this.interiorLight.intensity = 26;
        this.interiorLight.distance = Math.max(b.w, b.d) * 1.5;
      }
    }

    if (!insideB || insideB.destroyed) this.interiorLight.intensity = 0;

    for (const [type, im] of this.furnMeshes) {
      im.count = fCounts.get(type)!;
      if (im.count > 0) im.instanceMatrix.needsUpdate = true;
    }
    for (let i = 0; i < 4; i++) {
      this.floorMeshes[i].count = fIdx[i];
      if (fIdx[i] > 0) this.floorMeshes[i].instanceMatrix.needsUpdate = true;
    }
    this.ceilMesh.count = cCount;
    if (cCount > 0) this.ceilMesh.instanceMatrix.needsUpdate = true;
    this.wallInnerMesh.count = wCount;
    if (wCount > 0) {
      this.wallInnerMesh.instanceMatrix.needsUpdate = true;
      if (this.wallInnerMesh.instanceColor) this.wallInnerMesh.instanceColor.needsUpdate = true;
    }
    this.glowMesh.count = gCount;
    if (gCount > 0) { this.glowMesh.instanceMatrix.needsUpdate = true; if (this.glowMesh.instanceColor) this.glowMesh.instanceColor.needsUpdate = true; }

    // Hearth / forge / brazier / cauldron fire & chimney smoke near player
    this.fireTimer -= dt;
    if (this.fireTimer <= 0) {
      this.fireTimer = 0.14;
      for (const b of this.world.buildings) {
        if (b.destroyed) continue;
        const d = Math.hypot(b.x - px, b.z - pz);
        if (d > 75) continue;
        const effH = b.sliceY > 0 ? b.sliceY : b.h;
        const roomCeil = roomCeilLocal(b, effH);
        for (const f of b.furniture) {
          if (f.y - b.yBase > roomCeil) continue;
          if (f.type === "hearth" || f.type === "forge") {
            this.effects.fire(f.x, f.y + 0.45 * f.s, f.z, 0.9 * f.s);
            this.effects.smoke(f.x, f.y + 1.6 * f.s, f.z, 0.35, 0.7);
          } else if (f.type === "brazier") {
            this.effects.fire(f.x, f.y + 1.15 * f.s, f.z, 0.8);
          } else if (f.type === "cauldron") {
            this.effects.cursed(f.x, f.y + 1.1 * f.s, f.z, 0x80ff70, 2, 1.5, 0.3);
          }
        }
      }
    }
    this.smokeTimer -= dt;
    if (this.smokeTimer <= 0 && nightFactor > 0.25) {
      this.smokeTimer = 0.5;
      // Chimney smoke from nearby cottages
      let emitted = 0;
      for (const b of this.world.buildings) {
        if (b.style !== "timber" || b.destroyed || b.sliceY > 0) continue;
        const d = Math.hypot(b.x - px, b.z - pz);
        if (d > 95 || d < 5) continue;
        this.effects.smoke(b.x + b.w * 0.25, b.yBase + b.h + 4, b.z, 0.62, 0.8);
        if (++emitted >= 6) break;
      }
    }
  }

  private updateSlabs(dt: number): void {
    for (const s of this.slabs) {
      if (!s.active) continue;
      s.life -= dt;
      s.vy -= 23 * dt;
      s.x += s.vx * dt;
      s.y += s.vy * dt;
      s.z += s.vz * dt;
      s.rx += s.avx * dt;
      s.rz += s.avz * dt;
      const gh = groundHeightAt(s.x, s.z, this.world);
      const halfH = (s.h * 0.5) * Math.max(0.35, Math.abs(Math.cos(s.rx) * Math.cos(s.rz)));
      if (s.y - halfH <= gh) {
        s.y = gh + halfH;
        if (!s.hitGround && Math.abs(s.vy) > 4) {
          s.hitGround = true;
          this.effects.dustPlume(s.x, gh, s.z, 1.2);
          this.effects.concreteDust(s.x, gh + 1, s.z, 24, 2);
          for (let k = 0; k < 10; k++) {
            this.effects.spawnDebris(s.x + (this.R() - 0.5) * s.w, gh + 1, s.z + (this.R() - 0.5) * s.d,
              (this.R() - 0.5) * 16, 4 + this.R() * 10, (this.R() - 0.5) * 16, 0.9, 0.7, 1.0, s.colorHex);
          }
          this.onSlabImpact?.(s.x, s.z, Math.max(s.w, s.d) * 0.75, Math.min(1.5, Math.abs(s.vy) / 15));
          s.vy = -s.vy * 0.15;
          s.vx *= 0.4; s.vz *= 0.4;
          s.avx *= 0.35; s.avz *= 0.35;
        } else {
          s.vy = 0;
          s.vx *= 0.85; s.vz *= 0.85;
          s.rx *= 0.94; s.rz *= 0.94;
          s.groundTimer += dt;
        }
      }
      if (s.life <= 0 || s.groundTimer > 2.4) {
        // Shatter into rubble field and deactivate big slab
        for (let k = 0; k < 9; k++) {
          this.effects.spawnDebris(
            s.x + (this.R() - 0.5) * s.w, gh + 1.2 + this.R() * 2, s.z + (this.R() - 0.5) * s.d,
            (this.R() - 0.5) * 4, 1 + this.R() * 3, (this.R() - 0.5) * 4,
            Math.max(0.7, s.w * 0.2), Math.max(0.5, s.h * 0.12), Math.max(0.7, s.d * 0.2), s.colorHex,
          );
        }
        s.active = false;
        s.mesh.visible = false;
        continue;
      }
      s.mesh.position.set(s.x, s.y, s.z);
      s.mesh.rotation.set(s.rx, s.ry, s.rz);
      s.mesh.scale.set(s.w, s.h, s.d);
      const mat = s.mesh.material as THREE.MeshStandardMaterial;
      mat.emissiveIntensity = 0.15 + 0.2 * Math.sin(this.time * 3);
    }
  }

  dispose(): void {
    const mats = new Set<THREE.Material>();
    const geos = new Set<THREE.BufferGeometry>();
    this.group.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.geometry) geos.add(m.geometry);
      if (m.material) {
        const list = Array.isArray(m.material) ? m.material : [m.material];
        for (const mt of list) mats.add(mt);
      }
    });
    for (const g of geos) g.dispose();
    for (const m of mats) {
      const std = m as THREE.MeshStandardMaterial;
      if (std.map) std.map.dispose();
      if (std.emissiveMap) std.emissiveMap.dispose();
      m.dispose();
    }
  }
}

function worldCap(world: WorldData): number {
  return world.buildings.length + 20;
}

// ---------------------------------------------------------------------------
// Procedural textures & geometry builders
// ---------------------------------------------------------------------------

function makeFacade(style: StyleKey): FacadeSet {
  const S = 512;
  const c = document.createElement("canvas");
  c.width = S; c.height = S;
  const ctx = c.getContext("2d")!;
  const e = document.createElement("canvas");
  e.width = S; e.height = S;
  const ectx = e.getContext("2d")!;

  ectx.fillStyle = "#000000";
  ectx.fillRect(0, 0, S, S);
  const rng = mulberry32(style.length * 9187 + style.charCodeAt(0) * 31);

  // Base near-white so instanceColor tints building cleanly
  ctx.fillStyle = "#eeeeee";
  ctx.fillRect(0, 0, S, S);

  if (style === "stone") {
    // Ashlar stone courses
    for (let y = 0; y < S; y += 32) {
      ctx.fillStyle = (y / 32) % 2 === 0 ? "#ececec" : "#e2e2e2";
      ctx.fillRect(0, y, S, 31);
      ctx.fillStyle = "#c8c8c8";
      ctx.fillRect(0, y + 31, S, 2);
      for (let x = ((y / 32) % 2) * 32; x < S; x += 64) ctx.fillRect(x, y, 2, 32);
    }
  } else if (style === "brick") {
    for (let y = 0; y < S; y += 12) {
      ctx.fillStyle = "rgba(120,100,90,0.10)";
      ctx.fillRect(0, y, S, 1.5);
    }
    // Horizontal floor bands
    for (let fy = 0; fy < 4; fy++) {
      ctx.fillStyle = "rgba(70,70,80,0.18)";
      ctx.fillRect(0, fy * 128, S, 6);
    }
  } else if (style === "timber") {
    // Cream plaster + dark timber framing
    ctx.fillStyle = "#f6efe2";
    ctx.fillRect(0, 0, S, S);
    ctx.fillStyle = "#4c3524";
    ctx.fillRect(0, 0, S, 18);
    ctx.fillRect(0, S - 20, S, 20);
    ctx.fillRect(0, 248, S, 16);
    for (const x of [0, 128, 256, 384, S - 14]) ctx.fillRect(x, 0, 14, S);
    ctx.strokeStyle = "#4c3524";
    ctx.lineWidth = 11;
    for (const bx of [0, 128, 256, 384]) {
      ctx.beginPath(); ctx.moveTo(bx + 8, 256); ctx.lineTo(bx + 120, 126); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(bx + 120, 252); ctx.lineTo(bx + 8, 134); ctx.stroke();
    }
  } else if (style === "japan") {
    ctx.fillStyle = "#efe4cc";
    ctx.fillRect(0, 0, S, S);
    ctx.fillStyle = "#3a2618";
    ctx.fillRect(0, 0, S, 20);
    ctx.fillRect(0, 124, S, 10);
    ctx.fillRect(0, 252, S, 16);
    ctx.fillRect(0, 380, S, 10);
    ctx.fillRect(0, 500, S, 12);
  }

  // Architectural window bays
  if (style === "glass" || style === "deco") {
    // 8x8 fine curtain-wall bays per tile with real mullions on diffuse AND emissive maps
    const cell = S / 8;
    for (let r = 0; r < 8; r++) {
      for (let col = 0; col < 8; col++) {
        const cx = col * cell, cy = r * cell;
        // Spandrel band (floor slab line)
        ctx.fillStyle = style === "glass" ? "#4a6278" : "#d2d2d2";
        ctx.fillRect(cx, cy, cell, 9);
        ctx.fillStyle = "#26313e";
        ctx.fillRect(cx, cy, 3, cell);
        // Glass pane
        const wx = cx + 3, wy = cy + 9, ww = cell - 3, wh = cell - 9;
        const g = ctx.createLinearGradient(wx, wy, wx + ww, wy + wh);
        if (style === "glass") { g.addColorStop(0, "#7aa8c8"); g.addColorStop(0.55, "#3d6c8e"); g.addColorStop(1, "#6c9bbd"); }
        else { g.addColorStop(0, "#52738e"); g.addColorStop(1, "#2b4258"); }
        ctx.fillStyle = g;
        ctx.fillRect(wx, wy, ww, wh);
        // Reflection diagonal sheen
        ctx.fillStyle = "rgba(255,255,255,0.10)";
        ctx.beginPath();
        ctx.moveTo(wx, wy + wh * 0.7); ctx.lineTo(wx + ww * 0.45, wy); ctx.lineTo(wx + ww * 0.75, wy); ctx.lineTo(wx, wy + wh * 0.95);
        ctx.closePath(); ctx.fill();
        // Transom bar
        ctx.fillStyle = "rgba(25,34,46,0.8)";
        ctx.fillRect(wx, wy + wh * 0.42, ww, 2);

        // Emissive lit window (~34% bays lit, varied interior warmth & blinds)
        if (rng() < 0.34) {
          const warm = rng();
          ectx.fillStyle = warm < 0.5 ? "#ffc978" : warm < 0.78 ? "#ffe0a8" : warm < 0.92 ? "#ffdca8" : "#9bd8ee";
          ectx.fillRect(wx, wy, ww, wh);
          // Interior shade / blinds gradient so lit windows aren't flat solid squares
          ectx.fillStyle = "rgba(40,24,10,0.32)";
          if (rng() < 0.5) ectx.fillRect(wx, wy, ww, wh * 0.45);
          else ectx.fillRect(wx, wy, ww * 0.32, wh);
          // Mullions on emissive map
          ectx.fillStyle = "#141c26";
          ectx.fillRect(wx, wy + wh * 0.42, ww, 2);
        }
      }
    }
  } else {
    // 4x4 windows for masonry / timber / japan styles
    for (let r = 0; r < 4; r++) {
      for (let col = 0; col < 4; col++) {
        const cx = col * 128;
        const cy = r * 128;
        let wx = cx + 26, wy = cy + 30, ww = 76, wh = 78;
        if (style === "timber") { wx = cx + 38; wy = cy + 36; ww = 52; wh = 52; }
        if (style === "stone") { wx = cx + 46; wy = cy + 34; ww = 36; wh = 76; }
        if (style === "japan") { wx = cx + 16; wy = cy + 26; ww = 96; wh = 88; }

        ctx.fillStyle = style === "timber" || style === "japan" ? "#3e2818" : "#3c4654";
        ctx.fillRect(wx - 5, wy - 5, ww + 10, wh + 10);
        const g = ctx.createLinearGradient(wx, wy, wx + ww, wy + wh);
        g.addColorStop(0, "#4d6d8a"); g.addColorStop(1, "#263a4e");
        ctx.fillStyle = g;
        ctx.fillRect(wx, wy, ww, wh);

        if (style === "timber" || style === "stone" || style === "japan") {
          ctx.fillStyle = "#3e2818";
          ctx.fillRect(wx + ww * 0.5 - 2, wy, 4, wh);
          ctx.fillRect(wx, wy + wh * 0.5 - 2, ww, 4);
        } else {
          ctx.fillStyle = "#d8d8d8";
          ctx.fillRect(wx - 8, wy + wh + 4, ww + 16, 7);
        }

        if (rng() < 0.34) {
          const warm = rng();
          ectx.fillStyle = warm < 0.55 ? "#ffcb7d" : warm < 0.85 ? "#ffe4b5" : "#a3e3f5";
          ectx.fillRect(wx + 1, wy + 1, ww - 2, wh - 2);
          ectx.fillStyle = "rgba(50,30,14,0.32)";
          if (rng() < 0.5) ectx.fillRect(wx + 1, wy + 1, ww * 0.35, wh - 2);
          else ectx.fillRect(wx + 1, wy + 1, ww - 2, wh * 0.35);
          // Mullions on emissive map so windows keep cross detail when glowing
          ectx.fillStyle = "#24180e";
          ectx.fillRect(wx + ww * 0.5 - 2, wy, 4, wh);
          ectx.fillRect(wx, wy + wh * 0.5 - 2, ww, 4);
        }
      }
    }
  }

  if (style === "japan") {
    // Fine shoji lattice
    ctx.strokeStyle = "rgba(80,50,25,0.55)";
    ctx.lineWidth = 2;
    for (let y = 0; y < S; y += 22) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(S, y); ctx.stroke(); }
  }

  const map = new THREE.CanvasTexture(c);
  map.colorSpace = THREE.SRGBColorSpace;
  map.wrapS = map.wrapT = THREE.RepeatWrapping;
  map.anisotropy = 4;
  const emissiveMap = new THREE.CanvasTexture(e);
  emissiveMap.colorSpace = THREE.SRGBColorSpace;
  emissiveMap.wrapS = emissiveMap.wrapT = THREE.RepeatWrapping;

  const mat = new THREE.MeshStandardMaterial({
    map,
    emissiveMap,
    emissive: new THREE.Color(0xffffff),
    emissiveIntensity: 0.05,
    roughness: style === "glass" ? 0.2 : style === "deco" ? 0.68 : 0.86,
    metalness: style === "glass" ? 0.48 : 0.04,
  });
  return { mat, map, emissiveMap };
}

function makeRoofTexture(): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 256; c.height = 256;
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = "#e2e2e2";
  ctx.fillRect(0, 0, 256, 256);
  for (let y = 0; y < 256; y += 16) {
    ctx.fillStyle = "#b5b5b5";
    ctx.fillRect(0, y, 256, 3);
    for (let x = ((y / 16) % 2) * 16; x < 256; x += 32) {
      ctx.fillRect(x, y, 2, 16);
    }
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return t;
}

function makeWoodFloorTexture(): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 256; c.height = 256;
  const ctx = c.getContext("2d")!;
  const rng = mulberry32(123);
  for (let y = 0; y < 256; y += 16) {
    const s = 175 + Math.floor(rng() * 40);
    ctx.fillStyle = `rgb(${s},${Math.round(s * 0.72)},${Math.round(s * 0.48)})`;
    ctx.fillRect(0, y, 256, 15);
    ctx.fillStyle = "rgba(50,30,15,0.35)";
    ctx.fillRect(0, y + 15, 256, 1);
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(3, 3);
  return t;
}

function makeMarbleFloorTexture(): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 256; c.height = 256;
  const ctx = c.getContext("2d")!;
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 4; x++) {
      ctx.fillStyle = (x + y) % 2 === 0 ? "#f4f1ea" : "#cfc9be";
      ctx.fillRect(x * 64, y * 64, 64, 64);
      ctx.strokeStyle = "rgba(150,140,120,0.35)";
      ctx.strokeRect(x * 64, y * 64, 64, 64);
    }
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(4, 4);
  return t;
}

function makeTileFloorTexture(): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 128; c.height = 128;
  const ctx = c.getContext("2d")!;
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      ctx.fillStyle = (x + y) % 2 === 0 ? "#e8e8ec" : "#454854";
      ctx.fillRect(x * 16, y * 16, 16, 16);
    }
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(6, 6);
  return t;
}

function makePitchedRoofGeo(): THREE.BufferGeometry {
  // Unit gable prism ridge along X: base [-0.5, 0, -0.5]..[0.5, 0, 0.5], ridge at y=1, z=0
  const A = [-0.5, 0, -0.5], B = [0.5, 0, -0.5], C = [0.5, 0, 0.5], D = [-0.5, 0, 0.5];
  const R1 = [-0.5, 1, 0], R2 = [0.5, 1, 0];
  const tris: number[][] = [
    // South slope (D, C, R2, R1)
    D, C, R2, D, R2, R1,
    // North slope (B, A, R1, R2)
    B, A, R1, B, R1, R2,
    // Gable ends (D, A, R1) left, (C, B, R2) right
    A, D, R1, B, C, R2,
  ];
  const pos = new Float32Array(tris.flat());
  const uv = new Float32Array((pos.length / 3) * 2);
  for (let i = 0; i < pos.length / 9; i++) {
    uv[i * 6] = 0; uv[i * 6 + 1] = 0;
    uv[i * 6 + 2] = 2; uv[i * 6 + 3] = 0;
    uv[i * 6 + 4] = 2; uv[i * 6 + 5] = 1.5;
    uv[i * 6 + 6] = 0; uv[i * 6 + 7] = 0;
    uv[i * 6 + 8] = 2; uv[i * 6 + 9] = 1.5;
    uv[i * 6 + 10] = 0; uv[i * 6 + 11] = 1.5;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  g.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
  g.computeVertexNormals();
  return g;
}

// ---------------------------------------------------------------------------
// Detailed furniture geometry builders (baked vertex colors) + emissive bits
// ---------------------------------------------------------------------------

const GLOW_BITS: Record<string, { x: number; y: number; z: number; sx: number; sy: number; sz: number; color: number }[]> = {
  chandelier: [
    { x: 0.55, y: 0.05, z: 0, sx: 0.18, sy: 0.18, sz: 0.18, color: 0xffd27a },
    { x: -0.55, y: 0.05, z: 0, sx: 0.18, sy: 0.18, sz: 0.18, color: 0xffd27a },
    { x: 0, y: 0.05, z: 0.55, sx: 0.18, sy: 0.18, sz: 0.18, color: 0xffd27a },
    { x: 0, y: 0.05, z: -0.55, sx: 0.18, sy: 0.18, sz: 0.18, color: 0xffd27a },
  ],
  floorLamp: [{ x: 0, y: 1.52, z: 0, sx: 0.42, sy: 0.36, sz: 0.42, color: 0xffdf9e }],
  hearth: [{ x: 0, y: 0.42, z: 0.16, sx: 1.05, sy: 0.6, sz: 0.4, color: 0xff7722 }],
  forge: [{ x: 0, y: 0.95, z: 0.45, sx: 1.1, sy: 0.45, sz: 0.5, color: 0xff5a1a }],
  brazier: [{ x: 0, y: 1.1, z: 0, sx: 0.45, sy: 0.28, sz: 0.45, color: 0xff8c2a }],
  cauldron: [{ x: 0, y: 0.92, z: 0, sx: 0.88, sy: 0.08, sz: 0.88, color: 0x7aff6b }],
  crystal: [{ x: 0, y: 0.55, z: 0, sx: 0.42, sy: 0.65, sz: 0.42, color: 0xc77dff }],
  djbooth: [{ x: 0, y: 1.15, z: -0.2, sx: 1.8, sy: 0.42, sz: 0.08, color: 0xff3d8b }],
  potionShelf: [
    { x: -0.6, y: 0.62, z: 0.12, sx: 0.18, sy: 0.28, sz: 0.18, color: 0x59f3ff },
    { x: 0.2, y: 1.15, z: 0.12, sx: 0.18, sy: 0.28, sz: 0.18, color: 0xff5eb3 },
    { x: -0.3, y: 1.68, z: 0.12, sx: 0.18, sy: 0.28, sz: 0.18, color: 0x9bff6b },
  ],
  altar: [{ x: 0, y: 1.35, z: 0, sx: 0.48, sy: 0.5, sz: 0.48, color: 0xc77dff }],
};

const BOOK_COLORS = [0xc1121f, 0x3a86ff, 0x2a9d8f, 0xe9c46a, 0x6a4c93, 0xe76f51, 0x2b2d42, 0x8ac926];

function buildFurnitureGeo(type: string): THREE.BufferGeometry {
  const p: THREE.BufferGeometry[] = [];
  switch (type) {
    case "table":
      p.push(box(1.5, 0.08, 1.0, 0, 0.8, 0, 0x8d5b3c));
      for (const sx of [-0.62, 0.62]) for (const sz of [-0.38, 0.38]) p.push(box(0.08, 0.78, 0.08, sx, 0.39, sz, 0x5c3d24));
      p.push(box(0.28, 0.05, 0.28, -0.3, 0.86, 0, 0xffffff)); // book/plate
      break;
    case "roundTable":
      p.push(cyl(0.65, 0.65, 0.07, 0, 0.8, 0, 0x8d5b3c, 16));
      p.push(cyl(0.08, 0.1, 0.78, 0, 0.39, 0, 0x4a3222, 10));
      p.push(cyl(0.38, 0.42, 0.05, 0, 0.03, 0, 0x4a3222, 12));
      // Mug on table
      p.push(cyl(0.08, 0.07, 0.16, 0.22, 0.9, 0.15, 0xf8f9fa, 8));
      p.push(cyl(0.08, 0.07, 0.16, -0.2, 0.9, -0.12, 0xffd166, 8));
      break;
    case "chair":
      p.push(box(0.52, 0.07, 0.52, 0, 0.45, 0, 0x8d5b3c));
      p.push(box(0.52, 0.5, 0.07, 0, 0.72, -0.23, 0x8d5b3c));
      for (const sx of [-0.2, 0.2]) for (const sz of [-0.2, 0.2]) p.push(box(0.06, 0.44, 0.06, sx, 0.22, sz, 0x5c3d24));
      break;
    case "stool":
      p.push(cyl(0.24, 0.24, 0.08, 0, 0.64, 0, 0xd90429, 12));
      p.push(cyl(0.04, 0.05, 0.6, 0, 0.3, 0, 0x495057, 8));
      p.push(cyl(0.2, 0.22, 0.04, 0, 0.03, 0, 0x343a40, 10));
      break;
    case "sofa":
      p.push(box(2.0, 0.34, 0.88, 0, 0.26, 0, 0x3ec1b0));
      p.push(box(2.0, 0.56, 0.2, 0, 0.64, -0.34, 0x35a896));
      p.push(box(0.2, 0.48, 0.88, -0.9, 0.42, 0, 0x35a896));
      p.push(box(0.2, 0.48, 0.88, 0.9, 0.42, 0, 0x35a896));
      p.push(box(0.76, 0.1, 0.62, -0.42, 0.46, 0.06, 0x6ff7e0));
      p.push(box(0.76, 0.1, 0.62, 0.42, 0.46, 0.06, 0x6ff7e0));
      break;
    case "bed":
      p.push(box(1.6, 0.26, 2.2, 0, 0.16, 0, 0x6f4518));
      p.push(box(1.6, 0.85, 0.1, 0, 0.5, -1.05, 0x6f4518));
      p.push(box(1.48, 0.2, 2.05, 0, 0.36, 0, 0xf8f9fa));
      p.push(box(1.5, 0.12, 1.45, 0, 0.5, 0.28, 0x3a86ff));
      p.push(box(0.56, 0.12, 0.34, -0.35, 0.5, -0.76, 0xffffff));
      p.push(box(0.56, 0.12, 0.34, 0.35, 0.5, -0.76, 0xffffff));
      break;
    case "counter":
      p.push(box(3.4, 1.0, 0.8, 0, 0.5, 0, 0x6f4518));
      p.push(box(3.5, 0.08, 0.9, 0, 1.04, 0, 0xe9ecef));
      p.push(box(3.2, 0.08, 0.05, 0, 0.9, 0.42, 0xd4af37));
      break;
    case "bookshelf":
      p.push(box(2.0, 2.2, 0.08, 0, 1.1, -0.2, 0x5e3d24));
      p.push(box(0.08, 2.2, 0.48, -0.96, 1.1, 0, 0x6f4518));
      p.push(box(0.08, 2.2, 0.48, 0.96, 1.1, 0, 0x6f4518));
      for (let s = 0; s < 4; s++) {
        const sy = 0.25 + s * 0.5;
        p.push(box(2.0, 0.05, 0.48, 0, sy, 0, 0x6f4518));
        for (let b = 0; b < 11; b++) {
          p.push(box(0.13, 0.34 + (b % 3) * 0.03, 0.28, -0.8 + b * 0.16, sy + 0.2, 0.03, BOOK_COLORS[(b + s * 3) % BOOK_COLORS.length]));
        }
      }
      break;
    case "potionShelf":
      p.push(box(2.0, 2.2, 0.08, 0, 1.1, -0.2, 0x5e3d24));
      p.push(box(0.08, 2.2, 0.48, -0.96, 1.1, 0, 0x6f4518));
      p.push(box(0.08, 2.2, 0.48, 0.96, 1.1, 0, 0x6f4518));
      for (let s = 0; s < 4; s++) {
        const sy = 0.25 + s * 0.5;
        p.push(box(2.0, 0.05, 0.48, 0, sy, 0, 0x6f4518));
        for (let b = 0; b < 6; b++) {
          const bx = -0.72 + b * 0.29;
          p.push(cyl(0.08, 0.11, 0.28, bx, sy + 0.16, 0.05, [0x4cc9f0, 0xf72585, 0x80ed99, 0xffd166, 0xb5179e, 0xff7b00][(b + s) % 6], 8));
          p.push(cyl(0.035, 0.05, 0.1, bx, sy + 0.34, 0.05, 0xd8f3dc, 6));
        }
      }
      break;
    case "barrel":
      p.push(cyl(0.44, 0.4, 1.05, 0, 0.52, 0, 0x8d5b3c, 12));
      p.push(cyl(0.455, 0.455, 0.07, 0, 0.25, 0, 0x343a40, 12));
      p.push(cyl(0.455, 0.455, 0.07, 0, 0.8, 0, 0x343a40, 12));
      p.push(cyl(0.4, 0.4, 0.04, 0, 1.05, 0, 0x6f4518, 12));
      break;
    case "crate":
      p.push(box(1.2, 1.2, 1.2, 0, 0.6, 0, 0xb08968));
      p.push(box(1.24, 0.12, 1.24, 0, 0.1, 0, 0x8d5b3c));
      p.push(box(1.24, 0.12, 1.24, 0, 1.1, 0, 0x8d5b3c));
      break;
    case "pillar":
      p.push(box(1.05, 0.35, 1.05, 0, 0.18, 0, 0xd8d8d8));
      p.push(cyl(0.4, 0.46, 5.4, 0, 2.85, 0, 0xeeeeee, 14));
      p.push(box(1.1, 0.3, 1.1, 0, 5.7, 0, 0xd8d8d8));
      break;
    case "floorLamp":
      p.push(cyl(0.22, 0.26, 0.05, 0, 0.03, 0, 0xd4af37, 10));
      p.push(cyl(0.025, 0.03, 1.35, 0, 0.72, 0, 0xd4af37, 8));
      p.push(cyl(0.24, 0.34, 0.42, 0, 1.52, 0, 0xfff1d0, 12));
      break;
    case "rug":
      p.push(box(2.5, 0.02, 3.2, 0, 0.01, 0, 0xffffff));
      p.push(box(2.2, 0.022, 2.9, 0, 0.012, 0, 0xd4af37));
      p.push(box(2.05, 0.024, 2.75, 0, 0.013, 0, 0xdddddd));
      break;
    case "hearth":
      p.push(box(2.0, 0.12, 0.95, 0, 0.06, 0, 0x6c757d));
      p.push(box(0.36, 1.7, 0.85, -0.82, 0.85, 0, 0x7d8590));
      p.push(box(0.36, 1.7, 0.85, 0.82, 0.85, 0, 0x7d8590));
      p.push(box(2.1, 0.28, 1.0, 0, 1.75, 0, 0x5c636e));
      p.push(box(1.4, 1.3, 0.5, 0, 2.45, -0.12, 0x7d8590));
      p.push(box(1.0, 0.5, 0.4, 0, 0.25, 0.05, 0x2b1d14));
      break;
    case "forge":
      p.push(box(2.2, 0.9, 1.6, 0, 0.45, 0, 0x5c4d42));
      p.push(box(2.3, 0.14, 1.7, 0, 0.95, 0, 0x3d332c));
      p.push(box(2.4, 1.2, 0.8, 0, 1.6, -0.35, 0x4a3f37));
      p.push(cyl(0.35, 0.45, 2.2, 0, 3.0, -0.35, 0x3d332c, 8));
      break;
    case "throne":
      p.push(box(1.6, 0.45, 1.3, 0, 0.35, 0, 0xd4af37));
      p.push(box(1.4, 0.3, 1.1, 0, 0.65, 0.05, 0x9b1b30));
      p.push(box(1.5, 1.8, 0.24, 0, 1.45, -0.52, 0xd4af37));
      p.push(box(1.2, 1.5, 0.12, 0, 1.4, -0.38, 0x9b1b30));
      p.push(box(0.22, 0.5, 1.1, -0.72, 0.95, 0, 0xd4af37));
      p.push(box(0.22, 0.5, 1.1, 0.72, 0.95, 0, 0xd4af37));
      p.push(cyl(0, 0.5, 0.5, 0, 2.55, -0.52, 0xffd166, 6));
      break;
    case "brazier":
      p.push(cyl(0.12, 0.18, 0.95, 0, 0.48, 0, 0x343a40, 8));
      p.push(cyl(0.42, 0.22, 0.3, 0, 1.0, 0, 0x495057, 10));
      break;
    case "cauldron":
      p.push(cyl(0.58, 0.4, 0.85, 0, 0.52, 0, 0x212529, 14));
      p.push(cyl(0.62, 0.62, 0.08, 0, 0.92, 0, 0x343a40, 14));
      for (let i = 0; i < 3; i++) {
        const a = (i / 3) * Math.PI * 2;
        p.push(box(0.1, 0.3, 0.1, Math.cos(a) * 0.4, 0.15, Math.sin(a) * 0.4, 0x212529));
      }
      break;
    case "anvil":
      p.push(box(0.7, 0.25, 0.5, 0, 0.12, 0, 0x495057));
      p.push(box(0.4, 0.35, 0.34, 0, 0.42, 0, 0x343a40));
      p.push(box(1.0, 0.22, 0.42, 0.05, 0.72, 0, 0x495057));
      p.push(cyl(0, 0.16, 0.42, 0.6, 0.72, 0, 0x495057, 8));
      break;
    case "weaponRack":
      p.push(box(2.2, 0.1, 0.5, 0, 0.05, 0, 0x5c3d24));
      p.push(box(0.1, 2.0, 0.1, -1.0, 1.0, -0.15, 0x5c3d24));
      p.push(box(0.1, 2.0, 0.1, 1.0, 1.0, -0.15, 0x5c3d24));
      p.push(box(2.1, 0.1, 0.1, 0, 1.7, -0.15, 0x5c3d24));
      p.push(box(2.1, 0.1, 0.1, 0, 0.85, -0.15, 0x5c3d24));
      for (let i = 0; i < 5; i++) {
        const bx = -0.8 + i * 0.4;
        p.push(box(0.06, 1.45, 0.025, bx, 1.1, 0, 0xc8d6df));
        p.push(box(0.22, 0.05, 0.06, bx, 0.42, 0, 0xd4af37));
      }
      break;
    case "plant":
      p.push(cyl(0.32, 0.24, 0.5, 0, 0.25, 0, 0xc96f53, 10));
      p.push(cyl(0.05, 0.07, 0.7, 0, 0.75, 0, 0x6f4518, 6));
      for (let i = 0; i < 6; i++) {
        const a = (i / 6) * Math.PI * 2;
        p.push(box(0.5, 0.06, 0.22, Math.cos(a) * 0.3, 1.05 + (i % 2) * 0.15, Math.sin(a) * 0.3, 0x2d8a4e, -a));
      }
      break;
    case "dinerBooth":
      // Two facing benches + table in middle
      p.push(box(2.2, 0.48, 0.5, 0, 0.24, -0.62, 0xd90429));
      p.push(box(2.2, 0.65, 0.16, 0, 0.82, -0.84, 0xd90429));
      p.push(box(2.2, 0.48, 0.5, 0, 0.24, 0.62, 0xd90429));
      p.push(box(2.2, 0.65, 0.16, 0, 0.82, 0.84, 0xd90429));
      p.push(box(2.0, 0.08, 0.8, 0, 0.78, 0, 0xf8f9fa));
      p.push(box(0.1, 0.74, 0.1, -0.8, 0.37, 0, 0xadb5bd));
      p.push(box(0.1, 0.74, 0.1, 0.8, 0.37, 0, 0xadb5bd));
      break;
    case "kitchen":
      p.push(box(2.4, 0.95, 0.8, 0, 0.48, 0, 0xe9ecef));
      p.push(box(2.45, 0.06, 0.85, 0, 0.98, 0, 0xadb5bd));
      p.push(box(0.6, 0.04, 0.5, -0.5, 1.02, 0, 0x212529));
      p.push(cyl(0.16, 0.14, 0.24, 0.5, 1.12, 0, 0xced4da, 10));
      break;
    case "desk":
      p.push(box(1.5, 0.07, 0.8, 0, 0.78, 0, 0x8d5b3c));
      p.push(box(0.45, 0.75, 0.78, -0.48, 0.38, 0, 0x6f4518));
      p.push(box(0.45, 0.75, 0.78, 0.48, 0.38, 0, 0x6f4518));
      p.push(box(0.55, 0.36, 0.05, 0.05, 1.0, -0.18, 0x212529)); // monitor
      p.push(box(0.18, 0.08, 0.12, 0.05, 0.84, -0.18, 0x495057));
      break;
    case "djbooth":
      p.push(box(2.6, 1.1, 1.1, 0, 0.55, 0, 0x1b1b2f));
      p.push(box(2.7, 0.08, 1.2, 0, 1.14, 0, 0x495057));
      p.push(cyl(0.28, 0.28, 0.06, -0.7, 1.2, 0, 0x111111, 16));
      p.push(cyl(0.28, 0.28, 0.06, 0.7, 1.2, 0, 0x111111, 16));
      break;
    case "altar":
      p.push(box(1.4, 1.0, 1.0, 0, 0.5, 0, 0x3b2d4f));
      p.push(box(1.6, 0.12, 1.2, 0, 1.05, 0, 0xd4af37));
      break;
    case "chandelier":
      p.push(cyl(0.03, 0.03, 0.6, 0, 0.3, 0, 0xd4af37, 6));
      p.push(tintGeo(new THREE.TorusGeometry(0.62, 0.045, 6, 20).rotateX(Math.PI / 2), 0xd4af37));
      p.push(cyl(0.62, 0.62, 0.04, 0, 0, 0, 0xd4af37, 14));
      break;
    case "bannerStand":
      p.push(cyl(0.25, 0.3, 0.08, 0, 0.04, 0, 0x343a40, 10));
      p.push(cyl(0.03, 0.035, 2.8, 0, 1.4, 0, 0xd4af37, 6));
      p.push(box(0.9, 1.6, 0.04, 0, 1.9, 0.05, 0x7b2cbf));
      p.push(box(0.5, 0.5, 0.05, 0, 2.0, 0.06, 0xffd166));
      break;
    case "crystal":
      p.push(cyl(0.3, 0.38, 0.14, 0, 0.07, 0, 0x3b2d4f, 8));
      p.push(tintGeo(new THREE.OctahedronGeometry(0.32, 0).translate(0, 0.5, 0), 0xb14eff));
      break;
    default:
      p.push(box(0.8, 0.8, 0.8, 0, 0.4, 0, 0x8d5b3c));
  }
  return mergeParts(p);
}
