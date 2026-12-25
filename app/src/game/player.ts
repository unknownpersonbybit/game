import * as THREE from "three";
import { clamp, damp, lerp, wrapAngle, lerpAngle, type RayHit } from "./math";
import { computeHumanoid, advanceGait, createHumanoidPartGeometry, P, PART_COUNT, type HumanoidMotion } from "./humanoid";
import { groundHeightAt, isInWater, districtAt, type WorldData } from "./worldData";
import { WORLD } from "./config";
import type { Input } from "./input";
import type { SoundEngine } from "./sound";
import type { Effects } from "./effects";
import type { Buildings } from "./buildings";
import type { VehicleSystem } from "./vehicles";
import type { Car, Boat } from "./types";

export function camYawForHeading(h: number): number {
  return wrapAngle(h + Math.PI);
}

export function headingForCamYaw(camYaw: number): number {
  return wrapAngle(camYaw + Math.PI);
}

function makePart(geo: THREE.BufferGeometry, color: number, rough = 0.65, metal = 0.05): THREE.Mesh {
  const m = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color, roughness: rough, metalness: metal }));
  m.castShadow = true;
  m.receiveShadow = true;
  m.matrixAutoUpdate = false;
  return m;
}

export class PlayerSystem {
  x = 0;
  y = 0;
  z = 0;
  px = 0;
  py = 0;
  pz = 0;
  vx = 0;
  vy = 0;
  vz = 0;
  heading = Math.PI;
  pheading = Math.PI;
  grounded = true;
  swimming = false;
  crouch = 0;
  sprinting = false;
  jumpCount = 0;
  health = 100;
  maxHealth = 100;
  armor = 0;
  nitro = 100;
  ce = 100;
  maxCe = 100;
  ceRegen = 6.5;
  ammoReserve = { pistol: Infinity, smg: 240, shotgun: 48 } as Record<string, number>;

  camYaw = 0;
  camPitch = 0.24;
  camDistPreset = 1;
  camShake = 0;
  aimAmount = 0;
  aimPitch = 0;
  recoil = 0;
  meleeT = 0;
  meleeKind = 1;
  meleeComboStep = 0;
  meleeHitDone = false;
  clap = 0;
  phase = 0;
  speed = 0;
  lastDamageTime = -99;
  time = 0;
  invulnTimer = 0;
  ragdoll = 0;
  bodyPitch = 0;
  bodyRoll = 0;

  group = new THREE.Group();
  private parts: THREE.Mesh[] = [];
  private gunGroup = new THREE.Group();
  private pistolMesh: THREE.Mesh;
  private smgMesh: THREE.Mesh;
  private shotgunMesh: THREE.Mesh;
  private glowBand: THREE.Mesh;
  private mats = new Float32Array(PART_COUNT * 16);
  private tmpM = new THREE.Matrix4();
  private localM = new THREE.Matrix4();
  private motion: HumanoidMotion = {
    heading: Math.PI, phase: 0, speed: 0, moveLat: 0, crouch: 0, airborne: false,
    aim: 0, aimPitch: 0, recoil: 0, meleeT: 0, meleeKind: 1, ragdoll: 0,
    bodyPitch: 0, bodyRoll: 0, stun: 0, flee: 0, clap: 0, talk: 0, sit: 0, scale: 1.04, seed: 3.7,
  };

  private res = { x: 0, z: 0, hit: false, nx: 0, nz: 0, depth: 0 };
  private ray: RayHit = { hit: false, t: 1, x: 0, y: 0, z: 0, nx: 0, ny: 1, nz: 0, boxIndex: -1, tag: "", refId: -1 };
  private camPos = new THREE.Vector3();
  private camTarget = new THREE.Vector3();
  private lookDir = new THREE.Vector3(0, 0, -1);
  private smoothCamPos = new THREE.Vector3(-188, 4, 56);
  private smoothPivot = new THREE.Vector3(-188, 1.6, 46);
  private camInit = false;
  private camLookIdle = 10;

  // Hooks wired by Game
  onRequestInteract?: () => void;
  onMeleeStrike?: (x: number, y: number, z: number, dirX: number, dirZ: number, kind: number, comboStep: number) => void;
  onTakeDamage?: (amount: number, fromX: number, fromZ: number) => void;
  onEnterCar?: (car: Car) => void;
  onEnterBoat?: (b: Boat) => void;
  onExitVehicle?: () => void;
  onDeath?: () => void;

