import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { TECHNIQUES, WEAPONS, WORLD, type TechniqueId } from "./config";
import { clamp, damp, lerp, mulberry32, type RayHit } from "./math";
import { groundHeightAt, type WorldData, type BuildingSpec } from "./worldData";
import type { Effects } from "./effects";
import type { SoundEngine } from "./sound";
import type { DialogueSystem } from "./dialogue";
import type { Buildings } from "./buildings";
import type { CityMesh } from "./cityMesh";
import type { VehicleSystem } from "./vehicles";
import type { PeopleSystem } from "./people";
import type { PlayerSystem } from "./player";
import type { PoliceSystem } from "./police";
import type { Input } from "./input";
import type { Car, CutInData, TechniqueHud } from "./types";

interface SlashProj {
  active: boolean;
  x: number; y: number; z: number;
  px: number; py: number; pz: number;
  vx: number; vy: number; vz: number;
  life: number;
  angle: number;
  slicesLeft: number;
}

interface OrbEffect {
  active: boolean;
  kind: "red" | "purple" | "blueAnchor";
  x: number; y: number; z: number;
  px: number; py: number; pz: number;
  vx: number; vy: number; vz: number;
  life: number;
  maxLife: number;
  radius: number;
  traveled: number;
  tick: number;
  buildingCooldown: Map<number, number>;
}

interface DomainState {
  active: boolean;
  kind: "shrine" | "void";
  x: number; y: number; z: number;
  radius: number;
  timer: number;
  maxTimer: number;
  cuts: number;
  slashTick: number;
}

const _down = new THREE.Vector3(0, -1, 0);

function nonIndexed(g: THREE.BufferGeometry): THREE.BufferGeometry {
  return g.index ? g.toNonIndexed() : g;
}

function makeBoneShrine(): THREE.Group {
  const g = new THREE.Group();
  const boneMat = new THREE.MeshStandardMaterial({ color: 0xd8cfc0, roughness: 0.62, metalness: 0.05 });
  const darkMat = new THREE.MeshStandardMaterial({ color: 0x1d1014, roughness: 0.45, metalness: 0.3 });
  const redMat = new THREE.MeshStandardMaterial({ color: 0x7f1420, roughness: 0.4, metalness: 0.25, emissive: 0x3a0408, emissiveIntensity: 0.8 });

  // Skull mound base (merged bones into one mesh)
  const bones: THREE.BufferGeometry[] = [];
  for (let i = 0; i < 38; i++) {
    const a = (i / 38) * Math.PI * 2 * 3.7;
    const r = 1.2 + (i % 7) * 0.55;
    const s = new THREE.IcosahedronGeometry(0.34 + (i % 3) * 0.08, 0);
    s.translate(Math.cos(a) * r, 0.28 + (i % 4) * 0.22, Math.sin(a) * r);
    bones.push(nonIndexed(s));
  }
  // Rib arches curving upward
  for (let i = 0; i < 12; i++) {
    const ang = (i / 12) * Math.PI * 2;
    for (let k = 0; k < 7; k++) {
      const t = k / 6;
      const rad = 4.6 * Math.cos(t * Math.PI * 0.42);
      const y = 0.5 + t * 6.2;
      const seg = new THREE.CylinderGeometry(0.13 * (1 - t * 0.5), 0.17 * (1 - t * 0.5), 1.1, 6);
      seg.rotateZ(Math.atan2(rad - 4.6 * Math.cos(((k + 1) / 6) * Math.PI * 0.42), 0.9));
      seg.rotateY(-ang + Math.PI / 2);
      seg.translate(Math.cos(ang) * rad, y, Math.sin(ang) * rad);
      bones.push(nonIndexed(seg));
    }
  }
  const boneGeo = mergeGeometries(bones, false)!;
  boneGeo.deleteAttribute("uv");
  bones.forEach((b) => b.dispose());
  const boneMesh = new THREE.Mesh(boneGeo, boneMat);
  boneMesh.castShadow = true;
  g.add(boneMesh);

  // Pagoda tiers
  const tier1 = new THREE.Mesh(new THREE.CylinderGeometry(3.6, 4.6, 1.1, 8), darkMat);
  tier1.position.y = 6.8;
  const roof1 = new THREE.Mesh(new THREE.ConeGeometry(5.6, 2.2, 8), redMat);
  roof1.position.y = 8.2;
  const tier2 = new THREE.Mesh(new THREE.CylinderGeometry(2.1, 2.8, 1.2, 8), darkMat);
  tier2.position.y = 9.4;
  const roof2 = new THREE.Mesh(new THREE.ConeGeometry(3.8, 2.4, 8), redMat);
  roof2.position.y = 10.8;
  const spire = new THREE.Mesh(new THREE.ConeGeometry(0.45, 2.6, 6), boneMat);
  spire.position.y = 12.5;
  // Ox skull centerpiece with horns
  const skull = new THREE.Mesh(new THREE.BoxGeometry(1.6, 1.8, 1.3), boneMat);
  skull.position.set(0, 7.6, 4.1);
  const hornL = new THREE.Mesh(new THREE.ConeGeometry(0.26, 2.6, 7), boneMat);
  hornL.position.set(1.3, 8.6, 4.2); hornL.rotation.z = -0.65;
  const hornR = hornL.clone(); hornR.position.x = -1.3; hornR.rotation.z = 0.65;
  g.add(tier1, roof1, tier2, roof2, spire, skull, hornL, hornR);
  g.traverse((o) => { if (o instanceof THREE.Mesh) o.castShadow = true; });
  return g;
}

export class PowersSystem {
  readonly group = new THREE.Group();
  selectedId: TechniqueId = "pistol";
  cooldowns: Record<TechniqueId, number> = {
    pistol: 0, smg: 0, shotgun: 0, dismantle: 0, red: 0, blue: 0, purple: 0, blackflash: 0, domainShrine: 0, domainVoid: 0,
  };
  ownedGuns: Record<"smg" | "shotgun", boolean> = { smg: false, shotgun: false };
  triggerHeld = false;
  blackFlashCombo = 0;
  blackFlashTimer = 0;
  domain: DomainState = { active: false, kind: "shrine", x: 0, y: 0, z: 0, radius: 42, timer: 0, maxTimer: 8, cuts: 0, slashTick: 0 };
  targetRingVisible = false;
  lockScreenPos: { x: number; y: number; locked: boolean } | null = null;
  swapTarget: { x: number; y: number; z: number; kind: "ped" | "spirit" | "car"; ref: number } | null = null;

  private slashes: SlashProj[] = [];
  private orbs: OrbEffect[] = [];
  private orbMeshes: THREE.Mesh[] = [];
  private blueRings: THREE.Mesh[] = [];
  private shrineGroup!: THREE.Group;
  private shrineDome!: THREE.Mesh;
  private voidDome!: THREE.Mesh;
  private voidRings: THREE.Mesh[] = [];
  private chargeOrb!: THREE.Mesh;
  private targetRing!: THREE.Mesh;
  private muzzleLight!: THREE.PointLight;
  private powerLight!: THREE.PointLight;
  private muzzleLightTimer = 0;
  private powerLightTimer = 0;

  private fireTimer = 0;
  private redCastCount = 0;
  private purpleCastCount = 0;
  private lastDismantleVoice = 0;
  private lastRctTime = -99;
  private lastBoogieVoice = -99;
  private lastDashVoice = -99;
  private lastCeEmptyVoice = -99;
  private ceStarveToastCd = 0;
  private dashTimer = 0;
  private dashDirX = 0;
  private dashDirZ = 0;
  private purpleChargeTimer = 0;
  private pendingPurple = false;

  private rng = mulberry32(88123);
  private time = 0;
  private ray: RayHit = { hit: false, t: 1, x: 0, y: 0, z: 0, nx: 0, ny: 1, nz: 0, boxIndex: -1, tag: "", refId: -1 };
  private camOrigin = new THREE.Vector3();
  private camDir = new THREE.Vector3();
  private muzzle = new THREE.Vector3();
  private tmpV = new THREE.Vector3();
  private tmpV2 = new THREE.Vector3();

  // Hooks wired by Game
  onCutIn?: (data: Omit<CutInData, "id">) => void;
  onHitStop?: (duration: number, scale: number) => void;
  onSlowMo?: (duration: number, scale: number) => void;
  onShake?: (amount: number) => void;
  onCrime?: (severity: number, x: number, z: number, kind: string) => void;
  onToast?: (text: string, color: string) => void;
  onBounty?: (cash: number, ce: number, label: string) => void;
  onDomainStateChange?: (kind: "shrine" | "void" | null, timer: number, cuts: number) => void;

  constructor(
    private world: WorldData,
    private effects: Effects,
    private sound: SoundEngine,
    private dialogue: DialogueSystem,
    private buildings: Buildings,
    private cityMesh: CityMesh,
    private vehicles: VehicleSystem,
    private people: PeopleSystem,
    private player: PlayerSystem,
    private police: PoliceSystem,
    private input: Input,
  ) {
    this.buildVisuals();
    for (let i = 0; i < 20; i++) {
      this.slashes.push({ active: false, x: 0, y: 0, z: 0, px: 0, py: 0, pz: 0, vx: 0, vy: 0, vz: 0, life: 0, angle: 0, slicesLeft: 3 });
    }
    for (let i = 0; i < 12; i++) {
      this.orbs.push({ active: false, kind: "red", x: 0, y: 0, z: 0, px: 0, py: 0, pz: 0, vx: 0, vy: 0, vz: 0, life: 0, maxLife: 1, radius: 1, traveled: 0, tick: 0, buildingCooldown: new Map() });
    }
  }

  private R(): number { return this.rng(); }
  private RR(a: number, b: number): number { return a + (b - a) * this.rng(); }

  private buildVisuals(): void {
    // Orb pool for Red / Purple / Blue anchors
    const orbGeo = new THREE.SphereGeometry(1, 24, 18);
    for (let i = 0; i < 12; i++) {
      const m = new THREE.Mesh(orbGeo, new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false, transparent: true, opacity: 0.92 }));
      m.visible = false;
      this.orbMeshes.push(m);
      this.group.add(m);

