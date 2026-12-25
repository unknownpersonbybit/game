import * as THREE from "three";
import { clamp, lerp, mulberry32 } from "./math";
import { groundHeightAt, type WorldData } from "./worldData";
import type { VehicleSystem } from "./vehicles";
import type { PeopleSystem } from "./people";
import type { PoliceSystem } from "./police";
import type { PlayerSystem } from "./player";
import type { Effects } from "./effects";
import type { SoundEngine } from "./sound";
import type { DialogueSystem } from "./dialogue";
import type { SaveData } from "./storage";
import type { Car } from "./types";

export const EXORCISM_BOARD = { x: 30.5, z: -292 };
const PACKAGE_TARGETS = [
  { x: -64, z: -84, name: "Downtown", bn: "ডাউনটাউনে প্রথম প্যাকেজ পৌঁছে দাও" },
  { x: 64, z: -18, name: "Neon Market", bn: "নিয়ন মার্কেটে দ্বিতীয় প্যাকেজ দাও" },
  { x: -64, z: 128, name: "Little Palma", bn: "লিটল পালমায় শেষ প্যাকেজ পৌঁছে দাও" },
];

export interface MissionTarget {
  x: number;
  y: number;
  z: number;
  radius: number;
  label: string;
}

interface ActiveRace {
  isStory: boolean;
  routeIndex: number;
  checkpoints: { x: number; z: number }[];
  reward: number;
  rivalIds: number[];
  checkpointIdx: number;
  time: number;
  countdown: number; // >0 = counting down before GO
  running: boolean;
  bestTime: number;
}

interface ExorcismJob {
  active: boolean;
  target: number;
  killed: number;
}

export class MissionsSystem {
  readonly group = new THREE.Group();
  storyIndex = 0;
  stage = "";
  stageTimer = 0;
  timer = 0;
  missionRunning = false;
  canRetry = false;
  missionBanner: { kind: "passed" | "failed"; title: string; bn: string; detail: string } | null = null;
  private bannerTimer = 0;

  objectiveTitle = "";
  objectiveBn = "";
  objectiveText = "";
  targetPos: { x: number; y: number; z: number } | null = null;
  targetLabel = "";

  // Race state exposed to HUD
  race: ActiveRace | null = null;
  // Taxi
  taxiActive = false;
  taxiState = "off"; // off | pickup | drop
  private taxiTimer = 0;
  private taxiTarget = { x: 0, z: 0 };
  private taxiFarePedIndex = -1;
  private taxiDistance = 0;
  private taxiNextDelay = 0;
  // VIP escort
  vipActive = false;
  vipHealth = 100;
  private chaserIds: number[] = [];
  private carId = -1; // tracked mission car
  private packageStep = 0;
  private dropStep = 0;
  private stuntRampHits = new Set<number>();
  private selectedStuntRamps: number[] = [];
  private exorcism: ExorcismJob = { active: false, target: 5, killed: 0 };
  private exorcismStartX = 0;
  private exorcismStartZ = 0;

  // Custom map waypoint
  customWaypoint: { x: number; z: number } | null = null;
  gpsPoints: { x: number; z: number }[] = [];
  private gpsTimer = 0;
  private gpsMesh!: THREE.Mesh;
  private gpsPositions = new Float32Array(900 * 3);
  private gpsIndices = new Uint32Array(900 * 6);

  // World marker meshes
  private jobStartMarker!: THREE.Group;
  private objectiveBeacon!: THREE.Mesh;
  private objectiveRing!: THREE.Mesh;
  private checkpointRing!: THREE.Mesh;
  private stashMesh!: THREE.InstancedMesh;
  private exorcismBoardMesh!: THREE.Group;
  private dummy = new THREE.Object3D();

  private autoStartS1Timer = 2.2;
  private s1AutoStarted = false;
  private stuntAirTime = 0;
  private stuntStartX = 0;
  private stuntStartZ = 0;
  private stuntTrackStart = false;
  private time = 0;
  private rng = mulberry32(778899);
  private fireworkTimer = 0;
  private victoryFireworksTimer = 0;
  private lastPlayerCarHealth = 100;

  onCash?: (amount: number, reason: string) => void;
  onSave?: () => void;
  onVictory?: () => void;
  onCutIn?: (data: { title: string; bn: string; sub: string; color: string; kind: "power" | "domain" | "story" | "blackflash" }) => void;
  onBanner?: (title: string, bn: string, sub: string) => void;
  onToast?: (text: string, color: string) => void;

  constructor(
    private world: WorldData,
    private vehicles: VehicleSystem,
    private people: PeopleSystem,
    private police: PoliceSystem,
    private player: PlayerSystem,
    private effects: Effects,
    private sound: SoundEngine,
    private dialogue: DialogueSystem,
    private getSave: () => SaveData,
  ) {
    this.storyIndex = this.getSave().storyIndex;
    this.buildMarkers();
  }

  private R(): number { return this.rng(); }
  private RI(a: number, b: number): number { return Math.floor(a + (b - a + 0.999) * this.R()); }