  constructor(
    private world: WorldData,
    private input: Input,
    private sound: SoundEngine,
    private effects: Effects,
    private buildings: Buildings,
    private vehicles: VehicleSystem,
  ) {
    // Detailed outfit: crimson-lined street jacket over dark tee, chain, shades, sneakers
    for (let i = 0; i < PART_COUNT; i++) {
      this.parts.push(makePart(createHumanoidPartGeometry(i), 0xffffff));
    }
    const skin = 0xc68c63, jacket = 0x2d3f78, jacketDark = 0x22315e, tee = 0xf0ece2, pants = 0x262d42, hair = 0x1b1524, shoe = 0xf5f5f7;
    const colorOf = (i: number) => {
      switch (i) {
        case P.PELVIS: return pants;
        case P.CHEST: return jacket;
        case P.HEAD: return skin;
        case P.HAIR: return hair;
        case P.NECK: case P.EAR_L: case P.EAR_R: case P.NOSE: return skin;
        case P.EYE_L: case P.EYE_R: return 0xe9e5db;
        case P.IRIS_L: case P.IRIS_R: case P.MOUTH: return 0x251b18;
        case P.UARM_L: case P.UARM_R: return jacket;
        case P.FARM_L: case P.FARM_R: return skin;
        case P.THIGH_L: case P.THIGH_R: return pants;
        case P.SHIN_L: case P.SHIN_R: return pants;
        case P.SHOE_L: case P.SHOE_R: return shoe;
        default: return tee;
      }
    };
    for (let i = 0; i < PART_COUNT; i++) {
      const m = this.parts[i];
      (m.material as THREE.MeshStandardMaterial).color.setHex(colorOf(i));
      this.group.add(m);
    }
    // Gold chain on chest
    const chain = new THREE.Mesh(new THREE.TorusGeometry(0.13, 0.016, 6, 18), new THREE.MeshStandardMaterial({ color: 0xf5c542, roughness: 0.25, metalness: 0.9 }));
    chain.rotation.x = Math.PI * 0.42;
    chain.position.set(0, 0.18, 0.115);
    const chainHolder = new THREE.Group();
    chainHolder.add(chain);
    // Jacket collar & inner tee V
    const teeV = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.3, 0.03), new THREE.MeshStandardMaterial({ color: tee, roughness: 0.8 }));
    teeV.position.set(0, 0.1, 0.126);
    const collarL = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.22, 0.04), new THREE.MeshStandardMaterial({ color: 0xa31621, roughness: 0.6 }));
    collarL.position.set(0.085, 0.12, 0.13);
    collarL.rotation.z = -0.22;
    const collarR = collarL.clone();
    collarR.position.x = -0.085;
    collarR.rotation.z = 0.22;
    chainHolder.add(teeV, collarL, collarR);
    this.group.add(chainHolder);
    this.chestExtra = chainHolder;

    // Shades on head
    const shades = new THREE.Group();
    const sMat = new THREE.MeshStandardMaterial({ color: 0x0b0d12, roughness: 0.15, metalness: 0.6 });
    const lensL = new THREE.Mesh(new THREE.BoxGeometry(0.085, 0.048, 0.02), sMat);
    lensL.position.set(0.052, 0.02, 0.124);
    const lensR = lensL.clone(); lensR.position.x = -0.052;
    const bridge = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.012, 0.02), sMat);
    bridge.position.set(0, 0.024, 0.124);
    shades.add(lensL, lensR, bridge);
    this.group.add(shades);
    this.headExtra = shades;

    // Gun attached to right forearm
    this.pistolMesh = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.12, 0.26), new THREE.MeshStandardMaterial({ color: 0x22252d, metalness: 0.8, roughness: 0.3 }));
    this.smgMesh = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.16, 0.56), new THREE.MeshStandardMaterial({ color: 0x191b22, metalness: 0.7, roughness: 0.35 }));
    this.shotgunMesh = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.1, 0.86), new THREE.MeshStandardMaterial({ color: 0x3a2618, metalness: 0.4, roughness: 0.5 }));
    this.gunGroup.add(this.pistolMesh, this.smgMesh, this.shotgunMesh);
    this.gunGroup.matrixAutoUpdate = false;
    this.group.add(this.gunGroup);

    // Stylized hair quiff & fringe on top of base hair block
    const hairMat = new THREE.MeshStandardMaterial({ color: 0x1b1524, roughness: 0.72 });
    const quiff = new THREE.Mesh(new THREE.BoxGeometry(0.21, 0.075, 0.2), hairMat);
    quiff.position.set(0, 0.115, 0.02);
    const fringe = new THREE.Mesh(new THREE.BoxGeometry(0.23, 0.07, 0.07), hairMat);
    fringe.position.set(0.02, 0.065, 0.112);
    fringe.rotation.z = -0.12;
    this.headExtra.add(quiff, fringe);

    // Jujutsu High style back crest on jacket back
    const crestGroup = new THREE.Group();
    const ring = new THREE.Mesh(new THREE.CylinderGeometry(0.115, 0.115, 0.016, 20).rotateX(Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0xc99a3c, metalness: 0.7, roughness: 0.3 }));
    const inner = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.09, 0.02, 20).rotateX(Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0xa31621, roughness: 0.5 }));
    crestGroup.add(ring, inner);
    crestGroup.position.set(0, 0.08, -0.128);
    crestGroup.rotation.y = Math.PI;
    this.chestExtra.add(crestGroup);

    // Subtle cursed energy waist band (glows brighter with CE)
    this.glowBand = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.035, 0.24), new THREE.MeshBasicMaterial({ color: 0x9d4edd, toneMapped: false, transparent: true, opacity: 0.0 }));
    this.group.add(this.glowBand);
  }

  private chestExtra: THREE.Group;
  private headExtra: THREE.Group;
  currentWeaponModel: "pistol" | "smg" | "shotgun" | "none" = "none";

  resetToStart(x?: number, z?: number, heading?: number): void {
    this.x = x ?? this.world.startPlayer.x;
    this.z = z ?? this.world.startPlayer.z;
    this.heading = heading ?? this.world.startPlayer.heading;
    this.pheading = this.heading;
    this.camYaw = camYawForHeading(this.heading);
    this.camPitch = 0.22;
    this.y = groundHeightAt(this.x, this.z, this.world);
    this.px = this.x; this.py = this.y; this.pz = this.z;
    this.vx = 0; this.vy = 0; this.vz = 0;
    this.health = this.maxHealth;
    this.armor = Math.max(this.armor, 0);
    this.nitro = 100;
    this.ce = this.maxCe;
    this.swimming = false;
    this.ragdoll = 0;
    this.invulnTimer = 2.0;
    this.meleeT = 0;
    this.camInit = false;
  }

  get inCar(): boolean { return this.vehicles.playerCar !== null; }
  get inBoat(): boolean { return this.vehicles.playerBoat !== null; }
  get inVehicle(): boolean { return this.inCar || this.inBoat; }

  /** World position of torso / aim origin */
  eyePosition(out: THREE.Vector3): THREE.Vector3 {
    const v = this.vehicles.playerCar;
    if (v) return out.set(v.x, v.y + 1.25, v.z);
    const b = this.vehicles.playerBoat;
    if (b) return out.set(b.x, b.y + 1.45, b.z);
    return out.set(this.x, this.y + (this.crouch > 0.5 ? 1.05 : 1.58), this.z);
  }

  /** Camera look direction unit vector */
  getLookDir(out: THREE.Vector3): THREE.Vector3 {
    const cp = Math.cos(this.camPitch);
    return out.set(-Math.sin(this.camYaw) * cp, -Math.sin(this.camPitch), -Math.cos(this.camYaw) * cp).normalize();
  }

  applyDamage(amount: number, fromX = this.x, fromZ = this.z): void {
    if (this.invulnTimer > 0 || amount <= 0) return;
    let rem = amount;
    if (this.armor > 0) {
      const absorbed = Math.min(this.armor, rem * 0.72);
      this.armor -= absorbed;
      rem -= absorbed;
    }
    this.health = Math.max(0, this.health - rem);
    this.lastDamageTime = this.time;
    this.camShake = Math.min(1, this.camShake + amount * 0.014);
    // Knockback nudge
    const dx = this.x - fromX, dz = this.z - fromZ;
    const d = Math.hypot(dx, dz) || 1;
    if (!this.inVehicle) {
      this.vx += (dx / d) * Math.min(8, amount * 0.16);
      this.vz += (dz / d) * Math.min(8, amount * 0.16);
    }
    this.onTakeDamage?.(amount, fromX, fromZ);
    if (this.health <= 0) this.onDeath?.();
  }

  heal(amount: number): void {
    this.health = Math.min(this.maxHealth, this.health + amount);
  }

  addCrimeCashPenalty(cost: number): number {
    return cost;
  }

  enterOrExitVehicle(): void {
    if (this.vehicles.playerCar) {
      this.exitCar();
      return;
    }
    if (this.vehicles.playerBoat) {
      this.exitBoat();
      return;
    }
    // Prefer boat if very close and nearer than cars
    const b = this.vehicles.nearestBoat(this.x, this.z, 6.5);
    const c = this.vehicles.nearestCar(this.x, this.z, 6.0, (car) => car.ai !== "race" || true);
    if (b && (!c || Math.hypot(b.x - this.x, b.z - this.z) < Math.hypot(c.x - this.x, c.z - this.z) - 1.2)) {
      this.vehicles.enterBoatForPlayer(b);
      this.sound.ui();
      this.onEnterBoat?.(b);
      return;
    }
    if (c) {
      this.vehicles.claimCarForPlayer(c);
      this.heading = c.heading;
      this.camYaw = camYawForHeading(c.heading);
      this.camPitch = 0.2;
      this.sound.ui();
      this.onEnterCar?.(c);
    }
  }

  exitCar(): void {
    const c = this.vehicles.playerCar;
    if (!c) return;
    this.vehicles.releasePlayerCar();
    const rx = -Math.cos(c.heading), rz = Math.sin(c.heading);
    // Try left door first, then right
    for (const side of [1, -1]) {
      const tx = c.x + rx * 2.3 * side, tz = c.z + rz * 2.3 * side;
      this.res.hit = false;
      this.world.footGrid.resolveCircle(tx, tz, 0.38, c.y + 0.1, c.y + 1.8, this.res);
      if (Math.hypot(this.res.x - tx, this.res.z - tz) < 0.25) {
        this.x = this.res.x; this.z = this.res.z;
        break;
      }
    }
    this.y = Math.max(c.y, groundHeightAt(this.x, this.z, this.world));
    this.px = this.x; this.py = this.y; this.pz = this.z;
    this.vx = c.vx * 0.35; this.vz = c.vz * 0.35;
    this.vy = 0;
    this.heading = c.heading;
    this.invulnTimer = 1.0;
    this.onExitVehicle?.();
  }

  exitBoat(): void {
    const b = this.vehicles.playerBoat;
    if (!b) return;
    this.vehicles.exitBoat(b);
    const rx = -Math.cos(b.heading), rz = Math.sin(b.heading);
    this.x = b.x + rx * 2.6;
    this.z = b.z + rz * 2.6;
    this.y = Math.max(groundHeightAt(this.x, this.z, this.world), WORLD.WATER_Y - 1.1);
    this.px = this.x; this.py = this.y; this.pz = this.z;
    this.vx = b.throttle * 0; this.vy = 0; this.vz = 0;
    this.onExitVehicle?.();
  }

  startMelee(): void {
    if (this.inVehicle || this.meleeT > 0.22 || this.ragdoll > 0) return;
    this.meleeComboStep = (this.meleeComboStep + 1) % 3;
    this.meleeKind = this.meleeComboStep === 2 ? 3 : (this.meleeComboStep === 0 ? 2 : 1);
    this.meleeT = 0.42;
    this.meleeHitDone = false;
    // Face camera forward on punch for responsive combat
    this.heading = headingForCamYaw(this.camYaw);
  }

  update(dt: number, playing: boolean, controlsEnabled: boolean): void {
    this.time += dt;
    this.px = this.x; this.py = this.y; this.pz = this.z;
    this.pheading = this.heading;
    if (this.invulnTimer > 0) this.invulnTimer -= dt;

    // CE & nitro & regen
    this.ce = Math.min(this.maxCe, this.ce + this.ceRegen * dt);
    if (this.time - this.lastDamageTime > 9 && this.health > 0 && this.health < this.maxHealth) {
      this.health = Math.min(this.maxHealth, this.health + 2.2 * dt);
    }

    if (this.clap > 0) this.clap = Math.max(0, this.clap - dt * 4.5);
    if (this.recoil > 0) this.recoil = Math.max(0, this.recoil - dt * 8);
    this.camShake = Math.max(0, this.camShake - dt * 2.6);

    // Melee animation timer (advances in sim time; strike applied mid-swing)
    if (this.meleeT > 0) {
      this.meleeT = Math.max(0, this.meleeT - dt);
      if (!this.meleeHitDone && this.meleeT < 0.29) {
        this.meleeHitDone = true;
        const fx = Math.sin(this.heading), fz = Math.cos(this.heading);
        this.onMeleeStrike?.(this.x + fx * 1.2, this.y + 1.2, this.z + fz * 1.2, fx, fz, this.meleeKind, this.meleeComboStep);
      }
    }

    // Camera look input
    if (playing) {
      const look = this.input.consumeLook();
      if (Math.abs(look.yaw) > 0.001 || Math.abs(look.pitch) > 0.001) this.camLookIdle = 0;
      else this.camLookIdle += dt;
      this.camYaw = wrapAngle(this.camYaw + look.yaw);
      this.camPitch = clamp(this.camPitch - look.pitch, -0.78, 1.12);
      if (this.input.consumeAction("KeyC")) {
        this.camDistPreset = (this.camDistPreset + 1) % 3;
      }
    } else {
      this.input.consumeLook();
    }

    const car = this.vehicles.playerCar;
    const boat = this.vehicles.playerBoat;

    if (car) {
      // Driving
      if (controlsEnabled) {
        const thr = (this.input.anyDown("KeyW", "ArrowUp") ? 1 : 0) - (this.input.anyDown("KeyS", "ArrowDown") ? 1 : 0);
        const steer = (this.input.anyDown("KeyD", "ArrowRight") ? 1 : 0) - (this.input.anyDown("KeyA", "ArrowLeft") ? 1 : 0);
        this.vehicles.driveInput.throttle = thr !== 0 ? thr : this.input.moveZ;
        // When virtual joystick has analog x, use it
        if (Math.abs(steer) < 0.01 && Math.abs(this.input.moveX) > 0.05) {
          this.vehicles.driveInput.steer = this.input.moveX;
        } else {
          this.vehicles.driveInput.steer = steer !== 0 ? steer : this.input.moveX;
        }
        this.vehicles.driveInput.handbrake = this.input.anyDown("Space");
        this.vehicles.driveInput.nitro = this.input.anyDown("ShiftLeft", "ShiftRight") && this.nitro > 1;
      } else {
        this.vehicles.driveInput.throttle = 0;
        this.vehicles.driveInput.steer = 0;
        this.vehicles.driveInput.handbrake = false;
        this.vehicles.driveInput.nitro = false;
      }
      if (car.nitroOn) this.nitro = Math.max(0, this.nitro - 24 * dt);
      else this.nitro = Math.min(100, this.nitro + 11 * dt);

      this.x = car.x; this.y = car.y; this.z = car.z;
      this.heading = car.heading;
      const targetYaw = camYawForHeading(car.heading);
      if (controlsEnabled && this.camLookIdle > 1.8 && Math.abs(this.input.moveX) < 0.01) {
        // Only auto-align camera when driving forward and mouse isn't held
        if (this.vehicles.driveInput.throttle >= -0.05) {
          this.camYaw = lerpAngle(this.camYaw, targetYaw, Math.min(1, dt * 1.8));
        }
      }
      this.speed = Math.hypot(car.vx, car.vz);
    } else if (boat) {
      if (controlsEnabled) {
        const thr = (this.input.anyDown("KeyW", "ArrowUp") ? 1 : 0) - (this.input.anyDown("KeyS", "ArrowDown") ? 1 : 0);
        const steer = (this.input.anyDown("KeyD", "ArrowRight") ? 1 : 0) - (this.input.anyDown("KeyA", "ArrowLeft") ? 1 : 0);
        this.vehicles.driveInput.throttle = clamp(thr !== 0 ? thr : this.input.moveZ, -0.6, 1);
        this.vehicles.driveInput.steer = clamp(steer !== 0 ? steer : this.input.moveX, -1, 1);
        this.vehicles.driveInput.handbrake = this.input.anyDown("Space");
      } else {
        this.vehicles.driveInput.throttle = 0;
        this.vehicles.driveInput.steer = 0;
        this.vehicles.driveInput.handbrake = false;
      }
      this.x = boat.x; this.y = boat.y + 0.45; this.z = boat.z;
      this.heading = boat.heading;
      this.speed = Math.abs(boat.speed);
      this.nitro = Math.min(100, this.nitro + 20 * dt);
      if (Math.abs(boat.speed) > 6 && this.time % 0.12 < dt) this.effects.waterSplash(boat.x - Math.sin(boat.heading) * 3, WORLD.WATER_Y + 0.05, boat.z - Math.cos(boat.heading) * 3, 3, 0.6);
    } else {
      this.vehicles.driveInput.throttle = 0;
      this.vehicles.driveInput.steer = 0;
      this.vehicles.driveInput.handbrake = false;
      this.vehicles.driveInput.nitro = false;
      this.stepOnFoot(dt, controlsEnabled);
    }
  }

  private stepOnFoot(dt: number, controlsEnabled: boolean): void {
    const mx = controlsEnabled ? this.input.moveX : 0;
    const mz = controlsEnabled ? this.input.moveZ : 0;
    const mag = Math.min(1, Math.hypot(mx, mz));
    const wantSprint = controlsEnabled && this.input.anyDown("ShiftLeft", "ShiftRight") && mag > 0.3;
    const wantCrouch = controlsEnabled && this.input.anyDown("ControlLeft", "ControlRight", "KeyZ");
    this.crouch = damp(this.crouch, wantCrouch ? 1 : 0, 12, dt);
    this.sprinting = wantSprint && this.swimming === false;

    let maxSpeed = this.swimming ? (wantSprint ? 3.6 : 2.1) : (wantCrouch ? 1.55 : (wantSprint ? 6.8 : 3.6));
    if (this.meleeT > 0) maxSpeed *= 0.45;

    // Camera-relative move direction
    const fwdX = -Math.sin(this.camYaw), fwdZ = -Math.cos(this.camYaw);
    const rgtX = Math.cos(this.camYaw), rgtZ = -Math.sin(this.camYaw);
    let wx = fwdX * mz + rgtX * mx;
    let wz = fwdZ * mz + rgtZ * mx;
    const wl = Math.hypot(wx, wz);
    if (wl > 1e-4) { wx /= wl; wz /= wl; }

    // Melee lunge forward
    if (this.meleeT > 0.25) {
      wx = Math.sin(this.heading); wz = Math.cos(this.heading);
    }

    const targetVx = wx * maxSpeed * (this.meleeT > 0.25 ? 0.7 : mag);
    const targetVz = wz * maxSpeed * (this.meleeT > 0.25 ? 0.7 : mag);
    const response = this.swimming ? 3.2 : this.grounded ? (mag > 0.01 ? 5.8 : 7.2) : 2.4;
    this.vx = damp(this.vx, targetVx, response, dt);
    this.vz = damp(this.vz, targetVz, response, dt);

    // Aiming or melee locks facing to camera direction
    const aiming = controlsEnabled && (this.aimAmount > 0.25 || this.meleeT > 0);
    if (aiming) {
      this.heading = lerpAngle(this.heading, headingForCamYaw(this.camYaw), Math.min(1, dt * 18));
    } else if (mag > 0.12) {
      const targetH = Math.atan2(wx, wz);
      this.heading = lerpAngle(this.heading, targetH, Math.min(1, dt * 13));
    }

    // Jump & double jump / swim up
    if (controlsEnabled && this.input.consumeAction("Space")) {
      if (this.swimming) {
        this.vy = 5.5;
      } else if (this.grounded) {
        this.vy = 9.4;
        this.grounded = false;
        this.jumpCount = 1;
        this.sound.jump();
      } else if (this.jumpCount < 2) {
        this.vy = 8.6;
        this.jumpCount = 2;
        this.sound.jump();
        this.effects.cursed(this.x, this.y + 0.2, this.z, 0x9d4edd, 10, 3, 0.35);
      }
    }

    if (this.swimming) {
      this.vy = damp(this.vy, 0, 5, dt);
      const targetFloatY = WORLD.WATER_Y - 1.12;
      this.y = damp(this.y, targetFloatY, 6, dt);
      if (this.time % 0.25 < dt && Math.hypot(this.vx, this.vz) > 1.2) {
        this.effects.waterSplash(this.x, WORLD.WATER_Y + 0.05, this.z, 4, 0.45);
      }
    } else {
      this.vy -= 25 * dt;
    }

    let nx = this.x + this.vx * dt;
    let nz = this.z + this.vz * dt;
    // World bounds
    nx = clamp(nx, -640, 640);
    nz = clamp(nz, -640, 640);

    // 3D foot collision (walls, furniture, props)
    this.res.hit = false;
    this.world.footGrid.resolveCircle(nx, nz, 0.36, this.y + 0.28, this.y + 1.72, this.res);
    this.world.footGrid.resolveCircle(this.res.x, this.res.z, 0.36, this.y + 0.28, this.y + 1.72, this.res);
    nx = this.res.x; nz = this.res.z;

    // Building rooftop support + interior floor & ceiling
    let floorY = groundHeightAt(nx, nz, this.world);
    let ceilingY = Infinity;
    const inWaterNow = isInWater(nx, nz, this.world) && floorY < WORLD.WATER_Y - 1.02;
    for (let i = 0; i < this.world.buildings.length; i++) {
      const b = this.world.buildings[i];
      if (b.destroyed) continue;
      const effH = b.sliceY > 0 ? b.sliceY : b.h;
      if (effH < 2.2) continue;
      if (nx > b.x - b.w / 2 + 0.2 && nx < b.x + b.w / 2 - 0.2 && nz > b.z - b.d / 2 + 0.2 && nz < b.z + b.d / 2 - 0.2) {
        const topY = b.yBase + effH;
        if (this.y >= topY - 0.42) {
          floorY = Math.max(floorY, topY);
        } else if (this.y >= b.yBase - 0.5) {
          floorY = Math.max(floorY, b.yBase);
          ceilingY = b.yBase + Math.max(2.4, Math.min(b.interiorH, effH - 0.12));
        }
      }
    }

    // Stand on car roofs
    if (this.vy <= 0.5 && !inWaterNow) {
      const near = this.vehicles.queryCarIds(nx, nz, 4.5);
      for (const id of near) {
        const c = this.vehicles.cars[id];
        if (!c.active) continue;
        const top = c.y + (c.archetype === "suv" ? 1.95 : 1.52);
        if (Math.abs(nx - c.x) < 1.05 && Math.abs(nz - c.z) < 2.25 && this.y >= top - 0.45) {
          floorY = Math.max(floorY, top);
        }
      }
    }

    let ny = this.y + this.vy * dt;
    if (ny > ceilingY - 1.68) {
      ny = ceilingY - 1.68;
      if (this.vy > 0) this.vy = 0;
    }
    if (!this.swimming && ny <= floorY) {
      if (!this.grounded && this.vy < -14) {
        const impact = -this.vy;
        this.applyDamage(Math.max(0, (impact - 16) * 2.4), nx, nz);
        this.sound.land(clamp(impact / 25, 0.2, 1));
        this.effects.dustPlume(nx, floorY + 0.1, nz, 0.8);
      } else if (!this.grounded) {
        this.sound.land(0.25);
      }
      ny = floorY;
      this.vy = 0;
      this.grounded = true;
      this.jumpCount = 0;
    } else if (ny > floorY + 0.08) {
      this.grounded = false;
    }

    this.x = nx; this.y = ny; this.z = nz;
    this.speed = Math.hypot(this.vx, this.vz);

    // Enter water / leave water
    if (inWaterNow && !this.swimming && ny < WORLD.WATER_Y - 0.9) {
      this.swimming = true;
      this.vy = 0;
      this.effects.waterSplash(this.x, WORLD.WATER_Y, this.z, 26, 1.3);
      this.sound.splash();
    } else if (this.swimming && (!inWaterNow || ny > WORLD.WATER_Y - 0.85)) {
      this.swimming = false;
      this.jumpCount = 0;
    }

    // Sprint dust / footsteps
    this.phase = advanceGait(this.phase, this.speed, dt);
    if (this.grounded && this.speed > 4 && this.time % 0.24 < dt) {
      // subtle footstep sound via hit at low volume is too loud; dust puff only
      if (this.sprinting) this.effects.dustPlume(this.x, this.y + 0.05, this.z, 0.25);
    }

    // Inside-building tag for HUD / minimap
    const inside = this.buildings.findInteriorBuilding(this.x, this.y + 0.4, this.z);
    this.insideName = inside ? inside.name : "";
  }

  insideName = "";

  camInitReset(): void { this.camInit = false; }

  get insideBuildingName(): string {
    if (this.inVehicle) return "";
    return this.insideName || "";
  }

  /** Compute matrices and write them to the articulated Group meshes. */
  syncRender(alpha: number, nightFactor: number, camera: THREE.PerspectiveCamera, dtReal: number, playing: boolean): void {
    const car = this.vehicles.playerCar;
    const boat = this.vehicles.playerBoat;
    const m = this.motion;
    let wx = lerp(this.px, this.x, alpha);
    let wy = lerp(this.py, this.y, alpha);
    let wz = lerp(this.pz, this.z, alpha);
    let heading = lerpAngle(this.pheading, this.heading, alpha);

    m.phase = this.phase;
    m.ragdoll = this.ragdoll;
    m.bodyPitch = this.bodyPitch;
    m.bodyRoll = this.bodyRoll;
    m.clap = this.clap;
    m.stun = 0;
    m.flee = 0;
    m.talk = 0;

    if (car) {
      this.group.visible = false;
    } else if (boat) {
      this.group.visible = true;
      const fx = Math.sin(boat.heading), fz = Math.cos(boat.heading);
      const bx = lerp(boat.px, boat.x, alpha), by = lerp(boat.py, boat.y, alpha), bz = lerp(boat.pz, boat.z, alpha);
      wx = bx - fx * 0.35; wy = by + 0.32; wz = bz - fz * 0.35;
      heading = lerpAngle(boat.heading, boat.heading, 1);
      m.speed = 0; m.sit = 1; m.airborne = false; m.crouch = 0;
      m.aim = this.aimAmount; m.aimPitch = this.aimPitch;
    } else {
      this.group.visible = true;
      m.speed = this.speed;
      m.sit = 0;
      m.airborne = !this.grounded && !this.swimming;
      m.crouch = this.swimming ? 0.75 : this.crouch;
      m.aim = this.aimAmount;
      m.aimPitch = this.aimPitch;
      m.recoil = this.recoil;
      m.meleeT = this.meleeT > 0 ? Math.sin((1 - this.meleeT / 0.42) * Math.PI) : 0;
      m.meleeKind = this.meleeKind;
      if (this.swimming) {
        wy = WORLD.WATER_Y - 0.95;
        m.crouch = 0.2;
      }
    }

    computeHumanoid(m, wx, wy, wz, this.mats);
    for (let i = 0; i < PART_COUNT; i++) {
      this.parts[i].matrix.fromArray(this.mats, i * 16);
      this.parts[i].matrixWorldNeedsUpdate = true;
    }
    // Extras ride on bone matrices
    this.tmpM.fromArray(this.mats, P.CHEST * 16);
    this.localM.makeTranslation(0, -0.12, -0.05);
    this.chestExtra.matrix.multiplyMatrices(this.tmpM, this.localM);
    this.chestExtra.matrixAutoUpdate = false;
    this.chestExtra.matrixWorldNeedsUpdate = true;

    this.tmpM.fromArray(this.mats, P.HEAD * 16);
    this.localM.identity();
    this.headExtra.matrix.multiplyMatrices(this.tmpM, this.localM);
    this.headExtra.matrixAutoUpdate = false;
    this.headExtra.matrixWorldNeedsUpdate = true;

    // Gun in right hand
    const showGun = this.currentWeaponModel !== "none" && !boat && !car;
    this.gunGroup.visible = showGun;
    if (showGun) {
      this.pistolMesh.visible = this.currentWeaponModel === "pistol";
      this.smgMesh.visible = this.currentWeaponModel === "smg";
      this.shotgunMesh.visible = this.currentWeaponModel === "shotgun";
      this.tmpM.fromArray(this.mats, P.FARM_R * 16);
      // Forearm matrix has scale ~ (0.095, len, 0.095); normalize basis vectors so gun isn't squashed
      const e = this.tmpM.elements;
      const sx = Math.hypot(e[0], e[1], e[2]) || 1;
      const sy = Math.hypot(e[4], e[5], e[6]) || 1;
      const sz = Math.hypot(e[8], e[9], e[10]) || 1;
      e[0] /= sx; e[1] /= sx; e[2] /= sx;
      e[4] /= sy; e[5] /= sy; e[6] /= sy;
      e[8] /= sz; e[9] /= sz; e[10] /= sz;
      // Gun local Y is along forearm toward hand: place at tip (0, len*0.5, 0) in bone space
      this.localM.makeTranslation(0, 0.5, 0);
      this.gunGroup.matrix.multiplyMatrices(this.tmpM, this.localM);
      // Offset gun forward from fist
      this.localM.makeTranslation(0, 0.12, 0.14);
      this.gunGroup.matrix.multiply(this.localM);
      this.gunGroup.matrixWorldNeedsUpdate = true;
    }

    const bandMat = this.glowBand.material as THREE.MeshBasicMaterial;
    bandMat.opacity = this.ce > 95 ? 0.7 + Math.sin(this.time * 6) * 0.25 : 0.0;
    this.tmpM.fromArray(this.mats, P.PELVIS * 16);
    this.localM.makeTranslation(0, -0.08, 0);
    this.glowBand.matrix.multiplyMatrices(this.tmpM, this.localM);
    this.glowBand.matrixAutoUpdate = false;
    this.glowBand.matrixWorldNeedsUpdate = true;

    // ---------------- Camera ----------------
    if (!playing) return;
    const pivot = this.camTarget;
    let dist = 5.6;
    let shoulder = 0.62;
    let desiredPitch = this.camPitch;

    if (car) {
      const cx = lerp(car.px, car.x, alpha), cy = lerp(car.py, car.y, alpha), cz = lerp(car.pz, car.z, alpha);
      pivot.set(cx, cy + 1.55, cz);
      dist = [7.4, 9.2, 11.2][this.camDistPreset];
      shoulder = 0.0;
      desiredPitch = clamp(this.camPitch, -0.2, 0.85);
      if (car.nitroOn) dist += 0.9;
    } else if (boat) {
      const bx = lerp(boat.px, boat.x, alpha), by = lerp(boat.py, boat.y, alpha), bz = lerp(boat.pz, boat.z, alpha);
      pivot.set(bx, by + 1.9, bz);
      dist = 10.5;
      shoulder = 0;
    } else {
      pivot.set(wx, wy + (this.crouch > 0.5 ? 1.25 : 1.62), wz);
      const presetD = [4.2, 5.7, 7.6][this.camDistPreset];
      dist = lerp(presetD, 2.85, this.aimAmount);
      shoulder = lerp(0.62, 0.88, this.aimAmount);
    }

    const cp = Math.cos(desiredPitch);
    this.lookDir.set(-Math.sin(this.camYaw) * cp, -Math.sin(desiredPitch), -Math.cos(this.camYaw) * cp).normalize();
    const rx = Math.cos(this.camYaw), rz = -Math.sin(this.camYaw);

    // Desired camera position behind pivot
    let camX = pivot.x - this.lookDir.x * dist + rx * shoulder;
    let camY = pivot.y - this.lookDir.y * dist + 0.25;
    let camZ = pivot.z - this.lookDir.z * dist + rz * shoulder;

    // Collision pull-in (walls & props)
    this.ray.hit = false;
    if (this.world.footGrid.raycast3D(pivot.x, pivot.y, pivot.z, camX, camY, camZ, this.ray)) {
      const t = Math.max(0.12, this.ray.t - 0.06);
      camX = lerp(pivot.x, camX, t);
      camY = lerp(pivot.y, camY, t);
      camZ = lerp(pivot.z, camZ, t);
    }

    // Keep camera above ground / floor and below interior ceiling
    const groundAtCam = groundHeightAt(camX, camZ, this.world);
    const inside = this.buildings.findInteriorBuilding(pivot.x, pivot.y, pivot.z);
    if (inside) {
      const effH = inside.sliceY > 0 ? inside.sliceY : inside.h;
      const ceil = inside.yBase + Math.min(inside.interiorH, effH - 0.12) - 0.18;
      camY = Math.min(camY, ceil);
      camY = Math.max(camY, inside.yBase + 0.35);
    } else {
      camY = Math.max(camY, groundAtCam + 0.45, WORLD.WATER_Y + 0.35);
    }

    this.camPos.set(camX, camY, camZ);
    if (!this.camInit) {
      this.smoothCamPos.copy(this.camPos);
      this.smoothPivot.copy(pivot);
      this.camInit = true;
    } else {
      const k = car || boat ? 16 : 22;
      this.smoothCamPos.x = damp(this.smoothCamPos.x, this.camPos.x, k, dtReal);
      this.smoothCamPos.y = damp(this.smoothCamPos.y, this.camPos.y, k, dtReal);
      this.smoothCamPos.z = damp(this.smoothCamPos.z, this.camPos.z, k, dtReal);
      this.smoothPivot.x = damp(this.smoothPivot.x, pivot.x, 30, dtReal);
      this.smoothPivot.y = damp(this.smoothPivot.y, pivot.y, 30, dtReal);
      this.smoothPivot.z = damp(this.smoothPivot.z, pivot.z, 30, dtReal);
    }

    // Screen shake
    const sh = this.camShake * this.camShake * 0.42;
    const t = this.time;
    camera.position.set(
      this.smoothCamPos.x + Math.sin(t * 47.3) * sh,
      this.smoothCamPos.y + Math.sin(t * 53.7 + 1.2) * sh,
      this.smoothCamPos.z + Math.cos(t * 41.9) * sh,
    );
    // Look along lookDir from smoothed pivot so crosshair ray matches lookDir
    this.camPos.copy(this.smoothPivot).addScaledVector(this.lookDir, -dist);
    // Keep smoothed camera pointed forward along lookDir (passes through smoothed pivot closely)
    camera.lookAt(this.smoothCamPos.x + this.lookDir.x * 40, this.smoothCamPos.y + this.lookDir.y * 40, this.smoothCamPos.z + this.lookDir.z * 40);
    void heading;
    void nightFactor;
    void districtAt;
  }

  /** Distance from camera to aim pivot so crosshair is accurate */
  aimRayOriginAndDir(outOrigin: THREE.Vector3, outDir: THREE.Vector3): void {
    this.getLookDir(outDir);
    const pivotY = this.inCar ? this.y + 1.55 : this.y + (this.crouch > 0.5 ? 1.25 : 1.62);
    const dist = this.inCar ? 7.4 : 5.6;
    // Exact camera origin along look ray from current pivot (no smoothing lag parallax)
    outOrigin.set(this.x - outDir.x * dist, pivotY - outDir.y * dist, this.z - outDir.z * dist);
  }

  /** Muzzle position in world for tracer start */
  muzzlePosition(out: THREE.Vector3): THREE.Vector3 {
    const fx = Math.sin(this.heading), fz = Math.cos(this.heading);
    const rx = -fz, rz = fx;
    if (this.inCar && this.vehicles.playerCar) {
      const c = this.vehicles.playerCar;
      return out.set(c.x + rx * 1.05, c.y + 1.15, c.z + rz * 1.05);
    }
    return out.set(this.x + rx * 0.24 + fx * 0.48, this.y + 1.34 - this.crouch * 0.35, this.z + rz * 0.24 + fz * 0.48);
  }

  /** Teleport helper for Boogie Woogie / respawn */
  teleportTo(x: number, y: number, z: number): void {
    if (this.vehicles.playerCar) {
      const c = this.vehicles.playerCar;
      c.x = x; c.z = z; c.px = x; c.pz = z; c.y = Math.max(c.y, groundHeightAt(x, z, this.world));
      c.vx = 0; c.vz = 0; c.vy = 0;
    } else {
      this.x = x; this.y = y; this.z = z;
      this.px = x; this.py = y; this.pz = z;
      this.vx = 0; this.vz = 0;
    }
  }

  dispose(): void {
    this.group.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        obj.geometry.dispose();
        const m = obj.material;
        if (Array.isArray(m)) m.forEach((x) => x.dispose()); else m.dispose();
      }
    });
  }
}
