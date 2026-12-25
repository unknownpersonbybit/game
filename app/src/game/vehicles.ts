import * as THREE from "three";
import { CAR_TUNES, TRAFFIC_COLORS, SIM, WORLD, X_ROADS, Z_ROADS, LANE_OFFSET, CROSS_STREETS_Z } from "./config";
import type { Car, CarArchetype } from "./types";
import type { WorldData } from "./worldData";
import { groundHeightAt, isInWater, isNavigableBoatWater } from "./worldData";
import type { Effects } from "./effects";
import { clamp, lerp, wrapAngle, lerpAngle, mulberry32 } from "./math";
import { createSpeedboatMesh } from "./cityMesh";
import type { Boat } from "./types";

export interface VehiclePackMeta {
  id: string;
  label: string;
  file: string;
  atlas: string;
  bounds: { min: number[]; max: number[] };
  halfWidth: number;
  halfLength: number;
  headLeft: number[];
  headRight: number[];
  tailLeft: number[];
  tailRight: number[];
  lightbarY: number;
}

interface BucketData {
  pos: [number, number];
  nor: [number, number];
  uv?: [number, number];
  col?: [number, number];
  idx: [number, number];
}

interface ArchetypeRender {
  meshes: Record<"paint" | "trim" | "glass" | "lights", THREE.InstancedMesh>;
  meta: VehiclePackMeta;
}

const MAX_CARS = 100;
const ARCHES: CarArchetype[] = ["coupe", "sedan", "suv", "hatch", "police"];

function assetUrl(rel: string): string {
  return new URL(rel, document.baseURI).href;
}

async function loadPackedCar(meta: VehiclePackMeta, mats: { paint: THREE.Material; glass: THREE.Material; lights: THREE.Material; trim: THREE.Material }) {
  const buf = await (await fetch(assetUrl("vehicles/" + meta.file))).arrayBuffer();
  const dv = new DataView(buf);
  const hlen = dv.getUint32(0, true);
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, hlen))) as { buckets: Record<string, BucketData> };
  const base = 4 + hlen;
  const geos: Record<string, THREE.BufferGeometry> = {};
  for (const [bname, b] of Object.entries(header.buckets)) {
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(new Float32Array(buf, base + b.pos[0], b.pos[1] / 4), 3));
    g.setAttribute("normal", new THREE.BufferAttribute(new Float32Array(buf, base + b.nor[0], b.nor[1] / 4), 3));
    if (b.uv) g.setAttribute("uv", new THREE.BufferAttribute(new Float32Array(buf, base + b.uv[0], b.uv[1] / 4), 2));
    if (b.col) g.setAttribute("color", new THREE.BufferAttribute(new Float32Array(buf, base + b.col[0], b.col[1] / 4), 3));
    g.setIndex(new THREE.BufferAttribute(new Uint32Array(buf, base + b.idx[0], b.idx[1] / 4), 1));
    geos[bname] = g;
  }
  return {
    paint: new THREE.InstancedMesh(geos.paint, mats.paint, MAX_CARS),
    trim: new THREE.InstancedMesh(geos.trim, mats.trim, MAX_CARS),
    glass: new THREE.InstancedMesh(geos.glass, mats.glass, MAX_CARS),
    lights: new THREE.InstancedMesh(geos.lights, mats.lights, MAX_CARS),
  };
}

export interface DriveInput {
  throttle: number; // -1..1
  steer: number; // -1..1 (positive = right)
  handbrake: boolean;
  nitro: boolean;
}

export class VehicleSystem {
  readonly group = new THREE.Group();
  readonly cars: Car[] = [];
  readonly boats: Boat[] = [];
  playerCar: Car | null = null;
  playerBoat: Boat | null = null;
  driveInput: DriveInput = { throttle: 0, steer: 0, handbrake: false, nitro: false };

  // Callbacks wired by Game
  onCarExplode?: (car: Car) => void;
  onCarjacked?: (car: Car, x: number, z: number) => void;
  onPlayerCrash?: (car: Car, other: Car | null, impact: number) => void;
  onCarHitPeds?: (car: Car, hitByPlayer: boolean, speed: number) => void;
  onDamagePlayer?: (amount: number) => void;
  onLand?: (impact: number) => void;
  onSoundCrash?: (strength01: number) => void;
  onSoundExplosion?: (big: boolean) => void;
  onSoundHorn?: () => void;

  private packs = new Map<CarArchetype, ArchetypeRender>();
  private dummy = new THREE.Object3D();
  private cTmp = new THREE.Color();
  private rng = mulberry32(4451);
  private time = 0;

  // Police lightbar beacons + strobes + player headlights
  private beaconMesh: THREE.InstancedMesh;
  private strobeRed: THREE.PointLight;
  private strobeBlue: THREE.PointLight;
  private headSpotL: THREE.SpotLight;
  private headSpotR: THREE.SpotLight;
  private headGroundMesh: THREE.InstancedMesh; // additive headlight cones on road at night
  private headGroundMat: THREE.MeshBasicMaterial;
  private brakeGlowMesh: THREE.InstancedMesh;

  // Boat models (one Group per boat)
  private boatGroups: THREE.Group[] = [];
  private boatColors = [0xff4f79, 0x2de2e6, 0xffcf56];

  // Spatial hash for car-car collisions
  private cellHead = new Int32Array(52 * 52);
  private cellNext = new Int32Array(MAX_CARS);
  private queryBuf: number[] = [];
  private pFootX = 0;
  private pFootZ = 0;
  private pFootActive = false;
  private whiskerBuf: number[] = [];
  private maxTraffic = 28;
  private maxPedsCount = 64;

  // Race shared waypoints
  racePath: { x: number; z: number }[] = [];
  private explodeQueue: Car[] = [];

