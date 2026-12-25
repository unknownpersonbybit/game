import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { SIM, X_ROADS, Z_ROADS, BRIDGE_XS, CROSS_STREETS_Z, LANE_OFFSET } from "./config";
import { clamp, damp, lerp, wrapAngle, lerpAngle, mulberry32, type RayHit } from "./math";
import { computeHumanoid, advanceGait, createHumanoidPartGeometry, P, PART_COUNT, type HumanoidMotion } from "./humanoid";
import { groundHeightAt, isInWater, districtAt, type WorldData, type BuildingSpec } from "./worldData";
import type { Ped } from "./types";
import type { Effects } from "./effects";
import type { SoundEngine } from "./sound";
import type { DialogueSystem } from "./dialogue";
import type { VehicleSystem } from "./vehicles";
import type { PlayerSystem } from "./player";

export interface CursedSpirit {
  id: number;
  active: boolean;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  heading: number;
  hp: number;
  maxHp: number;
  scale: number;
  attackCd: number;
  lungeTimer: number;
  phase: number;
  hitFlash: number;
  dying: number;
}

export interface PedHitResult {
  kind: "ped" | "spirit";
  index: number;
  t: number;
  x: number;
  y: number;
  z: number;
  headshot: boolean;
}

export interface InteractivePed {
  ped: Ped;
  role: string; // "chat" or shop role
}

const MAX_SLOTS = 96;
const CIV_SLOTS = SIM.PED_CIV_COUNT; // 0..63
const COP_SLOTS_END = CIV_SLOTS + SIM.PED_COP_SLOTS; // 64..77
const SPIRIT_MAX = 14;

const SKIN_TONES = [0xf1c6a4, 0xd9a17c, 0xb87a52, 0x8d5536, 0xe8b894, 0xc68c63];
const SHIRT_COLORS = [0x526372, 0x667466, 0x9b8064, 0x59607c, 0x885d52, 0xa6a39a, 0x44615d, 0x735d75, 0x263b47, 0x8f7561];
const PANTS_COLORS = [0x263449, 0x33343a, 0x465567, 0x474852, 0x292a2c, 0x62584f, 0x3e5b68];
const HAIR_COLORS = [0x151311, 0x2f2018, 0x5c3a21, 0x0c0c0e, 0x8d5524, 0xd4a373];
const ROBE_COLORS = [0x6d28d9, 0x1d4ed8, 0xb91c1c, 0x0f766e, 0xa21caf, 0x334155, 0x9a3412];
const SUIT_COLORS = [0x1e293b, 0x27272a, 0x3f3f46, 0x1f2937, 0x312e81];

function nonIndexed(g: THREE.BufferGeometry): THREE.BufferGeometry {
  return g.index ? g.toNonIndexed() : g;
}

export class PeopleSystem {
  readonly peds: Ped[] = [];
  readonly group = new THREE.Group();
  readonly spirits: CursedSpirit[] = [];
  readonly roles: string[] = new Array(MAX_SLOTS).fill("");
  readonly hp: Float32Array = new Float32Array(MAX_SLOTS);
  readonly bloodTimer: Float32Array = new Float32Array(MAX_SLOTS);

  private meshes: THREE.InstancedMesh[] = [];
  private capMesh!: THREE.InstancedMesh;
  private spiritBodyMesh!: THREE.InstancedMesh;
  private spiritEyeMesh!: THREE.InstancedMesh;
  private dummy = new THREE.Object3D();
  private cTmp = new THREE.Color();
  private mats = new Float32Array(PART_COUNT * 16);
  private hatM = new THREE.Matrix4();
  private localHat = new THREE.Matrix4();
  private motion: HumanoidMotion = {
    heading: 0, phase: 0, speed: 0, moveLat: 0, crouch: 0, airborne: false,
    aim: 0, aimPitch: 0, recoil: 0, meleeT: 0, meleeKind: 1, ragdoll: 0,
    bodyPitch: 0, bodyRoll: 0, stun: 0, flee: 0, clap: 0, talk: 0, sit: 0, scale: 1, seed: 0,
  };
  private rng = mulberry32(512004);
  private time = 0;
  private spawnTimer = 0;
  private ambientChatCd = 6;
  private barkCooldownGlobal = 0;
  private maxPeds = 64;
  private drawDistance = 125;
  private ray: RayHit = { hit: false, t: 1, x: 0, y: 0, z: 0, nx: 0, ny: 1, nz: 0, boxIndex: -1, tag: "", refId: -1 };
  private res = { x: 0, z: 0, hit: false, nx: 0, nz: 0, depth: 0 };
  private activeCopCount = 0;
  private sorcererTimer = 18;
  private lastCursedQuarterSpoken = false;

  // Hooks
  onCrime?: (severity: number, x: number, z: number, kind: string) => void;
  onDamagePlayer?: (amount: number, fromX: number, fromZ: number) => void;
  onPedKilled?: (ped: Ped, byPlayer: boolean, headshot: boolean) => void;
  onSpiritKilled?: (s: CursedSpirit, byPlayer: boolean) => void;
  onGunshotSound?: (kind: "pistol" | "smg" | "shotgun") => void;

  constructor(
    private world: WorldData,
    private effects: Effects,
    private sound: SoundEngine,
    private dialogue: DialogueSystem,
    private vehicles: VehicleSystem,
    private player: PlayerSystem,
  ) {
    this.buildMeshes();
    this.buildPool();
    this.spawnShopkeepers();
    this.resetAmbient();
  }

  private R(): number { return this.rng(); }
  private RR(a: number, b: number): number { return a + (b - a) * this.rng(); }
  private RI(a: number, b: number): number { return Math.floor(this.RR(a, b + 0.999)); }