      const ring = new THREE.Mesh(
        new THREE.TorusGeometry(1.4, 0.06, 8, 36),
        new THREE.MeshBasicMaterial({ color: 0x38bdf8, toneMapped: false, transparent: true, opacity: 0.8 }),
      );
      ring.visible = false;
      this.blueRings.push(ring);
      this.group.add(ring);
    }

    // Malevolent Shrine
    this.shrineGroup = makeBoneShrine();
    this.shrineGroup.visible = false;
    this.group.add(this.shrineGroup);

    const domeGeo = new THREE.SphereGeometry(1, 48, 32);
    this.shrineDome = new THREE.Mesh(domeGeo, new THREE.MeshBasicMaterial({
      color: 0x9f1239, transparent: true, opacity: 0.14, side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false,
    }));
    this.shrineDome.visible = false;
    this.group.add(this.shrineDome);

    // Unlimited Void starfield dome (custom shader)
    const voidMat = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      transparent: true,
      depthWrite: false,
      uniforms: { uTime: { value: 0 } },
      vertexShader: `
        varying vec3 vDir;
        void main() {
          vDir = normalize(position);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform float uTime;
        varying vec3 vDir;
        float hash(vec3 p) { return fract(sin(dot(p, vec3(127.1, 311.7, 74.7))) * 43758.5453); }
        void main() {
          vec3 d = vDir;
          float swirl = sin(d.y * 9.0 + uTime * 1.4 + atan(d.z, d.x) * 3.0) * 0.5 + 0.5;
          vec3 col = mix(vec3(0.03, 0.01, 0.11), vec3(0.24, 0.08, 0.52), swirl * 0.8);
          col += vec3(0.25, 0.12, 0.55) * pow(max(0.0, sin(d.x * 6.0 + uTime * 0.6) * cos(d.z * 6.0 - uTime * 0.5)), 4.0);
          vec3 grid = floor(d * 90.0);
          float star = step(0.986, hash(grid));
          col += vec3(0.85, 0.8, 1.0) * star * (0.6 + 0.4 * sin(uTime * 4.0 + hash(grid) * 20.0));
          gl_FragColor = vec4(col, 0.93);
        }
      `,
    });
    this.voidDome = new THREE.Mesh(domeGeo, voidMat);
    this.voidDome.visible = false;
    this.group.add(this.voidDome);

    for (let i = 0; i < 4; i++) {
      const r = new THREE.Mesh(
        new THREE.TorusGeometry(1, 0.008, 6, 64),
        new THREE.MeshBasicMaterial({ color: 0xc4b5fd, transparent: true, opacity: 0.65, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }),
      );
      r.visible = false;
      this.voidRings.push(r);
      this.group.add(r);
    }

    // Charge glow in player's hand
    this.chargeOrb = new THREE.Mesh(new THREE.SphereGeometry(1, 20, 14), new THREE.MeshBasicMaterial({ color: 0xa855f7, transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }));
    this.chargeOrb.visible = false;
    this.group.add(this.chargeOrb);

    // Target / Boogie Woogie ring
    this.targetRing = new THREE.Mesh(
      new THREE.RingGeometry(0.85, 1.05, 32).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: 0xe0aaff, transparent: true, opacity: 0.85, side: THREE.DoubleSide, depthWrite: false, toneMapped: false }),
    );
    this.targetRing.visible = false;
    this.group.add(this.targetRing);

    // Reusable flash lights
    this.muzzleLight = new THREE.PointLight(0xffd27a, 0, 22, 1.6);
    this.powerLight = new THREE.PointLight(0xb14eff, 0, 45, 1.4);
    this.group.add(this.muzzleLight, this.powerLight);
  }

  // ------------------------------------------------------------------
  // Selection & HUD
  // ------------------------------------------------------------------

  isOwned(id: TechniqueId): boolean {
    if (id === "smg") return this.ownedGuns.smg;
    if (id === "shotgun") return this.ownedGuns.shotgun;
    return true;
  }

  grantAllWeapons(): void {
    this.ownedGuns.smg = true;
    this.ownedGuns.shotgun = true;
  }

  buyWeapon(id: "smg" | "shotgun"): void {
    this.ownedGuns[id] = true;
  }

  selectTechnique(id: TechniqueId): boolean {
    if (!this.isOwned(id)) {
      this.onToast?.(`${id === "smg" ? "SMG" : "Shotgun"} locked — buy at Ammu-Surplus!`, "#ffd166");
      this.sound.ui();
      return false;
    }
    this.selectedId = id;
    this.sound.ui();
    return true;
  }

  selectByIndex(idx: number): void {
    const def = TECHNIQUES[idx];
    if (def) this.selectTechnique(def.id);
  }

  cycleTechnique(delta: number): void {
    const list = TECHNIQUES.map((t) => t.id);
    let i = list.indexOf(this.selectedId);
    for (let step = 0; step < list.length; step++) {
      i = (i + delta + list.length) % list.length;
      if (this.isOwned(list[i])) {
        this.selectTechnique(list[i]);
        return;
      }
    }
  }

  getTechniqueHud(): TechniqueHud[] {
    return TECHNIQUES.map((t) => ({
      id: t.id,
      key: t.key,
      name: t.name,
      bn: t.bn,
      ce: t.ce,
      cd: Math.max(0, this.cooldowns[t.id]),
      cdMax: t.cd,
      color: t.color,
      kind: t.kind,
      owned: this.isOwned(t.id),
    }));
  }

  // ------------------------------------------------------------------
  // Input & casting
  // ------------------------------------------------------------------

  update(dt: number, controlsEnabled: boolean): void {
    this.time += dt;
    for (const k of Object.keys(this.cooldowns) as TechniqueId[]) {
      if (this.cooldowns[k] > 0) this.cooldowns[k] = Math.max(0, this.cooldowns[k] - dt);
    }
    if (this.fireTimer > 0) this.fireTimer = Math.max(0, this.fireTimer - dt);
    if (this.blackFlashTimer > 0) {
      this.blackFlashTimer -= dt;
      if (this.blackFlashTimer <= 0) this.blackFlashCombo = 0;
    }
    if (this.ceStarveToastCd > 0) this.ceStarveToastCd -= dt;
    if (this.dashTimer > 0) {
      this.dashTimer -= dt;
      this.player.vx = this.dashDirX * 32;
      this.player.vz = this.dashDirZ * 32;
      if (this.time % 0.03 < dt) this.effects.cursed(this.player.x, this.player.y + 1.0, this.player.z, 0x9d4edd, 4, 1.5, 0.35);
    }

    // Muzzle & power lights decay
    if (this.muzzleLightTimer > 0) {
      this.muzzleLightTimer -= dt;
      if (this.muzzleLightTimer <= 0) this.muzzleLight.intensity = 0;
    }
    if (this.powerLightTimer > 0) {
      this.powerLightTimer -= dt;
      if (this.powerLightTimer <= 0) this.powerLight.intensity = Math.max(0, this.powerLight.intensity - dt * 300);
      else if (this.powerLightTimer < 0.25) this.powerLight.intensity *= 0.9;
    }

    // Keyboard selection & utility hotkeys
    if (controlsEnabled) {
      for (let i = 0; i < 10; i++) {
        const code = i < 9 ? `Digit${i + 1}` : "Digit0";
        if (this.input.consumeAction(code)) this.selectTechnique(TECHNIQUES[i].id);
      }
      if (this.input.consumeAction("KeyB")) this.boogieWoogie();
      if (this.input.consumeAction("KeyR")) this.reverseCursedTechnique();
      if (this.input.consumeAction("KeyQ")) this.cursedDash();
      if (this.input.consumeAction("KeyV")) this.player.startMelee();

      const firing = this.triggerHeld || this.input.isDown("KeyF") || this.input.isDown("MouseLeft");
      const def = TECHNIQUES.find((t) => t.id === this.selectedId)!;
      this.player.aimAmount = damp(this.player.aimAmount, (firing || this.player.meleeT > 0) && !this.player.inBoat ? 1 : (this.triggerHeld ? 1 : 0), 14, dt);
      this.player.aimPitch = -this.player.camPitch;
      this.player.currentWeaponModel = def.kind === "gun" && !this.player.inBoat ? (def.id as "pistol" | "smg" | "shotgun") : "none";
      if (def.id === "pistol" && this.player.currentWeaponModel === "none") this.player.currentWeaponModel = "pistol";

      if (firing && this.player.health > 0) {
        this.tryUseSelected();
      }
    } else {
      this.player.aimAmount = damp(this.player.aimAmount, 0, 12, dt);
      if (this.player.inCar || this.player.inBoat) this.player.currentWeaponModel = "none";
    }

    // Hollow Purple charge release
    if (this.pendingPurple) {
      this.purpleChargeTimer -= dt;
      if (this.purpleChargeTimer <= 0) {
        this.pendingPurple = false;
        this.launchPurpleSphere();
      }
    }

    this.updateSlashes(dt);
    this.updateOrbs(dt);
    this.updateDomain(dt);
    this.updateSwapTarget();
    this.computeLockScreen();
  }

  tryUseSelected(): void {
    if (this.player.health <= 0) return;
    const id = this.selectedId;
    switch (id) {
      case "pistol": case "smg": case "shotgun": this.fireGun(id); break;
      case "dismantle": this.castDismantle(); break;
      case "red": this.castRed(); break;
      case "blue": this.castBlue(); break;
      case "purple": this.castPurple(); break;
      case "blackflash": this.castBlackFlash(); break;
      case "domainShrine": this.castDomainShrine(); break;
      case "domainVoid": this.castDomainVoid(); break;
    }
  }

  private spendCe(cost: number): boolean {
    if (cost <= 0) return true;
    if (this.player.ce < cost) {
      if (this.time - this.lastCeEmptyVoice > 7) {
        this.lastCeEmptyVoice = this.time;
        this.dialogue.speakById("jk_ce_empty", { priority: 2, cooldownMs: 7000 });
      }
      if (this.ceStarveToastCd <= 0) {
        this.ceStarveToastCd = 2.2;
        this.onToast?.("Cursed Energy কম! Recharging...", "#c084fc");
      }
      return false;
    }
    this.player.ce -= cost;
    return true;
  }

  // ------------------------------------------------------------------
  // Guns (hitscan with material impacts, headshots, glass & building damage)
  // ------------------------------------------------------------------

  private fireGun(kind: "pistol" | "smg" | "shotgun"): void {
    if (this.fireTimer > 0) return;
    const w = WEAPONS[kind];
    this.fireTimer = w.interval;
    this.cooldowns[kind] = w.interval;

    // Drive-by only pistol / smg while moving fast
    if (this.player.inBoat && kind !== "pistol") return;
    this.sound.shoot(kind);
    this.player.muzzlePosition(this.muzzle);
    this.player.aimRayOriginAndDir(this.camOrigin, this.camDir);

    this.muzzleLight.position.copy(this.muzzle);
    this.muzzleLight.intensity = kind === "shotgun" ? 26 : 16;
    this.muzzleLightTimer = 0.055;

    this.player.recoil = 1;
    this.player.camPitch = clamp(this.player.camPitch - (kind === "shotgun" ? 0.028 : kind === "smg" ? 0.006 : 0.012), -0.78, 1.12);
    this.player.camShake = Math.min(1, this.player.camShake + (kind === "shotgun" ? 0.25 : 0.08));

    const spreadBase = w.spread * (this.player.aimAmount > 0.7 ? 0.55 : 1.0) * (this.player.inCar ? 1.6 : 1);
    const aimPoint = this.tmpV2.copy(this.camOrigin).addScaledVector(this.camDir, 90);

    for (let p = 0; p < w.pellets; p++) {
      const dx = aimPoint.x - this.muzzle.x + this.RR(-1, 1) * spreadBase * 60;
      const dy = aimPoint.y - this.muzzle.y + this.RR(-1, 1) * spreadBase * 60;
      const dz = aimPoint.z - this.muzzle.z + this.RR(-1, 1) * spreadBase * 60;
      const dl = Math.hypot(dx, dy, dz) || 1;
      const ux = dx / dl, uy = dy / dl, uz = dz / dl;
      this.traceBullet(this.muzzle.x, this.muzzle.y, this.muzzle.z, ux, uy, uz, w.range, w.damage, kind);
    }

    // Noise alerts police & panics nearby peds
    this.people.panicArea(this.player.x, this.player.z, kind === "shotgun" ? 38 : 24);
    this.onCrime?.(kind === "shotgun" ? 16 : 10, this.player.x, this.player.z, "gunshot");
  }

  traceBullet(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, range: number, damage: number, source: "pistol" | "smg" | "shotgun" | "turret" = "pistol"): void {
    const ex = ox + dx * range, ey = oy + dy * range, ez = oz + dz * range;
    let bestFrac = 1;
    let hitType: "none" | "wall" | "car" | "ped" | "heli" = "none";
    let hitCar: Car | null = null;
    let pedHit: ReturnType<PeopleSystem["raycastTargets"]> = null;

    if (this.world.footGrid.raycast3D(ox, oy, oz, ex, ey, ez, this.ray) && this.ray.hit) {
      bestFrac = this.ray.t;
      hitType = "wall";
    }

    // Cars (analytic OBB ray)
    for (const c of this.vehicles.cars) {
      if (!c.active || c === this.vehicles.playerCar) continue;
      if (Math.abs(c.x - ox) > range || Math.abs(c.z - oz) > range) continue;
      const t = this.rayCar(ox, oy, oz, dx, dy, dz, c, range * bestFrac);
      if (t !== null && t / range < bestFrac) {
        bestFrac = t / range;
        hitType = "car";
        hitCar = c;
      }
    }

    // Peds & spirits
    const pHit = this.people.raycastTargets(ox, oy, oz, dx, dy, dz, range * bestFrac);
    if (pHit) {
      bestFrac = pHit.t / range;
      hitType = "ped";
      pedHit = pHit;
    }

    // Helicopter
    const hT = this.police.raycastHelicopter(ox, oy, oz, dx, dy, dz, range * bestFrac);
    if (hT !== null) {
      bestFrac = hT / range;
      hitType = "heli";
    }

    // Ground plane hit (if aiming down and nothing else hit)
    if (hitType === "none" && dy < -0.001) {
      const gy = groundHeightAt(ox + dx * range, oz + dz * range, this.world);
      const tg = ((gy - oy) / dy) / range;
      if (tg > 0 && tg < bestFrac) {
        bestFrac = tg;
        hitType = "wall";
        this.ray.nx = 0; this.ray.ny = 1; this.ray.nz = 0; this.ray.tag = "ground"; this.ray.refId = -1;
      }
    }

    const hx = ox + dx * range * bestFrac, hy = oy + dy * range * bestFrac, hz = oz + dz * range * bestFrac;

    // Shatter windows along segment up to hit fraction
    const shattered = this.buildings.shatterGlassAlongRay(ox, oy, oz, ex, ey, ez, bestFrac + 0.01);
    if (shattered > 0) this.sound.glassBreak();

    // Tracer
    this.effects.addBolt(ox, oy, oz, hx, hy, hz, source === "shotgun" ? 0xffd166 : 0xffe8a3, source === "shotgun" ? 0.09 : 0.065, 0.085, 2.6);

    if (hitType === "wall") {
      const nx = this.ray.nx, ny = this.ray.ny, nz = this.ray.nz;
      if (this.ray.tag === "ground") {
        this.effects.dustPlume(hx, hy + 0.05, hz, 0.35);
        this.effects.addBulletHole(hx, hy + 0.03, hz, 0, 1, 0, 0.22);
      } else {
        this.effects.sparks(hx, hy, hz, nx, ny, nz, 5);
        this.effects.concreteDust(hx, hy, hz, 4, 0.45);
        this.effects.addBulletHole(hx + nx * 0.03, hy + ny * 0.03, hz + nz * 0.03, nx, ny, nz, 0.24);
      }
      const bId = this.ray.refId;
      if (bId >= 0) {
        const b = this.world.buildings.find((bb) => bb.id === bId);
        if (b && !b.destroyed) {
          this.buildings.damageBuilding(b, damage * 0.55, hx, hy, hz, nx, ny, nz, false);
        }
      }
    } else if (hitType === "car" && hitCar) {
      this.vehicles.damageCar(hitCar, damage * 0.72);
      this.effects.sparks(hx, hy, hz, -dx, 0.5, -dz, 9);
      hitCar.vx += dx * 0.6; hitCar.vz += dz * 0.6;
      if (hitCar.ai === "police" || hitCar.missionTag === "polBlock") {
        this.onCrime?.(18, hx, hz, "shootPoliceCar");
      } else if (this.R() < 0.25) {
        this.onCrime?.(6, hx, hz, "shootCar");
      }
    } else if (hitType === "ped" && pedHit) {
      if (pedHit.kind === "ped") {
        this.people.damagePed(pedHit.index, damage, dx * 4.5, 1.2, dz * 4.5, true, pedHit.headshot);
        if (pedHit.headshot) this.sound.hit();
      } else {
        const s = this.people.spirits[pedHit.index];
        if (s) this.people.damageSpirit(s, damage, dx * 6, dz * 6, true);
      }
    } else if (hitType === "heli") {
      this.police.damageHelicopter(damage);
    }
  }

  private rayCar(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, c: Car, maxT: number): number | null {
    // Transform ray into car local space (heading rotates +Z forward)
    const sh = Math.sin(c.heading), ch = Math.cos(c.heading);
    const rx = ox - c.x, rz = oz - c.z;
    const lx = rx * ch - rz * sh;
    const lz = rx * sh + rz * ch;
    const ly = oy - (c.y + 0.8);
    const ldx = dx * ch - dz * sh;
    const ldz = dx * sh + dz * ch;
    const ldy = dy;
    const hx = 1.12, hy = 0.82, hz = 2.45;
    let tmin = 0, tmax = maxT;
    const axes = [[lx, ldx, -hx, hx], [ly, ldy, -hy, hy], [lz, ldz, -hz, hz]] as const;
    for (const [p, d, mn, mx] of axes) {
      if (Math.abs(d) < 1e-8) {
        if (p < mn || p > mx) return null;
      } else {
        let t1 = (mn - p) / d, t2 = (mx - p) / d;
        if (t1 > t2) { const tt = t1; t1 = t2; t2 = tt; }
        tmin = Math.max(tmin, t1);
        tmax = Math.min(tmax, t2);
        if (tmin > tmax) return null;
      }
    }
    return tmin;
  }

  // ------------------------------------------------------------------
  // Cursed Techniques
  // ------------------------------------------------------------------

  private flashLight(x: number, y: number, z: number, color: number, intensity: number, duration: number): void {
    this.powerLight.position.set(x, y, z);
    this.powerLight.color.setHex(color);
    this.powerLight.intensity = intensity;
    this.powerLightTimer = duration;
  }

  /** Spawn a Dismantle slash projectile aimed toward camera crosshair (no gun FX). */
  private spawnDismantleSlash(): void {
    const s = this.slashes.find((x) => !x.active);
    if (!s) return;
    this.player.muzzlePosition(this.muzzle);
    this.player.aimRayOriginAndDir(this.camOrigin, this.camDir);

    // Raycast crosshair target distance (walls / ground / cars / peds) so slashes cut where crosshair points
    let aimDist = 80;
    const ex = this.camOrigin.x + this.camDir.x * 80, ey = this.camOrigin.y + this.camDir.y * 80, ez = this.camOrigin.z + this.camDir.z * 80;
    if (this.world.footGrid.raycast3D(this.camOrigin.x, this.camOrigin.y, this.camOrigin.z, ex, ey, ez, this.ray) && this.ray.hit) {
      aimDist = Math.max(4, this.ray.t * 80);
    }
    const tx = this.camOrigin.x + this.camDir.x * aimDist;
    const ty = this.camOrigin.y + this.camDir.y * aimDist;
    const tz = this.camOrigin.z + this.camDir.z * aimDist;
    let dx = tx - this.muzzle.x, dy = ty - this.muzzle.y, dz = tz - this.muzzle.z;
    const dl = Math.hypot(dx, dy, dz) || 1;
    dx /= dl; dy /= dl; dz /= dl;

    s.active = true;
    s.x = s.px = this.muzzle.x; s.y = s.py = this.muzzle.y; s.z = s.pz = this.muzzle.z;
    s.vx = dx * 105; s.vy = dy * 105; s.vz = dz * 105;
    s.life = 0.85;
    s.angle = this.R() * Math.PI;
    s.slicesLeft = 3; // passes through up to 3 targets cleanly!
    this.sound.slash();
    this.sound.castPower("red"); // deep cursed hum accent (short)
  }

  castDismantle(): void {
    if (this.cooldowns.dismantle > 0) return;
    if (!this.spendCe(10)) { this.cooldowns.dismantle = 0.3; return; }
    this.cooldowns.dismantle = 0.35;
    if (this.time - this.lastDismantleVoice > 22) {
      this.lastDismantleVoice = this.time;
      this.dialogue.speakById("jk_dismantle", { priority: 3, cooldownMs: 22000 });
    }
    this.spawnDismantleSlash();
    this.player.recoil = 1;
    this.player.aimAmount = 1;
    this.flashLight(this.player.x, this.player.y + 1.6, this.player.z, 0xc77dff, 20, 0.12);
    this.player.heading = Math.atan2(-Math.sin(this.player.camYaw), -Math.cos(this.player.camYaw));
  }

  private updateSlashes(dt: number): void {
    for (const s of this.slashes) {
      if (!s.active) continue;
      s.px = s.x; s.py = s.y; s.pz = s.z;
      s.x += s.vx * dt; s.y += s.vy * dt; s.z += s.vz * dt;
      s.life -= dt;

      const segDx = s.x - s.px, segDy = s.y - s.py, segDz = s.z - s.pz;
      const segLen = Math.hypot(segDx, segDy, segDz) || 0.001;
      const dirX = segDx / segLen, dirZ = segDz / segLen;

      // Slash visual streak every step (bright violet-white cut line)
      const perpX = -dirZ, perpZ = dirX;
      const cx = (s.px + s.x) * 0.5, cy = (s.py + s.y) * 0.5, cz = (s.pz + s.z) * 0.5;
      this.effects.addBolt(cx - perpX * 2.2, cy - 0.25, cz - perpZ * 2.2, cx + perpX * 2.2, cy + 0.25, cz + perpZ * 2.2, 0xe9d5ff, 0.28, 0.26, 4.5);
      this.effects.cursed(cx, cy, cz, 0xc77dff, 3, 3, 0.35);

      // Cut peds & spirits along path segment
      this.people.sliceArea(s.px, s.py, s.pz, s.x, s.y, s.z, dirX, dirZ, true);
      // Cut trees cleanly along segment
      this.cityMesh.cutTreesAlongRay(s.px, s.py, s.pz, s.x, s.y, s.z, s.y, dirX, dirZ);

      // Cut cars near segment
      const carIds = this.vehicles.queryCarIds(cx, cz, 9);
      for (const id of carIds) {
        const c = this.vehicles.cars[id];
        if (!c.active || c.ai === "wreck") continue;
        // Distance from car center to segment
        const vx = c.x - s.px, vy = (c.y + 0.9) - s.py, vz = c.z - s.pz;
        const t = clamp((vx * segDx + vy * segDy + vz * segDz) / (segLen * segLen), 0, 1);
        const qx = s.px + segDx * t - c.x, qy = s.py + segDy * t - (c.y + 0.9), qz = s.pz + segDz * t - c.z;
        if (Math.hypot(qx, qy, qz) < 3.1) {
          this.vehicles.sliceCar(c, dirX, dirZ);
          this.onCrime?.(14, c.x, c.z, "sliceCar");
        }
      }

      // Buildings along path
      const tHit = this.world.footGrid.raycast3D(s.px, s.py, s.pz, s.x, s.y, s.z, this.ray) ? this.ray.t : 2;
      // Also check building bounds directly so slashes slice buildings even through window gaps
      for (let i = 0; i < this.world.buildings.length; i++) {
        const b = this.world.buildings[i];
        if (b.destroyed) continue;
        const effH = b.sliceY > 0 ? b.sliceY : b.h;
        const topY = b.yBase + effH;
        // Point-in-expanding-box sweep along segment
        const steps = 3;
        for (let k = 1; k <= steps; k++) {
          const f = k / steps;
          const qx = s.px + segDx * f, qy = s.py + segDy * f, qz = s.pz + segDz * f;
          if (Math.abs(qx - b.x) < b.w / 2 + 0.6 && Math.abs(qz - b.z) < b.d / 2 + 0.6 && qy > b.yBase && qy < topY) {
            const localCutWorldY = Math.max(b.yBase + 2.5, Math.min(topY - 1.1, qy));
            // Cleave: cut cleanly horizontally/diagonally at slash height — top detaches & topples!
            this.buildings.sliceBuilding(b, localCutWorldY, dirX, dirZ);
            this.effects.cursed(qx, qy, qz, 0xc77dff, 36, 14, 0.8);
            this.effects.addBolt(b.x - b.w * 0.62, qy, b.z - b.d * 0.62, b.x + b.w * 0.62, qy + dirZ * 3, b.z + b.d * 0.62, 0xe0aaff, 0.42, 0.55, 5);
            this.effects.addShockwave(qx, qy, qz, 1, 9, 0.4, 0xc77dff, 3);
            this.sound.slash();
            this.onShake?.(0.35);
            this.onCrime?.(26, b.x, b.z, "collapse");
            break;
          }
        }
        if (s.slicesLeft <= 0) { s.active = false; break; }
      }

      if (s.active && (tHit <= 1.0 || s.life <= 0 || Math.hypot(s.vx, s.vy, s.vz) < 1)) {
        // Hit non-building obstacle (container, bridge, ground): burst of sparks
        if (tHit <= 1.0) {
          this.effects.sparks(s.px + segDx * tHit, s.py + segDy * tHit, s.pz + segDz * tHit, -dirX, 0.8, -dirZ, 16);
          this.effects.concreteDust(s.px + segDx * tHit, s.py + segDy * tHit, s.pz + segDz * tHit, 12, 1.2);
        }
        s.active = false;
      }
    }
  }

  castRed(): void {
    if (this.cooldowns.red > 0) return;
    if (!this.spendCe(22)) { this.cooldowns.red = 0.4; return; }
    this.cooldowns.red = 1.2;
    this.redCastCount++;
    if (this.redCastCount <= 2 || this.R() < 0.35) this.dialogue.speakById("jk_red", { priority: 3, cooldownMs: 16000 });
    this.sound.castPower("red");
    this.player.aimAmount = 1;
    this.player.recoil = 1;
    this.player.heading = Math.atan2(-Math.sin(this.player.camYaw), -Math.cos(this.player.camYaw));

    // Fire Red orb forward from player
    this.spawnOrb("red", this.muzzleForPower(), this.dirFromPower(), 68, 0.85, 2.1);
    this.flashLight(this.player.x, this.player.y + 2, this.player.z, 0xff3355, 45, 0.35);
    this.effects.cursed(this.player.x, this.player.y + 1.5, this.player.z, 0xff3355, 24, 6, 0.55);
  }

  private muzzleForPower(): THREE.Vector3 {
    const fx = -Math.sin(this.player.camYaw), fz = -Math.cos(this.player.camYaw);
    const rx = Math.cos(this.player.camYaw), rz = -Math.sin(this.player.camYaw);
    if (this.player.inCar) {
      return new THREE.Vector3(this.player.x + fx * 2.6, this.player.y + 1.8, this.player.z + fz * 2.6);
    }
    return new THREE.Vector3(this.player.x + fx * 1.1 + rx * 0.35, this.player.y + 1.55, this.player.z + fz * 1.1 + rz * 0.35);
  }

  private dirFromPower(): THREE.Vector3 {
    this.player.aimRayOriginAndDir(this.camOrigin, this.camDir);
    // Aim slightly flatter so powers travel outward at chest height and hit buildings/cars
    const d = this.camDir.clone();
    d.y = clamp(d.y, -0.28, 0.38);
    return d.normalize();
  }

  private spawnOrb(kind: OrbEffect["kind"], pos: THREE.Vector3, dir: THREE.Vector3, speed: number, life: number, radius: number): OrbEffect | null {
    const o = this.orbs.find((x) => !x.active);
    if (!o) return null;
    o.active = true;
    o.kind = kind;
    o.x = o.px = pos.x; o.y = o.py = pos.y; o.z = o.pz = pos.z;
    o.vx = dir.x * speed; o.vy = dir.y * speed; o.vz = dir.z * speed;
    o.life = o.maxLife = life;
    o.radius = radius;
    o.traveled = 0;
    o.tick = 0;
    o.buildingCooldown.clear();
    return o;
  }

  private detonateRed(x: number, y: number, z: number): void {
    const radius = 19;
    this.sound.explosion(true);
    this.sound.castPower("thunder");
    this.effects.cursed(x, y, z, 0xff3355, 80, 24, 1.4);
    this.effects.explosion(x, y, z, 1.1);
    this.effects.addShockwave(x, y, z, 1, radius, 0.55, 0xff3355, 4.5);
    this.effects.decalScorch(x, z, radius * 0.55);
    this.flashLight(x, y + 2, z, 0xff3355, 90, 0.45);
    this.onShake?.(0.95);

    // Repulsive outward impulse on cars + damage buildings/trees/barrels/peds
    for (const c of this.vehicles.cars) {
      if (!c.active || c.ai === "wreck") continue;
      const dx = c.x - x, dz = c.z - z;
      const d = Math.hypot(dx, dz);
      if (d < radius * 1.7) {
        const falloff = 1 - d / (radius * 1.7);
        const inv = d > 0.2 ? 1 / d : 1;
        c.vx += dx * inv * 52 * falloff;
        c.vz += dz * inv * 52 * falloff;
        c.vy = Math.max(c.vy, 18 * falloff);
        c.y += 0.25;
        this.vehicles.damageCar(c, 95 * falloff);
      }
    }
    this.people.damageArea(x, y, z, radius * 1.35, 170, 48, true);
    this.damageWorldStructures(x, y, z, radius, 260, true);
    this.onCrime?.(38, x, z, "explosion");

    // Repel player slightly if very close (recoil push, not lethal)
    if (!this.player.inVehicle) {
      const dx = this.player.x - x, dz = this.player.z - z;
      const d = Math.hypot(dx, dz);
      if (d < radius * 0.8 && d > 0.1) {
        this.player.vx += (dx / d) * 22;
        this.player.vz += (dz / d) * 22;
        this.player.vy = Math.max(this.player.vy, 9);
      }
    }
  }

  castBlue(): void {
    if (this.cooldowns.blue > 0) return;
    if (!this.spendCe(26)) { this.cooldowns.blue = 0.4; return; }
    this.cooldowns.blue = 2.0;
    this.dialogue.speakById("jk_blue", { priority: 3, cooldownMs: 18000 });
    this.sound.castPower("blue");
    this.player.aimAmount = 1;
    this.player.heading = Math.atan2(-Math.sin(this.player.camYaw), -Math.cos(this.player.camYaw));

    // Place Blue singularity at aim point 22–38m ahead (where crosshair points on ground/buildings)
    this.player.aimRayOriginAndDir(this.camOrigin, this.camDir);
    let dist = 32;
    const ex = this.camOrigin.x + this.camDir.x * 48, ey = this.camOrigin.y + this.camDir.y * 48, ez = this.camOrigin.z + this.camDir.z * 48;
    if (this.world.footGrid.raycast3D(this.camOrigin.x, this.camOrigin.y, this.camOrigin.z, ex, ey, ez, this.ray) && this.ray.hit) {
      dist = clamp(this.ray.t * 48 - 3, 8, 48);
    }
    const bx = this.player.x - Math.sin(this.player.camYaw) * dist;
    const bz = this.player.z - Math.cos(this.player.camYaw) * dist;
    const by = Math.max(groundHeightAt(bx, bz, this.world) + 4.5, this.player.y + 3.5 - Math.sin(this.player.camPitch) * 6);

    this.spawnOrb("blueAnchor", new THREE.Vector3(bx, by, bz), new THREE.Vector3(0, 0, 0), 0, 3.4, 3.2);
    this.flashLight(bx, by, bz, 0x29b6ff, 70, 3.4);
  }

  castPurple(): void {
    if (this.cooldowns.purple > 0 || this.pendingPurple) return;
    if (!this.spendCe(62)) { this.cooldowns.purple = 0.5; return; }
    this.cooldowns.purple = 5.0;
    this.purpleCastCount++;
    this.dialogue.speakById("jk_purple", { priority: 5, force: false, cooldownMs: 20000 });
    this.sound.castPower("purple");
    this.player.aimAmount = 1;
    this.player.heading = Math.atan2(-Math.sin(this.player.camYaw), -Math.cos(this.player.camYaw));
    this.purpleChargeTimer = 0.85;
    this.pendingPurple = true;
    this.onSlowMo?.(0.55, 0.35);
    this.onCutIn?.({ title: "HOLLOW PURPLE", bn: "হলো পার্পেল", sub: "虚式「茈」 — Nine Ropes, Polarized Light...", color: "#b14eff", kind: "power" });
  }

  private launchPurpleSphere(): void {
    const pos = this.muzzleForPower();
    pos.y = this.player.y + (this.player.inCar ? 2.2 : 1.7);
    const dir = this.dirFromPower();
    const o = this.spawnOrb("purple", pos, dir, 40, 2.1, 3.0);
    if (o) {
      this.sound.castPower("thunder");
      this.flashLight(pos.x, pos.y, pos.z, 0xb14eff, 110, 2.1);
      this.effects.addShockwave(pos.x, pos.y, pos.z, 1, 14, 0.5, 0xb14eff, 5);
      this.onShake?.(0.8);
    }
  }

  castBlackFlash(): void {
    if (this.cooldowns.blackflash > 0) return;
    this.cooldowns.blackflash = 1.1;
    if (this.player.inVehicle) {
      // Black Flash while in car = cursed ram burst
      if (this.vehicles.playerCar) {
        const c = this.vehicles.playerCar;
        c.vx += Math.sin(c.heading) * 18; c.vz += Math.cos(c.heading) * 18;
        this.effects.addLightning(c.x, c.y + 1, c.z, c.x + c.vx * 0.4, c.y + 1.5, c.z + c.vz * 0.4, 0xff1e42, 0.4, 0.35, 7);
        this.sound.castPower("blackflash");
      }
      return;
    }

    // Lunge toward nearest target in front cone, else forward
    this.player.heading = Math.atan2(-Math.sin(this.player.camYaw), -Math.cos(this.player.camYaw));
    const fx = Math.sin(this.player.heading), fz = Math.cos(this.player.heading);
    const coneTarget = this.people.findTargetInCone(this.player.x, this.player.y + 1.2, this.player.z, fx, 0, fz, 20, 0.6);
    let lungeDist = 10;
    let hitSomething = false;
    if (coneTarget) {
      const dx = coneTarget.x - this.player.x, dz = coneTarget.z - this.player.z;
      const d = Math.hypot(dx, dz);
      lungeDist = Math.max(0, d - 1.6);
      this.player.heading = Math.atan2(dx, dz);
    }

    const startX = this.player.x, startZ = this.player.z;
    const nfx = Math.sin(this.player.heading), nfz = Math.cos(this.player.heading);
    const stepCount = 8;
    for (let i = 1; i <= stepCount; i++) {
      const t = i / stepCount;
      const nx = startX + nfx * lungeDist * t, nz = startZ + nfz * lungeDist * t;
      this.effects.cursed(nx, this.player.y + 1.2, nz, 0xff1e42, 3, 1.5, 0.4);
    }
    this.player.teleportTo(startX + nfx * lungeDist * 0.85, groundHeightAt(startX + nfx * lungeDist * 0.85, startZ + nfz * lungeDist * 0.85, this.world), startZ + nfz * lungeDist * 0.85);
    // Pull car along if dashing with car? Already handled above.

    const ix = this.player.x + nfx * 1.6, iz = this.player.z + nfz * 1.6, iy = this.player.y + 1.2;

    // Check impact on peds, spirits, cars, helicopter or buildings
    let impacted = false;
    const hits = this.people.damageArea(ix, iy, iz, 3.6, 240, 34, true);
    if (hits > 0) impacted = true;
    for (const s of this.people.spirits) {
      if (s.active && s.dying <= 0 && Math.hypot(s.x - ix, s.z - iz) < 4.2) {
        this.people.damageSpirit(s, 320, nfx * 30, nfz * 30, true);
        impacted = true;
      }
    }
    const carIds = this.vehicles.queryCarIds(ix, iz, 5.5);
    for (const id of carIds) {
      const c = this.vehicles.cars[id];
      if (!c.active || c === this.vehicles.playerCar || c.ai === "wreck") continue;
      this.vehicles.damageCar(c, 150);
      c.vx += nfx * 26; c.vz += nfz * 26; c.vy = 8; c.y += 0.2;
      impacted = true;
    }
    // Buildings hit by punch
    let hitB: BuildingSpec | null = null;
    for (const b of this.world.buildings) {
      if (b.destroyed) continue;
      if (Math.abs(ix - b.x) < b.w / 2 + 2.4 && Math.abs(iz - b.z) < b.d / 2 + 2.4 && iy > b.yBase - 1 && iy < b.yBase + b.h + 2) {
        hitB = b;
        break;
      }
    }
    if (hitB) {
      this.buildings.damageBuilding(hitB, 220, ix, iy, iz, -nfx, 0, -nfz, true);
      impacted = true;
    }

    if (impacted) {
      this.blackFlashCombo++;
      this.blackFlashTimer = 7.5;
      const mult = Math.min(3, 1 + (this.blackFlashCombo - 1) * 0.35);
      this.sound.castPower("blackflash");
      this.sound.hit();
      // Black & crimson lightning spiderweb!
      for (let i = 0; i < 14; i++) {
        const a = (i / 14) * Math.PI * 2 + this.RR(-0.2, 0.2);
        const len = this.RR(3.5, 9) * mult;
        const ex = ix + Math.cos(a) * len, ez = iz + Math.sin(a) * len, ey = iy + this.RR(-1.5, 3.5);
        this.effects.addLightning(ix, iy, iz, ex, ey, ez, i % 3 === 0 ? 0x12060a : 0xff1e42, 0.24 * mult, 0.5, 8);
      }
      this.effects.addShockwave(ix, iy - 0.6, iz, 0.6, 12 * mult, 0.5, 0xff1e42, 5);
      this.effects.cursed(ix, iy, iz, 0xff1e42, 45, 16, 0.9);
      this.flashLight(ix, iy, iz, 0xff1e42, 95, 0.4);
      this.onHitStop?.(0.11, 0.04);
      this.onShake?.(0.95);
      this.player.clap = 0;
      this.player.meleeKind = 2;
      this.player.meleeT = 0.3;
      this.player.ce = Math.min(this.player.maxCe, this.player.ce + 18); // Black Flash restores CE (JJK canon: reverse cursed flow!)
      this.dialogue.speakById(this.blackFlashCombo >= 2 ? "jk_blackflash_combo" : "jk_blackflash", { priority: 4, cooldownMs: 5000 });
      this.onCutIn?.({
        title: this.blackFlashCombo >= 2 ? `BLACK FLASH ×${this.blackFlashCombo}` : "BLACK FLASH",
        bn: "ব্ল্যাক ফ্ল্যাশ!",
        sub: "黒閃 — Critical Cursed Impact",
        color: "#ff1e42",
        kind: "blackflash",
      });
      void mult;
    } else {
      // Whiff — smaller crimson spark
      this.sound.slash();
      this.effects.cursed(ix, iy, iz, 0xff1e42, 16, 6, 0.45);
    }
  }

  castDomainShrine(): void {
    if (this.domain.active || this.cooldowns.domainShrine > 0) return;
    if (!this.spendCe(100)) { this.cooldowns.domainShrine = 0.5; return; }
    this.cooldowns.domainShrine = 18;
    this.domain.active = true;
    this.domain.kind = "shrine";
    this.domain.x = this.player.x;
    this.domain.y = groundHeightAt(this.player.x, this.player.z, this.world);
    this.domain.z = this.player.z;
    this.domain.radius = 42;
    this.domain.maxTimer = 8;
    this.domain.timer = 8;
    this.domain.cuts = 0;
    this.domain.slashTick = 0;
    this.player.invulnTimer = 2.5; // brief protection while hands weave signs

    this.dialogue.speakById("jk_domain_malevolent", { priority: 5, force: true, cooldownMs: 1000 });
    this.sound.castPower("domainShrine");
    this.sound.castPower("thunder");
    this.effects.addShockwave(this.domain.x, this.domain.y + 0.4, this.domain.z, 2, 46, 1.1, 0xff2a4b, 5);
    this.effects.cursed(this.domain.x, this.domain.y + 3, this.domain.z, 0xff2a4b, 120, 40, 1.3);
    this.flashLight(this.domain.x, this.domain.y + 6, this.domain.z, 0xff2a4b, 140, 3);
    this.onSlowMo?.(0.8, 0.3);
    this.onShake?.(1.2);
    this.onCutIn?.({ title: "DOMAIN EXPANSION", bn: "ম্যালেভোলেন্ট শ্রাইন", sub: "領域展開「伏魔御廚子」", color: "#ff2a4b", kind: "domain" });
    this.onCrime?.(110, this.domain.x, this.domain.z, "explosion");
  }

  castDomainVoid(): void {
    if (this.domain.active || this.cooldowns.domainVoid > 0) return;
    if (!this.spendCe(100)) { this.cooldowns.domainVoid = 0.5; return; }
    this.cooldowns.domainVoid = 20;
    this.domain.active = true;
    this.domain.kind = "void";
    this.domain.x = this.player.x;
    this.domain.y = groundHeightAt(this.player.x, this.player.z, this.world);
    this.domain.z = this.player.z;
    this.domain.radius = 38;
    this.domain.maxTimer = 10;
    this.domain.timer = 10;
    this.domain.cuts = 0;
    this.player.invulnTimer = 3;

    this.dialogue.speakById("jk_domain_void", { priority: 5, force: true, cooldownMs: 1000 });
    this.sound.castPower("domainVoid");
    this.sound.castPower("thunder");
    this.effects.addShockwave(this.domain.x, this.domain.y + 0.4, this.domain.z, 2, 42, 1.0, 0x7c4dff, 5);
    this.effects.cursed(this.domain.x, this.domain.y + 3, this.domain.z, 0x8b5cf6, 120, 36, 1.3);
    this.flashLight(this.domain.x, this.domain.y + 6, this.domain.z, 0x7c4dff, 140, 3);
    this.onSlowMo?.(0.9, 0.32);
    this.onShake?.(0.9);
    this.onCutIn?.({ title: "DOMAIN EXPANSION", bn: "আনলিমিটেড ভয়েড", sub: "領域展開「無量空処」 — Infinite Information", color: "#7c4dff", kind: "domain" });
  }

  private updateDomain(dt: number): void {
    if (!this.domain.active) {
      this.shrineGroup.visible = false;
      this.shrineDome.visible = false;
      this.voidDome.visible = false;
      for (const r of this.voidRings) r.visible = false;
      return;
    }

    this.domain.timer -= dt;
    if (this.domain.timer <= 0) {
      this.domain.active = false;
      this.shrineGroup.visible = false;
      this.shrineDome.visible = false;
      this.voidDome.visible = false;
      for (const r of this.voidRings) r.visible = false;
      this.onDomainStateChange?.(null, 0, 0);
      return;
    }

    const d = this.domain;
    // Gentle barrier: keep player inside domain while it lasts
    const pdx = this.player.x - d.x, pdz = this.player.z - d.z;
    const pd = Math.hypot(pdx, pdz);
    if (pd > d.radius - 1.5) {
      const push = (pd - (d.radius - 1.5));
      if (!this.player.inVehicle) {
        this.player.x -= (pdx / pd) * push;
        this.player.z -= (pdz / pd) * push;
      }
    }

    if (d.kind === "shrine") {
      this.shrineGroup.visible = true;
      this.shrineGroup.position.set(d.x, d.y, d.z);
      this.shrineDome.visible = true;
      this.shrineDome.position.set(d.x, d.y, d.z);
      this.shrineDome.scale.setScalar(d.radius);
      (this.shrineDome.material as THREE.MeshBasicMaterial).opacity = 0.1 + Math.sin(this.time * 9) * 0.03 + (d.timer < 1 ? d.timer * 0.1 : 0);

      // Relentless guaranteed slashes on EVERYTHING inside the barrier
      d.slashTick -= dt;
      if (d.slashTick <= 0) {
        d.slashTick = 0.085;
        this.runShrineSlashes(d);
      }
      if (this.time % 0.4 < dt) this.sound.castPower("domainVoid");
    } else {
      // Unlimited Void
      this.voidDome.visible = true;
      this.voidDome.position.set(d.x, d.y, d.z);
      this.voidDome.scale.setScalar(d.radius);
      (this.voidDome.material as THREE.ShaderMaterial).uniforms.uTime.value = this.time;

      for (let i = 0; i < this.voidRings.length; i++) {
        const r = this.voidRings[i];
        r.visible = true;
        r.position.set(d.x, d.y + 4 + i * 4, d.z);
        r.scale.setScalar(10 + i * 5 + Math.sin(this.time * 2 + i) * 2);
        r.rotation.set(Math.PI * 0.35 + Math.sin(this.time * 0.7 + i) * 0.3, this.time * (0.8 + i * 0.2), i * 0.6);
      }

      // Immobilize everyone inside & stun cars
      this.people.stunArea(d.x, d.z, d.radius, 0.8);
      this.domain.cuts = 0;
      for (const c of this.vehicles.cars) {
        if (!c.active) continue;
        if (Math.hypot(c.x - d.x, c.z - d.z) < d.radius) {
          c.vx *= Math.pow(0.08, dt);
          c.vz *= Math.pow(0.08, dt);
        }
      }
      if (this.R() < dt * 12) {
        const a = this.R() * Math.PI * 2, r = this.R() * d.radius * 0.8;
        this.effects.cursed(d.x + Math.cos(a) * r, d.y + this.RR(1, 12), d.z + Math.sin(a) * r, 0xa78bfa, 3, 2, 0.45);
      }
      // Police cannot report crimes inside Infinite Information
      this.police.timeSinceSeen = Math.max(this.police.timeSinceSeen, 0);
    }
    this.onDomainStateChange?.(d.kind, d.timer, d.cuts);
  }

  private runShrineSlashes(d: DomainState): void {
    // Slash a batch of targets & random slice planes each tick
    const n = 9;
    for (let k = 0; k < n; k++) {
      const a = this.R() * Math.PI * 2;
      const r = Math.sqrt(this.R()) * (d.radius - 3);
      const cx = d.x + Math.cos(a) * r, cz = d.z + Math.sin(a) * r;
      const gy = groundHeightAt(cx, cz, this.world);
      const cy = gy + this.RR(0.8, 5.5);
      const ang = this.R() * Math.PI;
      const sx = Math.cos(ang) * 5.5, sz = Math.sin(ang) * 5.5;
      this.effects.addBolt(cx - sx, cy - 1.1, cz - sz, cx + sx, cy + 1.1, cz + sz, this.R() < 0.35 ? 0xffffff : 0xff4d6d, 0.24, 0.24, 5);
      d.cuts += 2;

      // Slice peds at point
      this.people.damageArea(cx, cy, cz, 3.8, 55, 6, true, true);
    }
    if (this.R() < 0.65) this.sound.slash();

    // Cars inside domain: heavy slice damage + occasional sliceCar
    for (const c of this.vehicles.cars) {
      if (!c.active || c === this.vehicles.playerCar) continue;
      if (Math.hypot(c.x - d.x, c.z - d.z) < d.radius) {
        if (this.R() < 0.16) {
          this.vehicles.sliceCar(c, Math.cos(this.R() * 6.28), Math.sin(this.R() * 6.28));
          d.cuts += 5;
        } else {
          this.vehicles.damageCar(c, 9);
        }
      }
    }

    // Trees inside: clean cut
    this.cityMesh.damageTrees(d.x, d.y + 3, d.z, d.radius, 2, 2, true);

    // Buildings inside: slice cleanly once per building then keep carving until collapse!
    const candidates: BuildingSpec[] = [];
    for (const b of this.world.buildings) {
      if (b.destroyed) continue;
      if (Math.hypot(b.x - d.x, b.z - d.z) < d.radius + Math.min(b.w, b.d) * 0.3) candidates.push(b);
    }
    if (candidates.length > 0) {
      const b = candidates[Math.floor(this.R() * candidates.length)];
      const effH = b.sliceY > 0 ? b.sliceY : b.h;
      const topY = b.yBase + effH;
      if (effH > 8 && b.sliceY === 0 && this.R() < 0.7) {
        const cutY = b.yBase + this.RR(effH * 0.32, effH * 0.75);
        this.buildings.sliceBuilding(b, cutY, this.RR(-1, 1), this.RR(-1, 1));
        this.effects.addBolt(b.x - b.w * 0.65, cutY, b.z, b.x + b.w * 0.65, cutY + 1.5, b.z, 0xff4d6d, 0.5, 0.5, 6);
        d.cuts += 40;
        this.onShake?.(0.4);
      } else {
        this.buildings.damageBuilding(b, 55, b.x + this.RR(-b.w * 0.3, b.w * 0.3), Math.min(topY - 0.5, b.yBase + this.RR(1.5, effH)), b.z + this.RR(-b.d * 0.3, b.d * 0.3), 0, 1, 0, true);
        d.cuts += 12;
      }
    }
  }

  // ------------------------------------------------------------------
  // Boogie Woogie (B / SWAP), RCT (R / HEAL), Cursed Dash (Q / DASH)
  // ------------------------------------------------------------------

  private updateSwapTarget(): void {
    this.swapTarget = null;
    this.targetRingVisible = false;
    if (this.player.inVehicle) return;
    const fx = -Math.sin(this.player.camYaw), fz = -Math.cos(this.player.camYaw);
    const t = this.people.findTargetInCone(this.player.x, this.player.y + 1.3, this.player.z, fx, 0, fz, 36, 0.88);
    if (t && t.ped) {
      this.swapTarget = { x: t.x, y: t.ped.y, z: t.z, kind: "ped", ref: t.ped.index };
    } else if (t && t.spirit) {
      this.swapTarget = { x: t.x, y: t.spirit.y, z: t.z, kind: "spirit", ref: t.spirit.id };
    } else {
      // Check cars in crosshair cone
      let best: Car | null = null, bestScore = -1;
      for (const c of this.vehicles.cars) {
        if (!c.active || c === this.vehicles.playerCar) continue;
        const dx = c.x - this.player.x, dz = c.z - this.player.z;
        const d = Math.hypot(dx, dz);
        if (d > 32 || d < 3) continue;
        const dot = (dx * fx + dz * fz) / d;
        if (dot > 0.9) {
          const sc = dot * 2 - d / 32;
          if (sc > bestScore) { bestScore = sc; best = c; }
        }
      }
      if (best) this.swapTarget = { x: best.x, y: best.y, z: best.z, kind: "car", ref: best.id };
    }
  }

  boogieWoogie(): void {
    if (this.player.health <= 0) return;
    this.player.clap = 1;
    this.sound.castPower("clap");
    if (this.time - this.lastBoogieVoice > 16) {
      this.lastBoogieVoice = this.time;
      this.dialogue.speakById("jk_boogie", { priority: 2, cooldownMs: 16000 });
    }

    const ox = this.player.x, oy = this.player.y, oz = this.player.z;
    this.updateSwapTarget();
    let tx = 0, ty = 0, tz = 0;
    let didSwap = false;

    if (this.swapTarget) {
      const st = this.swapTarget;
      // Destination for player = target's current spot; target moves to player's old spot
      tx = st.x; ty = st.y; tz = st.z;
      const gy = groundHeightAt(tx, tz, this.world);
      // Ensure destination not inside solid wall
      this.world.footGrid.resolveCircle(tx, tz, 0.5, gy + 0.3, gy + 1.7, this.playerRes);
      tx = this.playerRes.x; tz = this.playerRes.z;
      this.player.teleportTo(tx, Math.max(gy, this.playerRes.hit ? gy : gy), tz);
      this.player.heading = wrapAngleSimple(this.player.heading + Math.PI);

      if (st.kind === "ped") {
        const p = this.people.peds[st.ref];
        if (p && p.active) {
          p.x = ox + this.RR(-0.5, 0.5); p.z = oz + this.RR(-0.5, 0.5);
          p.y = groundHeightAt(p.x, p.z, this.world);
          p.px = p.x; p.pz = p.z; p.py = p.y;
          p.state = "stunned"; p.stunTimer = 2.4; p.ragdoll = 0;
        }
      } else if (st.kind === "spirit") {
        const s = this.people.spirits[st.ref];
        if (s && s.active) { s.x = ox; s.z = oz; s.y = groundHeightAt(ox, oz, this.world); s.lungeTimer = -2.5; s.vx = 0; s.vz = 0; }
      } else if (st.kind === "car") {
        const c = this.vehicles.cars[st.ref];
        if (c && c.active) { c.x = ox; c.z = oz; c.px = ox; c.pz = oz; c.vx = 0; c.vz = 0; c.heading = wrapAngleSimple(c.heading + Math.PI); }
      }
      didSwap = true;
    } else {
      // Blink forward in aim direction (clamped before walls)
      const fx = -Math.sin(this.player.camYaw), fz = -Math.cos(this.player.camYaw);
      const nx = ox + fx * 16, nz = oz + fz * 16;
      const ny = groundHeightAt(nx, nz, this.world);
      this.playerRes.hit = false;
      this.world.footGrid.resolveCircle(nx, nz, 0.5, Math.max(ny, oy) + 0.3, Math.max(ny, oy) + 1.8, this.playerRes);
      tx = this.playerRes.x; ty = Math.max(ny, oy); tz = this.playerRes.z;
      this.player.teleportTo(tx, ty, tz);
      didSwap = true;
    }

    if (didSwap) {
      this.player.invulnTimer = Math.max(this.player.invulnTimer, 1.1);
      for (const [px, py, pz] of [[ox, oy, oz], [this.player.x, this.player.y, this.player.z]] as const) {
        this.effects.cursed(px, py + 1.2, pz, 0xe879f9, 34, 12, 0.7);
        this.effects.addShockwave(px, py + 0.8, pz, 0.4, 5.5, 0.4, 0xf0abfc, 4);
        this.effects.addBolt(px - 1.2, py + 0.5, pz, px + 1.2, py + 2.0, pz, 0xf5d0fe, 0.18, 0.3, 4);
      }
      this.onShake?.(0.35);
    }
  }

  private playerRes = { x: 0, z: 0, hit: false, nx: 0, nz: 0, depth: 0 };

  reverseCursedTechnique(): void {
    if (this.player.health <= 0) return;
    if (this.cooldowns.pistol < -1) return;
    if (this.time - this.lastRctTime < 2.2) return;
    if (this.player.health >= this.player.maxHealth - 0.5 && this.player.armor >= 98) {
      this.onToast?.("Health already full!", "#4ade80");
      return;
    }
    if (!this.spendCe(25)) return;
    this.lastRctTime = this.time;
    this.player.heal(40);
    this.player.armor = Math.min(100, this.player.armor + 15);
    this.sound.castPower("heal");
    this.dialogue.speakById("jk_rct", { priority: 2, cooldownMs: 18000 });
    this.effects.cursed(this.player.x, this.player.y + 1.2, this.player.z, 0x6ee7b7, 44, 8, 0.7);
    this.effects.addShockwave(this.player.x, this.player.y + 0.4, this.player.z, 0.5, 5, 0.6, 0x6ee7b7, 3.5);
    this.flashLight(this.player.x, this.player.y + 2, this.player.z, 0x34d399, 40, 0.6);
    this.onToast?.("+40 HP — Reverse Cursed Technique", "#6ee7b7");
  }

  cursedDash(): void {
    if (this.player.inVehicle || this.player.health <= 0 || this.dashTimer > 0) return;
    if (!this.spendCe(8)) return;
    let mx = this.input.moveX, mz = this.input.moveZ;
    if (Math.hypot(mx, mz) < 0.2) { mx = 0; mz = 1; }
    const fx = -Math.sin(this.player.camYaw), fz = -Math.cos(this.player.camYaw);
    const rx = Math.cos(this.player.camYaw), rz = -Math.sin(this.player.camYaw);
    let dx = fx * mz + rx * mx, dz = fz * mz + rz * mx;
    const dl = Math.hypot(dx, dz) || 1;
    this.dashDirX = dx / dl; this.dashDirZ = dz / dl;
    this.dashTimer = 0.22;
    this.player.invulnTimer = Math.max(this.player.invulnTimer, 0.42);
    this.player.grounded = false;
    this.player.vy = Math.max(this.player.vy, 2.2);
    this.sound.nitroWhoosh();
    if (this.time - this.lastDashVoice > 24) {
      this.lastDashVoice = this.time;
      this.dialogue.speakById("jk_dash", { priority: 1, cooldownMs: 24000 });
    }
    this.effects.addShockwave(this.player.x, this.player.y + 0.5, this.player.z, 0.3, 3.5, 0.3, 0xc084fc, 3);
  }

  // ------------------------------------------------------------------
  // Orb update (Red, Blue, Purple) + world damage
  // ------------------------------------------------------------------

  private updateOrbs(dt: number): void {
    for (const o of this.orbs) {
      if (!o.active) continue;
      o.px = o.x; o.py = o.y; o.pz = o.z;
      o.life -= dt;

      if (o.kind === "blueAnchor") {
        // Pull everything toward singularity
        o.tick += dt;
        const R = 27;
        for (const c of this.vehicles.cars) {
          if (!c.active || c === this.vehicles.playerCar) continue;
          const dx = o.x - c.x, dy = o.y - (c.y + 1), dz = o.z - c.z;
          const d = Math.hypot(dx, dy, dz);
          if (d < R && d > 0.5) {
            const f = (1 - d / R) * 42 * dt;
            c.vx += (dx / d) * f * 2.2;
            c.vz += (dz / d) * f * 2.2;
            c.vy += (dy / d) * f * 1.8 + 12 * dt;
            c.y += c.vy * dt;
            c.x += c.vx * dt * 0.35;
            c.z += c.vz * dt * 0.35;
            // Orbiting swirl
            const px = -dz / d, pz = dx / d;
            c.x += px * 9 * dt;
            c.z += pz * 9 * dt;
          }
        }
        this.people.pullArea(o.x, o.y, o.z, R, 62, dt);
        this.effects.pullDebris(o.x, o.y, o.z, 36, 0.2);
        if (o.tick > 0.08) {
          o.tick = 0;
          this.effects.cursed(o.x, o.y, o.z, 0x29b6ff, 14, 16, 0.65);
          this.effects.addShockwave(o.x, o.y, o.z, 12, 2, 0.35, 0x29b6ff, 3);
          // Crush cars very close to core
          for (const c of this.vehicles.cars) {
            if (!c.active || c === this.vehicles.playerCar) continue;
            if (Math.hypot(c.x - o.x, c.z - o.z, c.y - o.y) < 6.5) this.vehicles.damageCar(c, 22);
          }
        }
        // Crack buildings slightly while pulling
        for (const b of this.world.buildings) {
          if (b.destroyed) continue;
          if (Math.hypot(b.x - o.x, b.z - o.z) < R * 0.6 && Math.abs(b.yBase - o.y) < 18) {
            if (this.R() < dt * 1.2) this.buildings.damageBuilding(b, 18, b.x + this.RR(-b.w / 2, b.w / 2), o.y, b.z + this.RR(-b.d / 2, b.d / 2), 0, 1, 0, false);
          }
        }

        if (o.life <= 0) {
          // Collapse implosion!
          o.active = false;
          this.sound.explosion(true);
          this.effects.cursed(o.x, o.y, o.z, 0x29b6ff, 90, 20, 1.1);
          this.effects.addShockwave(o.x, o.y, o.z, 1, 22, 0.5, 0x29b6ff, 4);
          this.flashLight(o.x, o.y, o.z, 0x29b6ff, 110, 0.5);
          this.people.damageArea(o.x, o.y, o.z, 18, 180, 32, true);
          for (const c of this.vehicles.cars) {
            if (!c.active || c === this.vehicles.playerCar) continue;
            if (Math.hypot(c.x - o.x, c.z - o.z) < 20) this.vehicles.damageCar(c, 140);
          }
          this.damageWorldStructures(o.x, o.y, o.z, 17, 180, false);
          this.onShake?.(0.8);
          this.onCrime?.(32, o.x, o.z, "explosion");
        }
        continue;
      }

      // Projectile orbs (Red & Purple)
      const nx = o.x + o.vx * dt, ny = o.y + o.vy * dt, nz = o.z + o.vz * dt;
      const stepLen = Math.hypot(nx - o.x, ny - o.y, nz - o.z);
      o.traveled += stepLen;

      if (o.kind === "red") {
        this.effects.cursed(nx, ny, nz, 0xff3355, 5, 2.5, 0.55);
        let hit = false;
        // Hit building / wall?
        if (this.world.footGrid.raycast3D(o.x, o.y, o.z, nx, ny, nz, this.ray) && this.ray.hit) hit = true;
        for (const b of this.world.buildings) {
          if (b.destroyed) continue;
          if (Math.abs(nx - b.x) < b.w / 2 + o.radius * 0.5 && Math.abs(nz - b.z) < b.d / 2 + o.radius * 0.5 && ny > b.yBase && ny < b.yBase + (b.sliceY > 0 ? b.sliceY : b.h)) hit = true;
        }
        for (const c of this.vehicles.cars) {
          if (!c.active || c === this.vehicles.playerCar || c.ai === "wreck") continue;
          if (Math.hypot(c.x - nx, (c.y + 1) - ny, c.z - nz) < 3.2) hit = true;
        }
        const gy = groundHeightAt(nx, nz, this.world);
        if (ny < gy + 0.6) { o.y = gy + 1.0; hit = true; }

        o.x = nx; o.y = ny; o.z = nz;
        if (hit || o.life <= 0 || o.traveled > 62) {
          o.active = false;
          this.detonateRed(o.x, o.y, o.z);
        }
      } else if (o.kind === "purple") {
        // Growing Hollow Purple obliteration sphere!
        const t = 1 - Math.max(0, o.life) / o.maxLife;
        o.radius = 3.2 + t * 5.2;
        this.effects.cursed(nx, ny, nz, 0xb14eff, 10, o.radius * 1.4, 0.85);
        if (this.R() < 0.6) {
          const a = this.R() * Math.PI * 2;
          this.effects.addLightning(o.x, o.y, o.z, nx + Math.cos(a) * (o.radius + 3), ny + this.RR(-3, 3), nz + Math.sin(a) * (o.radius + 3), 0xd8b4fe, 0.18, 0.2, 6);
        }

        // Erase cars in path
        for (const c of this.vehicles.cars) {
          if (!c.active || c === this.vehicles.playerCar || c.ai === "wreck") continue;
          if (Math.hypot(c.x - nx, (c.y + 1) - ny, c.z - nz) < o.radius + 2.4) {
            this.vehicles.explodeCar(c);
            this.people.damageArea(c.x, c.y, c.z, 6, 300, 30, true);
          }
        }
        // Erase peds & spirits
        this.people.damageArea(nx, ny, nz, o.radius + 1.5, 999, 20, true, true);
        // Cut trees in path
        this.cityMesh.damageTrees(nx, ny, nz, o.radius + 2, o.vx * 0.2, o.vz * 0.2, true);
        // Obliterate buildings in path
        for (const b of this.world.buildings) {
          if (b.destroyed) continue;
          if (o.buildingCooldown.has(b.id)) continue;
          const dx = Math.max(0, Math.abs(nx - b.x) - b.w / 2);
          const dz = Math.max(0, Math.abs(nz - b.z) - b.d / 2);
          if (Math.hypot(dx, dz) < o.radius + 1.5 && ny < b.yBase + (b.sliceY > 0 ? b.sliceY : b.h) + o.radius) {
            o.buildingCooldown.set(b.id, 2);
            this.buildings.collapseBuilding(b);
            this.effects.cursed(b.x, ny, b.z, 0xb14eff, 70, 24, 1.4);
            this.effects.decalScorch(b.x, b.z, Math.max(b.w, b.d) * 0.65);
            this.onShake?.(0.75);
            this.onCrime?.(40, b.x, b.z, "collapse");
          }
        }
        // Shatter glass & lamps
        this.buildings.shatterGlassAlongRay(o.x, o.y, o.z, nx, ny, nz, 1);
        this.cityMesh.damageLamps(nx, nz, o.radius + 2);
        this.cityMesh.damageHydrantsAt(nx, nz, o.radius);

        o.x = nx; o.y = ny; o.z = nz;
        const gy = groundHeightAt(nx, nz, this.world);
        let groundHit = false;
        if (o.y - o.radius * 0.5 < gy) { o.y = gy + o.radius * 0.6; groundHit = true; }
        if (groundHit) {
          this.effects.dustPlume(nx, gy + 0.2, nz, 2.5);
          this.effects.decalScorch(nx, nz, o.radius);
        }
        if (o.life <= 0 || o.traveled > 92) {
          o.active = false;
          // Final purple collapse burst
          this.sound.explosion(true);
          this.effects.cursed(o.x, o.y, o.z, 0xb14eff, 120, 30, 1.6);
          this.effects.explosion(o.x, o.y, o.z, 1.6);
          this.effects.addShockwave(o.x, o.y, o.z, 2, 30, 0.8, 0xb14eff, 5);
          this.flashLight(o.x, o.y, o.z, 0xb14eff, 180, 0.8);
          this.damageWorldInRadius(o.x, o.y, o.z, 26, 340, 55, true, true);
          this.onShake?.(1.2);
        }
      }
    }
  }

  /** Damage buildings (and their glass/trees/lamps/barrels/hydrants) inside a sphere. */
  private damageWorldStructures(x: number, y: number, z: number, radius: number, damage: number, collapseHeavy: boolean): void {
    for (const b of this.world.buildings) {
      if (b.destroyed) continue;
      const effH = b.sliceY > 0 ? b.sliceY : b.h;
      const topY = b.yBase + effH;
      const dx = Math.max(0, Math.abs(x - b.x) - b.w / 2);
      const dz = Math.max(0, Math.abs(z - b.z) - b.d / 2);
      const dHoriz = Math.hypot(dx, dz);
      if (dHoriz > radius) continue;
      const dVert = y < b.yBase ? b.yBase - y : (y > topY ? y - topY : 0);
      if (dVert > radius) continue;
      const dist = Math.hypot(dHoriz, dVert);
      const falloff = 1 - clamp(dist / (radius + 1), 0, 0.9);
      const dmg = damage * (0.4 + 0.6 * falloff);
      const hx = clamp(x, b.x - b.w / 2, b.x + b.w / 2);
      const hz = clamp(z, b.z - b.d / 2, b.z + b.d / 2);
      const hy = clamp(y, b.yBase + 0.5, topY);
      this.buildings.damageBuilding(b, dmg, hx, hy, hz, 0, 1, 0, true);
      if (collapseHeavy && !b.destroyed && (falloff > 0.78 || b.hp < b.maxHp * 0.22)) {
        this.buildings.collapseBuilding(b);
      }
    }
    // Shatter windows in nearby buildings via rays outward
    this.buildings.shatterGlassAlongRay(x, y, z, x + radius, y, z, 1);
    this.buildings.shatterGlassAlongRay(x, y, z, x - radius, y, z, 1);
    this.buildings.shatterGlassAlongRay(x, y, z, x, y, z + radius, 1);
    this.buildings.shatterGlassAlongRay(x, y, z, x, y, z - radius, 1);

    this.cityMesh.damageTrees(x, y, z, radius, (x - this.player.x) * 0.1, (z - this.player.z) * 0.1, false);
    this.cityMesh.damageLamps(x, z, radius * 0.85);
    this.cityMesh.damageBarrelsAt(x, z, radius * 0.9);
    this.cityMesh.damageHydrantsAt(x, z, radius * 0.85);
  }

  /** Unified blast damage (explosions, barrels, car bombs, slab impacts, domains). */
  damageWorldInRadius(x: number, y: number, z: number, radius: number, damage: number, impulse: number, byPlayer: boolean, collapseHeavy = false): void {
    this.people.damageArea(x, y, z, radius * 1.15, damage, impulse, byPlayer);

    for (const c of this.vehicles.cars) {
      if (!c.active || c.ai === "wreck") continue;
      const dx = c.x - x, dz = c.z - z;
      const d = Math.hypot(dx, dz);
      if (d < radius * 1.4) {
        const falloff = 1 - d / (radius * 1.4);
        this.vehicles.damageCar(c, damage * 0.85 * falloff);
        if (c !== this.vehicles.playerCar) {
          const inv = d > 0.2 ? 1 / d : 1;
          c.vx += dx * inv * impulse * 0.9 * falloff;
          c.vz += dz * inv * impulse * 0.9 * falloff;
          c.vy = Math.max(c.vy, impulse * 0.35 * falloff);
        }
      }
    }

    // Helicopter caught in blast
    this.police.blastHelicopter(x, y, z, radius * 1.4, damage * 0.8);

    this.damageWorldStructures(x, y, z, radius, damage * 0.85, collapseHeavy);

    // Player caught in own blast (reduced self-damage so players aren't frustrated)
    const pdx = this.player.x - x, pdz = this.player.z - z, pdy = this.player.y - y;
    const pd = Math.hypot(pdx, pdz);
    if (pd < radius && Math.abs(pdy) < radius && this.player.health > 0) {
      const falloff = 1 - pd / radius;
      const selfDmg = damage * falloff * (this.player.inCar ? 0.12 : 0.24);
      this.player.applyDamage(selfDmg, x, z);
    }
  }

  explodeAt(x: number, y: number, z: number, radius: number, scale = 1, byPlayer = true): void {
    this.effects.explosion(x, y, z, scale);
    this.effects.addShockwave(x, y, z, 1, radius, 0.5, 0xff8c42, 3.5);
    this.effects.decalScorch(x, z, radius * 0.45);
    this.sound.explosion(scale > 1.2);
    this.flashLight(x, y + 2, z, 0xff8c42, 80 * scale, 0.35);
    this.damageWorldInRadius(x, y, z, radius, 145 * scale, 38 * scale, byPlayer, false);
    // Shake proportional to distance from camera
    const dCam = Math.hypot(x - this.player.x, z - this.player.z);
    this.onShake?.(clamp(1 - dCam / 70, 0, 1) * 1.1 * scale);
    if (byPlayer && dCam < 65) this.onCrime?.(28 * scale, x, z, "explosion");
  }

  /** Called from vehicles.onCarExplode — vehicle module already handled chain-car damage & visual explosion. */
  handleCarExplosion(car: Car): void {
    const x = car.x, y = car.y + 0.8, z = car.z;
    const byPlayer = true; // most car explosions trace back to player chaos; crime system checks witnesses
    this.people.damageArea(x, y, z, 14, 190, 34, byPlayer);
    this.damageWorldStructures(x, y, z, 11, 140, false);
    const pd = Math.hypot(this.player.x - x, this.player.z - z);
    if (pd < 12 && car !== this.vehicles.playerCar) {
      this.player.applyDamage((1 - pd / 12) * 26, x, z);
    }
    if (pd < 80) this.onCrime?.(30, x, z, "explosion");
  }

  /** Heavy falling slab or collapsing building crushes everything beneath. */
  handleSlabImpact(x: number, z: number, radius: number, force: number): void {
    const gy = groundHeightAt(x, z, this.world);
    this.effects.dustPlume(x, gy + 1, z, 3.5);
    this.sound.crash(0.95);
    this.people.damageArea(x, gy + 2, z, radius, Math.min(300, force * 5), force * 1.2, true);
    for (const c of this.vehicles.cars) {
      if (!c.active) continue;
      if (Math.hypot(c.x - x, c.z - z) < radius + 1.5) this.vehicles.damageCar(c, Math.min(200, force * 4));
    }
    const pd = Math.hypot(this.player.x - x, this.player.z - z);
    if (pd < radius * 0.85 && Math.abs(this.player.y - gy) < 6 && this.player.inCar === false) {
      this.player.applyDamage(28, x, z);
    } else if (pd < 30) {
      this.onShake?.((1 - pd / 30) * 0.6);
    }
  }

  resetAll(): void {
    for (const s of this.slashes) s.active = false;
    for (const o of this.orbs) o.active = false;
    this.domain.active = false;
    this.domain.timer = 0;
    this.pendingPurple = false;
    this.dashTimer = 0;
    this.blackFlashCombo = 0;
    this.triggerHeld = false;
    for (const m of this.orbMeshes) m.visible = false;
    for (const r of this.blueRings) r.visible = false;
    this.shrineGroup.visible = false;
    this.shrineDome.visible = false;
    this.voidDome.visible = false;
    this.chargeOrb.visible = false;
    this.targetRing.visible = false;
    for (const r of this.voidRings) r.visible = false;
    for (const k of Object.keys(this.cooldowns) as TechniqueId[]) this.cooldowns[k] = 0;
  }

  // ------------------------------------------------------------------
  // Visual sync per rendered frame
  // ------------------------------------------------------------------

  syncRender(alpha: number, camera: THREE.PerspectiveCamera, width: number, height: number): void {
    // Slash / Blue / Purple orbs & rings
    for (let i = 0; i < this.orbs.length; i++) {
      const o = this.orbs[i];
      const mesh = this.orbMeshes[i];
      const ring = this.blueRings[i];
      if (!o.active) {
        mesh.visible = false; ring.visible = false;
        continue;
      }
      mesh.visible = true;
      mesh.position.set(lerp(o.px, o.x, alpha), lerp(o.py, o.y, alpha), lerp(o.pz, o.z, alpha));
      const mat = mesh.material as THREE.MeshBasicMaterial;
      if (o.kind === "red") {
        mesh.scale.setScalar(o.radius * (0.92 + Math.sin(this.time * 30) * 0.08));
        mat.color.setHex(0xff2a4b);
        ring.visible = true;
        ring.position.copy(mesh.position);
        ring.scale.setScalar(o.radius * 1.25);
        ring.lookAt(camera.position);
        (ring.material as THREE.MeshBasicMaterial).color.setHex(0xff6b81);
      } else if (o.kind === "blueAnchor") {
        mesh.scale.setScalar(o.radius * (0.9 + Math.sin(this.time * 20) * 0.12));
        mat.color.setHex(0x29b6ff);
        ring.visible = true;
        ring.position.copy(mesh.position);
        ring.scale.setScalar(o.radius * (1.7 + Math.sin(this.time * 8) * 0.3));
        ring.rotation.set(this.time * 3, this.time * 2.1, this.time * 1.4);
        (ring.material as THREE.MeshBasicMaterial).color.setHex(0x38bdf8);
      } else {
        // Purple: black-violet core with bright violet rim
        const r = o.radius;
        mesh.scale.setScalar(r);
        mat.color.setHex(0x2e1065);
        ring.visible = true;
        ring.position.copy(mesh.position);
        ring.scale.setScalar(r * 1.03);
        ring.lookAt(camera.position);
        (ring.material as THREE.MeshBasicMaterial).color.setHex(0xd8b4fe);
      }
    }

    // Hollow Purple charging glow in player's hand
    if (this.pendingPurple) {
      const t = 1 - clamp(this.purpleChargeTimer / 0.85, 0, 1);
      this.chargeOrb.visible = true;
      const p = this.muzzleForPower();
      this.chargeOrb.position.set(p.x, this.player.y + 1.7, p.z);
      this.chargeOrb.scale.setScalar(0.35 + t * 1.7);
      if (this.R() < 0.85) this.effects.cursed(p.x, this.player.y + 1.7, p.z, 0xc084fc, 4, 4, 0.4);
    } else {
      this.chargeOrb.visible = false;
    }

    // Boogie Woogie target ring under swap target
    if (this.swapTarget && !this.player.inVehicle) {
      this.targetRing.visible = true;
      this.targetRing.position.set(this.swapTarget.x, groundHeightAt(this.swapTarget.x, this.swapTarget.z, this.world) + 0.18, this.swapTarget.z);
      const s = 1.7 + Math.sin(this.time * 8) * 0.2;
      this.targetRing.scale.setScalar(s);
    } else {
      this.targetRing.visible = false;
    }
    void _down;
    void WORLD;
  }

  private computeLockScreen(): void {
    this.lockScreenPos = null;
    if (!this.swapTarget || !this.cameraRef) return;
    this.tmpV.set(this.swapTarget.x, this.swapTarget.y + 1.3, this.swapTarget.z).project(this.cameraRef);
    this.lockScreenPos = {
      x: (this.tmpV.x * 0.5 + 0.5),
      y: (-this.tmpV.y * 0.5 + 0.5),
      locked: true,
    };
  }

  cameraRef: THREE.Camera | null = null;

  dispose(): void {
    this.group.traverse((o) => {
      if (o instanceof THREE.Mesh) {
        o.geometry.dispose();
        if (Array.isArray(o.material)) o.material.forEach((m) => m.dispose()); else o.material.dispose();
      }
    });
  }
}

function wrapAngleSimple(a: number): number {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}