  constructor(private world: WorldData, private effects: Effects) {
    // Preallocate car pool
    for (let i = 0; i < MAX_CARS; i++) {
      this.cars.push({
        id: i, active: false, archetype: "sedan",
        x: 0, y: 0, z: 0, px: 0, py: 0, pz: 0, heading: 0, pheading: 0,
        vx: 0, vz: 0, vy: 0, speed: 0, latSpeed: 0, steer: 0, throttle: 0, braking: false, handbrake: false,
        nitroOn: false, airborne: false, roll: 0, pitch: 0, health: 100, maxHealth: 100, color: 0xffffff,
        ai: "parked", nodeA: 0, nodeB: 1, tx: 0, tz: 0, stuckTimer: 0, reverseTimer: 0, hornTimer: 0,
        panicTimer: 0, fireTimer: 0, wreckTimer: 0, sirenSeed: (i * 0.73) % 6, missionTag: "",
        checkpointIdx: 0, raceProgress: 0, sliceFlash: 0, cutY: 0, inWaterTime: 0, tirePopped: 0,
        targetCarId: -1, wallCd: 0, hasDriver: false, doorOpened: 0, road: 0,
      });
    }

    this.beaconMesh = new THREE.InstancedMesh(new THREE.BoxGeometry(0.36, 0.12, 0.24), new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false }), 24);
    this.beaconMesh.frustumCulled = false;
    this.beaconMesh.count = 0;
    this.group.add(this.beaconMesh);

    this.strobeRed = new THREE.PointLight(0xff1e3c, 0, 38, 1.6);
    this.strobeBlue = new THREE.PointLight(0x2a6bff, 0, 38, 1.6);
    this.group.add(this.strobeRed, this.strobeBlue);

    this.headSpotL = new THREE.SpotLight(0xfff1cc, 0, 80, 0.56, 0.55, 1.4);
    this.headSpotR = new THREE.SpotLight(0xfff1cc, 0, 80, 0.56, 0.55, 1.4);
    this.group.add(this.headSpotL, this.headSpotR, this.headSpotL.target, this.headSpotR.target);

    // Headlight road projection cones
    const coneGeo = new THREE.PlaneGeometry(7, 18).rotateX(-Math.PI / 2).translate(0, 0, 9);
    this.headGroundMat = new THREE.MeshBasicMaterial({ map: makeHeadConeTexture(), color: 0xfff0c8, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, opacity: 0 });
    this.headGroundMesh = new THREE.InstancedMesh(coneGeo, this.headGroundMat, 48);
    this.headGroundMesh.frustumCulled = false;
    this.headGroundMesh.count = 0;
    this.group.add(this.headGroundMesh);

    // Brake/taillight additive glow sprites
    const quad = new THREE.PlaneGeometry(1.2, 1.2);
    this.brakeGlowMesh = new THREE.InstancedMesh(quad, new THREE.MeshBasicMaterial({ map: makeGlowTex(), color: 0xffffff, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }), MAX_CARS * 2);
    this.brakeGlowMesh.frustumCulled = false;
    this.brakeGlowMesh.count = 0;
    this.group.add(this.brakeGlowMesh);
  }

  async load(onProgress?: (done: number, total: number) => void): Promise<void> {
    const manifestRes = await fetch(assetUrl("vehicles/manifest.json"));
    const manifest = (await manifestRes.json()) as Record<string, VehiclePackMeta>;
    const paintMat = new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 0.4, roughness: 0.27 });
    const glassMat = new THREE.MeshStandardMaterial({ color: 0x16242f, metalness: 0.7, roughness: 0.1, transparent: true, opacity: 0.8, side: THREE.DoubleSide, depthWrite: false });
    const lightsMat = new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false });

    let done = 0;
    await Promise.all(ARCHES.map(async (arch) => {
      const meta = manifest[arch];
      const atlas = await new THREE.TextureLoader().loadAsync(assetUrl("vehicles/" + meta.atlas));
      atlas.colorSpace = THREE.SRGBColorSpace;
      atlas.anisotropy = 4;
      const trimMat = new THREE.MeshStandardMaterial({ map: atlas, vertexColors: true, roughness: 0.5, metalness: 0.24, side: THREE.DoubleSide });
      const meshes = await loadPackedCar(meta, { paint: paintMat, trim: trimMat, glass: glassMat, lights: lightsMat });
      for (const k of ["paint", "trim", "glass", "lights"] as const) {
        const im = meshes[k];
        im.frustumCulled = false;
        im.count = 0;
        im.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        im.castShadow = k === "paint" || k === "trim";
        im.receiveShadow = true;
        // Initialize instanceColor buffer
        for (let i = 0; i < MAX_CARS; i++) im.setColorAt(i, this.cTmp.setRGB(1, 1, 1));
        this.group.add(im);
      }
      this.packs.set(arch, { meshes, meta });
      done++;
      onProgress?.(done, ARCHES.length);
    }));

    // Spawn boats
    for (let i = 0; i < this.world.boatSpawns.length; i++) {
      const bs = this.world.boatSpawns[i];
      const grp = createSpeedboatMesh(this.boatColors[i % this.boatColors.length]);
      grp.position.set(bs.x, WORLD.WATER_Y, bs.z);
      this.group.add(grp);
      this.boatGroups.push(grp);
      this.boats.push({
        id: i, active: true, name: bs.name, x: bs.x, y: WORLD.WATER_Y, z: bs.z, px: bs.x, py: WORLD.WATER_Y, pz: bs.z,
        heading: bs.heading, pheading: bs.heading, speed: 0, steer: 0, throttle: 0,
      });
    }

    this.resetWorldCars();
  }

  setQualityLimits(maxTraffic: number, maxPeds: number): void {
    this.maxTraffic = maxTraffic;
    this.maxPedsCount = maxPeds;
  }

  // ------------------------------------------------------------------
  // Pool & spawning
  // ------------------------------------------------------------------

  allocCar(): Car | null {
    for (const c of this.cars) {
      if (!c.active) return this.initCarDefaults(c);
    }
    // Reuse farthest non-player inactive-ish wreck
    let best: Car | null = null;
    let bestD = 80;
    for (const c of this.cars) {
      if (c === this.playerCar || c.missionTag) continue;
      if (c.ai === "wreck" && c.wreckTimer > 15) {
        const d = Math.hypot(c.x - (this.playerCar?.x ?? 0), c.z - (this.playerCar?.z ?? 0));
        if (d > bestD) { bestD = d; best = c; }
      }
    }
    return best ? this.initCarDefaults(best) : null;
  }

  private initCarDefaults(c: Car): Car {
    c.active = true;
    c.archetype = "sedan";
    c.x = 0; c.y = 0; c.z = 0; c.px = 0; c.py = 0; c.pz = 0;
    c.heading = 0; c.pheading = 0; c.vx = 0; c.vz = 0; c.vy = 0; c.speed = 0; c.latSpeed = 0;
    c.steer = 0; c.throttle = 0; c.braking = false; c.handbrake = false; c.nitroOn = false;
    c.airborne = false; c.roll = 0; c.pitch = 0; c.health = 100; c.maxHealth = 100;
    c.color = 0xffffff; c.ai = "parked"; c.nodeA = 0; c.nodeB = 1;
    c.tx = 0; c.tz = 0; c.road = -1;
    c.stuckTimer = 0; c.reverseTimer = 0; c.hornTimer = 0; c.panicTimer = 0;
    c.fireTimer = 0; c.wreckTimer = 0; c.missionTag = ""; c.checkpointIdx = 0;
    c.raceProgress = 0; c.sliceFlash = 0; c.cutY = 0; c.inWaterTime = 0; c.tirePopped = 0;
    c.targetCarId = -1; c.wallCd = 0; c.hasDriver = false; c.doorOpened = 0;
    return c;
  }

  releaseCar(c: Car): void {
    if (this.playerCar === c) this.playerCar = null;
    c.active = false;
  }

  /** Public reset of starter, parked, traffic and boats for New Game. */
  resetForNewGame(): void {
    for (const c of this.cars) if (c.active) this.releaseCar(c);
    this.playerCar = null;
    this.playerBoat = null;
    for (const b of this.boats) {
      b.occupiedByPlayer = false;
      const sp = this.world.boatSpawns[b.id % this.world.boatSpawns.length];
      if (sp) { b.x = sp.x; b.z = sp.z; b.px = sp.x; b.pz = sp.z; b.heading = sp.heading; b.pheading = b.heading; b.speed = 0; b.throttle = 0; }
    }
    this.racePath = [];
    this.resetWorldCars();
  }

  private resetWorldCars(): void {
    for (const c of this.cars) c.active = false;
    this.playerCar = null;
    this.playerBoat = null;

    // Starter coupe (cyan)
    const sc = this.spawnSpecificCar("coupe", this.world.startCar.x, this.world.startCar.z, this.world.startCar.heading, 0x19d3e6, "parked");
    if (sc) sc.missionTag = "starter";

    // Showroom red coupe for Job 3
    const rc = this.spawnSpecificCar("coupe", this.world.poi.showroom.x, this.world.poi.showroom.z, Math.PI / 2, 0xff1e2d, "parked");
    if (rc) rc.missionTag = "showroomCoupe";

    // Curbside parked cars (stealable everywhere)
    const parkedSpots: [number, number, number, CarArchetype][] = [];
    for (const rx of X_ROADS) {
      for (const z of [-154, -42, 40, 152]) {
        parkedSpots.push([rx + 5.7, z + ((rx / 64) % 2) * 10, Math.PI, "sedan"]);
        parkedSpots.push([rx - 5.7, z + 18, 0, "hatch"]);
      }
    }
    for (const rz of Z_ROADS) {
      for (const x of [-96, 32, 96]) {
        parkedSpots.push([x, rz - 5.7, -Math.PI / 2, "suv"]);
      }
    }
    let placed = 0;
    for (const [px, pz, h, arch] of parkedSpots) {
      if (placed >= SIM.PARKED_COUNT) break;
      if (Math.hypot(px - this.world.startCar.x, pz - this.world.startCar.z) < 12) continue;
      if (Math.hypot(px - this.world.poi.showroom.x, pz - this.world.poi.showroom.z) < 10) continue;
      const c = this.spawnSpecificCar(arch, px, pz, h, TRAFFIC_COLORS[Math.floor(this.rng() * TRAFFIC_COLORS.length)], "parked");
      if (c) placed++;
    }

    // Initial ambient traffic around start
    for (let i = 0; i < this.maxTraffic; i++) this.spawnTrafficCar(true);
  }

  spawnSpecificCar(arch: CarArchetype, x: number, z: number, heading: number, color: number, ai: Car["ai"]): Car | null {
    // Avoid spawning directly overlapping an existing car
    for (const o of this.cars) {
      if (o.active && Math.hypot(o.x - x, o.z - z) < 3.2) return null;
    }
    const c = this.allocCar();
    if (!c) return null;
    c.archetype = arch;
    c.x = x; c.z = z; c.heading = heading;
    c.px = x; c.py = groundHeightAt(x, z, this.world); c.pz = z; c.y = c.py;
    c.pheading = heading;
    c.color = color;
    c.ai = ai;
    c.health = 100;
    c.maxHealth = 100;
    return c;
  }

  private spawnTrafficCar(initial = false, playerX?: number, playerZ?: number, camDirX = 0, camDirZ = -1): Car | null {
    const g = this.world.graph;
    // Try random graph segments until a good off-screen spawn near player is found
    for (let attempt = 0; attempt < 14; attempt++) {
      const a = Math.floor(this.rng() * g.nodes.length);
      const nb = g.neighbors[a];
      if (!nb.length) continue;
      const b = nb[Math.floor(this.rng() * nb.length)];
      const t = 0.2 + this.rng() * 0.6;
      const pos = g.laneTarget(a, b, Math.hypot(g.nodes[b].x - g.nodes[a].x, g.nodes[b].z - g.nodes[a].z) * t);
      const px = playerX ?? (this.playerCar ? this.playerCar.x : this.world.startPlayer.x);
      const pz = playerZ ?? (this.playerCar ? this.playerCar.z : this.world.startPlayer.z);
      const d = Math.hypot(pos.x - px, pos.z - pz);
      if (initial) {
        if (d > 190 || d < 28) continue;
      } else {
        if (d > 175 || d < 85) continue;
        const dot = ((pos.x - px) * camDirX + (pos.z - pz) * camDirZ) / d;
        if (dot > 0.35 && this.world.carGrid.hasLineOfSight(px, pz, pos.x, pos.z, 2.5)) continue; // in view
      }
      // Ensure no existing car too close
      let clear = true;
      for (const o of this.cars) {
        if (o.active && Math.hypot(o.x - pos.x, o.z - pos.z) < 9) { clear = false; break; }
      }
      if (!clear) continue;

      const archPool: CarArchetype[] = ["sedan", "sedan", "hatch", "hatch", "suv", "coupe", "coupe"];
      const arch = archPool[Math.floor(this.rng() * archPool.length)];
      const c = this.spawnSpecificCar(arch, pos.x, pos.z, 0, TRAFFIC_COLORS[Math.floor(this.rng() * TRAFFIC_COLORS.length)], "traffic");
      if (!c) continue;
      const na = g.nodes[a], nbN = g.nodes[b];
      c.heading = Math.atan2(nbN.x - na.x, nbN.z - na.z);
      c.pheading = c.heading;
      c.nodeA = a; c.nodeB = b; c.road = -1;
      c.hasDriver = true;
      c.speed = 9 + this.rng() * 4;
      return c;
    }
    return null;
  }

  spawnPoliceCar(x: number, z: number, heading: number): Car | null {
    const c = this.spawnSpecificCar("police", x, z, heading, 0x11141c, "police");
    if (!c) return null;
    c.hasDriver = true;
    c.health = 120;
    c.maxHealth = 120;
    return c;
  }

  spawnRaceRival(x: number, z: number, heading: number, color: number, path: { x: number; z: number }[], idx = 0): Car | null {
    const archs: CarArchetype[] = ["coupe", "sedan", "hatch"];
    const c = this.spawnSpecificCar(archs[idx % archs.length], x, z, heading, color, "race");
    if (!c) return null;
    c.hasDriver = true;
    c.missionTag = "rival";
    c.checkpointIdx = 0;
    c.raceProgress = 0;
    this.racePath = path;
    return c;
  }

  spawnChaser(x: number, z: number, heading: number, targetCarId: number): Car | null {
    const c = this.spawnSpecificCar("coupe", x, z, heading, 0x2b2d42, "chase");
    if (!c) return null;
    c.hasDriver = true;
    c.missionTag = "chaser";
    c.targetCarId = targetCarId;
    c.health = 85;
    return c;
  }

  findShowroomCoupe(): Car | null {
    for (const c of this.cars) {
      if (c.active && c.missionTag === "showroomCoupe" && c.ai !== "wreck") return c;
    }
    // Re-spawn replacement red coupe if destroyed/lost
    const c = this.spawnSpecificCar("coupe", this.world.poi.showroom.x, this.world.poi.showroom.z, Math.PI / 2, 0xff1e2d, "parked");
    if (c) c.missionTag = "showroomCoupe";
    return c;
  }

  findCarById(id: number): Car | null {
    if (id < 0 || id >= MAX_CARS) return null;
    const c = this.cars[id];
    return c.active ? c : null;
  }

  nearestCar(x: number, z: number, maxDist: number, predicate?: (c: Car) => boolean): Car | null {
    let best: Car | null = null;
    let bd = maxDist;
    for (const c of this.cars) {
      if (!c.active || c.ai === "wreck") continue;
      if (predicate && !predicate(c)) continue;
      // Distance to oriented rectangle approximated by 2 axle circles for better door feel
      const fx = Math.sin(c.heading), fz = Math.cos(c.heading);
      const halfL = (this.packs.get(c.archetype)?.meta.halfLength || 2.2) * 0.48;
      const d1 = Math.hypot(x - (c.x + fx * halfL), z - (c.z + fz * halfL));
      const d2 = Math.hypot(x - (c.x - fx * halfL), z - (c.z - fz * halfL));
      const d = Math.min(d1, d2) - 1.1;
      if (d < bd) { bd = d; best = c; }
    }
    return best;
  }

  nearestBoat(x: number, z: number, maxDist: number): Boat | null {
    let best: Boat | null = null;
    let bd = maxDist;
    for (const b of this.boats) {
      if (!b.active) continue;
      const d = Math.hypot(x - b.x, z - b.z) - 2.2;
      if (d < bd) { bd = d; best = b; }
    }
    return best;
  }

  /** Player carjacks / enters a car. Ejects NPC driver if occupied. */
  claimCarForPlayer(car: Car): void {
    if (car.hasDriver && (car.ai === "traffic" || car.ai === "flee")) {
      const rx = -Math.cos(car.heading), rz = Math.sin(car.heading); // character side offset
      const ex = car.x + rx * 2.1, ez = car.z + rz * 2.1;
      this.onCarjacked?.(car, ex, ez);
    }
    car.hasDriver = false;
    car.ai = "player";
    this.playerCar = car;
    this.playerBoat = null;
  }

  releasePlayerCar(): void {
    if (!this.playerCar) return;
    const c = this.playerCar;
    if (c.ai === "player") c.ai = "parked";
    this.playerCar = null;
    this.driveInput.throttle = 0;
    this.driveInput.steer = 0;
    this.driveInput.handbrake = false;
    this.driveInput.nitro = false;
  }

  enterBoatForPlayer(b: Boat): void {
    this.releasePlayerCar();
    this.playerBoat = b;
    b.occupiedByPlayer = true;
  }

  exitBoat(b: Boat): void {
    if (this.playerBoat === b) this.playerBoat = null;
    b.occupiedByPlayer = false;
    b.throttle = 0;
  }

  // ------------------------------------------------------------------
  // Simulation step (fixed dt = 1/60)
  // ------------------------------------------------------------------

  private trafficSpawnTimer = 0;

  update(dt: number, camDirX: number, camDirZ: number): void {
    this.time += dt;
    const px = this.playerCar ? this.playerCar.x : (this.playerBoat ? this.playerBoat.x : this.world.startPlayer.x);
    const pz = this.playerCar ? this.playerCar.z : (this.playerBoat ? this.playerBoat.z : this.world.startPlayer.z);

    // Maintain ambient traffic density & recycle distant traffic
    this.trafficSpawnTimer -= dt;
    let trafficCount = 0;
    for (const c of this.cars) {
      if (!c.active) continue;
      if (c.ai === "traffic" || c.ai === "flee") {
        trafficCount++;
        const d = Math.hypot(c.x - px, c.z - pz);
        if (d > 250 && c !== this.playerCar) {
          this.releaseCar(c);
          trafficCount--;
        }
      }
    }
    if (this.trafficSpawnTimer <= 0) {
      this.trafficSpawnTimer = 0.25;
      let budget = 2;
      while (trafficCount < this.maxTraffic && budget > 0) {
        const c = this.spawnTrafficCar(false, px, pz, camDirX, camDirZ);
        if (c) trafficCount++;
        budget--;
      }
    }

    // Step cars
    this.buildCarGrid();
    for (const c of this.cars) {
      if (!c.active) continue;
      c.px = c.x; c.py = c.y; c.pz = c.z;
      c.pheading = c.heading;
      if (c.wallCd > 0) c.wallCd -= dt;
      if (c.sliceFlash > 0) c.sliceFlash = Math.max(0, c.sliceFlash - dt * 2.5);
      if (c.tirePopped > 0) c.tirePopped -= dt;

      if (c === this.playerCar) {
        this.stepPlayerCar(c, dt);
      } else if (c.ai === "traffic" || c.ai === "flee") {
        this.stepTrafficAI(c, dt);
      } else if (c.ai === "police") {
        this.stepPoliceDriveAI(c, dt);
      } else if (c.ai === "race") {
        this.stepRaceAI(c, dt);
      } else if (c.ai === "chase") {
        this.stepChaseAI(c, dt);
      } else if (c.ai === "wreck") {
        this.stepCoasting(c, dt);
        c.wreckTimer -= dt;
        if (this.time % 0.2 < dt) this.effects.smoke(c.x, c.y + 1, c.z, 0.2, 1.4);
        if (c.wreckTimer <= 0 && c !== this.playerCar) this.releaseCar(c);
        continue;
      } else {
        this.stepCoasting(c, dt);
      }

      // Fire / smoke / explosion fuse
      if (c.ai !== "wreck") {
        if (c.health < 32 && this.time % 0.1 < dt) {
          const fx = Math.sin(c.heading), fz = Math.cos(c.heading);
          const hx2 = c.x + fx * 1.3, hz = c.z + fz * 1.3;
          this.effects.smoke(hx2, c.y + 1.1, hz, c.health < 14 ? 0.15 : 0.38, 1.1);
          if (c.health < 14) this.effects.fire(hx2, c.y + 0.9, hz, 0.85);
        }
        if (c.health > 0 && c.health < 14) {
          c.health -= 2.2 * dt; // engine fire burns down toward explosion unless repaired/exit
          if (c.health < 6) this.effects.fire(c.x, c.y + 1.2, c.z, 1.1);
        }
        if (c.health <= 0 && c.fireTimer <= 0) c.fireTimer = 1.35; // fuse
        if (c.fireTimer > 0) {
          c.fireTimer -= dt;
          if (this.time % 0.05 < dt) {
            this.effects.fire(c.x, c.y + 1.1, c.z, 1.6);
            this.effects.smoke(c.x, c.y + 1.6, c.z, 0.12, 1.8);
          }
          if (c.fireTimer <= 0) this.explodeCar(c);
        }
      }
    }

    // Car-car collisions via spatial hash
    this.buildCarGrid();
    this.resolveCarCollisions();

    // Boats
    for (let i = 0; i < this.boats.length; i++) {
      const b = this.boats[i];
      b.px = b.x; b.py = b.y; b.pz = b.z; b.pheading = b.heading;
      this.stepBoat(b, dt, i);
    }
  }

  private buildCarGrid(): void {
    this.cellHead.fill(-1);
    const cellSize = 16;
    for (const c of this.cars) {
      if (!c.active) continue;
      const cx = clamp(Math.floor((c.x + 380) / cellSize), 0, 51);
      const cz = clamp(Math.floor((c.z + 380) / cellSize), 0, 51);
      const cell = cz * 52 + cx;
      this.cellNext[c.id] = this.cellHead[cell];
      this.cellHead[cell] = c.id;
    }
  }

  /** Returns array of active car IDs in nearby cells (non-recursive use only). */
  queryCarIds(x: number, z: number, radius: number): number[] {
    this.queryBuf.length = 0;
    const cellSize = 16;
    const x0 = Math.max(0, Math.floor((x - radius + 380) / cellSize));
    const x1 = Math.min(51, Math.floor((x + radius + 380) / cellSize));
    const z0 = Math.max(0, Math.floor((z - radius + 380) / cellSize));
    const z1 = Math.min(51, Math.floor((z + radius + 380) / cellSize));
    for (let cz = z0; cz <= z1; cz++) {
      for (let cx = x0; cx <= x1; cx++) {
        let id = this.cellHead[cz * 52 + cx];
        while (id !== -1) {
          this.queryBuf.push(id);
          id = this.cellNext[id];
        }
      }
    }
    return this.queryBuf;
  }

  private resolveCarCollisions(): void {
    for (const a of this.cars) {
      if (!a.active) continue;
      const halfLa = this.packs.get(a.archetype)?.meta.halfLength || 2.2;
      const ids = this.queryCarIds(a.x, a.z, halfLa * 2 + 2);
      for (let k = 0; k < ids.length; k++) {
        const bid = ids[k];
        if (bid <= a.id) continue; // each pair once
        const b = this.cars[bid];
        if (!b.active) continue;
        const dxC = b.x - a.x, dzC = b.z - a.z;
        const maxR = halfLa + (this.packs.get(b.archetype)?.meta.halfLength || 2.2) + 2;
        if (dxC * dxC + dzC * dzC > maxR * maxR) continue;
        if (Math.abs(a.y - b.y) > 2.4) continue;

        // 2 circle colliders per car (front & rear axle)
        const fxA = Math.sin(a.heading), fzA = Math.cos(a.heading);
        const fxB = Math.sin(b.heading), fzB = Math.cos(b.heading);
        const offA = halfLa * 0.48;
        const offB = (this.packs.get(b.archetype)?.meta.halfLength || 2.2) * 0.48;
        const ra = (this.packs.get(a.archetype)?.meta.halfWidth || 0.95) * 1.12;
        const rb = (this.packs.get(b.archetype)?.meta.halfWidth || 0.95) * 1.12;
        const offAs = [-offA, offA];
        const offBs = [-offB, offB];

        for (let ia = 0; ia < 2; ia++) {
          for (let ib = 0; ib < 2; ib++) {
            const ax = a.x + fxA * offAs[ia], az = a.z + fzA * offAs[ia];
            const bx = b.x + fxB * offBs[ib], bz = b.z + fzB * offBs[ib];
            let dx = bx - ax, dz = bz - az;
            const rr = ra + rb;
            const d2 = dx * dx + dz * dz;
            if (d2 >= rr * rr || d2 < 1e-6) continue;
            const d = Math.sqrt(d2);
            dx /= d; dz /= d;
            const pen = rr - d;
            const mA = CAR_TUNES[a.archetype].mass * (a === this.playerCar ? 1.12 : 1);
            const mB = CAR_TUNES[b.archetype].mass * (b === this.playerCar ? 1.12 : 1);
            const mSum = mA + mB;
            a.x -= dx * pen * (mB / mSum);
            a.z -= dz * pen * (mB / mSum);
            b.x += dx * pen * (mA / mSum);
            b.z += dz * pen * (mA / mSum);

            // Relative velocity along normal
            const rvx = b.vx - a.vx, rvz = b.vz - a.vz;
            const vn = rvx * dx + rvz * dz;
            if (vn < 0) {
              const impact = -vn;
              const e = 0.22;
              const j = -(1 + e) * vn / (1 / mA + 1 / mB);
              a.vx -= (j * dx) / mA; a.vz -= (j * dz) / mA;
              b.vx += (j * dx) / mB; b.vz += (j * dz) / mB;
              // Slight spin impulse on angled hits
              a.heading += (ia === 0 ? -1 : 1) * dz * impact * 0.003;
              b.heading -= (ib === 0 ? -1 : 1) * dz * impact * 0.003;

              if (impact > 3.5 && (a.wallCd <= 0 || b.wallCd <= 0)) {
                a.wallCd = 0.3; b.wallCd = 0.3;
                const dmgA = (impact - 3) * (mB / mA) * 1.5;
                const dmgB = (impact - 3) * (mA / mB) * 1.5;
                const aPlayer = a === this.playerCar;
                const bPlayer = b === this.playerCar;
                // Slight armor for ramming players
                this.damageCar(a, aPlayer && (b.ai === "police" || b.ai === "chase") ? dmgA : dmgA * (aPlayer ? 0.6 : 1));
                this.damageCar(b, bPlayer && (a.ai === "police" || a.ai === "chase") ? dmgB : dmgB * (bPlayer ? 0.6 : 1));
                this.effects.sparks((ax + bx) * 0.5, (a.y + b.y) * 0.5 + 0.7, (az + bz) * 0.5, dx, 0.3, dz, 12);
                if (aPlayer || bPlayer) {
                  this.onSoundCrash?.(clamp(impact / 22, 0.15, 1));
                  this.onPlayerCrash?.(bPlayer ? b : a, bPlayer ? a : b, impact);
                  // Seatbelt injury on brutal crashes
                  if (impact > 21) this.onDamagePlayer?.((impact - 21) * 1.4);
                } else if (impact > 8) {
                  this.onSoundCrash?.(clamp(impact / 35, 0.05, 0.4));
                }
              }
            }
          }
        }
      }
    }
  }

  private resolveWorldCollision(c: Car): void {
    const meta = this.packs.get(c.archetype)?.meta;
    const halfL = (meta?.halfLength || 2.2) * 0.5;
    const r = (meta?.halfWidth || 0.95) * 1.03;
    const fx = Math.sin(c.heading), fz = Math.cos(c.heading);
    const footY = c.y;
    const headY = c.y + 2.1;

    let totalPushX = 0, totalPushZ = 0, maxDepth = 0;
    let lastNx = 0, lastNz = 0;
    for (const sign of [-0.5, 0.5]) {
      const px = c.x + fx * halfL * 2 * sign;
      const pz = c.z + fz * halfL * 2 * sign;
      worldResolve(this.world, this.world.carGrid, px, pz, r, footY, headY, tmpResolve);
      if (tmpResolve.hit) {
        const ox = tmpResolve.x - px, oz = tmpResolve.z - pz;
        totalPushX += ox; totalPushZ += oz;
        if (tmpResolve.depth > maxDepth) {
          maxDepth = tmpResolve.depth;
          lastNx = tmpResolve.nx;
          lastNz = tmpResolve.nz;
        }
      }
    }
    if (maxDepth > 0.0005) {
      c.x += totalPushX * 0.85;
      c.z += totalPushZ * 0.85;
      // Impact speed into wall normal
      const vn = c.vx * lastNx + c.vz * lastNz;
      if (vn < 0) {
        const impact = -vn;
        // Remove velocity into obstacle with restitution 0.24
        c.vx -= (1 + 0.24) * vn * lastNx;
        c.vz -= (1 + 0.24) * vn * lastNz;
        // Scrub extra speed on hard frontal impacts
        if (impact > 8) {
          c.vx *= 0.84;
          c.vz *= 0.84;
        }
        if (impact > 4.5 && c.wallCd <= 0) {
          c.wallCd = 0.35;
          const dmg = (impact - 4) * (c === this.playerCar ? 1.35 : 2.1);
          this.damageCar(c, dmg);
          this.effects.sparks(c.x - lastNx * r, c.y + 0.7, c.z - lastNz * r, lastNx, 0.2, lastNz, Math.min(24, Math.round(impact)));
          if (c === this.playerCar) {
            this.onSoundCrash?.(clamp(impact / 24, 0.15, 1));
            this.onPlayerCrash?.(c, null, impact);
            if (impact > 26) this.onDamagePlayer?.((impact - 26) * 1.2);
          }
        }
      }
    }
  }

  private stepPlayerCar(c: Car, dt: number): void {
    const tune = CAR_TUNES[c.archetype];
    const inp = this.driveInput;
    const fx = Math.sin(c.heading), fz = Math.cos(c.heading);
    const rx = -fz, rz = fx;

    const vf = c.vx * fx + c.vz * fz;
    let vl = c.vx * rx + c.vz * rz;

    // Steering smoothing
    const targetSteer = clamp(inp.steer, -1, 1);
    c.steer += (targetSteer - c.steer) * Math.min(1, dt * 11);
    c.handbrake = inp.handbrake;
    c.throttle = inp.throttle;

    // Nitro
    c.nitroOn = inp.nitro && inp.throttle > 0.1;

    // Surface friction (off-road / beach slower)
    const onRoad = isOnStreetSurface(c.x, c.z, this.world);
    const surfaceMul = onRoad ? 1 : 0.82;

    const healthFactor = c.health < 40 ? lerp(0.62, 1, clamp(c.health / 40, 0, 1)) : 1;
    const maxSp = tune.maxSpeed * (c.nitroOn ? 1.3 : 1) * healthFactor * surfaceMul;

    let dvf = 0;
    const t = inp.throttle;
    if (t > 0.05) {
      if (vf < -1) {
        dvf = tune.brake * t; // braking from reverse
        c.braking = true;
      } else {
        const falloff = clamp(1 - (vf / maxSp) * 0.82, 0, 1.2);
        dvf = tune.accel * t * falloff * (c.nitroOn ? 1.35 : 1);
        c.braking = false;
      }
    } else if (t < -0.05) {
      if (vf > 1.2) {
        dvf = -tune.brake * -t;
        c.braking = true;
      } else {
        const revLimit = -tune.reverseSpeed;
        const falloff = clamp(1 - (-vf) / -revLimit, 0, 1);
        dvf = tune.accel * 0.65 * t * Math.max(0.2, falloff);
        c.braking = false;
      }
    } else {
      c.braking = Math.abs(vf) < 0.4;
    }

    // Drag & rolling resistance
    const drag = vf * (0.11 + 0.0022 * Math.abs(vf)) + (onRoad ? 0.25 * Math.sign(vf) : 1.3 * Math.sign(vf));
    dvf -= drag;
    if (c.handbrake) {
      dvf -= 14 * Math.sign(vf) * Math.min(1, Math.abs(vf) / 3);
      c.braking = true;
    }
    c.speed = vf + dvf * dt;
    if (c.speed > maxSp) c.speed = lerp(c.speed, maxSp, dt * 4);
    if (c.speed < -tune.reverseSpeed) c.speed = -tune.reverseSpeed;

    // Steering rate: reduced at top speed, boosted by handbrake drift; reverse flips direction
    const speedFactor = clamp(Math.abs(c.speed) / 5.5, 0, 1) / (1 + Math.abs(c.speed) * 0.019);
    const steerMul = c.handbrake ? 1.42 : 1;
    const tirePoppedMul = c.tirePopped > 0 ? 0.55 : 1;
    let turnRate = tune.steerRate * speedFactor * steerMul * tirePoppedMul;
    // Prevent turn at standstill from spinning (small creep allowed if throttle)
    if (Math.abs(c.speed) < 0.6 && Math.abs(t) < 0.1) turnRate = 0;
    const reverseSign = c.speed < -0.8 ? -1 : 1;
    c.heading = wrapAngle(c.heading - c.steer * turnRate * reverseSign * dt);

    // Lateral grip & drift
    const grip = c.handbrake ? tune.grip * 0.14 : (onRoad ? tune.grip : tune.grip * 0.72);
    // Convert turn into lateral slip while turning hard at speed
    vl = vl * Math.exp(-grip * dt) - c.steer * c.speed * (c.handbrake ? 0.05 : 0.012);
    c.latSpeed = vl;
    c.handbrake = inp.handbrake;

    // Rebuild world velocity in (possibly rotated) car frame
    const nfx = Math.sin(c.heading), nfz = Math.cos(c.heading);
    const nrx = -nfz, nrz = nfx;
    c.vx = nfx * c.speed + nrx * vl;
    c.vz = nfz * c.speed + nrz * vl;

    this.integrateCarMotion(c, dt, true);
  }

  /** Shared position, vertical suspension/ramp, collision and water integration. */
  private integrateCarMotion(c: Car, dt: number, isPlayer: boolean): void {
    const prevX = c.x, prevZ = c.z;
    const prevGh = groundHeightAt(prevX, prevZ, this.world);

    c.x += c.vx * dt;
    c.z += c.vz * dt;

    // Static world collisions
    this.resolveWorldCollision(c);

    const gh = groundHeightAt(c.x, c.z, this.world);
    const waterHere = isInWater(c.x, c.z, this.world) && gh < WORLD.WATER_Y - 0.2;

    if (waterHere) {
      // Car sinks gradually — engine stalls, floats briefly then submerges
      c.inWaterTime += dt;
      const floatTarget = Math.max(gh + 0.25, WORLD.WATER_Y - 0.32 - c.inWaterTime * 0.12);
      c.vy -= 8 * dt;
      c.y = Math.max(floatTarget, c.y + c.vy * dt);
      c.vx *= Math.exp(-2.6 * dt);
      c.vz *= Math.exp(-2.6 * dt);
      c.speed = c.vx * Math.sin(c.heading) + c.vz * Math.cos(c.heading);
      c.airborne = false;
      if (this.time % 0.15 < dt && c.y > WORLD.WATER_Y - 0.3) this.effects.waterSplash(c.x, WORLD.WATER_Y, c.z, 2, 0.8);
      if (c.inWaterTime > 1.5 && c.inWaterTime < 1.5 + dt) this.onSoundCrash?.(0.3);
      return;
    }
    c.inWaterTime = 0;

    // Vertical suspension & ramp launch physics
    const groundVelY = (gh - prevGh) / dt;
    if (c.y <= gh + 0.14 || (!c.airborne && c.y - gh < 0.35 && c.vy <= groundVelY + 2)) {
      const wasAirborne = c.airborne;
      c.airborne = false;
      if (wasAirborne && c.vy < -4) {
        const impact = -c.vy;
        if (isPlayer) this.onLand?.(impact);
        else if (impact > 8) this.onSoundCrash?.(clamp(impact / 35, 0.05, 0.3));
        if (impact > 22) this.damageCar(c, (impact - 22) * 0.9);
        this.effects.concreteDust(c.x, gh, c.z, 6, 1.1);
      }
      // If ground rises quickly (ramp!), carry upward velocity so leaving ramp launches car
      c.vy = Math.max(0, groundVelY);
      c.y = gh;
      // Ground slope pitch
      const fx = Math.sin(c.heading), fz = Math.cos(c.heading);
      const hF = groundHeightAt(c.x + fx * 2, c.z + fz * 2, this.world);
      const hB = groundHeightAt(c.x - fx * 2, c.z - fz * 2, this.world);
      const slopePitch = Math.atan2(hF - hB, 4);
      c.pitch = lerp(c.pitch, slopePitch - (c.throttle * 0.035) + (c.braking ? 0.028 : 0), Math.min(1, dt * 12));
    } else {
      // Airborne: keep ramp-climb vertical speed for clean ballistic launch
      const wasGrounded = !c.airborne;
      if (wasGrounded) c.vy = Math.max(c.vy, 1.2) + Math.hypot(c.vx, c.vz) * 0.045;
      c.airborne = true;
      c.vy -= 24 * dt;
      c.y += c.vy * dt;
      if (c.y < gh) { c.y = gh; c.vy = 0; c.airborne = false; }
      c.pitch = lerp(c.pitch, clamp(c.vy * 0.025, -0.35, 0.42), Math.min(1, dt * 4));
    }

    // Body roll from lateral acceleration (steer)
    const targetRoll = c.steer * clamp(Math.abs(c.speed) / 30, 0, 1) * 0.065 * (c.speed < 0 ? -1 : 1);
    c.roll = lerp(c.roll, targetRoll, Math.min(1, dt * 8));
  }

  private stepCoasting(c: Car, dt: number): void {
    c.vx *= Math.exp(-3.2 * dt);
    c.vz *= Math.exp(-3.2 * dt);
    c.speed = lerp(c.speed, 0, Math.min(1, dt * 5));
    c.steer = lerp(c.steer, 0, dt * 5);
    this.integrateCarMotion(c, dt, false);
  }

  private stepBoat(b: Boat, dt: number, index: number): void {
    let throttle = 0, steer = 0, braking = false;
    if (this.playerBoat === b) {
      throttle = this.driveInput.throttle;
      steer = this.driveInput.steer;
      braking = this.driveInput.handbrake;
    }
    b.throttle = throttle;
    b.steer = lerp(b.steer, steer, Math.min(1, dt * 6));
    const maxSp = 27;
    if (throttle > 0.05) {
      b.speed += 16 * throttle * dt;
    } else if (throttle < -0.05) {
      b.speed += 12 * throttle * dt;
    } else {
      b.speed *= Math.exp(-0.9 * dt);
    }
    if (braking) b.speed *= Math.exp(-2.4 * dt);
    b.speed = clamp(b.speed, -7, maxSp);
    if (b.speed > maxSp) b.speed = lerp(b.speed, maxSp, dt * 3);

    const turnFac = clamp(Math.abs(b.speed) / 6, 0, 1);
    b.heading = wrapAngle(b.heading - b.steer * 1.45 * turnFac * (b.speed < 0 ? -1 : 1) * dt);

    const nx = b.x + Math.sin(b.heading) * b.speed * dt;
    const nz = b.z + Math.cos(b.heading) * b.speed * dt;
    if (isNavigableBoatWater(nx, nz, this.world)) {
      b.x = nx; b.z = nz;
    } else {
      b.speed *= -0.25; // bounce off beach/shore
    }

    // Boat vs pier collision
    worldResolve(this.world, this.world.carGrid, b.x, b.z, 1.5, b.y, b.y + 0.8, tmpResolve);
    if (tmpResolve.hit) {
      b.x = tmpResolve.x; b.z = tmpResolve.z;
      b.speed *= 0.5;
    }

    const bob = Math.sin(this.time * 2.3 + index * 1.7) * 0.07 + Math.sin(this.time * 3.7 + index) * 0.04;
    b.y = lerp(b.y, WORLD.WATER_Y + bob, Math.min(1, dt * 6));
    b.heading = wrapAngle(b.heading);

    // Wake spray particles at speed
    if (Math.abs(b.speed) > 7 && this.time % 0.08 < dt) {
      const backX = b.x - Math.sin(b.heading) * 3.4;
      const backZ = b.z - Math.cos(b.heading) * 3.4;
      this.effects.waterSplash(backX, WORLD.WATER_Y, backZ, 3, 0.75);
    }
  }

  // ------------------------------------------------------------------
  // AI controllers
  // ------------------------------------------------------------------

  setOnFootMarker(x: number, z: number, active: boolean): void {
    this.pFootX = x; this.pFootZ = z; this.pFootActive = active;
  }

  panicTraffic(x: number, z: number, radius: number): void {
    const r2 = radius * radius;
    for (const c of this.cars) {
      if (!c.active || c.ai !== "traffic") continue;
      const dx = c.x - x, dz = c.z - z;
      if (dx * dx + dz * dz < r2) c.panicTimer = 7;
    }
  }

  private applyAIDrive(c: Car, throttle: number, steerCmd: number, brake: boolean, dt: number, maxSpeed: number): void {
    const tune = CAR_TUNES[c.archetype];
    c.steer = lerp(c.steer, clamp(steerCmd, -1, 1), Math.min(1, dt * 9));
    const fx = Math.sin(c.heading), fz = Math.cos(c.heading);
    const rx = -fz, rz = fx;
    const vf = c.vx * fx + c.vz * fz;
    const vl = c.vx * rx + c.vz * rz;

    let dvf = -vf * 0.14;
    if (brake && vf > 0.8) {
      dvf -= tune.brake * 0.85;
      c.braking = true;
    } else if (throttle > 0.02) {
      dvf += tune.accel * throttle * clamp(1 - vf / maxSpeed, 0, 1.1);
      c.braking = false;
    } else if (throttle < -0.02) {
      if (vf > 1.2) {
        dvf -= tune.brake * 0.7;
        c.braking = true;
      } else {
        dvf += -tune.accel * 0.55 * Math.abs(throttle);
        c.braking = false;
      }
    } else {
      c.braking = Math.abs(vf) < 1.5;
    }

    c.speed = vf + dvf * dt;
    const top = throttle < 0 ? -11 : maxSpeed;
    c.speed = clamp(c.speed, -11.5, maxSpeed);
    if (throttle > 0 && c.speed > maxSpeed) c.speed = lerp(c.speed, maxSpeed, dt * 4);
    void top;

    const speedFac = clamp(Math.abs(c.speed) / 5, 0, 1) / (1 + Math.abs(c.speed) * 0.024);
    const revSign = c.speed < -0.8 ? -1 : 1;
    c.heading = wrapAngle(c.heading - c.steer * tune.steerRate * speedFac * revSign * dt);

    const nfx = Math.sin(c.heading), nfz = Math.cos(c.heading);
    const nrx = -nfz, nrz = nfx;
    const nvl = vl * Math.exp(-tune.grip * dt);
    c.latSpeed = nvl;
    c.vx = nfx * c.speed + nrx * nvl;
    c.vz = nfz * c.speed + nrz * nvl;
    c.throttle = throttle;
    this.integrateCarMotion(c, dt, false);
  }

  /** Obstacle speed multiplier from cars and on-foot player ahead. */
  private obstacleFactorAhead(c: Car, lookAhead: number, avoidPlayerFoot: boolean): number {
    const fx = Math.sin(c.heading), fz = Math.cos(c.heading);
    let factor = 1;
    const ids = this.queryCarIds(c.x, c.z, lookAhead + 6);
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      if (id === c.id) continue;
      const o = this.cars[id];
      if (!o.active) continue;
      const dx = o.x - c.x, dz = o.z - c.z;
      const fd = dx * fx + dz * fz;
      if (fd < 1 || fd > lookAhead) continue;
      const ld = Math.abs(dx * -fz + dz * fx);
      if (ld > 2.4) continue;
      if (Math.abs(o.y - c.y) > 2) continue;
      factor = Math.min(factor, clamp((fd - 4.5) / lookAhead, 0, 1));
    }
    if (avoidPlayerFoot && this.pFootActive) {
      const dx = this.pFootX - c.x, dz = this.pFootZ - c.z;
      const fd = dx * fx + dz * fz;
      const ld = Math.abs(dx * -fz + dz * fx);
      if (fd > 1 && fd < lookAhead && ld < 2.6) {
        factor = Math.min(factor, clamp((fd - 4) / lookAhead, 0, 1));
      }
    }
    return factor;
  }

  private pointBlockedAt(x: number, y: number, z: number, carHalfH: number): boolean {
    const ids = this.world.carGrid.query(x, z, 0.7, this.whiskerBuf);
    for (let i = 0; i < ids.length; i++) {
      const b = this.world.carGrid.boxes[ids[i]];
      if (b.maxY <= y + 0.35 || b.minY >= y + carHalfH * 2) continue;
      if (x > b.minX - 0.3 && x < b.maxX + 0.3 && z > b.minZ - 0.3 && z < b.maxZ + 0.3) return true;
    }
    return false;
  }

  /** Obstacle avoidance steering adjustment for off-lane pursuers. */
  private avoidAdjust(c: Car, angleDiff: number, out: { adj: number; mul: number }): void {
    out.adj = 0;
    out.mul = 1;
    const fx = Math.sin(c.heading), fz = Math.cos(c.heading);
    const dC = 10;
    const cx = c.x + fx * dC, cz = c.z + fz * dC;
    const lH = c.heading + 0.55, rH = c.heading - 0.55; // heading + = left
    const lBlocked = this.pointBlockedAt(c.x + Math.sin(lH) * 8, c.y, c.z + Math.cos(lH) * 8, 1.1);
    const rBlocked = this.pointBlockedAt(c.x + Math.sin(rH) * 8, c.y, c.z + Math.cos(rH) * 8, 1.1);
    const cBlocked = this.pointBlockedAt(cx, c.y, cz, 1.1);
    if (cBlocked) {
      out.mul = 0.38;
      if (lBlocked && !rBlocked) out.adj = -0.55; // negative angleDiff means turn right (heading decreases)
      else if (rBlocked && !lBlocked) out.adj = 0.55;
      else out.adj = angleDiff >= 0 ? 0.65 : -0.65;
    } else if (lBlocked && !rBlocked) {
      out.adj = -0.38;
    } else if (rBlocked && !lBlocked) {
      out.adj = 0.38;
    }
  }

  private steerTowardsPoint(c: Car, tx: number, tz: number, desiredSpeed: number, dt: number, offLaneAvoid: boolean, avoidFoot = true): void {
    const dx = tx - c.x, dz = tz - c.z;
    const desiredH = Math.atan2(dx, dz);
    const angleDiff = wrapAngle(desiredH - c.heading);
    let adj = 0;
    let speedMul = 1;
    if (offLaneAvoid) {
      this.avoidAdjust(c, angleDiff, tmpAvoid);
      adj = tmpAvoid.adj;
      speedMul = tmpAvoid.mul;
    }
    const turnPenalty = clamp(1 - Math.abs(angleDiff + adj) * 0.5, 0.3, 1);
    const targetSpeed = desiredSpeed * turnPenalty * speedMul * this.obstacleFactorAhead(c, 12 + Math.abs(c.speed) * 0.45, avoidFoot);
    const steerCmd = clamp(-(angleDiff + adj) * 1.95, -1, 1);
    const cSpeed = Math.abs(c.speed);
    let throttle = 0.35;
    let brake = false;
    if (c.speed < targetSpeed - 0.8) throttle = clamp((targetSpeed - c.speed) * 0.3, 0.25, 1);
    else if (c.speed > targetSpeed + 1.6) { throttle = -0.3; brake = true; }
    void cSpeed;
    this.applyAIDrive(c, throttle, steerCmd, brake, dt, Math.max(targetSpeed, 18));

    // Stuck recovery (reverse and turn out)
    if (Math.abs(c.speed) < 1.5 && targetSpeed > 2.5) {
      c.stuckTimer += dt;
    } else {
      c.stuckTimer = Math.max(0, c.stuckTimer - dt * 2);
    }
    if (c.stuckTimer > 1.7) {
      c.reverseTimer = 1.15;
      c.stuckTimer = 0;
    }
    if (c.reverseTimer > 0) {
      c.reverseTimer -= dt;
      this.applyAIDrive(c, -1, -steerCmd * 0.8, false, dt, 12);
    }
    c.tx = tx; c.tz = tz;
  }

  private stepTrafficAI(c: Car, dt: number): void {
    if (c.panicTimer > 0) c.panicTimer = Math.max(0, c.panicTimer - dt);
    const panic = c.panicTimer > 0 || c.ai === "flee";
    const g = this.world.graph;
    const na = g.nodes[c.nodeA] || g.nodes[0];
    const nb = g.nodes[c.nodeB] || g.nodes[1];
    const dx = nb.x - na.x, dz = nb.z - na.z;
    const segLen = Math.max(8, Math.hypot(dx, dz));
    const ux = dx / segLen, uz = dz / segLen;
    const proj = (c.x - na.x) * ux + (c.z - na.z) * uz;

    if (segLen - proj < 13 && c.road < 0) {
      c.road = g.nextTrafficNode(c.nodeA, c.nodeB, () => this.rng());
    }

    const la = clamp(6 + Math.max(0, c.speed) * 0.5, 7, 20);
    const pIn = g.laneTarget(c.nodeA, c.nodeB, clamp(proj + la, 0, segLen - 1));
    let tx = pIn.x, tz = pIn.z;
    if (segLen - proj < 14 && c.road >= 0) {
      const outDist = Math.max(3, (proj + la) - (segLen - 2));
      const pOut = g.laneTarget(c.nodeB, c.road, outDist);
      const t = clamp((proj - (segLen - 13)) / 13, 0, 1);
      tx = lerp(pIn.x, pOut.x, t);
      tz = lerp(pIn.z, pOut.z, t);
    }

    if (proj > segLen - 3.5) {
      const nn = c.road >= 0 ? c.road : g.nextTrafficNode(c.nodeA, c.nodeB, () => this.rng());
      c.nodeA = c.nodeB;
      c.nodeB = nn;
      c.road = -1;
    }

    const cruiseBase = c.archetype === "coupe" ? 13.5 : c.archetype === "hatch" ? 11.5 : 12.2;
    let desired = panic ? 23 : (isOnStreetSurface(c.x, c.z, this.world) ? cruiseBase : cruiseBase * 0.68);
    // Smooth brake handled inside steerTowardsPoint via obstacleFactor
    void desired;
    const obsFac = this.obstacleFactorAhead(c, 13 + Math.abs(c.speed) * 0.45, true);
    desired *= obsFac;
    if (obsFac < 0.28) {
      c.hornTimer -= dt;
      if (c.hornTimer <= 0) {
        c.hornTimer = 2.5 + this.rng() * 2;
        const refX = this.playerCar ? this.playerCar.x : this.pFootX;
        const refZ = this.playerCar ? this.playerCar.z : this.pFootZ;
        if (Math.hypot(c.x - refX, c.z - refZ) < 45) this.onSoundHorn?.();
      }
    }
    this.steerTowardsPoint(c, tx, tz, desired, dt, panic, true);
  }

  private stepPoliceDriveAI(c: Car, dt: number): void {
    const dx = c.tx - c.x, dz = c.tz - c.z;
    const d = Math.hypot(dx, dz);
    let desired: number;
    if (c.missionTag === "polFoot" && d < 9) desired = Math.max(2, d * 0.7); // pull up near foot suspect & stop
    else desired = clamp(d * 1.35, 10, 38);
    if (c.missionTag === "polBlock") desired = 0; // roadblock car parked in lane
    this.steerTowardsPoint(c, c.tx, c.tz, desired, dt, true, false);
  }

  private stepRaceAI(c: Car, dt: number): void {
    const path = this.racePath;
    if (path.length === 0) { this.stepCoasting(c, dt); return; }
    const idx = Math.min(c.checkpointIdx, path.length - 1);
    const wp = path[idx];
    const prev = idx > 0 ? path[idx - 1] : { x: c.x, z: c.z };
    const dx = wp.x - prev.x, dz = wp.z - prev.z;
    const len = Math.max(1, Math.hypot(dx, dz));
    const rx = -dz / len, rz = dx / len;
    const laneOff = ((c.id % 3) - 1) * 2.2;
    const tx = wp.x + rx * laneOff;
    const tz = wp.z + rz * laneOff;
    if (Math.hypot(tx - c.x, tz - c.z) < 9.5 && c.checkpointIdx < path.length - 1) {
      c.checkpointIdx++;
    }

    // Rubber-banding using remaining path distance
    let rivalRem = Math.hypot(wp.x - c.x, wp.z - c.z);
    for (let i = idx; i < path.length - 1; i++) rivalRem += Math.hypot(path[i + 1].x - path[i].x, path[i + 1].z - path[i].z);
    let playerRem = 0;
    let desired = c.archetype === "coupe" ? 33 : 29;
    if (this.playerCar) {
      // Estimate player checkpoint by nearest path point forward from 0? Use closest index to player
      let bestI = 0, bestD = Infinity;
      for (let i = 0; i < path.length; i++) {
        const d = Math.hypot(path[i].x - this.playerCar.x, path[i].z - this.playerCar.z);
        if (d < bestD) { bestD = d; bestI = i; }
      }
      playerRem = Math.hypot(path[bestI].x - this.playerCar.x, path[bestI].z - this.playerCar.z);
      for (let i = bestI; i < path.length - 1; i++) playerRem += Math.hypot(path[i + 1].x - path[i].x, path[i + 1].z - path[i].z);
      if (rivalRem > playerRem + 35) desired *= 1.15;
      else if (rivalRem < playerRem - 40) desired *= 0.86;
    }
    this.steerTowardsPoint(c, tx, tz, desired, dt, true, false);
  }

  private stepChaseAI(c: Car, dt: number): void {
    const target = this.findCarById(c.targetCarId);
    if (!target || target.ai === "wreck") {
      c.ai = "traffic";
      return;
    }
    const tx = target.x + target.vx * 0.32;
    const tz = target.z + target.vz * 0.32;
    const d = Math.hypot(tx - c.x, tz - c.z);
    const desired = d < 6 ? Math.max(8, targetSpeedOf(target) + 4) : 39;
    this.steerTowardsPoint(c, tx, tz, desired, dt, true, false);
  }

  // ------------------------------------------------------------------
  // Damage, slicing & explosions
  // ------------------------------------------------------------------

  damageCar(car: Car, amount: number): void {
    if (!car.active || car.ai === "wreck" || amount <= 0) return;
    car.health -= amount;
    if (car.health < 0) car.health = 0;
    if (car.health <= 0 && car.fireTimer <= 0) car.fireTimer = 1.35;
    if (amount > 12 && car.ai === "traffic") car.panicTimer = 8;
  }

  /** Slash car with cursed cuts: heavy damage, panel debris, knockback, driver ejection. */
  sliceCar(car: Car, dirX: number, dirZ: number): void {
    if (!car.active || car.ai === "wreck") return;
    car.sliceFlash = 1;
    this.damageCar(car, 62);
    // Knock sideways perpendicular to slash direction + hop
    const px = -dirZ, pz = dirX;
    car.vx += px * 11 + dirX * 4;
    car.vz += pz * 11 + dirZ * 4;
    car.vy = Math.max(car.vy, 5.5);
    car.y += 0.12;
    // Bright slice lines across body
    const fy = car.y + 1.0;
    this.effects.addBolt(car.x - px * 2.4, fy, car.z - pz * 2.4, car.x + px * 2.4, fy + 0.35, car.z + pz * 2.4, 0xe0aaff, 0.22, 0.38, 4);
    this.effects.cursed(car.x, fy, car.z, 0xc77dff, 26, 10, 0.6);
    this.effects.sparks(car.x, fy, car.z, px, 0.6, pz, 20);
    for (let i = 0; i < 10; i++) {
      this.effects.spawnDebris(car.x, car.y + 0.9, car.z, px * (5 + this.rng() * 12) + (this.rng() - 0.5) * 8, 4 + this.rng() * 9, pz * (5 + this.rng() * 12) + (this.rng() - 0.5) * 8, 0.75, 0.08, 0.5, car.color);
    }
    if (car.hasDriver) {
      const ex = car.x - px * 2.5, ez = car.z - pz * 2.5;
      this.onCarjacked?.(car, ex, ez);
      car.hasDriver = false;
    }
  }

  explodeCar(car: Car): void {
    if (!car.active || car.ai === "wreck") return;
    car.ai = "wreck";
    car.health = 0;
    car.wreckTimer = 32;
    car.fireTimer = -99;
    car.color = 0x17181c;
    car.hasDriver = false;
    car.nitroOn = false;
    car.vy = 6;
    car.vx *= 0.3;
    car.vz *= 0.3;

    this.effects.explosion(car.x, car.y, car.z, 1.45);
    this.onSoundExplosion?.(true);
    // Chain damage & impulse on nearby cars (their own fuses stagger chain explosions)
    for (const o of this.cars) {
      if (!o.active || o === car || o.ai === "wreck") continue;
      const dx = o.x - car.x, dz = o.z - car.z;
      const d = Math.hypot(dx, dz);
      if (d < 15 && Math.abs(o.y - car.y) < 6) {
        const falloff = 1 - d / 15;
        const inv = d > 0.1 ? 1 / d : 1;
        o.vx += dx * inv * 18 * falloff;
        o.vz += dz * inv * 18 * falloff;
        o.vy = Math.max(o.vy, 9 * falloff);
        o.y += 0.1;
        this.damageCar(o, 75 * falloff);
      }
    }
    this.onCarExplode?.(car);
  }

  repairCar(car: Car, colorHex: number): void {
    car.health = car.maxHealth;
    car.fireTimer = 0;
    car.color = colorHex;
    car.inWaterTime = 0;
  }

  /** Teleport/unstuck car onto nearest road lane near a point. */
  resetCarNearRoad(car: Car, nearX: number, nearZ: number): void {
    const g = this.world.graph;
    const proj = g.projectOntoNearestEdge(nearX, nearZ);
    car.x = proj.x; car.z = proj.z;
    car.px = car.x; car.pz = car.z;
    car.y = groundHeightAt(car.x, car.z, this.world);
    car.py = car.y;
    car.vx = 0; car.vz = 0; car.vy = 0;
    car.speed = 0;
    car.heading = car.z > -230 && car.z < -200 ? Math.PI : 0;
    car.pheading = car.heading;
    car.inWaterTime = 0;
  }

  // ------------------------------------------------------------------
  // Interpolated rendering
  // ------------------------------------------------------------------

  syncRender(alpha: number, nightFactor: number, camera: THREE.PerspectiveCamera): void {
    const mainSlot: Record<CarArchetype, number> = { coupe: 0, sedan: 0, suv: 0, hatch: 0, police: 0 };
    const lightSlot: Record<CarArchetype, number> = { coupe: 0, sedan: 0, suv: 0, hatch: 0, police: 0 };
    let beaconCount = 0;
    let headGroundCount = 0;
    let brakeCount = 0;

    let nearestCop: Car | null = null;
    let nearestCopD = 62;
    const camX = camera.position.x, camY = camera.position.y, camZ = camera.position.z;

    for (const c of this.cars) {
      if (!c.active) continue;
      const pack = this.packs.get(c.archetype);
      if (!pack) continue;
      const x = lerp(c.px, c.x, alpha);
      const y = lerp(c.py, c.y, alpha);
      const z = lerp(c.pz, c.z, alpha);
      const h = c.pheading + wrapAngle(c.heading - c.pheading) * alpha;

      this.dummy.position.set(x, y, z);
      const flashJitter = c.sliceFlash > 0 ? Math.sin(this.time * 70) * 0.025 : 0;
      this.dummy.rotation.set(-c.pitch, h, c.roll + flashJitter, "YXZ");
      this.dummy.scale.set(1, 1, 1);
      this.dummy.updateMatrix();

      const ms = mainSlot[c.archetype]++;
      pack.meshes.paint.setMatrixAt(ms, this.dummy.matrix);
      pack.meshes.trim.setMatrixAt(ms, this.dummy.matrix);
      pack.meshes.glass.setMatrixAt(ms, this.dummy.matrix);
      const tint = c.sliceFlash > 0.05 ? this.cTmp.setHex(c.color).lerp(violetTmp, c.sliceFlash * 0.65) : this.cTmp.setHex(c.color);
      pack.meshes.paint.setColorAt(ms, tint);

      if (c.ai !== "wreck") {
        const ls = lightSlot[c.archetype]++;
        pack.meshes.lights.setMatrixAt(ls, this.dummy.matrix);
      }

      // Police lightbars
      if (c.archetype === "police" && c.ai !== "wreck") {
        const phase = Math.floor(this.time * 7.5 + c.sirenSeed) % 2;
        const lxOff = [-0.34, 0.34];
        for (let k = 0; k < 2; k++) {
          if (beaconCount >= 24) break;
          vLocal.set(lxOff[k], pack.meta.lightbarY + 0.07, -0.28).applyMatrix4(this.dummy.matrix);
          this.dummy.position.copy(vLocal);
          this.dummy.rotation.set(0, h, 0);
          this.dummy.scale.set(1, 1, 1);
          this.dummy.updateMatrix();
          this.beaconMesh.setMatrixAt(beaconCount, this.dummy.matrix);
          const on = (k === 0 && phase === 0) || (k === 1 && phase === 1);
          const isCopPursuing = c.ai === "police" || c.ai === "player";
          if (isCopPursuing) {
            if (k === 0) this.cTmp.setRGB(on ? 7 : 0.4, 0.04, 0.1);
            else this.cTmp.setRGB(0.04, on ? 0.4 : 0.1, on ? 8 : 0.5);
          } else {
            this.cTmp.setRGB(k === 0 ? 1 : 0.05, 0.05, k === 1 ? 1 : 0.05);
          }
          this.beaconMesh.setColorAt(beaconCount, this.cTmp);
          beaconCount++;
        }
        const dc = Math.hypot(c.x - camX, c.z - camZ);
        if (dc < nearestCopD && c.ai === "police") { nearestCopD = dc; nearestCop = c; }
      }

      // Headlight road cones at night for cars near player
      if (nightFactor > 0.15 && c.ai !== "wreck" && headGroundCount < 48) {
        const dc = Math.hypot(x - camX, z - camZ);
        if (dc < 75) {
          const meta = pack.meta;
          const fx = Math.sin(h), fz = Math.cos(h);
          const gx = x + fx * (meta.bounds.max[2] - 0.1), gz = z + fz * (meta.bounds.max[2] - 0.1);
          const gy = groundHeightAt(gx, gz, this.world) + 0.06;
          this.dummy.position.set(gx, Math.max(gy, y), gz);
          this.dummy.rotation.set(0, h, 0);
          this.dummy.scale.set(1, 1, 1);
          this.dummy.updateMatrix();
          this.headGroundMesh.setMatrixAt(headGroundCount++, this.dummy.matrix);
        }
      }

      // Brake / taillight glow sprites (billboard toward camera)
      if (c.ai !== "wreck" && brakeCount + 2 < MAX_CARS * 2) {
        const dToCam = Math.hypot(x - camX, z - camZ);
        if (dToCam < 85) {
          const meta = pack.meta;
          const bScale = c.braking ? 1.45 : nightFactor > 0.2 ? 0.85 : 0.55;
          const gInt = c.braking ? 5.5 : nightFactor > 0.2 ? 2.6 : 1.2;
          for (const tpos of [meta.tailLeft, meta.tailRight]) {
            const lx = tpos[0], ly = tpos[1], lz = tpos[2] - 0.18;
            const wx = x + lx * Math.cos(h) + lz * Math.sin(h);
            const wz = z - lx * Math.sin(h) + lz * Math.cos(h);
            this.dummy.position.set(wx, y + ly, wz);
            this.dummy.quaternion.copy(camera.quaternion);
            this.dummy.scale.set(bScale, bScale, 1);
            this.dummy.updateMatrix();
            this.brakeGlowMesh.setMatrixAt(brakeCount, this.dummy.matrix);
            this.cTmp.setRGB(gInt, 0.04, 0.05);
            this.brakeGlowMesh.setColorAt(brakeCount, this.cTmp);
            brakeCount++;
          }
        }
      }
    }

    // Commit instanced meshes
    for (const [arch, pack] of this.packs) {
      pack.meshes.paint.count = mainSlot[arch];
      pack.meshes.trim.count = mainSlot[arch];
      pack.meshes.glass.count = mainSlot[arch];
      pack.meshes.lights.count = lightSlot[arch];
      pack.meshes.paint.instanceMatrix.needsUpdate = true;
      pack.meshes.trim.instanceMatrix.needsUpdate = true;
      pack.meshes.glass.instanceMatrix.needsUpdate = true;
      pack.meshes.lights.instanceMatrix.needsUpdate = true;
      if (pack.meshes.paint.instanceColor) pack.meshes.paint.instanceColor.needsUpdate = true;
    }

    this.beaconMesh.count = beaconCount;
    if (beaconCount > 0) {
      this.beaconMesh.instanceMatrix.needsUpdate = true;
      if (this.beaconMesh.instanceColor) this.beaconMesh.instanceColor.needsUpdate = true;
    }

    this.headGroundMesh.count = headGroundCount;
    this.headGroundMat.opacity = nightFactor * 0.3;
    if (headGroundCount > 0) this.headGroundMesh.instanceMatrix.needsUpdate = true;

    this.brakeGlowMesh.count = brakeCount;
    if (brakeCount > 0) {
      this.brakeGlowMesh.instanceMatrix.needsUpdate = true;
      if (this.brakeGlowMesh.instanceColor) this.brakeGlowMesh.instanceColor.needsUpdate = true;
    }

    // Police strobe point lights near nearest cop car
    if (nearestCop) {
      const phase = Math.floor(this.time * 7.5) % 2;
      this.strobeRed.position.set(nearestCop.x - 0.5, nearestCop.y + 2.5, nearestCop.z);
      this.strobeBlue.position.set(nearestCop.x + 0.5, nearestCop.y + 2.5, nearestCop.z);
      const base = 0.4 + nightFactor * 0.6;
      this.strobeRed.intensity = phase === 0 ? 95 * base : 0;
      this.strobeBlue.intensity = phase === 1 ? 95 * base : 0;
    } else {
      this.strobeRed.intensity = 0;
      this.strobeBlue.intensity = 0;
    }

    // Player headlights (real spotlights)
    const pc = this.playerCar;
    if (pc && pc.active && pc.ai !== "wreck" && nightFactor > 0.15) {
      const pack = this.packs.get(pc.archetype)!;
      const h = pc.pheading + wrapAngle(pc.heading - pc.pheading) * alpha;
      const y = lerp(pc.py, pc.y, alpha);
      const fx = Math.sin(h), fz = Math.cos(h);
      const setSpot = (sp: THREE.SpotLight, lp: number[]) => {
        const wx = pc.x + lp[0] * Math.cos(h) + lp[2] * Math.sin(h);
        const wz = pc.z - lp[0] * Math.sin(h) + lp[2] * Math.cos(h);
        sp.position.set(wx, y + lp[1], wz);
        sp.target.position.set(wx + fx * 35, y - 1.2, wz + fz * 35);
        sp.target.updateMatrixWorld();
        sp.intensity = (45 + nightFactor * 95);
      };
      setSpot(this.headSpotL, pack.meta.headLeft);
      setSpot(this.headSpotR, pack.meta.headRight);
    } else {
      this.headSpotL.intensity = 0;
      this.headSpotR.intensity = 0;
    }

    // Boats interpolated render
    for (let i = 0; i < this.boats.length; i++) {
      const b = this.boats[i];
      const grp = this.boatGroups[i];
      const x = lerp(b.px, b.x, alpha);
      const y = lerp(b.py, b.y, alpha);
      const z = lerp(b.pz, b.z, alpha);
      const h = b.pheading + wrapAngle(b.heading - b.pheading) * alpha;
      grp.position.set(x, y, z);
      const planing = clamp(b.speed / 27, 0, 1) * 0.11;
      grp.rotation.set(-planing + Math.sin(this.time * 2.5 + i) * 0.025, h, b.steer * clamp(b.speed / 20, 0, 1) * 0.18, "YXZ");
    }
  }

  dispose(): void {
    this.group.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.geometry) m.geometry.dispose();
      if (m.material) {
        const list = Array.isArray(m.material) ? m.material : [m.material];
        for (const mt of list) {
          const std = mt as THREE.MeshStandardMaterial;
          if (std.map) std.map.dispose();
          mt.dispose();
        }
      }
    });
  }

}