  private buildMarkers(): void {
    // Story job start marker: pulsing yellow cylinder + light pillar
    this.jobStartMarker = new THREE.Group();
    const cyl = new THREE.Mesh(
      new THREE.CylinderGeometry(2.6, 2.6, 2.2, 28, 1, true),
      new THREE.MeshBasicMaterial({ color: 0xffd166, transparent: true, opacity: 0.28, side: THREE.DoubleSide, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }),
    );
    cyl.position.y = 1.1;
    const pillar = new THREE.Mesh(
      new THREE.CylinderGeometry(0.35, 0.8, 70, 12, 1, true),
      new THREE.MeshBasicMaterial({ color: 0xffd166, transparent: true, opacity: 0.11, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }),
    );
    pillar.position.y = 35;
    this.jobStartMarker.add(cyl, pillar);
    this.jobStartMarker.visible = false;
    this.group.add(this.jobStartMarker);

    this.objectiveBeacon = new THREE.Mesh(
      new THREE.CylinderGeometry(0.32, 0.85, 80, 12, 1, true),
      new THREE.MeshBasicMaterial({ color: 0x22d3ee, transparent: true, opacity: 0.1, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, toneMapped: false }),
    );
    this.objectiveBeacon.visible = false;
    this.group.add(this.objectiveBeacon);

    this.objectiveRing = new THREE.Mesh(
      new THREE.RingGeometry(2.5, 3.4, 32).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: 0x22d3ee, transparent: true, opacity: 0.85, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }),
    );
    this.objectiveRing.visible = false;
    this.group.add(this.objectiveRing);

    this.checkpointRing = new THREE.Mesh(
      new THREE.TorusGeometry(7.5, 0.42, 10, 36),
      new THREE.MeshBasicMaterial({ color: 0xffd166, toneMapped: false }),
    );
    this.checkpointRing.visible = false;
    this.group.add(this.checkpointRing);

    // Stash pickups: 1 instanced mesh (20 octahedrons)
    const sGeo = new THREE.OctahedronGeometry(0.75, 0);
    this.stashMesh = new THREE.InstancedMesh(sGeo, new THREE.MeshStandardMaterial({ color: 0x22c55e, emissive: 0x16a34a, emissiveIntensity: 1.4, roughness: 0.25, metalness: 0.4 }), this.world.stashes.length);
    this.stashMesh.frustumCulled = false;
    this.group.add(this.stashMesh);

    // GPS route ribbon mesh
    const gGeo = new THREE.BufferGeometry();
    gGeo.setAttribute("position", new THREE.BufferAttribute(this.gpsPositions, 3).setUsage(THREE.DynamicDrawUsage));
    gGeo.setIndex(new THREE.BufferAttribute(this.gpsIndices, 1));
    gGeo.setDrawRange(0, 0);
    this.gpsMesh = new THREE.Mesh(gGeo, new THREE.MeshBasicMaterial({ color: 0xffd166, transparent: true, opacity: 0.48, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false, side: THREE.DoubleSide }));
    this.gpsMesh.frustumCulled = false;
    this.group.add(this.gpsMesh);

    // Exorcism contract board monument near Jujutsu Guild (outside shop radius)
    this.exorcismBoardMesh = new THREE.Group();
    const stone = new THREE.Mesh(new THREE.CylinderGeometry(1.4, 1.7, 0.5, 8), new THREE.MeshStandardMaterial({ color: 0x374151, roughness: 0.8 }));
    stone.position.y = 0.25;
    const postMat = new THREE.MeshStandardMaterial({ color: 0x581c87, roughness: 0.5, emissive: 0x2e1065, emissiveIntensity: 0.5 });
    const pL = new THREE.Mesh(new THREE.BoxGeometry(0.25, 3.4, 0.25), postMat); pL.position.set(-1.2, 1.9, 0);
    const pR = pL.clone(); pR.position.x = 1.2;
    const topB = new THREE.Mesh(new THREE.BoxGeometry(3.2, 0.28, 0.4), postMat); topB.position.y = 3.6;
    const gem = new THREE.Mesh(new THREE.OctahedronGeometry(0.48, 0), new THREE.MeshBasicMaterial({ color: 0xc084fc, toneMapped: false }));
    gem.position.y = 2.3;
    gem.name = "gem";
    this.exorcismBoardMesh.add(stone, pL, pR, topB, gem);
    this.exorcismBoardMesh.position.set(EXORCISM_BOARD.x, groundHeightAt(EXORCISM_BOARD.x, EXORCISM_BOARD.z, this.world), EXORCISM_BOARD.z);
    this.group.add(this.exorcismBoardMesh);
  }

  // ------------------------------------------------------------------
  // Story mission metadata (matches Bangla voice scripts)
  // ------------------------------------------------------------------

  storyMeta(idx: number): { title: string; bn: string; giver: string; startX: number; startZ: number; startLabel: string } {
    switch (idx) {
      case 0: return { title: "Cyan Delivery", bn: "সায়ান কার, ডাইনার ডেলিভারি", giver: "Marisol", startX: this.world.poi.diner.x, startZ: this.world.poi.diner.z, startLabel: "Marisol's Diner" };
      case 1: return { title: "Three Hot Packages", bn: "তিনটে গরম প্যাকেজ", giver: "Marisol", startX: this.world.poi.diner.x, startZ: this.world.poi.diner.z, startLabel: "Marisol's Diner" };
      case 2: return { title: "Showroom Squeeze", bn: "লাল কুপে চুরি", giver: "Slick Vic", startX: this.world.poi.lockup.x, startZ: this.world.poi.lockup.z, startLabel: "Vic's Harbor Lockup" };
      case 3: return { title: "Neon Street Race", bn: "নিয়ন স্ট্রিট রেস", giver: "Keisha", startX: this.world.poi.raceStart.x, startZ: this.world.poi.raceStart.z, startLabel: "Ocean Drive Strip" };
      case 4: return { title: "Warehouse 9 Heat", bn: "গুদাম ৯ — পুলিশের গরম", giver: "Slick Vic", startX: this.world.poi.lockup.x, startZ: this.world.poi.lockup.z, startLabel: "Vic's Harbor Lockup" };
      case 5: return { title: "VIP Afterparty", bn: "ভিআইপি নিরাপত্তা", giver: "Marisol", startX: this.world.poi.clubNova.x, startZ: this.world.poi.clubNova.z, startLabel: "Club Nova" };
      case 6: return { title: "Full Gas Rampage", bn: "ফুল গ্যাস স্টান্ট", giver: "Keisha", startX: this.world.poi.raceStart.x, startZ: this.world.poi.raceStart.z, startLabel: "Ocean Drive Strip" };
      default: return { title: "Crown County Heist", bn: "ক্রাউন ব্যাংক ডাকাতি", giver: "Slick Vic", startX: this.world.poi.lockup.x, startZ: this.world.poi.lockup.z, startLabel: "Vic's Harbor Lockup" };
    }
  }

  /** Context prompt when standing near a job / race / contract marker */
  getStartPrompt(): string {
    if (this.missionRunning || this.race || this.player.health <= 0) return "";
    const px = this.player.x, pz = this.player.z;
    const nextIdx = this.getSave().storyIndex;
    if (nextIdx > 0 && nextIdx < 8) {
      const meta = this.storyMeta(nextIdx);
      if (Math.hypot(px - meta.startX, pz - meta.startZ) < 9) {
        return `E — Start Story Job: ${meta.title}`;
      }
    }
    if (nextIdx === 0) {
      // Job 1 auto-starts; allow manual start at diner
      const meta = this.storyMeta(0);
      if (Math.hypot(px - meta.startX, pz - meta.startZ) < 10) return `E — Start Job: ${meta.title}`;
    }
    for (const r of this.world.races) {
      if (Math.hypot(px - r.startX, pz - r.startZ) < 8) {
        return `E — Side Race: ${r.name} ($${r.reward})`;
      }
    }
    if (!this.exorcism.active && Math.hypot(px - EXORCISM_BOARD.x, pz - EXORCISM_BOARD.z) < 6.5) {
      return "E — Jujutsu Exorcism Contract ($1,200 + CE)";
    }
    return "";
  }

  /** E key pressed — returns true if a mission/activity started */
  tryStartNearby(): boolean {
    if (this.missionRunning || this.race || this.player.health <= 0) return false;
    const px = this.player.x, pz = this.player.z;
    const nextIdx = this.getSave().storyIndex;
    if (nextIdx >= 0 && nextIdx < 8) {
      const meta = this.storyMeta(nextIdx);
      if (Math.hypot(px - meta.startX, pz - meta.startZ) < 10) {
        this.startStoryJob(nextIdx);
        return true;
      }
    }
    for (const r of this.world.races) {
      if (Math.hypot(px - r.startX, pz - r.startZ) < 8) {
        this.startSideRace(r.id);
        return true;
      }
    }
    if (!this.exorcism.active && Math.hypot(px - EXORCISM_BOARD.x, pz - EXORCISM_BOARD.z) < 6.5) {
      this.startExorcismContract();
      return true;
    }
    return false;
  }

  startStoryJob(index: number): void {
    if (index < 0 || index > 7) return;
    this.cleanupMissionEntities();
    this.missionRunning = true;
    this.canRetry = false;
    this.missionBanner = null;
    this.bannerTimer = 0;
    this.storyIndex = index;
    this.vipActive = false;
    this.vipHealth = 100;
    this.stuntRampHits.clear();
    this.packageStep = 0;
    this.dropStep = 0;
    this.police.lockdown = false;

    const sid = `s${index + 1}_start`;
    this.dialogue.clearQueue();
    this.dialogue.speakById(sid, { priority: 4, force: true });
    const meta = this.storyMeta(index);
    this.onCutIn?.({ title: meta.title.toUpperCase(), bn: meta.bn, sub: `${meta.giver} — Story Job ${index + 1}/8`, color: "#ffd166", kind: "story" });
    this.onBanner?.(meta.title, meta.bn, meta.giver);

    const p = this.world.poi;
    switch (index) {
      case 0: {
        // s1: cyan car ahead -> drive Ocean Drive to Marisol's Diner
        const starter = this.findStarterCar();
        if (starter) {
          starter.health = Math.max(starter.health, 60);
          if (starter.ai === "wreck") {
            starter.ai = "parked";
            starter.health = 100;
            starter.color = 0x19d3e6;
          }
        }
        this.stage = "s1_getcar";
        this.objectiveTitle = "Get in the cyan coupe";
        this.objectiveBn = "সামনে দাঁড়ানো সায়ান রঙের গাড়িতে ওঠো";
        this.objectiveText = "Cyan coupe is parked just ahead on Ocean Drive.";
        break;
      }
      case 1: {
        this.stage = "s2_pkg";
        this.timer = 165;
        this.setPackageStage(0);
        break;
      }
      case 2: {
        // s3: steal red coupe from Apex showroom -> Harbor lockup
        this.ensureShowroomCoupeAlive();
        this.stage = "s3_steal";
        this.objectiveTitle = "Steal the red coupe at Apex Showroom";
        this.objectiveBn = "অ্যাপেক্স শোরুম থেকে লাল কুপেটা চুরি করো";
        this.objectiveText = "Press E near the red coupe to jack it.";
        this.carId = -1;
        break;
      }
      case 3: {
        // s4: race from Ocean Drive through Neon loop vs 3 rivals
        this.startRaceInternal(true, -1, this.world.storyRaceCheckpoints, 1800);
        break;
      }
      case 4: {
        // s5: bag at Harbor Warehouse 9 -> 3 stars -> escape -> deliver
        this.stage = "s5_bag";
        this.objectiveTitle = "Pick up the bag at Harbor Warehouse 9";
        this.objectiveBn = "ওয়্যারহাউস নাইন থেকে ব্যাগটা তুলে নাও";
        this.objectiveText = "Expect heavy police heat once you grab it.";
        break;
      }
      case 5: {
        // s6: VIP at Club Nova -> pier party while hostile cars tail
        this.stage = "s6_vip";
        this.objectiveTitle = "Pick up the VIP outside Club Nova";
        this.objectiveBn = "ক্লাব নোভার বাইরে ভিআইপিকে তুলে নাও";
        this.objectiveText = "Drive close to Club Nova's entrance.";
        break;
      }
      case 6: {
        // s7: 4 street ramps with 2 stars heat
        this.selectedStuntRamps = this.world.ramps.filter((r) => r.id < 8).map((r) => r.id);
        this.police.setStars(2, false);
        this.stage = "s7_stunts";
        this.objectiveTitle = "Hit 4 street ramps — FULL GAS!";
        this.objectiveBn = "চারটে রাস্তার র‍্যাম্পে গাড়ি ছুটিয়ে দাও";
        this.objectiveText = "Hit any 4 glowing street ramps. 2-star heat active!";
        break;
      }
      case 7: {
        // s8: Crown Bank bag -> 3 drops -> lose heat -> Sunset Pier party
        this.stage = "s8_bank";
        this.objectiveTitle = "Hit Crown County Bank";
        this.objectiveBn = "ক্রাউন ব্যাংকে ঢুকে টাকার ব্যাগ নিয়ে আয়";
        this.objectiveText = "Grab the cash case inside/outside the bank doors.";
        break;
      }
    }
    if (!this.race) this.updateStageTarget();
    void p;
  }

  retryMission(): void {
    const idx = this.storyIndex;
    // Respawn player cleanly near the job start if they were busted/wasted
    if (this.player.health <= 0) {
      const meta = this.storyMeta(idx);
      this.player.resetToStart(meta.startX + 4, meta.startZ + 6, 0);
    }
    this.police.clearHeat();
    this.startStoryJob(idx);
  }

  abandonMission(): void {
    this.cleanupMissionEntities();
    this.missionRunning = false;
    this.canRetry = false;
    this.stage = "";
    this.timer = 0;
    this.vipActive = false;
    this.race = null;
    this.missionBanner = null;
    this.police.lockdown = false;
    this.setTarget(null);
  }

  /** Called on Busted or Wasted so mission can be retried from modal */
  onPlayerBustedOrWasted(): void {
    if (this.race) {
      this.cleanupRace();
      this.missionRunning = false;
    }
    if (this.missionRunning) {
      this.cleanupMissionEntities();
      this.missionRunning = false;
      this.stage = "";
    }
  }

  private findStarterCar(): Car | null {
    for (const c of this.vehicles.cars) {
      if (c.active && c.missionTag === "starter") return c;
    }
    return this.vehicles.cars.find((c) => c.active && Math.abs(c.color - 0x19d3e6) < 0x1000 && c.archetype === "coupe") || null;
  }

  private ensureShowroomCoupeAlive(): void {
    let c = this.vehicles.findShowroomCoupe();
    if (!c || c.ai === "wreck") {
      // Respawn fresh red coupe at showroom
      if (c) this.vehicles.releaseCar(c);
      c = this.vehicles.spawnSpecificCar("coupe", this.world.poi.showroom.x, this.world.poi.showroom.z + 10, Math.PI / 2, 0xff1e2d, "parked");
      if (c) c.missionTag = "showroomCoupe";
    }
  }

  private setPackageStage(step: number): void {
    this.packageStep = step;
    const targets = PACKAGE_TARGETS;
    const t = targets[step];
    this.objectiveTitle = `Deliver package ${step + 1}/3 — ${t.name}`;
    this.objectiveBn = t.bn;
    this.objectiveText = `Time remaining! Deliver before ${Math.ceil(this.timer)}s runs out.`;
    this.setTarget({ x: t.x, y: groundHeightAt(t.x, t.z, this.world), z: t.z, radius: 12, label: t.name });
  }

  private setTarget(t: MissionTarget | null): void {
    if (!t) {
      this.targetPos = null;
      this.targetLabel = "";
      return;
    }
    this.targetPos = { x: t.x, y: t.y, z: t.z };
    this.targetLabel = t.label;
    this.objectiveTargetRadius = t.radius;
  }
  objectiveTargetRadius = 12;

  private updateStageTarget(): void {
    const poi = this.world.poi;
    const mk = (x: number, z: number, r: number, label: string): MissionTarget => ({ x, z, y: groundHeightAt(x, z, this.world), radius: r, label });
    switch (this.stage) {
      case "s1_getcar": {
        const c = this.findStarterCar();
        if (c) this.setTarget({ x: c.x, y: c.y, z: c.z, radius: 4, label: "Cyan Coupe" });
        else this.setTarget(null);
        break;
      }
      case "s1_drive": this.setTarget(mk(poi.diner.x, poi.diner.z, 14, "Marisol's Diner")); break;
      case "s2_pkg": {
        const t = PACKAGE_TARGETS[Math.min(2, Math.max(0, this.packageStep))];
        this.setTarget({ x: t.x, y: groundHeightAt(t.x, t.z, this.world), z: t.z, radius: 12, label: t.name });
        break;
      }
      case "s3_steal": {
        const c = this.vehicles.findShowroomCoupe();
        if (c) this.setTarget({ x: c.x, y: c.y, z: c.z, radius: 4, label: "Red Coupe" });
        break;
      }
      case "s3_deliver": this.setTarget(mk(poi.lockup.x, poi.lockup.z, 14, "Vic's Harbor Lockup")); break;
      case "s5_bag": this.setTarget(mk(poi.warehouse.x, poi.warehouse.z, 13, "Harbor Warehouse 9")); break;
      case "s5_escape": this.setTarget(mk(this.world.shops.find((s) => s.type === "customs")!.x, this.world.shops.find((s) => s.type === "customs")!.z, 9, "Pay 'n' Spray (optional)")); break;
      case "s5_deliver": this.setTarget(mk(poi.lockup.x, poi.lockup.z, 14, "Vic's Harbor Lockup")); break;
      case "s6_vip": this.setTarget(mk(poi.clubNova.x, poi.clubNova.z, 13, "Club Nova")); break;
      case "s6_party": this.setTarget({ x: poi.marinaParty.x, y: 0.32, z: poi.marinaParty.z, radius: 15, label: "Sunset Pier Party" }); break;
      case "s7_stunts": {
        // Point to nearest unhit modern street ramp
        let bestR = null as null | { x: number; z: number; id: number };
        let bd = 1e9;
        for (const id of this.selectedStuntRamps) {
          if (this.stuntRampHits.has(id)) continue;
          const r = this.world.ramps.find((x) => x.id === id);
          if (!r) continue;
          const d = Math.hypot(r.x - this.player.x, r.z - this.player.z);
          if (d < bd) { bd = d; bestR = r; }
        }
        if (bestR) this.setTarget(mk(bestR.x, bestR.z, 11, `Stunt Ramp ${this.stuntRampHits.size + 1}/4`));
        else this.setTarget(null);
        break;
      }
      case "s8_bank": this.setTarget(mk(poi.bank.x, poi.bank.z, 13, "Crown County Bank")); break;
      case "s8_drops": {
        const drops = [{ x: 64, z: -128, name: "North Drop" }, { x: -128, z: 64, name: "West Drop" }, { x: 192, z: 0, name: "Port Drop" }];
        const d = drops[Math.min(this.dropStep, 2)];
        this.setTarget(mk(d.x, d.z, 13, `${d.name} (${this.dropStep + 1}/3)`));
        break;
      }
      case "s8_escape": this.setTarget(mk(this.world.shops.find((s) => s.type === "customs")!.x, this.world.shops.find((s) => s.type === "customs")!.z, 9, "Lose Heat (Customs / Hide)")); break;
      case "s8_party": this.setTarget({ x: poi.marinaParty.x, y: 0.32, z: poi.marinaParty.z, radius: 15, label: "Sunset Pier Party" }); break;
      default: this.setTarget(null);
    }
  }

  // ------------------------------------------------------------------
  // Side races (3 repeatable routes) & Race engine
  // ------------------------------------------------------------------

  startSideRace(routeId: number): void {
    const r = this.world.races.find((x) => x.id === routeId);
    if (!r) return;
    this.cleanupMissionEntities();
    this.missionRunning = false;
    this.dialogue.clearQueue();
    this.startRaceInternal(false, routeId, r.checkpoints, r.reward);
  }

  private startRaceInternal(isStory: boolean, routeIndex: number, checkpoints: { x: number; z: number }[], reward: number): void {
    this.stage = "race";
    if (isStory) this.missionRunning = true;
    // Ensure player has a car: spawn a loaner coupe if on foot
    this.ensurePlayerCarAtStart();
    const c = this.vehicles.playerCar!;
    // Position on grid at start line facing first checkpoint
    const cp0 = checkpoints[0];
    let gx: number, gz: number, gh: number;
    if (isStory) {
      gx = this.world.poi.raceStart.x; gz = this.world.poi.raceStart.z;
      gh = Math.atan2(cp0.x - gx, cp0.z - gz);
    } else {
      const r = this.world.races[routeIndex];
      gx = r.startX; gz = r.startZ;
      gh = Math.atan2(cp0.x - gx, cp0.z - gz);
    }
    this.vehicles.releasePlayerCar();
    this.vehicles.releaseCar(c);
    const fresh = this.vehicles.spawnSpecificCar("coupe", gx, gz, gh, isStory ? 0x19d3e6 : 0xff4f79, "player") || this.vehicles.spawnSpecificCar("sedan", gx, gz, gh, 0x2fb8c6, "player");
    if (fresh) {
      fresh.health = 130; fresh.maxHealth = 130;
      this.vehicles.claimCarForPlayer(fresh);
      c.health = 100;
      this.player.x = fresh.x; this.player.z = fresh.z; this.player.y = fresh.y;
    }

    this.vehicles.racePath = checkpoints;
    const rivalIds: number[] = [];
    const fx = Math.sin(gh), fz = Math.cos(gh);
    const rx = -fz, rz = fx;
    const cols = [0xff5d8f, 0xf6c453, 0x6c7ae0];
    for (let i = 0; i < 3; i++) {
      const side = i === 0 ? -3.8 : i === 1 ? 3.8 : 0;
      const back = i === 2 ? -11 : -4.5;
      const ox = gx + rx * side - fx * (4.5 + i * 4.5);
      const oz = gz + rz * side - fz * (4.5 + i * 4.5);
      const rv = this.vehicles.spawnRaceRival(ox, oz, gh, cols[i], checkpoints, i);
      if (rv) rivalIds.push(rv.id);
    }

    this.race = {
      isStory, routeIndex, checkpoints, reward, rivalIds,
      checkpointIdx: 0, time: 0, countdown: 3.5, running: false,
      bestTime: this.getSave().bestRaceTime,
    };
    this.objectiveTitle = isStory ? "Race: Ocean Drive to Neon Loop" : `Race: ${this.world.races[routeIndex].name}`;
    this.objectiveBn = isStory ? "ওশান ড্রাইভ থেকে নিয়ন লুপ রেস জিতে আয়" : "সব চেকপয়েন্ট পেরিয়ে প্রথম হয়ে শেষ করো";
    this.objectiveText = "Get ready... 3, 2, 1!";
    this.setTarget({ x: cp0.x, y: groundHeightAt(cp0.x, cp0.z, this.world), z: cp0.z, radius: 15, label: "Checkpoint 1" });
  }

  private ensurePlayerCarAtStart(): void {
    if (this.vehicles.playerCar) return;
    const b = this.vehicles.playerBoat;
    if (b) this.vehicles.exitBoat(b);
  }

  private updateRace(dt: number): void {
    const r = this.race!;
    if (r.countdown > 0) {
      const prevCeil = Math.ceil(r.countdown);
      r.countdown -= dt;
      const nowCeil = Math.ceil(r.countdown);
      if (nowCeil !== prevCeil && nowCeil >= 1 && nowCeil <= 3) {
        // Beep ticks
        this.sound.ui();
      }
      // Hold cars stationary during countdown
      if (this.vehicles.playerCar) {
        this.vehicles.playerCar.vx *= 0.4; this.vehicles.playerCar.vz *= 0.4;
      }
      for (const id of r.rivalIds) {
        const c = this.vehicles.cars[id];
        if (c.active) { c.vx = 0; c.vz = 0; }
      }
      this.objectiveText = nowCeil > 0 ? `Starting in ${nowCeil}...` : "GO!";
      this.timer = Math.max(0, r.countdown);
      if (r.countdown <= 0) {
        r.running = true;
        this.dialogue.speakById("race_1", { priority: 4, force: true });
        this.onToast?.("GO! GO! GO!", "#22c55e");
        this.sound.missionPass();
      }
      return;
    }

    r.time += dt;
    this.timer = r.time;
    const car = this.vehicles.playerCar;
    if (!car) {
      // Player bailed from car in race: prompt to get back in
      this.objectiveText = "Get back in a car to continue the race!";
      return;
    }

    // Player checkpoint check
    const cp = r.checkpoints[r.checkpointIdx];
    if (cp) {
      if (Math.hypot(car.x - cp.x, car.z - cp.z) < 14.5) {
        r.checkpointIdx++;
        this.sound.pickup();
        if (r.checkpointIdx < r.checkpoints.length) {
          const n = r.checkpoints[r.checkpointIdx];
          this.setTarget({ x: n.x, y: groundHeightAt(n.x, n.z, this.world), z: n.z, radius: 15, label: `Checkpoint ${r.checkpointIdx + 1}` });
          this.onToast?.(`Checkpoint ${r.checkpointIdx}/${r.checkpoints.length}`, "#ffd166");
        }
      }
    }

    // Compute race position
    let pos = 1;
    const playerProg = r.checkpointIdx * 1000 - (r.checkpointIdx < r.checkpoints.length ? Math.hypot(car.x - r.checkpoints[r.checkpointIdx].x, car.z - r.checkpoints[r.checkpointIdx].z) : 0);
    for (const id of r.rivalIds) {
      const rv = this.vehicles.cars[id];
      if (!rv.active || rv.ai !== "race") continue;
      const wp = r.checkpoints[Math.min(rv.checkpointIdx, r.checkpoints.length - 1)];
      const rProg = rv.checkpointIdx * 1000 - Math.hypot(rv.x - wp.x, rv.z - wp.z);
      if (rProg > playerProg) pos++;
    }

    this.racePosition = pos;
    this.objectiveText = `Position ${pos}/4 • Time ${r.time.toFixed(1)}s • CP ${Math.min(r.checkpointIdx + 1, r.checkpoints.length)}/${r.checkpoints.length}`;

    if (r.checkpointIdx >= r.checkpoints.length) {
      // Finished!
      const won = pos === 1;
      const cleanRoute = r.checkpoints;
      void cleanRoute;
      if (won) {
        const prevBest = this.getSave().bestRaceTime;
        if (prevBest === 0 || r.time < prevBest) this.getSave().bestRaceTime = r.time;
        if (!r.isStory) this.dialogue.speakById("race_2", { priority: 4, cooldownMs: 3000 });
      } else {
        this.sound.failSting();
      }
      const reward = won ? r.reward : Math.round(r.reward * 0.15);
      this.passOrFinishRace(won, reward, pos);
    }
  }

  racePosition = 1;

  private passOrFinishRace(won: boolean, reward: number, pos: number): void {
    const r = this.race!;
    const wasStory = r.isStory;
    const idx = this.storyIndex;
    this.cleanupRace();
    if (won) {
      if (reward > 0) this.onCash?.(reward, "Race reward");
      if (wasStory) {
        this.passStoryJob(idx, "s4_pass", 1800, "Neon Street Race Won!");
      } else {
        this.onToast?.(`1st PLACE! +$${reward} (${this.getSave().bestRaceTime > 0 ? this.getSave().bestRaceTime.toFixed(1) : "0"}s best)`, "#ffd166");
      }
    } else {
      if (!wasStory && reward > 0) this.onCash?.(reward, "Race consolation");
      if (wasStory) {
        this.failMission("Race Lost", `Finished P${pos} — finish 1st to win. Press Retry to race again.`);
      } else {
        this.missionBanner = { kind: "failed", title: `Finished P${pos}`, bn: "রেস জিততে প্রথম হতে হবে", detail: "Drive back to the race flag to race again." };
        this.bannerTimer = 6;
        this.canRetry = false;
      }
    }
  }

  private cleanupRace(): void {
    if (this.race) {
      for (const id of this.race.rivalIds) {
        const c = this.vehicles.cars[id];
        if (c && c.active && c.ai !== "player") this.vehicles.releaseCar(c);
      }
    }
    this.race = null;
    this.vehicles.racePath = [];
  }

  // ------------------------------------------------------------------
  // Taxi mode (T)
  // ------------------------------------------------------------------

  toggleTaxi(): void {
    if (!this.player.inCar) {
      this.onToast?.("Get into a car to start Taxi mode (T)", "#ffd166");
      return;
    }
    if (this.taxiActive) {
      this.stopTaxi();
      this.onToast?.("Taxi service ended", "#94a3b8");
      return;
    }
    this.taxiActive = true;
    this.taxiState = "pickup";
    this.spawnTaxiFare();
    this.onToast?.("TAXI MODE ON — Pick up fares for cash & tips!", "#ffd166");
    this.sound.cash();
  }

  private stopTaxi(): void {
    this.taxiActive = false;
    this.taxiState = "off";
    this.taxiFarePedIndex = -1;
  }

  private spawnTaxiFare(): void {
    const px = this.player.x, pz = this.player.z;
    // Pick pickup point along a nearby sidewalk/street 90–180m away
    const ang = this.R() * Math.PI * 2;
    let tx = clamp(px + Math.cos(ang) * 120, -188, 188);
    let tz = clamp(pz + Math.sin(ang) * 120, -188, 188);
    // Snap to nearest road edge
    const proj = this.world.graph.projectOntoNearestEdge(tx, tz);
    tx = proj.x; tz = proj.z;
    const gy = groundHeightAt(tx, tz, this.world);
    if (gy < -0.5) { tx = -64; tz = 64; }
    this.taxiTarget = { x: tx, z: tz };
    const ped = this.people.spawnCivAt(tx + 6, tz + 3, 0);
    if (ped) {
      ped.state = "idle";
      ped.timer = 999;
      ped.talkTimer = 999;
      this.taxiFarePedIndex = ped.index;
    } else this.taxiFarePedIndex = -1;
    this.objectiveTitle = "Taxi: Pick up your passenger";
    this.objectiveBn = "হলুদ মার্কারে যাও এবং যাত্রীকে তুলে নাও";
    this.objectiveText = "Drive into the yellow pickup zone.";
    this.taxiDistance = 0;
  }

  private updateTaxi(dt: number): void {
    if (!this.taxiActive) return;
    const car = this.vehicles.playerCar;
    if (!car) {
      this.objectiveText = "Taxi paused — get back in a car to continue fares.";
      return;
    }
    if (this.taxiNextDelay > 0) {
      this.taxiNextDelay -= dt;
      if (this.taxiNextDelay <= 0) {
        this.taxiState = "pickup";
        this.spawnTaxiFare();
      }
      return;
    }
    if (this.taxiState === "pickup") {
      this.timer = 0;
      const d = Math.hypot(car.x - this.taxiTarget.x, car.z - this.taxiTarget.z);
      if (d < 10) {
        // Passenger boards!
        if (this.taxiFarePedIndex >= 0) {
          const p = this.people.peds[this.taxiFarePedIndex];
          if (p && p.active) p.active = false;
          this.taxiFarePedIndex = -1;
        }
        this.taxiState = "drop";
        this.dialogue.speakById("taxi_pick_" + this.RI(1, 3), { priority: 3, cooldownMs: 4000 });
        // Choose dropoff 160–300m away
        const dests = [
          { x: -32, z: -18, name: "Crown Bank" }, { x: -176, z: -32, name: "Marisol's Diner" },
          { x: 14, z: 32, name: "Club Nova" }, { x: 192, z: 128, name: "Port Sunrise" },
          { x: 64, z: -192, name: "Riverfront North" }, { x: -188, z: 160, name: "South Ocean Drive" },
          { x: 20, z: -272, name: "Cursed Quarter Lantern St" },
        ];
        // Pick far enough destination
        const valid = dests.filter((s) => Math.hypot(s.x - car.x, s.z - car.z) > 140);
        const dest = valid[this.RI(0, valid.length - 1)] || dests[0];
        this.taxiTarget = { x: dest.x, z: dest.z };
        this.taxiTimer = Math.max(45, Math.hypot(dest.x - car.x, dest.z - car.z) / 14 + 22);
        this.taxiDistance = Math.hypot(dest.x - car.x, dest.z - car.z);
        this.objectiveTitle = `Taxi: Drop off at ${dest.name}`;
        this.objectiveBn = "সময়ের মধ্যে যাত্রীকে গন্তব্যে নিয়ে যাও";
        this.objectiveText = "Faster arrival = bigger tip!";
      }
    } else if (this.taxiState === "drop") {
      this.taxiTimer = Math.max(0, this.taxiTimer - dt);
      this.timer = this.taxiTimer;
      const d = Math.hypot(car.x - this.taxiTarget.x, car.z - this.taxiTarget.z);
      if (d < 11) {
        const base = 160 + Math.round(this.taxiDistance * 1.4);
        const tip = Math.round(this.taxiTimer * 4.5);
        const total = base + tip;
        this.onCash?.(total, "Taxi fare + tip");
        this.sound.cash();
        this.dialogue.speakById("taxi_drop_" + this.RI(1, 2), { priority: 3, cooldownMs: 3000 });
        this.onToast?.(`FARE PAID: $${base} + $${tip} tip!`, "#4ade80");
        // Passenger gets out
        const pOut = this.people.spawnCivAt(car.x + 3, car.z + 2, 1);
        if (pOut) { pOut.state = "walk"; pOut.timer = 5; }
        this.taxiState = "next";
        this.taxiNextDelay = 1.6;
        this.timer = 0;
      } else if (this.taxiTimer <= 0) {
        // Late — no tip, still small base fare on delivery or drop fare
        this.onToast?.("Passenger left — too slow! Next fare incoming.", "#f87171");
        this.taxiState = "next";
        this.taxiNextDelay = 1.2;
      }
    }
  }

  // ------------------------------------------------------------------
  // Cursed Exorcism contract
  // ------------------------------------------------------------------

  startExorcismContract(): void {
    this.exorcism.active = true;
    this.exorcism.target = 5;
    this.exorcism.killed = 0;
    this.exorcismStartX = this.player.x;
    this.exorcismStartZ = this.player.z;
    for (let i = 0; i < 5; i++) {
      const ang = (i / 5) * Math.PI * 2;
      const sx = clamp(this.exorcismStartX + Math.cos(ang) * 42, -150, 160);
      const sz = clamp(this.exorcismStartZ - 30 + Math.sin(ang) * 35, -325, -234);
      this.people.spawnSpiritNear(sx, sz);
    }
    this.dialogue.speakById("jk_intro", { priority: 3, cooldownMs: 30000 });
    this.onToast?.("EXORCISM CONTRACT: Curse 5 spirits in Cursed Quarter!", "#c084fc");
    this.sound.castPower("blue");
  }

  onSpiritKilledByPlayer(): void {
    if (this.player.health <= 0) return;
    this.player.ce = Math.min(this.player.maxCe, this.player.ce + 25);
    if (this.exorcism.active) {
      this.exorcism.killed++;
      this.onToast?.(`Spirit exorcised ${this.exorcism.killed}/${this.exorcism.target} (+CE)`, "#c084fc");
      if (this.exorcism.killed >= this.exorcism.target) {
        this.exorcism.active = false;
        this.onCash?.(1200, "Exorcism contract");
        this.player.ce = this.player.maxCe;
        this.sound.missionPass();
        this.dialogue.speakById("jk_spirit_kill", { priority: 4, cooldownMs: 1000 });
        this.onToast?.("CONTRACT COMPLETE! +$1,200 & Full Cursed Energy!", "#c084fc");
      }
    } else {
      this.onCash?.(150, "Spirit bounty");
    }
  }

  // ------------------------------------------------------------------
  // Story completion & failure helpers
  // ------------------------------------------------------------------

  private passStoryJob(index: number, voiceId: string, reward: number, title: string): void {
    this.cleanupMissionEntities();
    this.missionRunning = false;
    this.canRetry = false;
    this.stage = "";
    this.timer = 0;
    this.vipActive = false;
    this.police.lockdown = false;
    this.setTarget(null);

    const nextStory = Math.max(this.getSave().storyIndex, index + 1);
    this.getSave().storyIndex = nextStory;
    this.getSave().stats.jobs++;
    this.storyIndex = nextStory;
    this.onCash?.(reward, "Story job complete");
    this.onSave?.();
    this.sound.missionPass();
    this.dialogue.clearQueue();
    if (index < 7) this.dialogue.speakById(voiceId, { priority: 5, force: true });
    this.missionBanner = { kind: "passed", title, bn: "মিশন সম্পন্ন!", detail: `+$${reward.toLocaleString()}` };
    this.bannerTimer = 6.5;
    this.objectiveTitle = index >= 7 ? "Story Complete — Free Roam!" : "Free Roam — Next job ready at marker";
    this.objectiveBn = index >= 7 ? "কিং অফ কাউন্টি! পুরো শহর তোমার।" : "মুক্ত ঘোরাঘুরি — পরের জব মার্কারে যাও";
    this.objectiveText = index >= 7 ? "Side races, Taxi mode, Exorcism contracts, Domain rampages await." : `Next: ${this.storyMeta(Math.min(7, index + 1)).title}`;

    if (index >= 7) {
      // Grand finale fireworks over Sunset Pier!
      this.victoryFireworksTimer = 9;
      this.dialogue.sequence(["s8_pass", "win_bn"], 650);
      this.onVictory?.();
    }
  }

  failMission(title: string, detail: string): void {
    this.cleanupMissionEntities();
    this.missionRunning = false;
    this.stage = "";
    this.timer = 0;
    this.canRetry = true;
    this.vipActive = false;
    this.police.lockdown = false;
    this.sound.failSting();
    this.missionBanner = { kind: "failed", title, bn: "মিশন ব্যর্থ হয়েছে", detail };
    this.bannerTimer = 30;
    this.setTarget(null);
  }

  dismissBanner(): void {
    this.missionBanner = null;
    this.bannerTimer = 0;
  }

  clearRetryFlag(): void {
    this.canRetry = false;
  }

  private cleanupMissionEntities(): void {
    this.cleanupRace();
    for (const id of this.chaserIds) {
      const c = this.vehicles.cars[id];
      if (c && c.active && c !== this.vehicles.playerCar) this.vehicles.releaseCar(c);
    }
    this.chaserIds = [];
    this.carId = -1;
    this.exorcism.active = false;
  }

  suppressAutoStory(): void {
    this.s1AutoStarted = true;
  }

  resetForNewGame(newSave: SaveData): void {
    this.cleanupMissionEntities();
    this.stopTaxi();
    this.missionRunning = false;
    this.stage = "";
    this.storyIndex = newSave.storyIndex;
    this.customWaypoint = null;
    this.missionBanner = null;
    this.canRetry = false;
    this.exorcism = { active: false, target: 5, killed: 0 };
    this.s1AutoStarted = newSave.storyIndex !== 0;
    this.autoStartS1Timer = 2.5;
    this.setTarget(null);
    this.objectiveTitle = "";
    this.objectiveBn = "";
    this.objectiveText = "";
  }

  // ------------------------------------------------------------------
  // Main fixed-step update
  // ------------------------------------------------------------------

  update(dt: number, playing: boolean): void {
    this.time += dt;
    if (this.bannerTimer > 0) {
      this.bannerTimer -= dt;
      if (this.bannerTimer <= 0 && this.missionBanner) {
        this.missionBanner = null;
        if (!this.missionRunning) this.canRetry = false;
      }
    }

    if (!playing) {
      this.syncVisuals(1);
      return;
    }

    // Auto-start Job 1 on a brand-new playthrough so story + Bangla briefing begin immediately
    if (!this.s1AutoStarted && this.getSave().storyIndex === 0 && !this.missionRunning) {
      this.autoStartS1Timer -= dt;
      if (this.autoStartS1Timer <= 0) {
        this.s1AutoStarted = true;
        this.startStoryJob(0);
      }
    }

    // T key toggles taxi mode
    // (handled via keydown action consumption in Game or here — Game calls toggleTaxi on T)

    if (this.race) {
      this.updateRace(dt);
    }

    if (this.missionRunning) {
      this.updateStory(dt);
    }

    if (this.taxiActive) {
      this.updateTaxi(dt);
    }

    // Stash pickups (20 rotating green octahedrons)
    this.updateStashes();

    // Open-world stunt bonuses when not on s7 stunt mission
    this.updateStuntBonus(dt);

    // Exorcism target marker (optional GPS to spirits when contract active & nothing else targeted)
    if (!this.missionRunning && !this.race && !this.taxiActive) {
      if (this.exorcism.active) {
        this.objectiveTitle = `Exorcise Cursed Spirits ${this.exorcism.killed}/${this.exorcism.target}`;
        this.objectiveBn = "অভিশপ্ত কোয়ার্টারের অভিশাপ্ত আত্মাগুলোকে ধ্বংস করো";
        this.objectiveText = "Use Dismantle [4], Hollow Purple [7] or Domains [9/0]!";
        // Point toward nearest active spirit
        let best: { x: number; z: number } | null = null, bd = 1e9;
        for (const s of this.people.spirits) {
          if (!s.active || s.dying > 0) continue;
          const d = Math.hypot(s.x - this.player.x, s.z - this.player.z);
          if (d < bd) { bd = d; best = s; }
        }
        if (best) this.setTarget({ x: best.x, y: groundHeightAt(best.x, best.z, this.world), z: best.z, radius: 4, label: "Cursed Spirit" });
      } else if (this.customWaypoint) {
        const cw = this.customWaypoint;
        this.setTarget({ x: cw.x, y: groundHeightAt(cw.x, cw.z, this.world), z: cw.z, radius: 10, label: "Waypoint" });
        if (Math.hypot(cw.x - this.player.x, cw.z - this.player.z) < 14) {
          this.customWaypoint = null;
          this.setTarget(null);
          this.objectiveTitle = this.freeRoamDefaultTitle();
          this.objectiveBn = "";
          this.objectiveText = "";
        } else {
          this.objectiveTitle = "Custom Waypoint";
          this.objectiveBn = "ম্যাপে দেওয়া গন্তব্যে যাও";
          this.objectiveText = "Follow the yellow GPS route. Click map again to move it.";
        }
      } else {
        const nextIdx = this.getSave().storyIndex;
        if (nextIdx > 0 && nextIdx < 8 && !this.missionRunning) {
          const meta = this.storyMeta(nextIdx);
          this.objectiveTitle = `Story Job ${nextIdx + 1}/8: ${meta.title}`;
          this.objectiveBn = meta.bn;
          this.objectiveText = `Go to ${meta.startLabel} (yellow marker) and press E. Or press J to start now.`;
          this.setTarget({ x: meta.startX, y: groundHeightAt(meta.startX, meta.startZ, this.world), z: meta.startZ, radius: 6, label: meta.startLabel });
        } else if (nextIdx >= 8) {
          this.objectiveTitle = this.freeRoamDefaultTitle();
          this.objectiveBn = "আলোর শহরে নিজের রাজতন্ত্র চালিয়ে যাও";
          this.objectiveText = "Side races (flag icons), Taxi [T], Cursed Quarter exorcism, Domains.";
          this.setTarget(null);
        }
      }
    }

    // GPS route update (road-following polyline)
    this.gpsTimer -= dt;
    if (this.gpsTimer <= 0) {
      this.gpsTimer = 0.65;
      this.computeGpsRoute();
    }

    // Victory fireworks after beating story
    if (this.victoryFireworksTimer > 0) {
      this.victoryFireworksTimer -= dt;
      this.fireworkTimer -= dt;
      if (this.fireworkTimer <= 0) {
        this.fireworkTimer = 0.32;
        this.spawnFirework();
      }
    }

    this.syncVisuals(dt);
  }

  private freeRoamDefaultTitle(): string {
    return this.getSave().storyIndex >= 8 ? "Free Roam — King of the County" : "Free Roam Sunset County";
  }

  setWaypoint(x: number, z: number): void {
    this.customWaypoint = { x, z };
    this.gpsTimer = 0;
    this.sound.ui();
  }

  clearWaypoint(): void {
    this.customWaypoint = null;
    this.gpsPoints = [];
    this.gpsMesh.geometry.setDrawRange(0, 0);
  }

  /** Instant story start hotkey J (or UI button) for next available story job */
  startNextStoryJob(): void {
    const nextIdx = this.getSave().storyIndex;
    if (nextIdx >= 8) {
      this.onToast?.("All 8 story jobs completed! Enjoy free roam.", "#ffd166");
      return;
    }
    this.startStoryJob(nextIdx);
  }

  private updateStory(dt: number): void {
    const p = this.player;
    if (this.timer > 0 && (this.stage === "s2_pkg")) {
      this.timer -= dt;
      if (this.timer <= 0) {
        this.failMission("Out of Time", "Packages went cold! Press Retry to run them again.");
        return;
      }
    }

    const nearTarget = (): boolean => {
      if (!this.targetPos) return false;
      const d = Math.hypot(p.x - this.targetPos.x, p.z - this.targetPos.z);
      const dy = Math.abs(p.y - this.targetPos.y);
      return d < this.objectiveTargetRadius && dy < 18;
    };

    switch (this.stage) {
      case "s1_getcar": {
        const starter = this.findStarterCar();
        if (starter && p.inCar && this.vehicles.playerCar === starter) {
          this.stage = "s1_drive";
          this.objectiveTitle = "Drive down Ocean Drive to Marisol's Diner";
          this.objectiveBn = "ওশান ড্রাইভ দিয়ে মারিসলের ডাইনারে গাড়ি নিয়ে যাও";
          this.objectiveText = "Follow the yellow GPS line. Press W / GAS to accelerate.";
          this.updateStageTarget();
          this.gpsTimer = 0;
          this.onToast?.("Follow the GPS route to Marisol's Diner!", "#22d3ee");
        }
        break;
      }
      case "s1_drive":
        if (nearTarget() && p.inCar) {
          this.passStoryJob(0, "s1_pass", 800, "Cyan Delivery Complete!");
        }
        break;
      case "s2_pkg": {
        this.objectiveText = `Deliver ${this.packageStep + 1}/3 • ${Math.ceil(this.timer)}s left`;
        if (nearTarget()) {
          this.onCash?.(350, "Package delivery");
          this.sound.pickup();
          if (this.packageStep >= 2) {
            this.passStoryJob(1, "s2_pass", 1200, "Three Hot Packages Delivered!");
          } else {
            this.setPackageStage(this.packageStep + 1);
            this.gpsTimer = 0;
          }
        }
        break;
      }
      case "s3_steal": {
        const red = this.vehicles.findShowroomCoupe();
        if (!red || red.ai === "wreck") {
          this.failMission("Red Coupe Destroyed", "Vic's prize coupe is scrap metal. Retry to reset the showroom.");
          return;
        }
        if (p.inCar && this.vehicles.playerCar === red) {
          this.carId = red.id;
          this.stage = "s3_deliver";
          this.objectiveTitle = "Deliver the red coupe to Harbor Lockup";
          this.objectiveBn = "লাল কুপেটা ভিকের হারবার লকআপে নিয়ে যাও";
          this.objectiveText = "Keep the car intact! Cops may notice a stolen showroom car.";
          this.police.reportCrime(40, red.x, red.z, "carjack");
          this.updateStageTarget();
          this.gpsTimer = 0;
        }
        break;
      }
      case "s3_deliver": {
        if (!p.inCar || !this.vehicles.playerCar || this.vehicles.playerCar.id !== this.carId) {
          this.objectiveText = "Get back in the red coupe to deliver it!";
          return;
        }
        if (nearTarget()) {
          this.passStoryJob(2, "s3_pass", 1500, "Red Coupe Delivered!");
        }
        break;
      }
      case "s5_bag":
        if (nearTarget()) {
          this.stage = "s5_escape";
          this.police.setStars(3, false);
          this.police.heat = 225;
          this.objectiveTitle = "LOSE THE 3-STAR HEAT!";
          this.objectiveBn = "তিন তারা পুলিশ থেকে পালিয়ে বাঁচো";
          this.objectiveText = "Hide in alleys/interiors to break line of sight, or respray at Customs (Pay 'n' Spray)!";
          this.dialogue.speakById("pol_2", { priority: 4, cooldownMs: 3000 });
          this.updateStageTarget();
          this.gpsTimer = 0;
        }
        break;
      case "s5_escape":
        this.objectiveText = this.police.stars > 0
          ? `Stars: ${this.police.stars} — ${this.police.evading ? "Evading! Stay out of sight..." : "Cops can see you! Break line of sight!"} (or Customs respray)`
          : "Heat cleared!";
        if (this.police.stars === 0) {
          this.stage = "s5_deliver";
          this.objectiveTitle = "Deliver the bag to Vic's Harbor Lockup";
          this.objectiveBn = "ব্যাগটা ভিকের হারবার লকআপে পৌঁছে দাও";
          this.objectiveText = "Coast is clear — drive to the lockup.";
          this.updateStageTarget();
          this.gpsTimer = 0;
        } else {
          // Point to Customs for optional Pay 'n' Spray; minimap shows escape state
          if (this.police.evading) {
            // Keep target on Customs as escape hint
          }
        }
        break;
      case "s5_deliver":
        if (nearTarget()) {
          this.passStoryJob(4, "s5_pass", 2200, "Warehouse Bag Delivered!");
        }
        break;
      case "s6_vip":
        if (nearTarget()) {
          // Ensure player has a car for the escort — spawn an escort SUV if on foot
          if (!p.inCar) {
            const suv = this.vehicles.spawnSpecificCar("suv", p.x + 3.5, p.z + 2, p.heading, 0x111827, "player");
            if (suv) {
              this.vehicles.claimCarForPlayer(suv);
              this.player.x = suv.x; this.player.z = suv.z; this.player.y = suv.y;
            }
          }
          this.vipActive = true;
          this.vipHealth = 100;
          this.lastPlayerCarHealth = this.vehicles.playerCar ? this.vehicles.playerCar.health : 100;
          this.chaserIds = [];
          const px = p.x, pz = p.z;
          for (let i = 0; i < 3; i++) {
            const ang = (i / 3) * Math.PI * 2 + 0.4;
            const ox = px + Math.cos(ang) * 38, oz = pz + Math.sin(ang) * 38;
            const ch = this.vehicles.spawnChaser(ox, oz, Math.atan2(px - ox, pz - oz), this.vehicles.playerCar ? this.vehicles.playerCar.id : -1);
            if (ch) this.chaserIds.push(ch.id);
          }
          this.stage = "s6_party";
          this.objectiveTitle = "Escort VIP to Sunset Pier Party";
          this.objectiveBn = "হোস্টাইল গাড়িগুলোর কবল থেকে ভিআইপিকে সানসেট পিয়ারে নিয়ে যাও";
          this.objectiveText = "Hostile cars are tailing you! Protect the VIP.";
          this.updateStageTarget();
          this.gpsTimer = 0;
        }
        break;
      case "s6_party": {
        if (!this.vipActive) return;
        // Chasers damage car & VIP health when close and ramming
        const car = this.vehicles.playerCar;
        if (car) {
          if (car.health < this.lastPlayerCarHealth) {
            const lost = this.lastPlayerCarHealth - car.health;
            this.vipHealth = Math.max(0, this.vipHealth - lost * 0.45);
          }
          this.lastPlayerCarHealth = car.health;
          for (const id of this.chaserIds) {
            const ch = this.vehicles.cars[id];
            if (!ch.active || ch.ai !== "chase") continue;
            ch.targetCarId = car.id;
            const d = Math.hypot(ch.x - car.x, ch.z - car.z);
            if (d < 6.5) this.vipHealth = Math.max(0, this.vipHealth - 4.5 * dt * (6.5 - d) * 0.4);
            // Keep chasers spawned within range
            if (d > 150) {
              ch.x = car.x + (this.R() - 0.5) * 60;
              ch.z = car.z + (this.R() - 0.5) * 60;
            }
          }
          if (car.health < 22) this.vipHealth = Math.max(0, this.vipHealth - 3.5 * dt);
        } else {
          this.vipHealth = Math.max(0, this.vipHealth - 4 * dt);
        }
        this.objectiveText = `VIP Safety ${Math.ceil(this.vipHealth)}% • Reach Sunset Pier on the west beach!`;
        if (this.vipHealth <= 0) {
          this.failMission("VIP Down", "The VIP's escort failed. Keep hostile cars off your tail and try again.");
          return;
        }
        if (nearTarget()) {
          this.vipActive = false;
          this.passStoryJob(5, "s6_pass", 2000, "VIP Delivered to Sunset Pier!");
        }
        break;
      }
      case "s7_stunts": {
        // Maintain minimum 2-star heat during stunt rampage
        if (this.police.stars < 2) this.police.setStars(2, false);
        const car = this.vehicles.playerCar;
        if (car) {
          for (const id of this.selectedStuntRamps) {
            if (this.stuntRampHits.has(id)) continue;
            const r = this.world.ramps.find((x) => x.id === id);
            if (!r) continue;
            const d = Math.hypot(car.x - r.x, car.z - r.z);
            const spd = Math.hypot(car.vx, car.vz);
            if (d < 11 && spd > 10) {
              this.stuntRampHits.add(id);
              this.onCash?.(250, "Ramp stunt");
              this.sound.missionPass();
              this.dialogue.speakById("stunt_" + (this.stuntRampHits.size % 2 === 0 ? 2 : 1), { priority: 3, cooldownMs: 2500 });
              this.effects.cursed(car.x, car.y + 2, car.z, 0xffd166, 40, 12, 0.8);
              this.onToast?.(`RAMP ${this.stuntRampHits.size}/4 HIT!`, "#ffd166");
              this.updateStageTarget();
              this.gpsTimer = 0;
            }
          }
        }
        this.objectiveText = `Ramps hit: ${this.stuntRampHits.size}/4 • 2-star heat active — keep your foot down!`;
        if (this.stuntRampHits.size >= 4) {
          this.police.clearHeat();
          this.passStoryJob(6, "s7_pass", 2000, "Full Gas Rampage Complete!");
        }
        break;
      }
      case "s8_bank":
        if (nearTarget()) {
          this.stage = "s8_drops";
          this.dropStep = 0;
          this.police.setStars(4, false);
          this.police.heat = 345;
          this.dialogue.speakById("pol_6", { priority: 4, cooldownMs: 2000 });
          this.objectiveTitle = `Deliver drop 1/3 — ${this.dropStep + 1}`;
          this.objectiveBn = "তিনটে ড্রপ পয়েন্টে টাকা পৌঁছে দাও";
          this.objectiveText = "4-star heat! Fight or lose them between drops.";
          this.updateStageTarget();
          this.gpsTimer = 0;
        }
        break;
      case "s8_drops": {
        if (this.police.stars < 4) this.police.setStars(4, false);
        this.objectiveBn = "তিনটে ড্রপ পয়েন্টে টাকা পৌঁছে দাও";
        this.objectiveTitle = `Heist Drop ${this.dropStep + 1}/3 — $1,500 per drop`;
        if (nearTarget()) {
          this.onCash?.(1500, "Heist drop");
          this.sound.cash();
          this.dropStep++;
          if (this.dropStep >= 3) {
            this.stage = "s8_escape";
            this.police.lockdown = false;
            this.objectiveTitle = "Lose ALL Heat!";
            this.objectiveBn = "সব পুলিশ থেকে পালিয়ে চার-তারা হিট মুছে ফেলো";
            this.objectiveText = "Hide out of sight to evade or use a Customs Pay 'n' Spray garage!";
            this.updateStageTarget();
            this.gpsTimer = 0;
          } else {
            this.updateStageTarget();
            this.gpsTimer = 0;
            this.onToast?.(`Drop ${this.dropStep}/3 delivered! +$1,500`, "#4ade80");
          }
        }
        break;
      }
      case "s8_escape":
        this.objectiveText = this.police.stars > 0
          ? `${this.police.stars}-star heat remaining — ${this.police.evading ? "Stay hidden, almost clear!" : "Break line of sight or visit Customs!"}`
          : "All clear!";
        if (this.police.stars === 0) {
          this.stage = "s8_party";
          this.objectiveTitle = "Join the victory party at Sunset Pier!";
          this.objectiveBn = "সানসেট পিয়ারে আয়োজিত পার্টিতে চলে যাও";
          this.objectiveText = "Head west to the pier over the ocean — walk, drive or boat out to the end!";
          this.updateStageTarget();
          this.gpsTimer = 0;
        }
        break;
      case "s8_party":
        if (nearTarget()) {
          this.passStoryJob(7, "s8_pass", 10000, "Crown County Heist — Complete!");
        }
        break;
    }
  }

  private updateStashes(): void {
    const found = this.getSave().stashes;
    const px = this.player.x, py = this.player.y, pz = this.player.z;
    for (const s of this.world.stashes) {
      if (found.includes(s.id)) continue;
      if (Math.hypot(px - s.x, pz - s.z) < 3.6 && Math.abs(py - s.y) < 4.5) {
        found.push(s.id);
        this.onCash?.(300, "Hidden stash");
        this.player.armor = Math.min(100, this.player.armor + 25);
        this.player.ce = Math.min(this.player.maxCe, this.player.ce + 20);
        this.sound.cash();
        this.dialogue.speakById("heal_pickup", { priority: 1, cooldownMs: 20000 });
        this.onToast?.(`Hidden Stash ${found.length}/20: +$300, +Armor, +CE!`, "#4ade80");
        this.onSave?.();
      }
    }
  }

  private updateStuntBonus(dt: number): void {
    const car = this.vehicles.playerCar;
    if (!car) { this.stuntTrackStart = false; this.stuntAirTime = 0; return; }
    if (car.airborne) {
      if (!this.stuntTrackStart) {
        this.stuntTrackStart = true;
        this.stuntAirTime = 0;
        this.stuntStartX = car.x; this.stuntStartZ = car.z;
      }
      this.stuntAirTime += dt;
    } else if (this.stuntTrackStart) {
      this.stuntTrackStart = false;
      const dist = Math.hypot(car.x - this.stuntStartX, car.z - this.stuntStartZ);
      if (this.stuntAirTime > 0.7 && dist > 14) {
        const bonus = Math.min(2500, Math.round(dist * 4 + this.stuntAirTime * 120));
        this.getSave().stats.stunts++;
        if (this.missionRunning && this.stage === "s7_stunts") {
          // Already rewarded per ramp; add small style bonus
          this.onCash?.(Math.round(bonus * 0.4), "Air time bonus");
        } else {
          this.onCash?.(bonus, "Stunt bonus");
        }
        this.onToast?.(`INSANE AIR! ${Math.round(dist)}m / ${this.stuntAirTime.toFixed(1)}s — +$${bonus}`, "#38bdf8");
        this.sound.cash();
      }
      this.stuntAirTime = 0;
    }
  }

  private spawnFirework(): void {
    const pier = this.world.poi.marinaParty;
    const fx = pier.x + (this.R() - 0.5) * 70;
    const fz = pier.z + (this.R() - 0.5) * 60;
    const fy = 28 + this.R() * 26;
    const colors = [0xff2a6d, 0xffd166, 0x05d9e8, 0xa855f7, 0x4ade80, 0xff6b35];
    const col = colors[Math.floor(this.R() * colors.length)];
    this.effects.cursed(fx, fy, fz, col, 60, 16, 1.1);
    this.effects.sparks(fx, fy, fz, 0, 1, 0, 30);
    this.effects.addShockwave(fx, fy, fz, 0.5, 9, 0.5, col, 4);
    this.sound.explosion(false);
  }

  private computeGpsRoute(): void {
    const px = this.player.x, pz = this.player.z;
    const t = this.targetPos;
    if (!t || Math.hypot(t.x - px, t.z - pz) < 12) {
      this.gpsPoints = [];
      return;
    }
    // Direct line if close, otherwise road graph shortest path
    if (Math.hypot(t.x - px, t.z - pz) < 38) {
      this.gpsPoints = [{ x: px, z: pz }, { x: t.x, z: t.z }];
    } else {
      this.gpsPoints = this.world.graph.buildRoute(px, pz, t.x, t.z);
    }
  }

  private syncVisuals(dt: number): void {
    const t = this.time;
    if (this.exorcismBoardMesh) {
      const gem = this.exorcismBoardMesh.getObjectByName("gem");
      if (gem) { gem.rotation.y = t * 2; gem.position.y = 2.3 + Math.sin(t * 3) * 0.15; }
      this.exorcismBoardMesh.visible = !this.exorcism.active;
    }
    // Job start marker at next available story job
    const nextIdx = this.getSave().storyIndex;
    if (!this.missionRunning && !this.race && nextIdx > 0 && nextIdx < 8) {
      const meta = this.storyMeta(nextIdx);
      this.jobStartMarker.visible = true;
      this.jobStartMarker.position.set(meta.startX, groundHeightAt(meta.startX, meta.startZ, this.world), meta.startZ);
      this.jobStartMarker.scale.setScalar(1 + Math.sin(t * 3) * 0.08);
    } else {
      this.jobStartMarker.visible = false;
    }

    // Objective beacon & ring
    if (this.targetPos && !this.race) {
      const tp = this.targetPos;
      const hideWhenClose = this.stage === "s1_getcar" || this.stage === "s3_steal";
      this.objectiveBeacon.visible = !hideWhenClose || Math.hypot(tp.x - this.player.x, tp.z - this.player.z) > 10;
      this.objectiveBeacon.position.set(tp.x, tp.y + 45, tp.z);
      this.objectiveRing.visible = true;
      this.objectiveRing.position.set(tp.x, groundHeightAt(tp.x, tp.z, this.world) + 0.16, tp.z);
      this.objectiveRing.scale.setScalar(1 + Math.sin(t * 4) * 0.15);
      const color = this.missionRunning ? 0x22d3ee : 0xffd166;
      (this.objectiveBeacon.material as THREE.MeshBasicMaterial).color.setHex(color);
      (this.objectiveRing.material as THREE.MeshBasicMaterial).color.setHex(color);
    } else {
      this.objectiveBeacon.visible = false;
      this.objectiveRing.visible = false;
    }

    // Taxi markers override target display cleanly when taxi active & not in story
    if (this.taxiActive && !this.missionRunning) {
      const gy = groundHeightAt(this.taxiTarget.x, this.taxiTarget.z, this.world);
      this.objectiveBeacon.visible = true;
      this.objectiveBeacon.position.set(this.taxiTarget.x, gy + 45, this.taxiTarget.z);
      (this.objectiveBeacon.material as THREE.MeshBasicMaterial).color.setHex(0xffd166);
      this.objectiveRing.visible = true;
      this.objectiveRing.position.set(this.taxiTarget.x, gy + 0.16, this.taxiTarget.z);
      (this.objectiveRing.material as THREE.MeshBasicMaterial).color.setHex(0xffd166);
    }

    // Race checkpoint arch
    if (this.race && this.race.checkpointIdx < this.race.checkpoints.length) {
      const cp = this.race.checkpoints[this.race.checkpointIdx];
      const prev = this.race.checkpointIdx > 0 ? this.race.checkpoints[this.race.checkpointIdx - 1] : { x: this.player.x, z: this.player.z };
      const ang = Math.atan2(cp.x - prev.x, cp.z - prev.z);
      this.checkpointRing.visible = true;
      this.checkpointRing.position.set(cp.x, groundHeightAt(cp.x, cp.z, this.world) + 6.8, cp.z);
      this.checkpointRing.rotation.set(0, ang, 0);
    } else {
      this.checkpointRing.visible = false;
    }

    // Stashes
    const found = this.getSave().stashes;
    for (const s of this.world.stashes) {
      if (found.includes(s.id)) {
        this.dummy.position.set(0, -999, 0);
        this.dummy.scale.set(0, 0, 0);
      } else {
        this.dummy.position.set(s.x, groundHeightAt(s.x, s.z, this.world) + 1.25 + Math.sin(t * 2.4 + s.id) * 0.22, s.z);
        this.dummy.rotation.set(0, t * 1.8 + s.id, 0);
        this.dummy.scale.set(1, 1, 1);
      }
      this.dummy.updateMatrix();
      this.stashMesh.setMatrixAt(s.id, this.dummy.matrix);
    }
    this.stashMesh.instanceMatrix.needsUpdate = true;

    // GPS road ribbon geometry
    const posAttr = this.gpsMesh.geometry.getAttribute("position") as THREE.BufferAttribute;
    if (this.gpsPoints.length >= 2) {
      // Route toward player start point first then along polyline to target
      const nearProj = this.world.graph.projectOntoNearestEdge(this.player.x, this.player.z);
      const pts = [{ x: nearProj.x, z: nearProj.z }, ...this.gpsPoints];
      if (pts.length === 2 && Math.hypot(pts[1].x - pts[0].x, pts[1].z - pts[0].z) < 36) {
        // straight close-range line
      }
      let vCount = 0;
      let iCount = 0;
      const halfW = 0.3;
      for (let i = 0; i < pts.length - 1 && vCount + 4 < 880; i++) {
        const a = pts[i], b = pts[i + 1];
        const dx = b.x - a.x, dz = b.z - a.z;
        const len = Math.hypot(dx, dz);
        if (len < 0.5) continue;
        const nx = -dz / len * halfW, nz = dx / len * halfW;
        // 5m dash every 8m along segment
        for (let d0 = 0; d0 < len && vCount + 4 < 880; d0 += 8) {
          const d1 = Math.min(len, d0 + 5);
          const t0 = d0 / len, t1 = d1 / len;
          const ax = lerp(a.x, b.x, t0), az = lerp(a.z, b.z, t0);
          const bx = lerp(a.x, b.x, t1), bz = lerp(a.z, b.z, t1);
          const ay = groundHeightAt(ax, az, this.world) + 0.28;
          const by = groundHeightAt(bx, bz, this.world) + 0.28;
          const base = vCount;
          this.gpsPositions[vCount * 3] = ax - nx; this.gpsPositions[vCount * 3 + 1] = ay; this.gpsPositions[vCount * 3 + 2] = az - nz; vCount++;
          this.gpsPositions[vCount * 3] = ax + nx; this.gpsPositions[vCount * 3 + 1] = ay; this.gpsPositions[vCount * 3 + 2] = az + nz; vCount++;
          this.gpsPositions[vCount * 3] = bx - nx; this.gpsPositions[vCount * 3 + 1] = by; this.gpsPositions[vCount * 3 + 2] = bz - nz; vCount++;
          this.gpsPositions[vCount * 3] = bx + nx; this.gpsPositions[vCount * 3 + 1] = by; this.gpsPositions[vCount * 3 + 2] = bz + nz; vCount++;
          this.gpsIndices[iCount++] = base; this.gpsIndices[iCount++] = base + 1; this.gpsIndices[iCount++] = base + 2;
          this.gpsIndices[iCount++] = base + 2; this.gpsIndices[iCount++] = base + 1; this.gpsIndices[iCount++] = base + 3;
        }
      }
      posAttr.needsUpdate = true;
      (this.gpsMesh.geometry.getIndex() as THREE.BufferAttribute).needsUpdate = true;
      this.gpsMesh.geometry.setDrawRange(0, iCount);
    } else {
      this.gpsMesh.geometry.setDrawRange(0, 0);
    }
    void dt;
  }

  dispose(): void {
    this.group.traverse((o) => {
      if (o instanceof THREE.Mesh || o instanceof THREE.InstancedMesh) {
        o.geometry.dispose();
        if (Array.isArray(o.material)) o.material.forEach((m) => m.dispose()); else o.material.dispose();
      }
    });
  }
}

