import * as THREE from "three";
import { X_ROADS, Z_ROADS, BRIDGE_XS, CROSS_STREETS_Z } from "./config";
import { clamp, damp, lerpAngle, mulberry32, type RayHit } from "./math";
import { groundHeightAt, type WorldData } from "./worldData";
import type { VehicleSystem } from "./vehicles";
import type { PeopleSystem } from "./people";
import type { PlayerSystem } from "./player";
import type { Effects } from "./effects";
import type { SoundEngine } from "./sound";
import type { DialogueSystem } from "./dialogue";
import type { Car } from "./types";

const HEAT_THRESHOLDS = [50, 120, 210, 320, 440];

export class PoliceSystem {
  heat = 0;
  stars = 0;
  evading = false;
  evadeProgress = 0;
  bustedProgress = 0;
  timeSinceSeen = 999;
  lastKnownX = 0;
  lastKnownZ = 0;
  lockdown = false; // mission-scripted lock prevents passive clear until flag removed
  heliActive = false;
  heliHealth = 360;
  sirenProximity = 0;

  readonly group = new THREE.Group();
  private heli = new THREE.Group();
  private rotor!: THREE.Group;
  private tailRotor!: THREE.Group;
  private searchCone!: THREE.Mesh;
  private searchGround!: THREE.Mesh;
  private searchSpot!: THREE.SpotLight;
  private searchTarget = new THREE.Object3D();
  private navRed!: THREE.Mesh;
  private navGreen!: THREE.Mesh;

  private heliX = 0;
  private heliY = 60;
  private heliZ = 0;
  private heliHeading = 0;
  private heliAngle = 0;
  private heliSpawnTimer = 0;
  private heliRespawnTimer = 0;
  private heliCrashing = false;
  private heliCrashVy = 0;
  private heliBurstCd = 1.5;
  private heliSpotsPlayer = false;
  private heliTargetX = 0;
  private heliTargetZ = 0;

  private dispatchTimer = 0;
  private roadblockTimer = 8;
  private footSpawnTimer = 0;
  private time = 0;
  private rng = mulberry32(90021);
  private ray: RayHit = { hit: false, t: 1, x: 0, y: 0, z: 0, nx: 0, ny: 1, nz: 0, boxIndex: -1, tag: "", refId: -1 };
  private losTarget = new THREE.Vector3();
  private tmpV = new THREE.Vector3();

  onBusted?: () => void;
  onDamagePlayer?: (amount: number, fromX: number, fromZ: number) => void;
  onHeliExplode?: (x: number, y: number, z: number) => void;
  onStarsChanged?: (stars: number) => void;

  constructor(
    private world: WorldData,
    private vehicles: VehicleSystem,
    private people: PeopleSystem,
    private player: PlayerSystem,
    private effects: Effects,
    private sound: SoundEngine,
    private dialogue: DialogueSystem,
  ) {
    this.buildHelicopter();
    this.people.onCrime = (sev, x, z, kind) => this.reportCrime(sev, x, z, kind);
  }