// Module-level scratch for world resolution
import { ObstacleGrid, type ResolveResult } from "./math";
const tmpResolve: ResolveResult = { x: 0, z: 0, hit: false, nx: 0, nz: 0, depth: 0 };

function worldResolve(_world: WorldData, grid: ObstacleGrid, x: number, z: number, r: number, footY: number, headY: number, res: ResolveResult): void {
  grid.resolveCircle(x, z, r, footY, headY, res);
}

export function isOnStreetSurface(x: number, z: number, world: WorldData): boolean {
  if (x < -200 || x > 198 || z > 202) {
    // Cursed Quarter cobble grid or port road
    if (z < -226 && z > -340 && x > -198 && x < 198) {
      for (const rx of X_ROADS) if (Math.abs(x - rx) < 7) return true;
      for (const rz of CROSS_STREETS_Z) if (Math.abs(z - rz) < 7) return true;
    }
    if (x > 200 && x < 232) return true; // port lane
    return false;
  }
  if (z < -202 && z > -232) {
    // Bridge road if on bridge x
    return false;
  }
  for (const rx of X_ROADS) if (Math.abs(x - rx) < 8) return true;
  for (const rz of Z_ROADS) if (Math.abs(z - rz) < 8) return true;
  // Pier wood deck is drivable
  if (x < -200 && Math.abs(z - 24) < 10) return true;
  void lerpAngle;
  return false;
}