  private buildMeshes(): void {
    const matDefs: { rough: number; metal: number; color?: number }[] = [
      { rough: 0.82, metal: 0.02 }, // pelvis
      { rough: 0.58, metal: 0.12 }, // chest
      { rough: 0.68, metal: 0.0 },  // head
      { rough: 0.75, metal: 0.05 }, // hair
      { rough: 0.62, metal: 0.1 },  // uarm L
      { rough: 0.66, metal: 0.0 },  // farm L
      { rough: 0.62, metal: 0.1 },  // uarm R
      { rough: 0.66, metal: 0.0 },  // farm R
      { rough: 0.82, metal: 0.02 }, // thigh L
      { rough: 0.82, metal: 0.02 }, // shin L
      { rough: 0.82, metal: 0.02 }, // thigh R
      { rough: 0.82, metal: 0.02 }, // shin R
      { rough: 0.45, metal: 0.08 }, // shoe L
      { rough: 0.45, metal: 0.08 }, // shoe R
      { rough: 0.78, metal: 0.0 },  // neck
      { rough: 0.78, metal: 0.0 },  // ear L
      { rough: 0.78, metal: 0.0 },  // ear R
      { rough: 0.34, metal: 0.0 },  // eye L
      { rough: 0.34, metal: 0.0 },  // eye R
      { rough: 0.28, metal: 0.0 },  // iris L
      { rough: 0.28, metal: 0.0 },  // iris R
      { rough: 0.72, metal: 0.0 },  // nose
      { rough: 0.82, metal: 0.0 },  // mouth
    ];
    for (let i = 0; i < PART_COUNT; i++) {
      const d = matDefs[i];
      const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: d.rough, metalness: d.metal });
      const im = new THREE.InstancedMesh(createHumanoidPartGeometry(i), mat, MAX_SLOTS);
      im.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      im.castShadow = true;
      im.receiveShadow = true;
      im.frustumCulled = false;
      im.count = MAX_SLOTS;
      // Initialize zero matrices so unused slots never render at origin
      this.dummy.position.set(0, -999, 0);
      this.dummy.scale.set(0, 0, 0);
      this.dummy.updateMatrix();
      for (let s = 0; s < MAX_SLOTS; s++) {
        im.setMatrixAt(s, this.dummy.matrix);
        im.setColorAt(s, this.cTmp.setHex(0xffffff));
      }
      this.meshes.push(im);
      this.group.add(im);
    }
    // Police peaked caps (1 draw call for all officers)
    const crown = new THREE.CylinderGeometry(0.145, 0.155, 0.11, 10).translate(0, 0.05, 0);
    const visor = new THREE.BoxGeometry(0.21, 0.022, 0.13).translate(0, 0.01, 0.14);
    const badge = new THREE.BoxGeometry(0.045, 0.05, 0.02).translate(0, 0.06, 0.152);
    const capGeo = mergeGeometries([nonIndexed(crown), nonIndexed(visor), nonIndexed(badge)], false)!;
    capGeo.deleteAttribute("uv");
    this.capMesh = new THREE.InstancedMesh(capGeo, new THREE.MeshStandardMaterial({ color: 0x101b33, roughness: 0.55 }), MAX_SLOTS);
    this.capMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.capMesh.frustumCulled = false;
    this.capMesh.castShadow = true;
    for (let s = 0; s < MAX_SLOTS; s++) this.capMesh.setMatrixAt(s, this.dummy.matrix);
    this.group.add(this.capMesh);

    // Cursed spirits: hunched grotesque body + glowing eyes (2 draw calls)
    const sBodyParts: THREE.BufferGeometry[] = [];
    const torso = new THREE.IcosahedronGeometry(0.62, 1);
    torso.scale(1.05, 1.25, 0.9);
    torso.translate(0, 1.05, 0);
    sBodyParts.push(nonIndexed(torso));
    const head = new THREE.IcosahedronGeometry(0.38, 1);
    head.translate(0, 1.78, 0.34);
    sBodyParts.push(nonIndexed(head));
    for (const side of [-1, 1]) {
      const arm = new THREE.ConeGeometry(0.18, 1.45, 6);
      arm.rotateX(Math.PI * 0.85);
      arm.rotateZ(side * -0.35);
      arm.translate(side * 0.66, 1.05, 0.35);
      sBodyParts.push(nonIndexed(arm));
      const leg = new THREE.ConeGeometry(0.17, 1.1, 6);
      leg.translate(side * 0.28, 0.42, -0.05);
      sBodyParts.push(nonIndexed(leg));
      for (let sp = 0; sp < 4; sp++) {
        const spike = new THREE.ConeGeometry(0.08, 0.45, 5);
        spike.rotateX(-0.6);
        spike.translate(side * (0.2 + sp * 0.1), 1.45 + sp * 0.08, -0.45);
        sBodyParts.push(nonIndexed(spike));
      }
    }
    const sbGeo = mergeGeometries(sBodyParts, false)!;
    sbGeo.deleteAttribute("uv");
    this.spiritBodyMesh = new THREE.InstancedMesh(sbGeo, new THREE.MeshStandardMaterial({ color: 0x1c1129, roughness: 0.42, metalness: 0.25, emissive: 0x2b0b4a, emissiveIntensity: 0.55 }), SPIRIT_MAX);
    this.spiritBodyMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.spiritBodyMesh.frustumCulled = false;
    this.spiritBodyMesh.castShadow = true;

    const eL = new THREE.SphereGeometry(0.085, 8, 6).translate(0.14, 1.84, 0.68);
    const eR = new THREE.SphereGeometry(0.085, 8, 6).translate(-0.14, 1.84, 0.68);
    const mouth = new THREE.BoxGeometry(0.3, 0.045, 0.05).translate(0, 1.68, 0.69);
    const seGeo = mergeGeometries([nonIndexed(eL), nonIndexed(eR), nonIndexed(mouth)], false)!;
    seGeo.deleteAttribute("uv");
    this.spiritEyeMesh = new THREE.InstancedMesh(seGeo, new THREE.MeshBasicMaterial({ color: 0xd8b4fe, toneMapped: false }), SPIRIT_MAX);
    this.spiritEyeMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.spiritEyeMesh.frustumCulled = false;
    this.group.add(this.spiritBodyMesh, this.spiritEyeMesh);

    for (let i = 0; i < SPIRIT_MAX; i++) {
      this.spirits.push({
        id: i, active: false, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, heading: 0,
        hp: 220, maxHp: 220, scale: 1.1, attackCd: 1, lungeTimer: 0, phase: this.R() * 6,
        hitFlash: 0, dying: 0,
      });
      this.spiritBodyMesh.setMatrixAt(i, this.dummy.matrix);
      this.spiritEyeMesh.setMatrixAt(i, this.dummy.matrix);
    }
  }

  private buildPool(): void {
    for (let i = 0; i < MAX_SLOTS; i++) {
      this.peds.push({
        index: i, active: false, kind: "civ", variant: 0,
        x: 0, y: 0, z: 0, px: 0, py: 0, pz: 0, heading: 0, phase: this.R() * 6.28,
        speed: 0, targetSpeed: 1.6, state: "walk", timer: 0, talkTimer: 0,
        shirt: 0xffffff, skin: 0xd9a17c, pants: 0x222222, hairColor: 0x111111,
        dir: 1, axis: 0, roadCoord: 0, sideSign: 1,
        shootCd: 1, burstLeft: 0, reloadTimer: 0,
        vx: 0, vz: 0, vy: 0, deadTimer: 0, ragdoll: 0, bodyPitch: 0, bodyRoll: 0,
        stunTimer: 0, fleeTimer: 0, barkCd: 0, stuckTimer: 0, targetX: 0, targetZ: 0,
        scale: this.RR(0.93, 1.06), seed: this.R() * 100, indoorBuilding: -1,
      });
    }
  }

  private spawnShopkeepers(): void {
    let slot = COP_SLOTS_END;
    for (const b of this.world.buildings) {
      for (const spot of b.npcSpots) {
        if (slot >= MAX_SLOTS) break;
        const p = this.peds[slot];
        this.activateBase(p, "civ", spot.role === "blacksmith" ? 3 : spot.role === "mage" || spot.role === "potion" ? 4 : 2);
        p.x = spot.x; p.z = spot.z; p.y = b.yBase + spot.y;
        p.px = p.x; p.py = p.y; p.pz = p.z;
        p.state = "idle";
        p.indoorBuilding = b.id;
        this.roles[slot] = spot.role;
        p.heading = Math.PI; // default; updated to face player or room center
        slot++;
      }
    }
    // Safehouse attendant outside motel lobby
    const sp = this.world.shops.find((s) => s.type === "safehouse");
    if (sp && slot < MAX_SLOTS) {
      const p = this.peds[slot];
      this.activateBase(p, "civ", 1);
      p.x = sp.x + 2.2; p.z = sp.z - 2.5; p.y = groundHeightAt(p.x, p.z, this.world);
      p.px = p.x; p.py = p.y; p.pz = p.z;
      p.state = "idle";
      this.roles[slot] = "safehouse";
    }
  }

  private activateBase(p: Ped, kind: Ped["kind"], variant: number): void {
    p.active = true;
    p.kind = kind;
    p.variant = variant;
    p.state = "walk";
    p.ragdoll = 0; p.bodyPitch = 0; p.bodyRoll = 0;
    p.vx = 0; p.vy = 0; p.vz = 0;
    p.deadTimer = 0; p.stunTimer = 0; p.fleeTimer = 0;
    p.shootCd = this.RR(0.6, 1.8); p.burstLeft = 0; p.reloadTimer = 0;
    p.talkTimer = 0; p.barkCd = this.RR(4, 14);
    p.indoorBuilding = -1;
    p.targetX = p.x; p.targetZ = p.z;
    p.scale = kind === "cop" ? 1.03 : this.RR(0.93, 1.07);
    this.roles[p.index] = "";
    this.bloodTimer[p.index] = 0;

    if (kind === "cop") {
      p.shirt = 0x16264c;
      p.pants = 0x111d3a;
      p.skin = SKIN_TONES[this.RI(0, SKIN_TONES.length - 1)];
      p.hairColor = 0x141414;
      this.hp[p.index] = 120;
    } else if (kind === "sorcerer") {
      p.shirt = 0x2e1065;
      p.pants = 0x1e1b4b;
      p.skin = SKIN_TONES[this.RI(0, SKIN_TONES.length - 1)];
      p.hairColor = 0xe9d5ff;
      this.hp[p.index] = 140;
      p.variant = 4;
    } else {
      const v = variant;
      if (v === 1) {
        p.shirt = SUIT_COLORS[this.RI(0, SUIT_COLORS.length - 1)];
        p.pants = 0x1f2937;
      } else if (v === 2 || v === 4) {
        p.shirt = ROBE_COLORS[this.RI(0, ROBE_COLORS.length - 1)];
        p.pants = p.shirt;
      } else if (v === 3) {
        p.shirt = 0xb8c4d4;
        p.pants = 0x64748b;
      } else {
        p.shirt = SHIRT_COLORS[this.RI(0, SHIRT_COLORS.length - 1)];
        p.pants = PANTS_COLORS[this.RI(0, PANTS_COLORS.length - 1)];
      }
      p.skin = SKIN_TONES[this.RI(0, SKIN_TONES.length - 1)];
      p.hairColor = v === 4 && this.R() < 0.5 ? 0xf5d0fe : HAIR_COLORS[this.RI(0, HAIR_COLORS.length - 1)];
      this.hp[p.index] = 65;
    }

    // Push initial instance colors
    for (let part = 0; part < PART_COUNT; part++) {
      const im = this.meshes[part];
      im.setColorAt(p.index, this.cTmp.setHex(this.colorForPart(p, part)));
      if (im.instanceColor) im.instanceColor.needsUpdate = true;
    }
  }

  private colorForPart(p: Ped, part: number): number {
    switch (part) {
      case P.PELVIS: case P.THIGH_L: case P.THIGH_R: case P.SHIN_L: case P.SHIN_R:
        return p.pants;
      case P.CHEST:
        return p.variant === 1 && p.kind === "civ" ? p.shirt : p.shirt;
      case P.UARM_L: case P.UARM_R:
        return p.variant === 0 && p.shirt === 0xf8f9fa ? p.shirt : p.shirt;
      case P.FARM_L: case P.FARM_R:
        return (p.variant === 3 && p.kind === "civ") ? 0xb8c4d4 : p.skin;
      case P.HEAD:
      case P.NECK: case P.EAR_L: case P.EAR_R: case P.NOSE:
        return p.skin;
      case P.EYE_L: case P.EYE_R:
        return 0xe9e5db;
      case P.IRIS_L: case P.IRIS_R:
        return 0x30231c;
      case P.MOUTH:
        return 0x3b2420;
      case P.HAIR:
        if (p.kind === "cop") return p.shirt; // cap under capMesh
        return p.hairColor;
      case P.SHOE_L: case P.SHOE_R:
        return p.kind === "cop" ? 0x111111 : 0x1f1f24;
      default:
        return 0xffffff;
    }
  }

  resetAmbient(): void {
    for (let i = 0; i < CIV_SLOTS; i++) this.peds[i].active = false;
    for (let i = CIV_SLOTS; i < COP_SLOTS_END; i++) this.peds[i].active = false;
    for (let i = COP_SLOTS_END; i < MAX_SLOTS; i++) {
      const p = this.peds[i];
      if (this.roles[i] && p.indoorBuilding !== -1 || this.roles[i] === "safehouse") {
        // keep shopkeepers
        p.state = "idle";
      }
    }
    for (const s of this.spirits) s.active = false;
    // Initial civilians
    for (let i = 0; i < CIV_SLOTS * 0.75; i++) this.spawnAmbientCiv(true);
    // A few cursed spirits roaming Cursed Quarter from the start
    for (let i = 0; i < 4; i++) this.spawnSpiritNear(-40 + i * 36, -250 - (i % 2) * 40);
    this.activeCopCount = 0;
  }

  private isSidewalkPoint(x: number, z: number): boolean {
    if (z < -222) {
      for (const rx of BRIDGE_XS) if (Math.abs(Math.abs(x - rx) - 9.5) < 2.6 && z > -330) return true;
      for (const rz of CROSS_STREETS_Z) if (Math.abs(Math.abs(z - rz) - 9.5) < 2.6) return true;
      return false;
    }
    if (x < -201 || x > 200 || z > 200 || z < -201) return false;
    for (const rx of X_ROADS) if (Math.abs(Math.abs(x - rx) - 9.5) < 2.8) return true;
    for (const rz of Z_ROADS) if (Math.abs(Math.abs(z - rz) - 9.5) < 2.8) return true;
    return false;
  }

  private findSidewalkSpawn(px: number, pz: number, minD: number, maxD: number, initial = false): { x: number; z: number; axis: 0 | 1; roadCoord: number; sideSign: number; dir: 1 | -1 } | null {
    for (let tries = 0; tries < 40; tries++) {
      const cursed = this.R() < (pz < -210 ? 0.65 : 0.12);
      if (cursed) {
        const useX = this.R() < 0.5;
        if (useX) {
          const rx = BRIDGE_XS[this.RI(0, BRIDGE_XS.length - 1)];
          const side = this.R() < 0.5 ? -1 : 1;
          const x = rx + side * 9.5;
          const z = this.RR(-326, -232);
          const d = Math.hypot(x - px, z - pz);
          if (d >= (initial ? 6 : minD) && d <= maxD) return { x, z, axis: 0, roadCoord: rx, sideSign: side, dir: this.R() < 0.5 ? 1 : -1 };
        } else {
          const rz = CROSS_STREETS_Z[this.RI(0, CROSS_STREETS_Z.length - 1)];
          const side = this.R() < 0.5 ? -1 : 1;
          const z = rz + side * 9.5;
          const x = this.RR(-190, 195);
          const d = Math.hypot(x - px, z - pz);
          if (d >= (initial ? 6 : minD) && d <= maxD) return { x, z, axis: 1, roadCoord: rz, sideSign: side, dir: this.R() < 0.5 ? 1 : -1 };
        }
      } else {
        const useX = this.R() < 0.5;
        if (useX) {
          const rx = X_ROADS[this.RI(0, X_ROADS.length - 1)];
          const side = this.R() < 0.5 ? -1 : 1;
          const x = rx + side * 9.5;
          const z = this.RR(-195, 198);
          const d = Math.hypot(x - px, z - pz);
          if (d >= (initial ? 6 : minD) && d <= maxD) return { x, z, axis: 0, roadCoord: rx, sideSign: side, dir: this.R() < 0.5 ? 1 : -1 };
        } else {
          const rz = Z_ROADS[this.RI(0, Z_ROADS.length - 1)];
          const side = this.R() < 0.5 ? -1 : 1;
          const z = rz + side * 9.5;
          const x = this.RR(-195, 198);
          const d = Math.hypot(x - px, z - pz);
          if (d >= (initial ? 6 : minD) && d <= maxD) return { x, z, axis: 1, roadCoord: rz, sideSign: side, dir: this.R() < 0.5 ? 1 : -1 };
        }
      }
    }
    return null;
  }

  spawnAmbientCiv(initial = false): Ped | null {
    const px = this.player.inVehicle ? (this.vehicles.playerCar?.x ?? this.player.x) : this.player.x;
    const pz = this.player.inVehicle ? (this.vehicles.playerCar?.z ?? this.player.z) : this.player.z;
    const spot = this.findSidewalkSpawn(px, pz, 32, 95, initial);
    if (!spot) return null;
    for (let i = 0; i < CIV_SLOTS; i++) {
      const p = this.peds[i];
      if (p.active) continue;
      const inCursed = spot.z < -222;
      const variant = inCursed ? (this.R() < 0.5 ? 2 : (this.R() < 0.5 ? 3 : 4)) : (this.R() < 0.2 ? 1 : 0);
      this.activateBase(p, "civ", variant);
      p.x = spot.x; p.z = spot.z;
      p.y = groundHeightAt(p.x, p.z, this.world);
      p.px = p.x; p.py = p.y; p.pz = p.z;
      p.axis = spot.axis; p.roadCoord = spot.roadCoord; p.sideSign = spot.sideSign; p.dir = spot.dir;
      p.heading = p.axis === 0 ? (p.dir > 0 ? 0 : Math.PI) : (p.dir > 0 ? Math.PI / 2 : -Math.PI / 2);
      p.state = "walk";
      p.targetSpeed = this.RR(1.25, 2.05);
      return p;
    }
    return null;
  }

  private allocSpecialSlot(): Ped | null {
    // Prefer inactive civilian slots above the base half, then cop slots
    for (let i = CIV_SLOTS; i < COP_SLOTS_END; i++) if (!this.peds[i].active) return this.peds[i];
    for (let i = 8; i < CIV_SLOTS; i++) if (!this.peds[i].active) return this.peds[i];
    return null;
  }

  spawnCopFoot(x: number, z: number): Ped | null {
    const p = this.allocSpecialSlot();
    if (!p) return null;
    this.activateBase(p, "cop", 0);
    p.x = x; p.z = z; p.y = groundHeightAt(x, z, this.world);
    p.px = p.x; p.py = p.y; p.pz = p.z;
    p.state = "combat";
    p.barkCd = this.RR(2, 8);
    this.activeCopCount++;
    return p;
  }

  spawnSorcerer(x: number, z: number): Ped | null {
    const p = this.allocSpecialSlot();
    if (!p) return null;
    this.activateBase(p, "sorcerer", 4);
    p.x = x; p.z = z; p.y = groundHeightAt(x, z, this.world);
    p.px = p.x; p.py = p.y; p.pz = p.z;
    p.state = "combat";
    return p;
  }

  ejectDriver(x: number, z: number, vx = 0, vz = 0): void {
    for (let i = 0; i < CIV_SLOTS; i++) {
      const p = this.peds[i];
      if (p.active) continue;
      this.activateBase(p, "civ", this.R() < 0.3 ? 1 : 0);
      p.x = x; p.z = z; p.y = groundHeightAt(x, z, this.world);
      p.px = p.x; p.py = p.y; p.pz = p.z;
      p.vx = vx; p.vz = vz; p.vy = 2.4;
      p.ragdoll = 0.8;
      p.deadTimer = 0.8;
      p.state = "flee";
      p.fleeTimer = 12;
      p.targetX = x - vx * 8; p.targetZ = z - vz * 8;
      this.dialogue.speakById("jack_" + this.RI(1, 3), { priority: 3, cooldownMs: 5000 });
      this.onCrime?.(22, x, z, "carjack");
      return;
    }
  }

  spawnSpiritNear(x: number, z: number): CursedSpirit | null {
    for (const s of this.spirits) {
      if (s.active) continue;
      s.active = true;
      s.x = x + this.RR(-8, 8); s.z = z + this.RR(-8, 8);
      s.y = groundHeightAt(s.x, s.z, this.world);
      s.vx = 0; s.vy = 0; s.vz = 0;
      s.scale = this.RR(1.0, 1.55);
      s.maxHp = Math.round(190 * s.scale);
      s.hp = s.maxHp;
      s.attackCd = 1.5;
      s.lungeTimer = 0;
      s.dying = 0;
      s.hitFlash = 0;
      this.effects.cursed(s.x, s.y + 1.5, s.z, 0x9333ea, 18, 5, 0.6);
      return s;
    }
    return null;
  }

  get activeSpiritCount(): number {
    let n = 0;
    for (const s of this.spirits) if (s.active && s.dying <= 0) n++;
    return n;
  }

  get activeCopFootCount(): number {
    let n = 0;
    for (let i = CIV_SLOTS; i < COP_SLOTS_END; i++) if (this.peds[i].active && this.peds[i].kind === "cop") n++;
    return n;
  }

  get activeCivCount(): number {
    let n = 0;
    for (let i = 0; i < CIV_SLOTS; i++) if (this.peds[i].active) n++;
    return n;
  }

  setQualityLimits(maxPeds: number, drawDistance: number): void {
    this.maxPeds = Math.max(20, Math.min(CIV_SLOTS, maxPeds));
    this.drawDistance = drawDistance;
  }

  // ------------------------------------------------------------------
  // Combat, damage & AoE interfaces used by Powers / Vehicles / Player
  // ------------------------------------------------------------------

  /** Ray vs peds + spirits. Returns closest hit (does NOT check walls — caller combines with grid raycast). */
  raycastTargets(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, maxDist: number, excludePedIndex = -1): PedHitResult | null {
    let best: PedHitResult | null = null;
    let bestT = maxDist;
    for (let i = 0; i < MAX_SLOTS; i++) {
      if (i === excludePedIndex) continue;
      const p = this.peds[i];
      if (!p.active || p.state === "dead") continue;
      // Quick bounding sphere reject
      const cx = p.x - ox, cy = (p.y + 1.0) - oy, cz = p.z - oz;
      const tc = cx * dx + cy * dy + cz * dz;
      if (tc < 0 || tc > bestT + 1.5) continue;
      const qx = cx - tc * dx, qy = cy - tc * dy, qz = cz - tc * dz;
      if (qx * qx + qy * qy + qz * qz > 2.6) continue;
      if (p.ragdoll > 0.4) {
        // Body lying down
        const t = this.raySegmentSphere(ox, oy, oz, dx, dy, dz, p.x, p.y + 0.22, p.z, 0.45);
        if (t !== null && t < bestT) {
          bestT = t;
          best = { kind: "ped", index: i, t, x: ox + dx * t, y: oy + dy * t, z: oz + dz * t, headshot: false };
        }
        continue;
      }
      // Head sphere
      const headY = p.y + 1.6 * p.scale;
      const th = this.raySegmentSphere(ox, oy, oz, dx, dy, dz, p.x, headY, p.z, 0.2 * p.scale);
      if (th !== null && th < bestT) {
        bestT = th;
        best = { kind: "ped", index: i, t: th, x: ox + dx * th, y: oy + dy * th, z: oz + dz * th, headshot: true };
        continue;
      }
      // Torso capsule approximated by 3 spheres
      for (let k = 0; k < 3; k++) {
        const sy = p.y + (0.45 + k * 0.36) * p.scale;
        const ts = this.raySegmentSphere(ox, oy, oz, dx, dy, dz, p.x, sy, p.z, 0.3 * p.scale);
        if (ts !== null && ts < bestT) {
          bestT = ts;
          best = { kind: "ped", index: i, t: ts, x: ox + dx * ts, y: oy + dy * ts, z: oz + dz * ts, headshot: false };
        }
      }
    }
    for (const s of this.spirits) {
      if (!s.active || s.dying > 0) continue;
      const t = this.raySegmentSphere(ox, oy, oz, dx, dy, dz, s.x, s.y + 1.15 * s.scale, s.z, 0.85 * s.scale);
      if (t !== null && t < bestT) {
        bestT = t;
        best = { kind: "spirit", index: s.id, t, x: ox + dx * t, y: oy + dy * t, z: oz + dz * t, headshot: false };
      }
    }
    return best;
  }

  private raySegmentSphere(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, cx: number, cy: number, cz: number, r: number): number | null {
    const lx = cx - ox, ly = cy - oy, lz = cz - oz;
    const tca = lx * dx + ly * dy + lz * dz;
    if (tca < 0) return null;
    const d2 = lx * lx + ly * ly + lz * lz - tca * tca;
    const r2 = r * r;
    if (d2 > r2) return null;
    const thc = Math.sqrt(r2 - d2);
    const t = tca - thc;
    return t >= 0 ? t : tca + thc;
  }

  damagePed(index: number, dmg: number, impulseX: number, impulseY: number, impulseZ: number, byPlayer: boolean, headshot = false, cleanCut = false): boolean {
    const p = this.peds[index];
    if (!p || !p.active || p.state === "dead") return false;
    this.hp[index] -= headshot ? dmg * 3.2 : dmg;
    this.effects.blood(p.x, p.y + (headshot ? 1.58 : 1.15) * p.scale, p.z, headshot ? 26 : 16, headshot ? 1.6 : 1.1);
    if (cleanCut) {
      this.sound.slash();
      this.effects.addBolt(p.x - impulseZ * 0.6, p.y + 1.2, p.z + impulseX * 0.6, p.x + impulseZ * 0.6, p.y + 1.25, p.z - impulseX * 0.6, 0xe0aaff, 0.14, 0.3, 3);
    }
    p.vx += impulseX; p.vz += impulseZ; p.vy = Math.max(p.vy, impulseY);

    if (this.hp[index] <= 0) {
      this.killPed(p, byPlayer, headshot, impulseX, impulseZ);
      return true;
    }
    // Non-lethal knockdown
    p.ragdoll = Math.min(1, p.ragdoll + 0.9);
    p.bodyPitch = impulseX * Math.sin(p.heading) + impulseZ * Math.cos(p.heading) > 0 ? Math.PI * 0.46 : -Math.PI * 0.46;
    p.deadTimer = 1.6;
    if (p.state !== "combat") {
      p.state = "flee";
      p.fleeTimer = 11;
      p.targetX = p.x - impulseX * 6;
      p.targetZ = p.z - impulseZ * 6;
    }
    if (byPlayer) this.reportCivHarm(p, 14, "assault");
    if (p.barkCd <= 0 && p.kind === "civ") {
      p.barkCd = 5;
      this.dialogue.speakById("bump_" + this.RI(1, 2), { priority: 2, cooldownMs: 2500 });
    }
    return false;
  }

  private killPed(p: Ped, byPlayer: boolean, headshot: boolean, impulseX: number, impulseZ: number): void {
    p.state = "dead";
    p.ragdoll = 1;
    const il = Math.hypot(impulseX, impulseZ);
    if (il > 0.5) {
      p.heading = Math.atan2(-impulseX, -impulseZ);
      p.bodyPitch = Math.PI * 0.49;
    } else {
      p.bodyPitch = this.R() < 0.5 ? Math.PI * 0.49 : -Math.PI * 0.49;
    }
    p.bodyRoll = this.RR(-0.25, 0.25);
    p.vy = Math.max(p.vy, 2.5);
    p.deadTimer = 0;
    this.effects.blood(p.x, p.y + 1.0, p.z, 34, 2.0);
    this.effects.addBloodPool(p.x, p.z, this.RR(1.1, 1.8));
    this.bloodTimer[p.index] = 0.5;
    if (byPlayer) {
      if (p.kind === "cop") this.reportCivHarm(p, 85, "copKill");
      else if (p.kind === "civ") this.reportCivHarm(p, 46, "pedKill");
    }
    this.onPedKilled?.(p, byPlayer, headshot);
  }

  private reportCivHarm(p: Ped, severity: number, kind: string): void {
    // Interior shopkeepers killed/harmed away from witness eyes still count crime unless deep inside alone
    this.onCrime?.(severity, p.x, p.z, kind);
  }

  damageSpiritsInRadius(x: number, y: number, z: number, radius: number, dmg: number, impulseScale: number, byPlayer: boolean): number {
    let hits = 0;
    for (const s of this.spirits) {
      if (!s.active || s.dying > 0) continue;
      const d = Math.hypot(s.x - x, s.z - z);
      const dy = Math.abs(s.y + 1 - y);
      if (d < radius + s.scale * 0.8 && dy < radius + 1.5) {
        const falloff = 1 - clamp(d / (radius + 0.01), 0, 0.8);
        this.damageSpirit(s, dmg * falloff, (s.x - x) * impulseScale, (s.z - z) * impulseScale, byPlayer);
        hits++;
      }
    }
    return hits;
  }

  damageSpirit(s: CursedSpirit, dmg: number, ix: number, iz: number, byPlayer: boolean): void {
    if (!s.active || s.dying > 0) return;
    s.hp -= dmg;
    s.hitFlash = 0.2;
    this.effects.cursed(s.x, s.y + 1.3 * s.scale, s.z, 0xa855f7, 14, 6, 0.5);
    this.effects.blood(s.x, s.y + 1.2 * s.scale, s.z, 12, 1.1);
    const len = Math.hypot(ix, iz) || 1;
    s.vx += (ix / len) * Math.min(22, Math.hypot(ix, iz));
    s.vz += (iz / len) * Math.min(22, Math.hypot(ix, iz));
    s.vy = Math.max(s.vy, 4);
    if (s.hp <= 0) {
      s.dying = 0.7;
      this.effects.cursed(s.x, s.y + 1.4 * s.scale, s.z, 0xc084fc, 48, 12, 0.85);
      this.effects.addShockwave(s.x, s.y + 0.5, s.z, 0.5, 5, 0.45, 0xa855f7, 2.5);
      if (byPlayer) {
        this.onSpiritKilled?.(s, true);
        if (this.R() < 0.45) this.dialogue.speakById("jk_spirit_kill", { priority: 3, cooldownMs: 18000 });
      }
    }
  }

  /** AoE damage & ragdoll impulse on peds (explosions, Red, Purple, domains, melee). */
  damageArea(x: number, y: number, z: number, radius: number, damage: number, impulse: number, byPlayer: boolean, cleanCut = false): number {
    let hits = 0;
    const r2 = radius * radius;
    for (let i = 0; i < MAX_SLOTS; i++) {
      const p = this.peds[i];
      if (!p.active || p.state === "dead") continue;
      const dx = p.x - x, dz = p.z - z;
      const d2 = dx * dx + dz * dz;
      if (d2 > r2) continue;
      const dy = Math.abs(p.y + 0.9 - y);
      if (dy > radius * 1.2 + 2) continue;
      const d = Math.sqrt(d2) || 0.1;
      const falloff = 1 - clamp(d / radius, 0, 0.85);
      const ix = (dx / d) * impulse * falloff;
      const iz = (dz / d) * impulse * falloff;
      this.damagePed(i, damage * (0.45 + 0.55 * falloff), ix, Math.max(3, impulse * 0.32 * falloff), iz, byPlayer, false, cleanCut);
      hits++;
    }
    this.damageSpiritsInRadius(x, y, z, radius, damage * 0.85, impulse * 0.09, byPlayer);
    return hits;
  }

  sliceArea(x1: number, y1: number, z1: number, x2: number, y2: number, z2: number, dirX: number, dirZ: number, byPlayer: boolean): number {
    let hits = 0;
    const dx = x2 - x1, dy = y2 - y1, dz = z2 - z1;
    const len2 = dx * dx + dy * dy + dz * dz || 1;
    for (let i = 0; i < MAX_SLOTS; i++) {
      const p = this.peds[i];
      if (!p.active || p.state === "dead") continue;
      const cx = p.x - x1, cy = p.y + 1.1 - y1, cz = p.z - z1;
      const t = clamp((cx * dx + cy * dy + cz * dz) / len2, 0, 1);
      const px = x1 + dx * t, py = y1 + dy * t, pz = z1 + dz * t;
      if (Math.hypot(p.x - px, (p.y + 1.1) - py, p.z - pz) < 2.1) {
        this.damagePed(i, 999, dirX * 9, 4.5, dirZ * 9, byPlayer, false, true);
        this.effects.addBloodPool(p.x, p.z, this.RR(1.4, 2.2));
        hits++;
      }
    }
    for (const s of this.spirits) {
      if (!s.active || s.dying > 0) continue;
      const cx = s.x - x1, cy = s.y + 1.2 - y1, cz = s.z - z1;
      const t = clamp((cx * dx + cy * dy + cz * dz) / len2, 0, 1);
      if (Math.hypot(s.x - (x1 + dx * t), s.y + 1.2 - (y1 + dy * t), s.z - (z1 + dz * t)) < 2.6) {
        this.damageSpirit(s, 420, dirX * 18, dirZ * 18, byPlayer);
        hits++;
      }
    }
    return hits;
  }

  /** Cursed Blue attraction: pull living bodies toward point. */
  pullArea(x: number, y: number, z: number, radius: number, strength: number, dt: number): void {
    for (let i = 0; i < MAX_SLOTS; i++) {
      const p = this.peds[i];
      if (!p.active || p.state === "dead") continue;
      const dx = x - p.x, dy = y - (p.y + 1), dz = z - p.z;
      const d = Math.hypot(dx, dy, dz);
      if (d < radius && d > 0.4) {
        const f = (1 - d / radius) * strength * dt;
        p.vx += (dx / d) * f;
        p.vz += (dz / d) * f;
        p.vy += (dy / d) * f * 0.7 + 8 * dt;
        if (p.state !== "combat") {
          p.ragdoll = Math.max(p.ragdoll, 0.65);
          p.deadTimer = 0.5;
        }
        if (p.ragdoll > 0.3) {
          p.x += p.vx * dt; p.z += p.vz * dt;
          p.y += p.vy * dt;
          const g = groundHeightAt(p.x, p.z, this.world);
          if (p.y < g) { p.y = g; p.vy = Math.max(0, p.vy); }
        }
      }
    }
    for (const s of this.spirits) {
      if (!s.active || s.dying > 0) continue;
      const dx = x - s.x, dz = z - s.z;
      const d = Math.hypot(dx, dz);
      if (d < radius && d > 0.5) {
        s.vx += (dx / d) * strength * 0.8 * dt;
        s.vz += (dz / d) * strength * 0.8 * dt;
      }
    }
  }

  stunArea(x: number, z: number, radius: number, duration: number): number {
    let count = 0;
    for (let i = 0; i < MAX_SLOTS; i++) {
      const p = this.peds[i];
      if (!p.active || p.state === "dead") continue;
      if (Math.hypot(p.x - x, p.z - z) < radius) {
        p.stunTimer = Math.max(p.stunTimer, duration);
        p.state = "stunned";
        count++;
        if (this.R() < 0.12) this.effects.cursed(p.x, p.y + 1.8, p.z, 0x7c4dff, 6, 2, 0.4);
      }
    }
    for (const s of this.spirits) {
      if (s.active && s.dying <= 0 && Math.hypot(s.x - x, s.z - z) < radius) {
        s.lungeTimer = -duration;
        s.attackCd = duration + 2;
      }
    }
    return count;
  }

  panicArea(x: number, z: number, radius: number): void {
    for (let i = 0; i < MAX_SLOTS; i++) {
      const p = this.peds[i];
      if (!p.active || p.state === "dead" || p.kind === "cop" || p.indoorBuilding >= 0) continue;
      const d = Math.hypot(p.x - x, p.z - z);
      if (d < radius && p.stunTimer <= 0) {
        if (p.state !== "flee" && p.ragdoll < 0.3 && p.barkCd <= 0) {
          p.barkCd = 12;
          this.dialogue.speakById("fear_" + this.RI(1, 6), { priority: 1, cooldownMs: 4200 });
        }
        p.state = "flee";
        p.fleeTimer = this.RR(8, 15);
        const awayX = p.x - x, awayZ = p.z - z;
        const len = Math.hypot(awayX, awayZ) || 1;
        p.targetX = p.x + (awayX / len) * 38;
        p.targetZ = p.z + (awayZ / len) * 38;
      }
    }
    this.vehicles.panicTraffic(x, z, radius);
  }

  meleeStrike(x: number, y: number, z: number, dirX: number, dirZ: number, kind: number, comboStep: number): boolean {
    const dmg = kind === 3 ? 48 : 34;
    let hitAny = false;
    for (let i = 0; i < MAX_SLOTS; i++) {
      const p = this.peds[i];
      if (!p.active || p.state === "dead") continue;
      const dx = p.x - x, dz = p.z - z;
      const d = Math.hypot(dx, dz);
      if (d < 2.5) {
        const dot = (dx * dirX + dz * dirZ) / (d || 1);
        if (dot > 0.15 || d < 0.9) {
          this.damagePed(i, dmg, dirX * (kind === 3 ? 13 : 8), kind === 3 ? 5 : 2.5, dirZ * (kind === 3 ? 13 : 8), true);
          hitAny = true;
          this.sound.hit();
        }
      }
    }
    for (const s of this.spirits) {
      if (!s.active || s.dying > 0) continue;
      if (Math.hypot(s.x - x, s.z - z) < 2.8) {
        this.damageSpirit(s, dmg * 1.6, dirX * 12, dirZ * 12, true);
        this.sound.hit();
        hitAny = true;
      }
    }
    // Melee also damages cars in front (brutal street brawling)
    const cars = this.vehicles.queryCarIds(x, z, 3.2);
    for (const id of cars) {
      const c = this.vehicles.cars[id];
      if (!c.active || c === this.vehicles.playerCar) continue;
      this.vehicles.damageCar(c, kind === 3 ? 22 : 14);
      this.effects.sparks(x, y, z, -dirX, 0.5, -dirZ, 8);
      hitAny = true;
    }
    void comboStep;
    return hitAny;
  }

  nearestInteractive(x: number, z: number, maxDist = 3.4): InteractivePed | null {
    let best: InteractivePed | null = null;
    let bestD = maxDist;
    for (let i = 0; i < MAX_SLOTS; i++) {
      const p = this.peds[i];
      if (!p.active || p.state === "dead" || p.kind === "cop" || p.ragdoll > 0.4) continue;
      const role = this.roles[i];
      if (p.indoorBuilding >= 0 && role && role !== "chat") {
        // Shopkeeper inside building — only interactive if player is in same room (close 3D)
        const d = Math.hypot(p.x - x, (p.y - this.player.y) * 1.4, p.z - z);
        if (d < Math.max(bestD, 4.0) && d < 4.2) {
          bestD = d;
          best = { ped: p, role };
        }
        continue;
      }
      if (role === "safehouse") {
        const d = Math.hypot(p.x - x, p.z - z);
        if (d < bestD) { bestD = d; best = { ped: p, role }; }
        continue;
      }
      const d = Math.hypot(p.x - x, p.z - z);
      if (d < bestD && Math.abs(p.y - this.player.y) < 2.2) {
        bestD = d;
        best = { ped: p, role: "chat" };
      }
    }
    return best;
  }

  interactWith(target: InteractivePed): void {
    const p = target.ped;
    const role = target.role;
    p.heading = Math.atan2(this.player.x - p.x, this.player.z - p.z);
    p.talkTimer = 4.5;
    if (role !== "chat") {
      this.pedFaceTarget(p);
      const lineByRole: Record<string, string> = {
        food: "food_1",
        tavern: "tavern_1",
        blacksmith: "tavern_2",
        potion: "potion_1",
        mage: "mage_1",
        surplus: "surplus_1",
        safehouse: "safe_1",
      };
      const id = lineByRole[role] || "greet_1";
      this.dialogue.speakById(id, { priority: 3, force: true });
      return;
    }
    p.state = "chat";
    p.timer = 6.5;
    const ids = ["greet_1", "greet_2", "greet_3", "greet_4", "chat_1", "chat_2", "chat_3", "chat_4", "chat_5", "chat_6"];
    this.dialogue.speakById(ids[this.RI(0, ids.length - 1)], { priority: 2, cooldownMs: 800 });
  }

  private pedFaceTarget(p: Ped): void {
    p.heading = Math.atan2(this.player.x - p.x, this.player.z - p.z);
  }

  // ------------------------------------------------------------------
  // Main fixed-step update
  // ------------------------------------------------------------------

  update(dt: number, playing: boolean): void {
    this.time += dt;
    if (this.barkCooldownGlobal > 0) this.barkCooldownGlobal -= dt;
    if (this.ambientChatCd > 0) this.ambientChatCd -= dt;

    const px = this.player.inVehicle ? (this.vehicles.playerCar?.x ?? (this.vehicles.playerBoat?.x ?? this.player.x)) : this.player.x;
    const pz = this.player.inVehicle ? (this.vehicles.playerCar?.z ?? (this.vehicles.playerBoat?.z ?? this.player.z)) : this.player.z;
    const py = this.player.y;

    // Population maintenance
    this.spawnTimer -= dt;
    if (this.spawnTimer <= 0) {
      this.spawnTimer = 0.45;
      const targetCivs = this.maxPeds;
      let count = 0;
      for (let i = 0; i < CIV_SLOTS; i++) if (this.peds[i].active && this.peds[i].indoorBuilding < 0) count++;
      if (count < targetCivs) this.spawnAmbientCiv(false);
      // Recycle far-away civilians & corpses
      for (let i = 0; i < CIV_SLOTS; i++) {
        const p = this.peds[i];
        if (!p.active || p.indoorBuilding >= 0) continue;
        const d = Math.hypot(p.x - px, p.z - pz);
        if (d > this.drawDistance * 1.25 || (p.state === "dead" && p.deadTimer > 26 && d > 30)) {
          this.deactivatePed(p);
        }
      }
    }

    // Cursed Quarter atmosphere & spirits
    const pDistrict = districtAt(this.player.x, this.player.z);
    if (pDistrict === "Cursed Quarter" && !this.lastCursedQuarterSpoken) {
      this.lastCursedQuarterSpoken = true;
      this.dialogue.speakById("jk_cursed_quarter", { priority: 3, cooldownMs: 90000 });
    } else if (pDistrict !== "Cursed Quarter") {
      this.lastCursedQuarterSpoken = false;
    }
    this.sorcererTimer -= dt;
    if (this.sorcererTimer <= 0) {
      this.sorcererTimer = 26;
      if (this.activeSpiritCount < 5 && this.player.z < -190) {
        this.spawnSpiritNear(this.player.x + this.RR(-35, 35), clamp(this.player.z + this.RR(-40, 40), -345, -228));
      }
      if (pDistrict === "Cursed Quarter" && this.R() < 0.5) {
        const s = this.spawnSorcerer(px + this.RR(-45, 45), clamp(pz + this.RR(-45, 45), -340, -226));
        if (s) s.state = "combat";
      }
    }

    // Update peds
    for (let i = 0; i < MAX_SLOTS; i++) {
      const p = this.peds[i];
      if (!p.active) continue;
      p.px = p.x; p.py = p.y; p.pz = p.z;
      if (p.barkCd > 0) p.barkCd -= dt;
      if (p.talkTimer > 0) p.talkTimer -= dt;

      if (p.indoorBuilding >= 0 || this.roles[i] === "safehouse") {
        this.stepShopkeeper(p, dt);
        continue;
      }

      if (p.stunTimer > 0) {
        p.stunTimer -= dt;
        p.state = "stunned";
        p.speed = 0;
        p.vx = damp(p.vx, 0, 8, dt);
        p.vz = damp(p.vz, 0, 8, dt);
        if (this.R() < 0.04) this.effects.cursed(p.x, p.y + 1.9, p.z, 0x8b5cf6, 2, 1.5, 0.3);
        if (p.stunTimer <= 0) p.state = p.kind === "cop" ? "combat" : "flee";
        this.applyGroundAndWall(p, dt);
        continue;
      }

      if (p.ragdoll > 0.01 || p.state === "dead") {
        this.stepRagdoll(p, dt);
        continue;
      }

      if ((p.state as Ped["state"]) === "dead") {
        p.deadTimer += dt;
        continue;
      }

      if (p.kind === "cop") this.stepCopCombat(p, dt, px, pz, py);
      else if (p.kind === "sorcerer") this.stepSorcerer(p, dt, px, pz, py);
      else this.stepCivBehavior(p, dt, px, pz);

      this.applyGroundAndWall(p, dt);
      p.phase = advanceGait(p.phase, p.speed, dt);

      // Car collisions with pedestrians (brutal)
      if ((p.state as Ped["state"]) !== "dead") this.checkCarImpacts(p);
    }

    this.updateSpirits(dt);
  }

  private deactivatePed(p: Ped): void {
    p.active = false;
    p.state = "walk";
    this.dummy.position.set(0, -999, 0);
    this.dummy.scale.set(0, 0, 0);
    this.dummy.rotation.set(0, 0, 0);
    this.dummy.updateMatrix();
    for (let k = 0; k < PART_COUNT; k++) this.meshes[k].setMatrixAt(p.index, this.dummy.matrix);
    this.capMesh.setMatrixAt(p.index, this.dummy.matrix);
  }

  private stepShopkeeper(p: Ped, dt: number): void {
    const dx = this.player.x - p.x, dz = this.player.z - p.z;
    const d = Math.hypot(dx, dz);
    p.speed = 0;
    if (d < 8) {
      const wantH = Math.atan2(dx, dz);
      p.heading = lerpAngle(p.heading, wantH, Math.min(1, dt * 6));
      if (p.barkCd <= 0 && d < 3.5) {
        p.barkCd = 24;
        p.talkTimer = 3.5;
        const role = this.roles[p.index];
        const id = role === "food" ? "food_1" : role === "tavern" ? "tavern_1" : role === "blacksmith" ? "tavern_2" : role === "potion" ? "potion_1" : role === "mage" ? "mage_1" : role === "surplus" ? "surplus_1" : "safe_1";
        this.dialogue.speakById(id, { priority: 2, cooldownMs: 20000 });
      }
    }
    p.phase += dt * 1.4;
  }

  private stepCivBehavior(p: Ped, dt: number, px: number, pz: number): void {
    // Dodge speeding cars ahead
    if (p.state === "walk" || p.state === "idle") {
      const nearIds = this.vehicles.queryCarIds(p.x, p.z, 8);
      for (const id of nearIds) {
        const c = this.vehicles.cars[id];
        if (!c.active) continue;
        const sp = Math.hypot(c.vx, c.vz);
        if (sp > 8) {
          const fx = c.vx / sp, fz = c.vz / sp;
          const rx = p.x - c.x, rz = p.z - c.z;
          const ahead = rx * fx + rz * fz;
          const lateral = Math.abs(rx * -fz + rz * fx);
          if (ahead > 0 && ahead < sp * 1.2 + 4 && lateral < 3.2) {
            p.state = "flee";
            p.fleeTimer = 5;
            const side = (rx * -fz + rz * fx) >= 0 ? 1 : -1;
            p.targetX = p.x + (-fz * side) * 10 - fx * 3;
            p.targetZ = p.z + (fx * side) * 10 - fz * 3;
            break;
          }
        }
      }
    }

    if (p.state === "walk") {
      p.targetSpeed = p.targetSpeed < 1 ? 1.5 : p.targetSpeed;
      p.speed = damp(p.speed, p.targetSpeed, 6, dt);
      let dirX = 0, dirZ = 0;
      if (p.axis === 0) dirZ = p.dir; else dirX = p.dir;
      // Intersection turns
      const roads = p.z < -222 ? CROSS_STREETS_Z : Z_ROADS;
      const roadsX = p.z < -222 ? BRIDGE_XS : X_ROADS;
      if (p.axis === 0) {
        for (const rz of roads) {
          if (Math.abs(p.z - rz) < 1.2 && this.R() < dt * 1.4) {
            p.axis = 1; p.roadCoord = rz;
            // snap onto sidewalk of X road
            const side = this.R() < 0.5 ? -1 : 1;
            p.sideSign = side;
            p.z = rz + side * 9.5;
            p.x = Math.round(p.x / 64) * 64;
            p.dir = this.R() < 0.5 ? 1 : -1;
            break;
          }
        }
      } else {
        for (const rx of roadsX) {
          if (Math.abs(p.x - rx) < 1.2 && this.R() < dt * 1.4) {
            p.axis = 0; p.roadCoord = rx;
            const side = this.R() < 0.5 ? -1 : 1;
            p.sideSign = side;
            p.x = rx + side * 9.5;
            p.dir = this.R() < 0.5 ? 1 : -1;
            break;
          }
        }
      }
      // Stay near sidewalk centerline
      if (p.axis === 0) {
        const desiredX = p.roadCoord + p.sideSign * 9.5;
        p.x = damp(p.x, desiredX, 1.6, dt);
      } else {
        const desiredZ = p.roadCoord + p.sideSign * 9.5;
        p.z = damp(p.z, desiredZ, 1.6, dt);
      }
      const wantH = Math.atan2(dirX, dirZ);
      p.heading = lerpAngle(p.heading, wantH, Math.min(1, dt * 8));
      p.x += dirX * p.speed * dt;
      p.z += dirZ * p.speed * dt;

      // Bounds
      if (p.z < -334 || (p.z > -224 && p.z < -200) || p.z > 204) p.dir = (-p.dir) as 1 | -1;
      if (p.x < -198 || p.x > 200) p.dir = (-p.dir) as 1 | -1;

      // Ambient NPC-to-NPC Bangla chat when meeting another walker
      if (this.ambientChatCd <= 0 && this.dialogue.subtitle === null) {
        for (let j = 0; j < CIV_SLOTS; j++) {
          if (j === p.index) continue;
          const q = this.peds[j];
          if (!q.active || q.state !== "walk" || q.indoorBuilding >= 0) continue;
          const d = Math.hypot(q.x - p.x, q.z - p.z);
          const dp = Math.hypot(p.x - px, p.z - pz);
          if (d < 2.3 && dp < 22) {
            this.ambientChatCd = 38;
            p.state = "chat"; q.state = "chat";
            p.timer = 8; q.timer = 8;
            p.talkTimer = 4; q.talkTimer = 4.4;
            p.heading = Math.atan2(q.x - p.x, q.z - p.z);
            q.heading = Math.atan2(p.x - q.x, p.z - q.z);
            const c1 = "chat_" + this.RI(1, 6), c2 = "greet_" + this.RI(1, 4);
            this.dialogue.sequence([c1, c2], 320);
            break;
          }
        }
      }
    } else if (p.state === "chat" || p.state === "idle") {
      p.speed = damp(p.speed, 0, 8, dt);
      p.timer -= dt;
      if (p.state === "chat") {
        const otherNear = Math.hypot(this.player.x - p.x, this.player.z - p.z) < 3.5;
        if (otherNear) p.heading = lerpAngle(p.heading, Math.atan2(this.player.x - p.x, this.player.z - p.z), dt * 5);
      }
      if (p.timer <= 0) {
        p.state = "walk";
        p.timer = 0;
      }
    } else if (p.state === "flee") {
      p.fleeTimer -= dt;
      const dx = p.targetX - p.x, dz = p.targetZ - p.z;
      const d = Math.hypot(dx, dz);
      if (d < 2.5) {
        // Keep fleeing away from player/threat if still scared
        if (p.fleeTimer > 0) {
          const ax = p.x - px, az = p.z - pz;
          const al = Math.hypot(ax, az) || 1;
          p.targetX = p.x + (ax / al) * 22 + this.RR(-6, 6);
          p.targetZ = p.z + (az / al) * 22 + this.RR(-6, 6);
        }
      }
      const fx = d > 0.1 ? dx / d : 0, fz = d > 0.1 ? dz / d : 1;
      p.speed = damp(p.speed, 6.4, 7, dt);
      p.heading = lerpAngle(p.heading, Math.atan2(fx, fz), Math.min(1, dt * 10));
      p.x += fx * p.speed * dt;
      p.z += fz * p.speed * dt;
      if (p.fleeTimer <= 0) {
        p.state = "walk";
        p.targetSpeed = this.RR(1.3, 1.9);
        p.axis = this.R() < 0.5 ? 0 : 1;
        p.roadCoord = p.axis === 0 ? X_ROADS[0] : Z_ROADS[0];
        // Snap back to nearest road axis
        if (p.axis === 0) {
          let best = X_ROADS[0] as number, bd = 1e9;
          for (const r of X_ROADS) { const dd = Math.abs(r - p.x); if (dd < bd) { bd = dd; best = r; } }
          p.roadCoord = best; p.sideSign = p.x >= best ? 1 : -1;
        } else {
          let best = Z_ROADS[0] as number, bd = 1e9;
          for (const r of Z_ROADS) { const dd = Math.abs(r - p.z); if (dd < bd) { bd = dd; best = r; } }
          p.roadCoord = best; p.sideSign = p.z >= best ? 1 : -1;
        }
      }
    }
  }

  private stepCopCombat(p: Ped, dt: number, px: number, pz: number, py: number, playing = true): void {
    const dx = px - p.x, dz = pz - p.z;
    const d = Math.hypot(dx, dz) || 1;
    const eyeY = p.y + 1.58;
    const los = d < 65 && this.world.footGrid.hasLineOfSight(p.x, p.z, px, pz, eyeY) && !this.player.inCar;
    // Officers can still shoot at cars lightly when player drives close
    const losVehicle = !los && d < 38 && this.player.inCar;

    p.shootCd -= dt;
    if (p.reloadTimer > 0) {
      p.reloadTimer -= dt;
      if (p.reloadTimer <= 0) p.burstLeft = 3;
    }

    const targetH = Math.atan2(dx, dz);
    if (d < 85) {
      p.heading = lerpAngle(p.heading, targetH, Math.min(1, dt * 9));
      const desiredSpeed = d > 22 ? 5.4 : d > 11 ? 3.2 : (d < 7 ? -1.5 : 0);
      const fx = dx / d, fz = dz / d;
      p.speed = damp(p.speed, Math.abs(desiredSpeed), 6, dt);
      p.x += fx * desiredSpeed * dt;
      p.z += fz * desiredSpeed * dt;
      p.state = "combat";
    } else {
      p.state = "idle";
      p.speed = 0;
    }

    if ((los || losVehicle) && p.shootCd <= 0 && p.reloadTimer <= 0 && playing) {
      if (p.burstLeft <= 0) p.burstLeft = 3;
      p.burstLeft--;
      p.shootCd = p.burstLeft > 0 ? 0.19 : 1.35;
      if (p.burstLeft <= 0) p.reloadTimer = this.RR(1.2, 2.0);
      p.talkTimer = 0.2;
      // Muzzle flash & tracer
      const fx = Math.sin(p.heading), fz = Math.cos(p.heading);
      const mx = p.x + fx * 0.55, mz = p.z + fz * 0.55, my = p.y + 1.38;
      const hitChance = this.player.sprinting ? 0.2 : 0.36;
      const hit = Math.hypot(this.player.vx, this.player.vz) > 12 ? hitChance * 0.6 : hitChance;
      const doesHit = this.R() < hit && (los || losVehicle);
      const tx = px + (doesHit ? this.RR(-0.2, 0.2) : this.RR(-2.5, 2.5));
      const tz = pz + (doesHit ? this.RR(-0.2, 0.2) : this.RR(-2.5, 2.5));
      const ty = (this.player.inCar ? py + 0.8 : py + 1.15) + (doesHit ? 0 : this.RR(-0.6, 1.2));
      this.effects.addBolt(mx, my, mz, tx, ty, tz, 0xffe8a3, 0.07, 0.09, 3);
      this.sound.shoot("pistol");
      this.effects.cursed(mx, my, mz, 0xffd166, 2, 1, 0.2);
      if (doesHit) {
        this.onDamagePlayer?.(this.player.inCar ? 3.5 : 6.5, p.x, p.z);
      } else {
        // Round strikes environment
        this.effects.sparks(tx, ty, tz, 0, 1, 0, 4);
      }
      if (p.barkCd <= 0) {
        p.barkCd = 16;
        this.dialogue.speakById("pol_" + this.RI(1, 6), { priority: 4, cooldownMs: 11000 });
      }
    }
  }

  private stepSorcerer(p: Ped, dt: number, px: number, pz: number, py: number): void {
    const dx = px - p.x, dz = pz - p.z;
    const d = Math.hypot(dx, dz) || 1;
    p.heading = lerpAngle(p.heading, Math.atan2(dx, dz), Math.min(1, dt * 6));
    p.shootCd -= dt;
    if (d > 18) {
      p.speed = damp(p.speed, 4.2, 5, dt);
      p.x += (dx / d) * p.speed * dt;
      p.z += (dz / d) * p.speed * dt;
    } else if (d < 10) {
      p.speed = damp(p.speed, 3.5, 5, dt);
      p.x -= (dx / d) * p.speed * dt;
      p.z -= (dz / d) * p.speed * dt;
    } else {
      p.speed = damp(p.speed, 0, 6, dt);
    }
    if (p.shootCd <= 0 && d < 52 && this.world.footGrid.hasLineOfSight(p.x, p.z, px, pz, p.y + 1.6)) {
      p.shootCd = this.RR(2.2, 3.6);
      const tx = px + this.RR(-1.8, 1.8), tz = pz + this.RR(-1.8, 1.8);
      const ty = py + 1.1;
      this.effects.cursed(p.x, p.y + 1.4, p.z, 0xa855f7, 14, 5, 0.5);
      this.effects.addLightning(p.x, p.y + 1.45, p.z, tx, ty, tz, 0xc084fc, 0.14, 0.32, 5);
      this.sound.castPower("blue");
      if (this.R() < 0.55) {
        this.onDamagePlayer?.(8, p.x, p.z);
      } else {
        this.effects.cursed(tx, ty, tz, 0xa855f7, 18, 5, 0.6);
      }
    }
  }

  private stepRagdoll(p: Ped, dt: number): void {
    if (p.state !== "dead") {
      // Knocked down non-lethally: get back up after timer
      p.deadTimer -= dt;
      if (p.deadTimer <= 0 && p.ragdoll <= 0.05) {
        p.ragdoll = 0;
        p.bodyPitch = 0; p.bodyRoll = 0;
        p.state = p.kind === "cop" ? "combat" : "flee";
        p.fleeTimer = 9;
      }
    } else {
      p.deadTimer += dt;
      if (p.deadTimer > 0.6) {
        // Blood pool seeps underneath
        if (this.bloodTimer[p.index] <= 0) {
          this.bloodTimer[p.index] = 3;
          this.effects.addBloodPool(p.x + this.RR(-0.4, 0.4), p.z + this.RR(-0.4, 0.4), this.RR(0.9, 1.6));
        } else {
          this.bloodTimer[p.index] -= dt;
        }
      }
    }

    p.vy -= 22 * dt;
    p.x += p.vx * dt;
    p.z += p.vz * dt;
    p.y += p.vy * dt;

    const g = groundHeightAt(p.x, p.z, this.world);
    if (p.y <= g) {
      p.y = g;
      if (p.vy < -5) this.effects.blood(p.x, g + 0.2, p.z, 8, 0.7);
      p.vy = 0;
      p.vx = damp(p.vx, 0, 7, dt);
      p.vz = damp(p.vz, 0, 7, dt);
      p.ragdoll = damp(p.ragdoll, 1, 8, dt);
      p.speed = Math.hypot(p.vx, p.vz);
      if (p.state !== "dead") {
        // Non-lethal knockdown: bodyPitch settles to lying pose smoothly
        p.bodyPitch = damp(p.bodyPitch, Math.abs(p.bodyPitch) > 0.1 ? Math.sign(p.bodyPitch) * Math.PI * 0.49 : Math.PI * 0.49, 8, dt);
      }
    } else {
      // Tumble in air
      p.bodyPitch += dt * 5.5 * Math.sign(p.bodyPitch || 1);
      p.ragdoll = damp(p.ragdoll, 1, 4, dt);
    }
    p.speed = Math.hypot(p.vx, p.vz);
  }

  private applyGroundAndWall(p: Ped, dt: number): void {
    const g = groundHeightAt(p.x, p.z, this.world);
    p.y = damp(p.y, g, 18, dt);
    // Wall collision for NPCs (only nearby buildings via quick footprint check — cheap & robust)
    for (let i = 0; i < this.world.buildings.length; i++) {
      const b = this.world.buildings[i];
      if (b.destroyed) continue;
      if (Math.abs(p.x - b.x) > b.w / 2 + 1.5 || Math.abs(p.z - b.z) > b.d / 2 + 1.5) continue;
      this.res.hit = false;
      this.world.footGrid.resolveCircle(p.x, p.z, 0.32, p.y + 0.3, p.y + 1.7, this.res);
      p.x = this.res.x; p.z = this.res.z;
      break;
    }
    // Avoid deep water: turn NPC around if walking into canal/sea
    if (isInWater(p.x, p.z, this.world) && p.y < -1.1) {
      p.z = p.z > -212 ? -200.5 : -223.5;
      if (p.x < -205) p.x = -198;
      p.dir = (-p.dir) as 1 | -1;
      p.heading = wrapAngle(p.heading + Math.PI);
      p.state = "flee";
      p.fleeTimer = 4;
      p.targetX = p.x; p.targetZ = p.z + 20;
    }
    void dt;
  }

  private checkCarImpacts(p: Ped): void {
    const ids = this.vehicles.queryCarIds(p.x, p.z, 4.2);
    for (const id of ids) {
      const c = this.vehicles.cars[id];
      if (!c.active || c.ai === "wreck") continue;
      const fx = Math.sin(c.heading), fz = Math.cos(c.heading);
      const rx = -fz, rz = fx;
      const dx = p.x - c.x, dz = p.z - c.z;
      const localZ = dx * fx + dz * fz;
      const localX = dx * rx + dz * rz;
      if (Math.abs(localX) > 1.35 || Math.abs(localZ) > 2.65) continue;
      const speed = Math.hypot(c.vx, c.vz);
      if (speed < 4.5) {
        // Push pedestrian gently out from stopped car
        const push = localX >= 0 ? 1 : -1;
        p.x += rx * push * 0.12;
        p.z += rz * push * 0.12;
        continue;
      }
      // Brutal hit: ragdoll launch + blood mist
      const lethal = speed > 11 || p.kind === "civ";
      this.hp[p.index] -= speed * 7.5;
      this.effects.blood(p.x, p.y + 1.0, p.z, Math.min(40, Math.round(speed * 1.6)), 1.8);
      p.ragdoll = 1;
      p.vx = c.vx * 1.15 + rx * (localX >= 0 ? 4 : -4);
      p.vz = c.vz * 1.15 + rz * (localX >= 0 ? 4 : -4);
      p.vy = Math.min(14, 3 + speed * 0.38);
      p.deadTimer = 0;
      p.heading = Math.atan2(-c.vx, -c.vz);
      p.bodyPitch = -Math.PI * 0.48;
      this.sound.crash(clamp(speed / 30, 0.25, 0.85));
      this.sound.hit();
      const isPlayerCar = c === this.vehicles.playerCar;
      if (this.hp[p.index] <= 0 || lethal) {
        this.killPed(p, isPlayerCar, false, p.vx, p.vz);
      } else {
        p.state = "flee";
        p.fleeTimer = 10;
        if (isPlayerCar) this.onCrime?.(32, p.x, p.z, "hitRun");
      }
      // Slow car slightly on pedestrian impact
      c.vx *= 0.93; c.vz *= 0.93;
      this.vehicles.onCarHitPeds?.(c, isPlayerCar, speed);
      break;
    }
  }

  private updateSpirits(dt: number): void {
    const px = this.player.x, py = this.player.y, pz = this.player.z;
    for (const s of this.spirits) {
      if (!s.active) continue;
      if (s.hitFlash > 0) s.hitFlash -= dt;
      if (s.dying > 0) {
        s.dying -= dt;
        s.scale *= Math.pow(0.08, dt);
        if (s.dying <= 0) s.active = false;
        continue;
      }
      s.phase += dt * 4;
      s.attackCd -= dt;
      if (s.lungeTimer < 0) s.lungeTimer += dt; // stunned by Void counts negative lungeTimer

      const dx = px - s.x, dz = pz - s.z;
      const d = Math.hypot(dx, dz) || 1;
      s.heading = lerpAngle(s.heading, Math.atan2(dx, dz), Math.min(1, dt * 5));

      if (s.lungeTimer >= 0 && d < 42 && !this.player.inCar) {
        const speed = s.lungeTimer > 0 ? 15 : 6.2;
        s.vx = damp(s.vx, (dx / d) * speed, 5, dt);
        s.vz = damp(s.vz, (dz / d) * speed, 5, dt);
        if (s.lungeTimer > 0) s.lungeTimer -= dt;
        if (d < 2.2 * s.scale && s.attackCd <= 0) {
          s.attackCd = 1.7;
          s.lungeTimer = 0.45;
          this.onDamagePlayer?.(14, s.x, s.z);
          this.effects.blood(px, py + 1.2, pz, 18, 1.4);
          this.effects.cursed(px, py + 1.2, pz, 0x9333ea, 20, 7, 0.6);
          this.sound.hit();
        }
        // Occasionally start a lunge
        if (d < 11 && d > 3 && s.attackCd <= 0.2 && this.R() < dt * 1.4) {
          s.lungeTimer = 0.45;
          this.effects.cursed(s.x, s.y + 1.5, s.z, 0x7e22ce, 12, 4, 0.5);
        }
      } else {
        // Patrol / drift near spawn
        s.vx = damp(s.vx, Math.sin(this.time * 0.4 + s.id) * 1.8, 2, dt);
        s.vz = damp(s.vz, Math.cos(this.time * 0.33 + s.id) * 1.8, 2, dt);
      }

      s.vy -= 20 * dt;
      s.x += s.vx * dt;
      s.z += s.vz * dt;
      s.y += s.vy * dt;
      const g = groundHeightAt(s.x, s.z, this.world);
      if (s.y < g) { s.y = g; s.vy = 0; }
      // Keep spirits out of buildings
      for (let i = 0; i < this.world.buildings.length; i++) {
        const b = this.world.buildings[i];
        if (b.destroyed || Math.abs(s.x - b.x) > b.w / 2 + 1.5 || Math.abs(s.z - b.z) > b.d / 2 + 1.5) continue;
        this.res.hit = false;
        this.world.footGrid.resolveCircle(s.x, s.z, 0.8 * s.scale, s.y + 0.2, s.y + 2.0, this.res);
        s.x = this.res.x; s.z = this.res.z;
        break;
      }
    }
  }

  /** Best lock-on target for powers: nearest living hostile or any ped/spirit/car in view cone. */
  findTargetInCone(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, maxDist: number, cosCone: number): { x: number; y: number; z: number; ped?: Ped; spirit?: CursedSpirit } | null {
    let bestScore = -1;
    let out: { x: number; y: number; z: number; ped?: Ped; spirit?: CursedSpirit } | null = null;
    for (let i = 0; i < MAX_SLOTS; i++) {
      const p = this.peds[i];
      if (!p.active || p.state === "dead") continue;
      const tx = p.x - ox, ty = p.y + 1.2 - oy, tz = p.z - oz;
      const d = Math.hypot(tx, ty, tz);
      if (d > maxDist || d < 1) continue;
      const dot = (tx * dx + ty * dy + tz * dz) / d;
      if (dot < cosCone) continue;
      const score = dot * 2 - d / maxDist;
      if (score > bestScore && this.world.footGrid.hasLineOfSight(ox, oz, p.x, p.z, oy)) {
        bestScore = score;
        out = { x: p.x, y: p.y + 1.2, z: p.z, ped: p };
      }
    }
    for (const s of this.spirits) {
      if (!s.active || s.dying > 0) continue;
      const tx = s.x - ox, ty = s.y + 1.2 - oy, tz = s.z - oz;
      const d = Math.hypot(tx, ty, tz);
      if (d > maxDist || d < 1) continue;
      const dot = (tx * dx + ty * dy + tz * dz) / d;
      if (dot < cosCone * 0.96) continue;
      const score = dot * 2.1 - d / maxDist;
      if (score > bestScore && this.world.footGrid.hasLineOfSight(ox, oz, s.x, s.z, oy)) {
        bestScore = score;
        out = { x: s.x, y: s.y + 1.2, z: s.z, spirit: s };
      }
    }
    return out;
  }

  syncRender(alpha: number): void {
    const camX = this.player.x, camZ = this.player.z;
    const zeroM = this.dummy;
    for (let i = 0; i < MAX_SLOTS; i++) {
      const p = this.peds[i];
      if (!p.active) continue;
      const dCam = Math.hypot(p.x - camX, p.z - camZ);
      if (dCam > this.drawDistance * 1.4) {
        zeroM.position.set(0, -999, 0); zeroM.scale.set(0, 0, 0); zeroM.updateMatrix();
        for (let k = 0; k < PART_COUNT; k++) this.meshes[k].setMatrixAt(i, zeroM.matrix);
        this.capMesh.setMatrixAt(i, zeroM.matrix);
        continue;
      }
      const m = this.motion;
      const wx = lerp(p.px, p.x, alpha), wy = lerp(p.py, p.y, alpha), wz = lerp(p.pz, p.z, alpha);
      m.heading = p.heading;
      m.phase = p.phase;
      m.speed = p.speed;
      m.moveLat = 0;
      m.crouch = p.state === "stunned" ? 0.3 : 0;
      m.airborne = false;
      const isCombat = p.kind === "cop" || p.kind === "sorcerer";
      m.aim = isCombat && p.state === "combat" ? 1 : 0;
      m.aimPitch = 0.04;
      m.recoil = p.shootCd > 0.9 ? 0.3 : 0;
      m.meleeT = 0; m.meleeKind = 1;
      m.ragdoll = p.ragdoll;
      m.bodyPitch = p.bodyPitch;
      m.bodyRoll = p.bodyRoll;
      m.stun = p.stunTimer > 0 ? 1 : 0;
      m.flee = p.state === "flee" && p.ragdoll < 0.2 ? 0.85 : 0;
      m.clap = 0;
      m.talk = p.talkTimer > 0 ? 1 : 0;
      m.sit = 0;
      m.scale = p.scale;
      m.seed = p.seed;

      let yPass = wy;
      if (p.ragdoll > 0.01) {
        // In ragdoll pose, humanoid places body plane at yPass + groundLift + 0.91*scale.
        // Shift so body lies at wy + 0.13 above ground when settled.
        yPass = wy - (0.34 + 0.91 * p.scale) * p.ragdoll + 0.13 * p.ragdoll;
      }

      computeHumanoid(m, wx, yPass, wz, this.mats);
      for (let k = 0; k < PART_COUNT; k++) {
        this.meshes[k].setMatrixAt(i, this.matFromBuf(k));
      }

      if (p.kind === "cop") {
        this.hatM.fromArray(this.mats, P.HAIR * 16);
        // Hair block matrix has scale (0.245, 0.12, 0.255); normalize and place cap on top
        const e = this.hatM.elements;
        const sx = Math.hypot(e[0], e[1], e[2]) || 1;
        const sy = Math.hypot(e[4], e[5], e[6]) || 1;
        const sz = Math.hypot(e[8], e[9], e[10]) || 1;
        e[0] /= sx; e[1] /= sx; e[2] /= sx;
        e[4] /= sy; e[5] /= sy; e[6] /= sy;
        e[8] /= sz; e[9] /= sz; e[10] /= sz;
        // Offset to top of head in local rotated frame
        this.localHat.makeTranslation(0, 0.09, 0);
        this.hatM.multiply(this.localHat);
        this.capMesh.setMatrixAt(i, this.hatM);
      } else {
        zeroM.position.set(0, -999, 0); zeroM.scale.set(0, 0, 0); zeroM.updateMatrix();
        this.capMesh.setMatrixAt(i, zeroM.matrix);
      }
    }
    for (let k = 0; k < PART_COUNT; k++) {
      this.meshes[k].instanceMatrix.needsUpdate = true;
    }
    this.capMesh.instanceMatrix.needsUpdate = true;

    // Spirits
    for (let i = 0; i < SPIRIT_MAX; i++) {
      const s = this.spirits[i];
      if (!s.active) {
        zeroM.position.set(0, -999, 0); zeroM.scale.set(0, 0, 0); zeroM.updateMatrix();
        this.spiritBodyMesh.setMatrixAt(i, zeroM.matrix);
        this.spiritEyeMesh.setMatrixAt(i, zeroM.matrix);
        continue;
      }
      zeroM.position.set(s.x, s.y + Math.sin(s.phase) * 0.08, s.z);
      zeroM.rotation.set(Math.sin(s.phase * 0.7) * 0.12, s.heading, Math.cos(s.phase * 0.5) * 0.1);
      const pulse = 1 + Math.sin(s.phase * 2) * 0.04;
      zeroM.scale.set(s.scale * pulse, s.scale / pulse, s.scale * pulse);
      zeroM.updateMatrix();
      this.spiritBodyMesh.setMatrixAt(i, zeroM.matrix);
      this.spiritEyeMesh.setMatrixAt(i, zeroM.matrix);
    }
    this.spiritBodyMesh.instanceMatrix.needsUpdate = true;
    this.spiritEyeMesh.instanceMatrix.needsUpdate = true;
  }

  private tmpM4 = new THREE.Matrix4();
  private matFromBuf(part: number): THREE.Matrix4 {
    return this.tmpM4.fromArray(this.mats, part * 16);
  }

  /** Debug / test helper: spawn a cluster of NPCs around point (used by sandbox/testing too). */
  spawnCivAt(x: number, z: number, variant = 0): Ped | null {
    for (let i = 0; i < CIV_SLOTS; i++) {
      if (this.peds[i].active) continue;
      const p = this.peds[i];
      this.activateBase(p, "civ", variant);
      p.x = x; p.z = z; p.y = groundHeightAt(x, z, this.world);
      p.px = p.x; p.py = p.y; p.pz = p.z;
      p.state = "idle"; p.timer = 6;
      return p;
    }
    return null;
  }

  dispose(): void {
    const geos = new Set<THREE.BufferGeometry>();
    const mats = new Set<THREE.Material>();
    this.group.traverse((o) => {
      if (o instanceof THREE.InstancedMesh || o instanceof THREE.Mesh) {
        geos.add(o.geometry);
        if (Array.isArray(o.material)) o.material.forEach((m) => mats.add(m)); else mats.add(o.material);
      }
    });
    geos.forEach((g) => g.dispose());
    mats.forEach((m) => m.dispose());
  }
}