  private buildHelicopter(): void {
    const bodyMat = new THREE.MeshStandardMaterial({ color: 0x182235, roughness: 0.38, metalness: 0.45 });
    const whiteMat = new THREE.MeshStandardMaterial({ color: 0xe8eef7, roughness: 0.4, metalness: 0.2 });
    const darkMat = new THREE.MeshStandardMaterial({ color: 0x111318, roughness: 0.5, metalness: 0.6 });
    const glassMat = new THREE.MeshStandardMaterial({ color: 0x1c3d5a, roughness: 0.1, metalness: 0.85, transparent: true, opacity: 0.86 });

    const cabin = new THREE.Mesh(new THREE.SphereGeometry(1.5, 18, 14), bodyMat);
    cabin.scale.set(0.95, 0.92, 1.65);
    const belly = new THREE.Mesh(new THREE.BoxGeometry(2.3, 0.7, 3.4), whiteMat);
    belly.position.set(0, -0.6, 0.1);
    const canopy = new THREE.Mesh(new THREE.SphereGeometry(1.32, 16, 12), glassMat);
    canopy.scale.set(0.86, 0.78, 1.1);
    canopy.position.set(0, 0.22, 1.28);
    const boom = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.46, 5.8, 10), bodyMat);
    boom.rotation.x = Math.PI / 2;
    boom.position.set(0, 0.25, -4.2);
    const fin = new THREE.Mesh(new THREE.BoxGeometry(0.12, 1.5, 0.9), whiteMat);
    fin.position.set(0, 0.95, -6.9);
    const hStab = new THREE.Mesh(new THREE.BoxGeometry(2.2, 0.09, 0.55), bodyMat);
    hStab.position.set(0, 0.25, -5.4);
    this.heli.add(cabin, belly, canopy, boom, fin, hStab);

    // Skids
    for (const sx of [-1.1, 1.1]) {
      const skid = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.07, 4.2, 8), darkMat);
      skid.rotation.x = Math.PI / 2;
      skid.position.set(sx, -1.55, 0.3);
      this.heli.add(skid);
      for (const sz of [-0.8, 1.2]) {
        const strut = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 0.95, 6), darkMat);
        strut.position.set(sx, -1.12, sz);
        this.heli.add(strut);
      }
    }

    // Main rotor
    this.rotor = new THREE.Group();
    const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.3, 0.45, 10), darkMat);
    this.rotor.add(hub);
    for (let i = 0; i < 4; i++) {
      const blade = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.04, 6.4), darkMat);
      blade.position.set(0, 0.18, 3.2);
      const holder = new THREE.Group();
      holder.rotation.y = (i * Math.PI) / 2;
      holder.add(blade);
      this.rotor.add(holder);
    }
    this.rotor.position.set(0, 1.48, 0);
    this.heli.add(this.rotor);

    // Tail rotor
    this.tailRotor = new THREE.Group();
    for (let i = 0; i < 2; i++) {
      const b = new THREE.Mesh(new THREE.BoxGeometry(0.06, 1.5, 0.16), darkMat);
      b.rotation.z = i * Math.PI / 2;
      this.tailRotor.add(b);
    }
    this.tailRotor.position.set(0.32, 0.95, -6.95);
    this.heli.add(this.tailRotor);

    // Searchlight lamp housing
    const lamp = new THREE.Mesh(new THREE.CylinderGeometry(0.28, 0.24, 0.42, 10), darkMat);
    lamp.position.set(0, -1.2, 1.5);
    this.heli.add(lamp);

    // Navigation lights
    this.navRed = new THREE.Mesh(new THREE.SphereGeometry(0.12, 8, 6), new THREE.MeshBasicMaterial({ color: 0xff2a2a, toneMapped: false }));
    this.navRed.position.set(-1.45, 0.1, 0.4);
    this.navGreen = new THREE.Mesh(new THREE.SphereGeometry(0.12, 8, 6), new THREE.MeshBasicMaterial({ color: 0x2aff66, toneMapped: false }));
    this.navGreen.position.set(1.45, 0.1, 0.4);
    this.heli.add(this.navRed, this.navGreen);

    this.heli.traverse((o) => { if (o instanceof THREE.Mesh) o.castShadow = true; });
    this.heli.visible = false;
    this.group.add(this.heli);

    // Searchlight cone (unit height 1, apex at top y=0 -> extends down -1)
    const coneGeo = new THREE.ConeGeometry(1, 1, 24, 1, true);
    coneGeo.translate(0, -0.5, 0);
    const coneMat = new THREE.MeshBasicMaterial({
      color: 0xfff6d6, transparent: true, opacity: 0.13, blending: THREE.AdditiveBlending,
      depthWrite: false, side: THREE.DoubleSide, toneMapped: false,
    });
    this.searchCone = new THREE.Mesh(coneGeo, coneMat);
    this.searchCone.visible = false;
    this.searchCone.frustumCulled = false;

    this.searchGround = new THREE.Mesh(
      new THREE.CircleGeometry(1, 28).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: 0xfff4cc, transparent: true, opacity: 0.22, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }),
    );
    this.searchGround.visible = false;

    this.searchSpot = new THREE.SpotLight(0xfff2cc, 0, 120, 0.34, 0.45, 1.2);
    this.searchSpot.add(this.searchTarget);
    this.searchSpot.target = this.searchTarget;
    this.group.add(this.searchCone, this.searchGround, this.searchSpot);
  }

  // ------------------------------------------------------------------
  // Crime reporting & heat
  // ------------------------------------------------------------------

  reportCrime(severity: number, x: number, z: number, kind = "crime"): void {
    if (this.player.health <= 0) return;
    const loud = severity >= 35 || kind === "explosion" || kind === "gunshot" || kind === "collapse";
    // Witness check: any cop or civilian with line of sight
    let witnessed = false;
    if (!witnessed) {
      for (const c of this.vehicles.cars) {
        if (!c.active || c.ai !== "police") continue;
        if (Math.hypot(c.x - x, c.z - z) < 60 && this.world.footGrid.hasLineOfSight(c.x, c.z, x, z, c.y + 1.6)) {
          witnessed = true; break;
        }
      }
    }
    if (!witnessed) {
      for (let i = 0; i < this.people.peds.length; i++) {
        const p = this.people.peds[i];
        if (!p.active || p.state === "dead" || p.indoorBuilding >= 0) continue;
        const r = p.kind === "cop" ? 58 : 30;
        if (Math.hypot(p.x - x, p.z - z) < r && this.world.footGrid.hasLineOfSight(p.x, p.z, x, z, p.y + 1.5)) {
          witnessed = true;
          // Panic nearby witnesses
          if (p.kind === "civ") this.people.panicArea(p.x, p.z, 18);
          break;
        }
      }
    }

    let gain = severity * (witnessed ? 1 : loud ? 0.72 : 0.3);
    if (gain <= 0.5) return;
    // Diminishing returns for spamming tiny crimes at 5 stars
    if (this.stars >= 4 && severity < 40) gain *= 0.55;
    const prevStars = this.stars;
    this.heat = clamp(this.heat + gain, 0, 540);
    this.updateStarsFromHeat();
    if (this.heat > 0) {
      if (witnessed || this.timeSinceSeen < 3) {
        this.lastKnownX = x;
        this.lastKnownZ = z;
      }
      this.timeSinceSeen = witnessed ? 0 : Math.min(this.timeSinceSeen, 2.5);
      if (this.stars > prevStars && this.stars >= 2) {
        this.dialogue.speakById("pol_" + (1 + Math.floor(this.rng() * 6)), { priority: 4, cooldownMs: 14000 });
      }
    }
  }

  /** Script mission forced heat (e.g., 3 stars) */
  setStars(stars: number, lockHeat = false): void {
    const s = clamp(Math.round(stars), 0, 5);
    const prev = this.stars;
    this.heat = s === 0 ? 0 : HEAT_THRESHOLDS[s - 1] + 12;
    this.stars = s;
    this.lockdown = lockHeat && s > 0;
    this.timeSinceSeen = s > 0 ? 0 : 999;
    this.lastKnownX = this.player.x;
    this.lastKnownZ = this.player.z;
    if (s !== prev) this.onStarsChanged?.(s);
  }

  clearHeat(): void {
    const prev = this.stars;
    this.heat = 0;
    this.stars = 0;
    this.lockdown = false;
    this.evading = false;
    this.evadeProgress = 0;
    this.bustedProgress = 0;
    this.timeSinceSeen = 999;
    // Release police pursuers to ambient traffic / despawn
    for (const c of this.vehicles.cars) {
      if (!c.active || c.ai !== "police") continue;
      if (c.missionTag === "polBlock" || Math.hypot(c.x - this.player.x, c.z - this.player.z) > 45) {
        this.vehicles.releaseCar(c);
      } else {
        c.ai = "traffic";
        c.missionTag = "";
        c.hasDriver = true;
      }
    }
    for (let i = 0; i < this.people.peds.length; i++) {
      const p = this.people.peds[i];
      if (p.active && p.kind === "cop") {
        p.active = false;
      }
    }
    if (prev > 0) this.onStarsChanged?.(0);
  }

  private updateStarsFromHeat(): void {
    let s = 0;
    for (let i = 0; i < HEAT_THRESHOLDS.length; i++) if (this.heat >= HEAT_THRESHOLDS[i]) s = i + 1;
    if (s !== this.stars) {
      this.stars = s;
      this.onStarsChanged?.(s);
    }
  }

  // ------------------------------------------------------------------
  // Fixed-step simulation
  // ------------------------------------------------------------------

  update(dt: number, playing: boolean): void {
    this.time += dt;
    const px = this.player.x, pz = this.player.z, py = this.player.y;
    const inside = this.player.insideBuildingName !== "";

    // Track visibility from ground police
    let seen = false;
    let nearestCopDist = 9999;
    let closeCopPressure = 0;

    for (const c of this.vehicles.cars) {
      if (!c.active || c.ai !== "police") continue;
      const d = Math.hypot(c.x - px, c.z - pz);
      nearestCopDist = Math.min(nearestCopDist, d);
      const copSightRange = inside ? 8.0 : 62;
      if (d < copSightRange && (!inside || d < 8.0)) {
        if (this.world.footGrid.hasLineOfSight(c.x, c.z, px, pz, c.y + 1.4)) {
          seen = true;
          this.lastKnownX = px; this.lastKnownZ = pz;
        }
      }
      // Cop car pressure for Busted when player slow/near
      const pSpeed = this.player.inCar ? Math.hypot(this.vehicles.playerCar!.vx, this.vehicles.playerCar!.vz) : Math.hypot(this.player.vx, this.player.vz);
      if (d < 11 && pSpeed < 4.5 && !inside) closeCopPressure += (11 - d) / 11;
    }

    // Foot officers sight & proximity arrest
    for (let i = 0; i < this.people.peds.length; i++) {
      const p = this.people.peds[i];
      if (!p.active || p.kind !== "cop" || p.state === "dead" || p.ragdoll > 0.4) continue;
      const d = Math.hypot(p.x - px, p.z - pz);
      nearestCopDist = Math.min(nearestCopDist, d);
      const hasLos = d < (inside ? 9.0 : 48) && this.world.footGrid.hasLineOfSight(p.x, p.z, px, pz, p.y + 1.55);
      if (hasLos) {
        seen = true;
        this.lastKnownX = px; this.lastKnownZ = pz;
        if (d < 7.5) {
          const pSpeed = this.player.inCar ? Math.hypot(this.vehicles.playerCar!.vx, this.vehicles.playerCar!.vz) : Math.hypot(this.player.vx, this.player.vz);
          if (pSpeed < 5.5 || d < 3.2) closeCopPressure += 1.2 * (1 - d / 9);
        }
      }
    }

    // Helicopter update
    this.updateHelicopter(dt, playing);
    if (this.heliActive && !this.heliCrashing && this.heliSpotsPlayer) {
      seen = true;
      this.lastKnownX = this.heliTargetX;
      this.lastKnownZ = this.heliTargetZ;
    }

    if (this.stars > 0) {
      // Update pursuit destinations of existing police cruisers (chase when seen, converge on last known when lost)
      for (const c of this.vehicles.cars) {
        if (!c.active || c.ai !== "police" || c === this.vehicles.playerCar) continue;
        if (c.missionTag === "polBlock") continue;
        const knowWhere = this.timeSinceSeen < 3.5;
        c.tx = knowWhere ? px : this.lastKnownX;
        c.tz = knowWhere ? pz : this.lastKnownZ;
        c.missionTag = (knowWhere && !this.player.inCar) ? "polFoot" : "";
      }

      if (seen) {
        this.timeSinceSeen = 0;
        this.evading = false;
        this.evadeProgress = 0;
      } else {
        this.timeSinceSeen += dt;
        const required = 7 + this.stars * 3.2;
        this.evading = this.timeSinceSeen > 3.0;
        this.evadeProgress = clamp(this.timeSinceSeen / required, 0, 1);
        if (!this.lockdown && this.timeSinceSeen > 3.5) {
          // Heat decays down to next threshold; evade bar completes then drops a star
          this.heat -= (7 + this.stars * 3.5) * dt;
          if (this.timeSinceSeen >= required) {
            // Drop one star and reset timer toward next threshold
            this.heat = Math.max(0, (this.stars >= 2 ? HEAT_THRESHOLDS[this.stars - 2] : 0) - 6);
            this.timeSinceSeen = 3.0;
            this.updateStarsFromHeat();
            this.evadeProgress = 0;
          }
        }
      }

      // Busted progress
      if (closeCopPressure > 0.4 && this.player.health > 0) {
        this.bustedProgress = clamp(this.bustedProgress + closeCopPressure * 0.34 * dt, 0, 1);
        if (this.bustedProgress >= 1 && playing) {
          this.bustedProgress = 0;
          this.onBusted?.();
        }
      } else {
        this.bustedProgress = Math.max(0, this.bustedProgress - dt * 0.55);
      }

      // Dispatch police cars
      this.dispatchTimer -= dt;
      if (this.dispatchTimer <= 0) {
        this.dispatchTimer = 2.2;
        this.maintainPoliceCars();
      }

      // Deploy foot officers from nearby stopped police cars
      this.footSpawnTimer -= dt;
      if (this.footSpawnTimer <= 0) {
        this.footSpawnTimer = 2.4;
        this.deployFootOfficers();
      }

      // Roadblocks at 4+
      if (this.stars >= 4) {
        this.roadblockTimer -= dt;
        if (this.roadblockTimer <= 0) {
          this.roadblockTimer = 16;
          this.spawnRoadblock();
        }
      }
    } else {
      this.evading = false;
      this.evadeProgress = 0;
      this.bustedProgress = Math.max(0, this.bustedProgress - dt * 0.8);
    }

    this.sirenProximity = this.stars > 0 ? clamp(1 - (nearestCopDist - 12) / 90, 0, 1) : 0;
  }

  private maintainPoliceCars(): void {
    const desired = [0, 2, 4, 6, 9, 11][this.stars];
    let count = 0;
    for (const c of this.vehicles.cars) {
      if (c.active && c.ai === "police" && c !== this.vehicles.playerCar) count++;
    }
    // Release excess roadblocks or distant units
    for (const c of this.vehicles.cars) {
      if (!c.active || c.ai !== "police" || c === this.vehicles.playerCar) continue;
      const d = Math.hypot(c.x - this.player.x, c.z - this.player.z);
      if (d > 230 || (count > desired && c.missionTag === "polBlock")) {
        this.vehicles.releaseCar(c);
        count--;
      }
    }
    for (let n = count; n < desired; n++) {
      this.spawnPoliceUnitNearPlayer(false);
    }
  }

  private spawnPoliceUnitNearPlayer(roadblock: boolean): Car | null {
    const px = this.player.x, pz = this.player.z;
    for (let tries = 0; tries < 24; tries++) {
      const ang = this.rng() * Math.PI * 2;
      const dist = roadblock ? 80 : 62 + this.rng() * 45;
      let x = px + Math.cos(ang) * dist;
      let z = pz + Math.sin(ang) * dist;
      // Snap to nearest road line so cars spawn cleanly on lanes
      const useXRoad = this.rng() < 0.5;
      if (useXRoad) {
        let best = X_ROADS[0] as number, bd = 1e9;
        for (const r of X_ROADS) { const dd = Math.abs(r - x); if (dd < bd) { bd = dd; best = r; } }
        if (z < -222) {
          let b2 = BRIDGE_XS[0] as number, bd2 = 1e9;
          for (const r of BRIDGE_XS) { const dd = Math.abs(r - x); if (dd < bd2) { bd2 = dd; b2 = r; } }
          best = b2;
        }
        x = best + (this.rng() < 0.5 ? 3.4 : -3.4);
        z = clamp(z, -326, 198);
      } else {
        let best = Z_ROADS[0] as number, bd = 1e9;
        const list = z < -222 ? CROSS_STREETS_Z : Z_ROADS;
        for (const r of list) { const dd = Math.abs(r - z); if (dd < bd) { bd = dd; best = r; } }
        z = best + (this.rng() < 0.5 ? 3.4 : -3.4);
        x = clamp(x, -192, 192);
      }
      if (x < -198 || x > 200) continue;
      if (groundHeightAt(x, z, this.world) < -1) continue;
      if (this.world.carGrid.raycast3D) {
        // Check road clear of walls
        this.ray.hit = false;
        if (this.world.carGrid.raycast3D(x, 1, z, x + 0.1, 1, z, this.ray)) continue;
      }
      const tx = roadblock ? px : this.lastKnownX;
      const tz = roadblock ? pz : this.lastKnownZ;
      const heading = Math.atan2(tx - x, tz - z);
      const car = this.vehicles.spawnPoliceCar(x, z, heading);
      if (!car) continue;
      car.tx = roadblock ? x + Math.cos(heading) * 3 : tx;
      car.tz = roadblock ? z - Math.sin(heading) * 3 : tz;
      if (roadblock) {
        car.heading = heading + Math.PI / 2;
        car.pheading = car.heading;
        car.missionTag = "polBlock";
        car.vx = 0; car.vz = 0;
      } else {
        car.missionTag = "polFoot";
      }
      return car;
    }
    return null;
  }

  private deployFootOfficers(): void {
    const maxCops = Math.min(12, 1 + this.stars * 2);
    if (this.people.activeCopFootCount >= maxCops) {
      // Despawn far foot cops when over budget
      for (let i = 64; i < this.people.peds.length; i++) {
        const p = this.people.peds[i];
        if (p.active && p.kind === "cop" && Math.hypot(p.x - this.player.x, p.z - this.player.z) > 65) {
          p.active = false;
          break;
        }
      }
      return;
    }
    const tx = this.timeSinceSeen < 8 ? this.player.x : this.lastKnownX;
    const tz = this.timeSinceSeen < 8 ? this.player.z : this.lastKnownZ;
    for (const c of this.vehicles.cars) {
      if (!c.active || c.ai !== "police") continue;
      if (c.missionTag === "polBlock") continue;
      const dp = Math.hypot(c.x - tx, c.z - tz);
      if (dp < 42) {
        const rx = -Math.cos(c.heading), rz = Math.sin(c.heading);
        const side = this.rng() < 0.5 ? 1 : -1;
        const ox = c.x + rx * 2.8 * side, oz = c.z + rz * 2.8 * side;
        if (groundHeightAt(ox, oz, this.world) > -0.8) {
          this.people.spawnCopFoot(ox, oz);
          return;
        }
      }
    }
  }

  private spawnRoadblock(): void {
    // Place 3 cars ahead along player's travel direction on nearest road
    const px = this.player.x, pz = this.player.z;
    let fx = 0, fz = -1;
    if (this.player.inCar && this.vehicles.playerCar) {
      fx = Math.sin(this.vehicles.playerCar.heading); fz = Math.cos(this.vehicles.playerCar.heading);
    } else {
      fx = -Math.sin(this.player.camYaw); fz = -Math.cos(this.player.camYaw);
    }
    const aheadX = px + fx * 78, aheadZ = pz + fz * 78;
    if (Math.abs(aheadX) > 196 || aheadZ > 196 || aheadZ < -196) return;
    for (const off of [-5.5, 0, 5.5]) {
      const rx = -fz, rz = fx;
      const x = aheadX + rx * off, z = aheadZ + rz * off;
      if (this.world.carGrid.raycast3D(x, 1, z, x, 1, z + 0.05, this.ray) && this.ray.hit) continue;
      const c = this.vehicles.spawnPoliceCar(x, z, Math.atan2(fx, fz) + Math.PI / 2);
      if (c) {
        c.missionTag = "polBlock";
        c.tx = x; c.tz = z;
        c.vx = 0; c.vz = 0;
        c.hasDriver = false; // officer outside behind block
        this.people.spawnCopFoot(x + rx * 2, z + rz * 2);
      }
    }
  }

  private updateHelicopter(dt: number, playing: boolean): void {
    const wantHeli = this.stars >= 3;
    if (this.heliCrashing) {
      this.heliCrashVy -= 14 * dt;
      this.heliY += this.heliCrashVy * dt;
      this.heliAngle += dt * 5.5;
      this.heliHeading += dt * 2.4;
      this.heliX += Math.sin(this.heliHeading) * 12 * dt;
      this.heliZ += Math.cos(this.heliHeading) * 12 * dt;
      this.heli.position.set(this.heliX, this.heliY, this.heliZ);
      this.heli.rotation.set(0.4, this.heliHeading, Math.sin(this.time * 9) * 0.35);
      this.rotor.rotation.y += dt * 18;
      this.effects.smoke(this.heliX, this.heliY, this.heliZ, 0.1, 3.2);
      this.effects.fire(this.heliX, this.heliY - 0.5, this.heliZ, 2.0);
      this.searchCone.visible = false;
      this.searchGround.visible = false;
      this.searchSpot.intensity = 0;
      const gy = groundHeightAt(this.heliX, this.heliZ, this.world);
      if (this.heliY <= gy + 1.2) {
        this.heliCrashing = false;
        this.heliActive = false;
        this.heli.visible = false;
        this.heliRespawnTimer = 28;
        this.onHeliExplode?.(this.heliX, gy + 1, this.heliZ);
      }
      return;
    }

    if (!wantHeli) {
      if (this.heliActive) {
        // Fly away off map
        this.heliY += dt * 12;
        this.heliX += dt * 40;
        this.heli.position.set(this.heliX, this.heliY, this.heliZ);
        this.searchCone.visible = false;
        this.searchGround.visible = false;
        this.searchSpot.intensity = 0;
        if (this.heliY > 150) {
          this.heliActive = false;
          this.heli.visible = false;
        }
      }
      this.heliSpawnTimer = 14;
      return;
    }

    if (!this.heliActive) {
      this.heliRespawnTimer = Math.max(0, this.heliRespawnTimer - dt);
      if (this.heliRespawnTimer > 0) return;
      this.heliSpawnTimer -= dt;
      if (this.heliSpawnTimer > 0) return;
      this.heliActive = true;
      this.heliHealth = 360;
      this.heliCrashing = false;
      this.heli.visible = true;
      this.heliAngle = this.rng() * Math.PI * 2;
      this.heliX = this.player.x + Math.cos(this.heliAngle) * 90;
      this.heliZ = this.player.z + Math.sin(this.heliAngle) * 90;
      this.heliY = 85;
    }

    // Orbit around player (or last known position)
    const orbitR = 26;
    this.heliAngle += dt * (0.34 + this.stars * 0.025);
    const targetOrbitX = this.player.x + Math.cos(this.heliAngle) * orbitR;
    const targetOrbitZ = this.player.z + Math.sin(this.heliAngle) * orbitR;
    const groundBelow = groundHeightAt(this.heliX, this.heliZ, this.world);
    const targetY = Math.max(groundBelow, this.player.y) + 38;
    this.heliX = damp(this.heliX, targetOrbitX, 1.8, dt);
    this.heliZ = damp(this.heliZ, targetOrbitZ, 1.8, dt);
    this.heliY = damp(this.heliY, targetY, 1.6, dt);

    const tx = targetOrbitX - this.heliX, tz = targetOrbitZ - this.heliZ;
    if (Math.hypot(tx, tz) > 0.5) this.heliHeading = lerpAngle(this.heliHeading, Math.atan2(tx, tz), dt * 2.5);

    this.heli.position.set(this.heliX, this.heliY, this.heliZ);
    this.heli.rotation.set(0.12, this.heliHeading, -0.18);
    this.rotor.rotation.y += dt * 42;
    this.tailRotor.rotation.x += dt * 55;

    const blink = Math.sin(this.time * 7) > 0;
    (this.navRed.material as THREE.MeshBasicMaterial).color.setHex(blink ? 0xff2222 : 0x330808);
    (this.navGreen.material as THREE.MeshBasicMaterial).color.setHex(!blink ? 0x22ff66 : 0x083314);

    // Searchlight target: player if heli has LOS & player outside, else last known area sweep
    const insideNow = this.player.insideBuildingName !== "";
    const hasLos = this.world.footGrid.raycast3D(this.heliX, this.heliY - 1.4, this.heliZ, this.player.x, this.player.y + 1.0, this.player.z, this.ray) === false
      || this.ray.t > 0.93;
    if (hasLos && !insideNow && this.player.insideBuildingName === "" && this.player.health > 0) {
      // Searchlight tracks with lag — fast cars & dashes can outrun the beam!
      this.heliTargetX = damp(this.heliTargetX, this.player.x + this.player.vx * 0.2, 2.6, dt);
      this.heliTargetZ = damp(this.heliTargetZ, this.player.z + this.player.vz * 0.2, 2.6, dt);
    } else {
      this.heliTargetX = damp(this.heliTargetX, this.lastKnownX + Math.cos(this.time * 1.3) * 10, 1.8, dt);
      this.heliTargetZ = damp(this.heliTargetZ, this.lastKnownZ + Math.sin(this.time * 1.1) * 10, 1.8, dt);
    }
    const ty = groundHeightAt(this.heliTargetX, this.heliTargetZ, this.world);
    const dx = this.heliTargetX - this.heliX, dy = ty - (this.heliY - 1.3), dz = this.heliTargetZ - this.heliZ;
    const len = Math.hypot(dx, dy, dz) || 1;
    const radiusAtGround = len * Math.tan(0.16);

    this.searchCone.visible = true;
    this.searchGround.visible = true;
    this.searchCone.position.set(this.heliX, this.heliY - 1.3, this.heliZ);
    // Orient cone -Y axis along (dx, dy, dz)
    this.tmpV.set(dx / len, dy / len, dz / len);
    this.searchCone.quaternion.setFromUnitVectors(new THREE.Vector3(0, -1, 0), this.tmpV);
    this.searchCone.scale.set(radiusAtGround, len, radiusAtGround);
    this.searchGround.position.set(this.heliTargetX, ty + 0.12, this.heliTargetZ);
    this.searchGround.scale.set(radiusAtGround, 1, radiusAtGround);
    this.searchSpot.position.set(this.heliX, this.heliY - 1.3, this.heliZ);
    this.searchTarget.position.set(0, 0, 0);
    this.searchTarget.position.set(dx, dy, dz);
    this.searchSpot.intensity = 65;

    // Does searchlight actually illuminate player?
    const distToSpot = Math.hypot(this.player.x - this.heliTargetX, this.player.z - this.heliTargetZ);
    this.heliSpotsPlayer = distToSpot < radiusAtGround * 0.95 && hasLos && !insideNow && this.player.insideBuildingName === "";

    // Sniper/gunner fire at 4+ stars
    if (playing && this.stars >= 4 && this.heliSpotsPlayer) {
      this.heliBurstCd -= dt;
      if (this.heliBurstCd <= 0) {
        this.heliBurstCd = this.stars >= 5 ? 0.22 : 0.32;
        const mx = this.heliX, my = this.heliY - 1.2, mz = this.heliZ;
        const hit = this.rng() < 0.42;
        const ex = this.player.x + (hit ? 0 : (this.rng() - 0.5) * 4);
        const ez = this.player.z + (hit ? 0 : (this.rng() - 0.5) * 4);
        const ey = this.player.y + (this.player.inCar ? 0.9 : 1.1);
        this.effects.addBolt(mx, my, mz, ex, ey, ez, 0xffd166, 0.09, 0.11, 3);
        this.sound.shoot("smg");
        if (hit) this.onDamagePlayer?.(this.player.inCar ? 3.5 : 6, mx, mz);
        else this.effects.sparks(ex, ey, ez, 0, 1, 0, 5);
      }
    }
  }

  forceHeliNow(): void {
    this.heliSpawnTimer = 0;
    this.heliRespawnTimer = 0;
  }

  blastHelicopter(x: number, y: number, z: number, radius: number, dmg: number): void {
    if (!this.heliActive || this.heliCrashing) return;
    const d = Math.hypot(this.heliX - x, this.heliY - y, this.heliZ - z);
    if (d < radius) this.damageHelicopter(dmg * (1 - d / (radius + 1)));
  }

  damageHelicopter(dmg: number): boolean {
    if (!this.heliActive || this.heliCrashing) return false;
    this.heliHealth -= dmg;
    this.effects.sparks(this.heliX, this.heliY, this.heliZ, 0, 1, 0, 10);
    if (this.heliHealth <= 0) {
      this.heliCrashing = true;
      this.heliCrashVy = 2;
      this.dialogue.speakById("pol_4", { priority: 4, cooldownMs: 5000 });
      return true;
    }
    return false;
  }

  /** Raycast hit test against helicopter (for player shots & powers). */
  raycastHelicopter(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, maxDist: number): number | null {
    if (!this.heliActive || this.heliCrashing) return null;
    const lx = this.heliX - ox, ly = this.heliY - oy, lz = this.heliZ - oz;
    const tca = lx * dx + ly * dy + lz * dz;
    if (tca < 0 || tca > maxDist) return null;
    const d2 = lx * lx + ly * ly + lz * lz - tca * tca;
    const r = 3.2;
    if (d2 > r * r) return null;
    return tca - Math.sqrt(r * r - d2);
  }

  updateRender(alpha: number): void {
    void alpha;
    void lerpAngle;
  }

  dispose(): void {
    this.group.traverse((o) => {
      if (o instanceof THREE.Mesh) {
        o.geometry.dispose();
        if (Array.isArray(o.material)) o.material.forEach((m) => m.dispose()); else o.material.dispose();
      }
    });
  }
}