function makeHeadConeTexture(): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 128; c.height = 256;
  const ctx = c.getContext("2d")!;
  const g = ctx.createLinearGradient(0, 0, 0, 256);
  g.addColorStop(0, "rgba(255,255,255,0.0)");
  g.addColorStop(0.15, "rgba(255,250,220,0.55)");
  g.addColorStop(1, "rgba(255,250,220,0.0)");
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.moveTo(44, 0);
  ctx.lineTo(84, 0);
  ctx.lineTo(126, 256);
  ctx.lineTo(2, 256);
  ctx.closePath();
  ctx.fill();
  return new THREE.CanvasTexture(c);
}

function makeGlowTex(): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 64; c.height = 64;
  const ctx = c.getContext("2d")!;
  const g = ctx.createRadialGradient(32, 32, 1, 32, 32, 32);
  g.addColorStop(0, "rgba(255,255,255,1)");
  g.addColorStop(0.4, "rgba(255,255,255,0.45)");
  g.addColorStop(1, "rgba(255,255,255,0)");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 64, 64);
  return new THREE.CanvasTexture(c);
}

const tmpAvoid = { adj: 0, mul: 1 };
const vLocal = new THREE.Vector3();
const violetTmp = new THREE.Color(0xc77dff);
function targetSpeedOf(c: Car): number { return Math.hypot(c.vx, c.vz); }
