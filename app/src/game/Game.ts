import * as THREE from "three";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { RenderPass } from "three/examples/jsm/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";

import { GameLoop } from "./engine";
import { GameStateMachine } from "./state";
import type { GameState } from "./state";
import { QUALITY_SPECS, RENDER_TARGET, type QualitySetting, type QualityTier, type TechniqueId } from "./config";
import { clamp, mulberry32 } from "./math";
import { Input } from "./input";
import { SoundEngine } from "./sound";
import { DialogueSystem } from "./dialogue";
import { buildWorldData, rebuildCollisionGrids, districtAt, districtBn, streetAt, groundHeightAt, type WorldData } from "./worldData";
import { Atmosphere } from "./skyWater";
import { Effects } from "./effects";
import { Buildings } from "./buildings";
import { CityMesh } from "./cityMesh";
import { VehicleSystem } from "./vehicles";
import { PeopleSystem } from "./people";
import { PlayerSystem } from "./player";
import { PoliceSystem } from "./police";
import { PowersSystem } from "./powers";
import { MissionsSystem } from "./missions";
import { MinimapRenderer, type MinimapContextData } from "./minimap";
import { loadSave, defaultSave, writeSave, writeSettings, clearSave, readMuted, hasSave, type SaveData } from "./storage";
import type { CutInData, HudSnapshot, ShopType } from "./types";

export type OverlayKind = "customs" | "surplus" | "food" | "safehouse" | "mage" | "map" | "settings" | "howto" | null;

export interface ShopActionResult {
  ok: boolean;
  message: string;
}

export interface GameController {
  startNewGame(): void;
  continueGame(): void;
  startFreeRoam(): void;
  resume(): void;
  pause(): void;
  backToTitle(): void;
  respawn(): void;
  retryMission(): void;
  abandonMission(): void;
  continueFreeRoam(): void;
  selectTechnique(id: TechniqueId): void;
  setVirtualKey(code: string, down: boolean): void;
  setJoystick(x: number, z: number): void;
  triggerInteract(): void;
  triggerTalk(): void;
  triggerMelee(): void;
  triggerBoogie(): void;
  triggerHeal(): void;
  triggerDash(): void;
  triggerHorn(): void;
  cycleCamera(): void;
  toggleTouchMode(): void;
  toggleMute(): void;
  toggleMap(): void;
  openOverlay(kind: OverlayKind): void;
  closeOverlay(): void;
  updateSettings(partial: Partial<SaveData["settings"]>): void;
  setWaypoint(x: number, z: number): void;
  clearWaypoint(): void;
  shopAction(action: string): ShopActionResult;
  startNextStoryJob(): void;
  startStoryJobByIndex(index: number): void;
  startSideRace(routeId: number): void;
  startExorcism(): void;
  setRadarCanvas(canvas: HTMLCanvasElement | null): void;
  setFullMapCanvas(canvas: HTMLCanvasElement | null): void;
  screenToWorldOn(canvas: HTMLCanvasElement, clientX: number, clientY: number): { x: number; z: number };
  drawFullMapTo(canvas: HTMLCanvasElement): void;
  mapScreenToWorld(clientX: number, clientY: number): { x: number; z: number } | null;
  refreshMinimap(): void;
  getSaveSnapshot(): SaveData;
  debug: Record<string, (...args: never[]) => unknown>;
}

declare global {
  interface Window {
    __GAME_READY__?: boolean;
    __gameProbe?: () => { x: number; y: number; z: number };
    __gameDebug?: Record<string, (...args: never[]) => unknown>;
  }
}

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

export class Game implements GameController {
  private renderer!: THREE.WebGLRenderer;
  private scene!: THREE.Scene;
  private camera!: THREE.PerspectiveCamera;
  private composer!: EffectComposer;
  private bloomPass!: UnrealBloomPass;
  private loop!: GameLoop;

  private stateMachine = new GameStateMachine();
  private input!: Input;
  private sound!: SoundEngine;
  private dialogue!: DialogueSystem;
  private world!: WorldData;
  private atmosphere!: Atmosphere;
  private effects!: Effects;
  private buildings!: Buildings;
  private cityMesh!: CityMesh;
  private vehicles!: VehicleSystem;
  private people!: PeopleSystem;
  private player!: PlayerSystem;
  private police!: PoliceSystem;
  private powers!: PowersSystem;
  private missions!: MissionsSystem;
  private minimap!: MinimapRenderer;

  private save: SaveData = loadSave();
  private overlay: OverlayKind = null;
  private touchMode = false;
  private isPortrait = false;
  private portraitBannerDismissed = false;
  private muted = readMuted();
  private loaded = false;
  private disposed = false;
  private loadProgress = 0;
  private loadLabel = "Initializing...";
  private loadError = "";

  private radarCanvas: HTMLCanvasElement | null = null;
  private fullMapCanvas: HTMLCanvasElement | null = null;
  private fullMapDirty = true;

  // Real-time effects timers (ms/s)
  private cutIn: CutInData | null = null;
  private cutInId = 0;
  private cutInUntil = 0;
  private banner: { title: string; bn: string; sub: string } | null = null;
  private bannerUntil = 0;
  private lastDistrict = "";
  private toasts: { id: number; text: string; color: string; until: number }[] = [];
  private toastId = 1;
  private damageFlash = 0;
  private healFlash = 0;
  private hitStopTimer = 0;
  private hitStopScale = 0.05;
  private slowMoTimer = 0;
  private slowMoScale = 0.3;
  private titleOrbitAngle = 0;
  private gameOverKind: "busted" | "wasted" = "wasted";
  private gameOverBn = "";
  private gameOverEn = "";
  private canRetryMission = false;
  private sandboxMode = false;
  private lastTimeCycleIdx = 0;

  // Perf & adaptive quality
  private qualityTier: QualityTier = "high";
  private dprScale = 1;
  private fpsAccum = 0;
  private fpsFrames = 0;
  private fpsValue = 60;
  private frameMsAvg = 16.7;
  private govCooldown = 0;
  private govLowStreak = 0;
  private govHighStreak = 0;
  private hudTimer = 0;
  private autosaveTimer = 0;
  private minimapRebuildTimer = 0;
  private gpuRenderer = "WebGL2";
  private rafWallClock = 0;
  private pendingStart = false;
  private runStarted = false;
  private readyNotified = false;

  private onHud: (snap: HudSnapshot) => void;
  private onReady?: () => void;
  private resizeObserver: ResizeObserver | null = null;
  private wheelHandler: (e: WheelEvent) => void;
  private keyHandler: (e: KeyboardEvent) => void;
  private mouseDownHandler: (e: MouseEvent) => void;
  private mouseUpHandler: (e: MouseEvent) => void;
  private blurHandler: () => void;
  private orientationHandler: () => void;
  private rng = mulberry32(20261224);

  constructor(private canvas: HTMLCanvasElement, onHud: (snap: HudSnapshot) => void, onReady?: () => void) {
    this.onHud = onHud;
    this.onReady = onReady;
    this.save = loadSave();
    this.touchMode = this.save.settings.touchControls;
    this.checkOrientation();

    this.setupRenderer();
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(62, this.aspect(), 0.22, 1650);

    this.wheelHandler = (e: WheelEvent) => {
      if (this.stateMachine.is("playing") && !this.overlay) {
        this.powers?.cycleTechnique(e.deltaY > 0 ? 1 : -1);
      }
    };
    this.keyHandler = (e) => this.onKeyDown(e);
    this.mouseDownHandler = (e) => this.onMouseDown(e);
    this.mouseUpHandler = (e) => this.onMouseUp(e);
    this.blurHandler = () => {
      if (this.stateMachine.is("playing")) {
        this.powers.triggerHeld = false;
        this.input.clearHeld();
      }
    };
    this.orientationHandler = () => {
      this.checkOrientation();
      this.handleResize();
      this.pushHud(true);
    };

    window.addEventListener("wheel", this.wheelHandler, { passive: true });
    window.addEventListener("keydown", this.keyHandler);
    window.addEventListener("mouseup", this.mouseUpHandler);
    window.addEventListener("blur", this.blurHandler);
    window.addEventListener("resize", this.orientationHandler);
    window.addEventListener("orientationchange", this.orientationHandler);

    this.loop = new GameLoop({ update: (dt) => this.update(dt), render: (alpha) => this.render(alpha) });
    this.loop.start();
    this.initAsync();
  }

  private aspect(): number {
    const w = this.canvas.clientWidth || window.innerWidth || 1280;
    const h = this.canvas.clientHeight || window.innerHeight || 720;
    return w / Math.max(1, h);
  }

  private setupRenderer(): void {
    this.renderer = new THREE.WebGLRenderer({
      canvas: this.canvas,
      antialias: true,
      preserveDrawingBuffer: true,
      powerPreference: "high-performance",
    });
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.08;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.info.autoReset = false;

    const gl = this.renderer.getContext();
    try {
      const ext = gl.getExtension("WEBGL_debug_renderer_info");
      if (ext) this.gpuRenderer = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)).slice(0, 64);
      else this.gpuRenderer = String(gl.getParameter(gl.RENDERER)).slice(0, 64);
    } catch {
      this.gpuRenderer = "WebGL2";
    }

    this.composer = new EffectComposer(this.renderer);
    this.resizeBuffers();
  }

  private effectiveDpr(): number {
    const spec = QUALITY_SPECS[this.qualityTier];
    const w = Math.max(1, this.canvas.clientWidth || window.innerWidth);
    const h = Math.max(1, this.canvas.clientHeight || window.innerHeight);
    const targetCap = Math.min(RENDER_TARGET.width / w, RENDER_TARGET.height / h);
    return Math.min(window.devicePixelRatio || 1, spec.dprCap, targetCap) * this.dprScale;
  }

  private resizeBuffers(): void {
    const w = Math.max(1, this.canvas.clientWidth || window.innerWidth);
    const h = Math.max(1, this.canvas.clientHeight || window.innerHeight);
    const dpr = this.effectiveDpr();
    this.renderer.setPixelRatio(dpr);
    this.renderer.setSize(w, h, false);
    if (this.camera) {
      this.camera.aspect = w / h;
      // Wider FOV on narrow portrait screens so view doesn't feel claustrophobic
      this.camera.fov = h > w ? 74 : (w / h > 2.1 ? 58 : 62);
      this.camera.updateProjectionMatrix();
    }
    if (this.composer) {
      this.composer.setPixelRatio(dpr);
      this.composer.setSize(w, h);
    }
    if (this.bloomPass) this.bloomPass.resolution.set(w * dpr, h * dpr);
  }

  private handleResize(): void {
    this.resizeBuffers();
    if (this.overlay === "map" && this.fullMapCanvas) this.fullMapDirty = true;
  }

  private checkOrientation(): void {
    const w = window.innerWidth, h = window.innerHeight;
    this.isPortrait = h > w * 1.08 && w < 900;
  }

  private async loadFonts(): Promise<void> {
    try {
      await Promise.race([
        Promise.all([
          document.fonts.load('700 32px "DisplayFont"'),
          document.fonts.load('700 32px "BodyFont"'),
          document.fonts.load('400 28px "BengaliFont"'),
          document.fonts.load('700 28px "BengaliFont"'),
        ]),
        new Promise((r) => setTimeout(r, 1200)),
      ]);
    } catch { /* fallback fonts work */ }
  }

  private async initAsync(): Promise<void> {
    try {
      this.loadLabel = "Loading Bangla fonts...";
      this.loadProgress = 0.04;
      this.pushHud(true);
      await this.loadFonts();

      this.input = new Input(this.canvas);
      this.input.sensitivity = this.save.settings.sensitivity;
      this.input.invertY = this.save.settings.invertY;
      this.canvas.addEventListener("mousedown", this.mouseDownHandler);
      this.canvas.addEventListener("contextmenu", (e) => e.preventDefault());

      this.sound = new SoundEngine();
      this.sound.setMuted(this.muted);
      this.dialogue = new DialogueSystem(this.sound);
      this.dialogue.setMuted(this.muted);

      this.loadLabel = "Building Sunset County & Cursed Quarter...";
      this.loadProgress = 0.12;
      this.pushHud(true);
      await this.sleepFrame();

      this.world = buildWorldData();
      this.atmosphere = new Atmosphere(this.scene, this.renderer);
      this.scene.add(this.atmosphere.group);

      this.effects = new Effects(this.world);
      this.buildings = new Buildings(this.world, this.effects);
      this.loadLabel = "Growing palms, sakura & flowers...";
      this.loadProgress = 0.22;
      this.pushHud(true);
      await this.sleepFrame();

      this.cityMesh = new CityMesh(this.world, this.effects);

      this.loadLabel = "Loading detailed vehicle fleet...";
      this.loadProgress = 0.3;
      this.pushHud(true);
      this.vehicles = new VehicleSystem(this.world, this.effects);
      await this.vehicles.load((done, total) => {
        this.loadProgress = 0.3 + (done / Math.max(1, total)) * 0.45;
        this.loadLabel = `Loading vehicles ${done}/${total}`;
      });

      this.loadLabel = "Waking cursed energy & citizens...";
      this.loadProgress = 0.78;
      this.pushHud(true);
      await this.sleepFrame();

      this.player = new PlayerSystem(this.world, this.input, this.sound, this.effects, this.buildings, this.vehicles);
      this.player.resetToStart();
      window.__gameProbe = () => ({ x: this.player.x, y: this.player.y, z: this.player.z });
      this.people = new PeopleSystem(this.world, this.effects, this.sound, this.dialogue, this.vehicles, this.player);

      this.police = new PoliceSystem(this.world, this.vehicles, this.people, this.player, this.effects, this.sound, this.dialogue);
      this.powers = new PowersSystem(this.world, this.effects, this.sound, this.dialogue, this.buildings, this.cityMesh, this.vehicles, this.people, this.player, this.police, this.input);
      this.powers.cameraRef = this.camera;

      this.missions = new MissionsSystem(this.world, this.vehicles, this.people, this.police, this.player, this.effects, this.sound, this.dialogue, () => this.save);
      this.minimap = new MinimapRenderer(this.world);

      this.scene.add(
        this.cityMesh.group,
        this.buildings.group,
        this.vehicles.group,
        this.effects.group,
        this.people.group,
        this.player.group,
        this.police.group,
        this.powers.group,
        this.missions.group,
      );

      // Compose post-processing now that scene & camera exist
      const renderPass = new RenderPass(this.scene, this.camera);
      this.composer.addPass(renderPass);
      this.bloomPass = new UnrealBloomPass(new THREE.Vector2(this.canvas.clientWidth || 1280, this.canvas.clientHeight || 720), 0.38, 0.5, 0.86);
      this.composer.addPass(this.bloomPass);
      this.composer.addPass(new OutputPass());

      this.applyQualitySetting(this.save.settings.quality);
      this.applySaveToRuntime();
      this.wireCallbacks();

      // Load Bangla manifest in background (fast local fetch)
      this.dialogue.load().then(() => {
        this.dialogue.preloadCommon();
      }).catch(() => { /* subtitles still work */ });

      this.loadLabel = "Compiling shaders & warming GPU...";
      this.loadProgress = 0.88;
      this.pushHud(true);
      await this.sleepFrame();
      try {
        const pr = this.renderer.compileAsync(this.scene, this.camera) as unknown as Promise<unknown>;
        await Promise.race([pr, new Promise((r) => setTimeout(r, 3500))]);
      } catch {
        try { this.renderer.compile(this.scene, this.camera); } catch { /* first render compiles */ }
      }

      this.loadLabel = "Ready!";
      this.loadProgress = 1;
      this.loaded = true;
      this.atmosphere.update(0, this.camera.position, true);
      this.cityMesh.update(0, this.player.x, this.player.z, this.atmosphere.nightFactor);
      this.buildings.update(0, this.player.x, this.player.y, this.player.z, this.atmosphere.nightFactor, QUALITY_SPECS[this.qualityTier].drawDistance);
      this.vehicles.syncRender(1, this.atmosphere.nightFactor, this.camera);

      this.installDebugApi();
      this.pushHud(true);
      if (this.pendingStart) {
        this.pendingStart = false;
        this.continueGame();
      }
    } catch (err) {
      this.loadError = String(err instanceof Error ? err.message : err);
      console.error("Game init failed:", err);
      // Keep __GAME_READY__ set so screen isn't stuck without diagnostics in UI
      this.loaded = false;
      this.pushHud(true);
      window.__GAME_READY__ = true;
    }
  }

  private sleepFrame(): Promise<void> {
    return new Promise((r) => requestAnimationFrame(() => r()));
  }

  private wireCallbacks(): void {
    this.vehicles.onCarExplode = (car) => {
      this.powers.handleCarExplosion(car);
      if (car === this.vehicles.playerCar) {
        this.player.applyDamage(22, car.x, car.z);
      }
    };
    this.vehicles.onSoundExplosion = (big) => this.sound.explosion(big);
    this.vehicles.onSoundCrash = (s) => this.sound.crash(s);
    this.vehicles.onSoundHorn = () => this.sound.horn();
    this.vehicles.onCarjacked = (_car, x, z) => {
      this.people.ejectDriver(x, z);
    };
    this.vehicles.onPlayerCrash = (car, _other, impact) => {
      this.player.camShake = Math.min(1.2, this.player.camShake + clamp(impact / 35, 0, 0.6));
      if (impact > 14) this.player.applyDamage((impact - 14) * 0.42, car.x + car.vx, car.z + car.vz);
    };
    this.vehicles.onDamagePlayer = (amount) => this.player.applyDamage(amount, this.player.x + 1, this.player.z);
    this.vehicles.onLand = (impact) => {
      if (impact > 5) {
        this.sound.land(clamp(impact / 22, 0.2, 1));
        this.player.camShake = Math.min(1, this.player.camShake + clamp(impact / 45, 0, 0.5));
      }
    };

    this.player.onMeleeStrike = (x, y, z, dx, dz, kind, comboStep) => {
      const hit = this.people.meleeStrike(x, y, z, dx, dz, kind, comboStep);
      if (hit) {
        this.hitStopTimer = Math.max(this.hitStopTimer, 0.045);
        this.hitStopScale = 0.12;
        this.player.camShake = Math.min(1, this.player.camShake + 0.25);
      }
    };
    this.player.onTakeDamage = (amount) => {
      this.damageFlash = Math.min(1, this.damageFlash + 0.3 + amount * 0.02);
      this.sound.hit();
    };
    this.player.onDeath = () => this.triggerGameOver("wasted");
    this.player.onRequestInteract = () => this.triggerInteract();

    this.people.onDamagePlayer = (amount, fx, fz) => this.player.applyDamage(amount, fx, fz);
    this.people.onPedKilled = (_ped, byPlayer, headshot) => {
      if (byPlayer) {
        this.player.ce = Math.min(this.player.maxCe, this.player.ce + (headshot ? 9 : 6));
      }
    };
    this.people.onSpiritKilled = (_s, byPlayer) => {
      if (byPlayer) this.missions.onSpiritKilledByPlayer();
    };

    this.police.onBusted = () => this.triggerGameOver("busted");
    this.police.onDamagePlayer = (amount, fx, fz) => this.player.applyDamage(amount, fx, fz);
    this.police.onHeliExplode = (x, y, z) => {
      this.powers.explodeAt(x, y, z, 20, 1.6, true);
      this.addCash(1000, "Helicopter down");
      this.pushToast("POLICE HELICOPTER DOWN! +$1,000", "#f87171");
    };

    this.cityMesh.onBarrelExplode = (x, y, z) => {
      this.powers.explodeAt(x, y, z, 13, 1.25, true);
    };
    this.cityMesh.onBarrelSound = () => this.sound.explosion(false);

    this.buildings.onCollapse = (b) => {
      this.sound.explosion(true);
      this.player.camShake = Math.min(1.4, this.player.camShake + 0.65);
      this.effects.dustPlume(b.x, b.yBase + 2, b.z, 6);
      if (!this.police.lockdown) this.police.reportCrime(55, b.x, b.z, "collapse");
      this.minimap.invalidateBuildings();
    };
    this.buildings.onSlabImpact = (x, z, radius, force) => {
      this.powers.handleSlabImpact(x, z, radius, force);
    };
    this.buildings.onGlass = () => this.sound.glassBreak();

    this.powers.onCutIn = (d) => this.pushCutIn(d);
    this.powers.onHitStop = (dur, scale) => {
      this.hitStopTimer = Math.max(this.hitStopTimer, dur);
      this.hitStopScale = scale;
    };
    this.powers.onSlowMo = (dur, scale) => {
      this.slowMoTimer = Math.max(this.slowMoTimer, dur);
      this.slowMoScale = scale;
    };
    this.powers.onShake = (amount) => {
      this.player.camShake = Math.min(1.4, this.player.camShake + amount);
    };
    this.powers.onCrime = (sev, x, z, kind) => {
      if (this.domainBlocksReports()) return;
      this.police.reportCrime(sev, x, z, kind);
    };
    this.powers.onToast = (t, c) => this.pushToast(t, c);

    this.missions.onCash = (amount) => this.addCash(amount, "");
    this.missions.onSave = () => writeSave(this.save);
    this.missions.onVictory = () => this.triggerVictory();
    this.missions.onCutIn = (d) => this.pushCutIn(d);
    this.missions.onBanner = (title, bn, sub) => {
      this.banner = { title, bn, sub };
      this.bannerUntil = performance.now() + 4800;
    };
    this.missions.onToast = (t, c) => this.pushToast(t, c);

    this.stateMachine.onChange((s, prev) => {
      if (s === "playing" && prev !== "playing") {
        this.input.actions.clear();
      }
      this.pushHud(true);
    });
  }

  private domainBlocksReports(): boolean {
    return this.powers.domain.active && this.powers.domain.kind === "void";
  }

  private applyQualitySetting(q: QualitySetting): void {
    this.qualityTier = q === "auto" ? (this.qualityTier || "high") : q;
    if (q === "auto" && !this.loaded) this.qualityTier = "high";
    const spec = QUALITY_SPECS[this.qualityTier];
    this.renderer.shadowMap.enabled = spec.shadows;
    this.atmosphere.sun.castShadow = spec.shadows;
    if (this.atmosphere.sun.shadow.mapSize.x !== spec.shadowSize) {
      this.atmosphere.sun.shadow.mapSize.set(spec.shadowSize, spec.shadowSize);
      if (this.atmosphere.sun.shadow.map) {
        this.atmosphere.sun.shadow.map.dispose();
        this.atmosphere.sun.shadow.map = null;
      }
    }
    if (this.bloomPass) this.bloomPass.enabled = spec.bloom;
    this.vehicles?.setQualityLimits(spec.maxTraffic, spec.maxPeds);
    this.people?.setQualityLimits(spec.maxPeds, spec.drawDistance);
    this.dprScale = 1;
    this.resizeBuffers();
  }

  private applySaveToRuntime(): void {
    this.powers.ownedGuns.smg = this.save.weapons.smg;
    this.powers.ownedGuns.shotgun = this.save.weapons.shotgun;
    this.input.sensitivity = this.save.settings.sensitivity;
    this.input.invertY = this.save.settings.invertY;
  }

  // ------------------------------------------------------------------
  // Input handling
  // ------------------------------------------------------------------

  private onKeyDown(e: KeyboardEvent): void {
    if (e.repeat) return;
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") {
      if (e.code !== "Escape") return;
    }

    if (e.code === "Escape") {
      e.preventDefault();
      this.handleEscape();
      return;
    }

    if (this.stateMachine.is("title")) {
      if (e.code === "Space" || e.code === "Enter") {
        e.preventDefault();
        this.continueGame();
      }
      return;
    }

    if (this.stateMachine.is("gameover")) {
      if (e.code === "Enter" || e.code === "Space") {
        e.preventDefault();
        this.respawn();
      }
      return;
    }

    if (this.stateMachine.is("victory")) {
      if (e.code === "Enter" || e.code === "Space") {
        e.preventDefault();
        this.continueFreeRoam();
      }
      return;
    }

    if (this.stateMachine.is("paused")) {
      if (e.code === "Space" || e.code === "Enter") {
        if (this.overlay === null) {
          e.preventDefault();
          this.resume();
        }
      }
      return;
    }

    if (this.stateMachine.is("playing")) {
      if (e.code === "KeyP") { this.pause(); return; }
      if (e.code === "KeyM") { e.preventDefault(); this.toggleMap(); return; }
      if (this.overlay) return;
      if (e.code === "KeyE") { this.triggerInteract(); return; }
      if (e.code === "KeyG") { this.triggerTalk(); return; }
      if (e.code === "KeyT") { this.missions.toggleTaxi(); return; }
      if (e.code === "KeyJ") { this.startNextStoryJob(); return; }
      if (e.code === "KeyH" && this.player.inCar) { this.sound.horn(); return; }
      if (e.code === "KeyY") { this.cycleTimeOfDay(); return; }
      if (e.code === "KeyF") this.sound.unlock();
    }
  }

  private handleEscape(): void {
    if (this.overlay && !this.stateMachine.is("playing")) {
      this.closeOverlay();
      return;
    }
    if (this.stateMachine.is("playing")) {
      if (this.overlay) {
        this.closeOverlay();
      } else {
        this.pause();
      }
    } else if (this.stateMachine.is("paused")) {
      this.resume();
    }
  }

  private onMouseDown(e: MouseEvent): void {
    this.sound.unlock();
    if (!this.loaded || !this.stateMachine.is("playing") || this.overlay) return;
    if (this.touchMode) return; // touch mode uses on-screen buttons; canvas taps only look around
    if (e.button === 0) {
      this.powers.triggerHeld = true;
      this.input.setVirtualKey("MouseLeft", true);
      // Pointer lock for smooth FPS-like aiming on desktop (gracefully ignored if browser rejects)
      if (e.target === this.canvas && document.pointerLockElement !== this.canvas) {
        try {
          const p = this.canvas.requestPointerLock() as unknown as Promise<void> | undefined;
          if (p && typeof p.catch === "function") p.catch(() => { /* user gesture / iframe policy */ });
        } catch { /* ignore */ }
      }
    } else if (e.button === 2) {
      this.input.setVirtualKey("MouseAim", true);
    }
  }

  private onMouseUp(e: MouseEvent): void {
    if (e.button === 0) {
      this.powers.triggerHeld = false;
      this.input?.setVirtualKey("MouseLeft", false);
    } else if (e.button === 2) {
      this.input?.setVirtualKey("MouseAim", false);
    }
  }

  // ------------------------------------------------------------------
  // Fixed-step update (60 Hz from GameLoop)
  // ------------------------------------------------------------------

  private update(dt: number): void {
    if (this.disposed) return;
    const now = performance.now();

    // Real-time UI & cinematic timers advance on real wall time (not hit-stop slowed time)
    if (this.hitStopTimer > 0) this.hitStopTimer = Math.max(0, this.hitStopTimer - dt);
    if (this.slowMoTimer > 0) this.slowMoTimer = Math.max(0, this.slowMoTimer - dt);
    if (this.cutIn && now >= this.cutInUntil) this.cutIn = null;
    if (this.banner && now >= this.bannerUntil) this.banner = null;
    if (this.toasts.length) {
      this.toasts = this.toasts.filter((t) => t.until > now);
    }
    this.damageFlash = Math.max(0, this.damageFlash - dt * 1.8);

    if (!this.loaded) {
      // Nothing to simulate yet
      return;
    }

    const s = this.stateMachine.state;
    const spec = QUALITY_SPECS[this.qualityTier];
    const viewScale = (this.canvas.clientHeight || 720) / (2 * Math.tan((this.camera.fov * Math.PI) / 360));

    // Mouse aim right-button contributes to player aimAmount
    if (this.stateMachine.is("playing") && this.input.isDown("MouseAim")) {
      this.player.aimAmount = Math.max(this.player.aimAmount, 1);
    }

    if (s === "title") {
      this.titleOrbitAngle += dt * 0.055;
      const r = 155;
      const cx = -30 + Math.cos(this.titleOrbitAngle) * r;
      const cz = -30 + Math.sin(this.titleOrbitAngle) * r;
      this.camera.position.set(cx, 68 + Math.sin(this.titleOrbitAngle * 2) * 8, cz);
      this.camera.lookAt(-30, 12, -60);
      this.atmosphere.update(dt * 0.35, this.camera.position);
      this.vehicles.update(dt, 0, -1);
      this.people.update(dt, false);
      this.cityMesh.update(dt, -30, -30, this.atmosphere.nightFactor);
      this.buildings.update(dt, -30, 0, -30, this.atmosphere.nightFactor, spec.drawDistance);
      this.effects.update(dt, viewScale);
      this.dialogue.update();
      this.sound.update(dt, { rpm01: 0, inCar: false, boat: false, drift01: 0, nitro: false, sirenProximity: 0, heliProximity: 0, intensity: 0.15, playing: false });
      return;
    }

    if (s === "paused" || this.overlay !== null) {
      // Frozen world; keep subtle camera shake decay & silent engine audio
      this.sound.update(dt, { rpm01: 0, inCar: false, boat: false, drift01: 0, nitro: false, sirenProximity: 0, heliProximity: 0, intensity: 0.05, playing: false });
      this.dialogue.update();
      return;
    }

    // timeScale from hit-stop & slow-mo
    let timeScale = 1;
    if (this.hitStopTimer > 0) timeScale = this.hitStopScale;
    else if (this.slowMoTimer > 0) timeScale = this.slowMoScale;

    const simDt = s === "playing" ? dt * timeScale : dt * 0.25;
    const playing = s === "playing";
    const controlsEnabled = playing && this.player.health > 0;

    // Time of day progression
    this.atmosphere.update(simDt, this.camera.position);

    this.player.update(simDt, playing, controlsEnabled);
    if (playing) this.powers.update(simDt, controlsEnabled);
    else this.powers.update(dt, false);

    if (playing) {
      this.vehicles.update(simDt, -Math.sin(this.player.camYaw), -Math.cos(this.player.camYaw));
      this.people.update(simDt, true);
      this.police.update(simDt, true);
      this.missions.update(simDt, true);
      this.save.stats.playSeconds += dt;
      if (this.player.inCar && this.vehicles.playerCar) {
        const kmh = Math.hypot(this.vehicles.playerCar.vx, this.vehicles.playerCar.vz) * 3.6;
        if (kmh > this.save.stats.maxSpeedKmh) this.save.stats.maxSpeedKmh = kmh;
      }
      this.autosaveTimer += dt;
      if (this.autosaveTimer > 30) {
        this.autosaveTimer = 0;
        if (this.runStarted) writeSave(this.save);
      }
    } else {
      // gameover / victory ambient life
      this.vehicles.update(dt * 0.4, 0, -1);
      this.people.update(dt * 0.4, false);
      this.missions.update(dt, false);
      if (s === "gameover") {
        // Overhead GTA-style cinematic rise above player
        this.player.syncRender(1, this.atmosphere.nightFactor, this.camera, dt, false);
      }
    }

    this.buildings.update(simDt, this.player.x, this.player.y, this.player.z, this.atmosphere.nightFactor, spec.drawDistance);
    if (this.buildings.rebuildNeeded) {
      this.buildings.rebuildNeeded = false;
      rebuildCollisionGrids(this.world);
      this.minimap.invalidateBuildings();
      this.minimapRebuildTimer = 1.2;
    }
    if (this.minimapRebuildTimer > 0) {
      this.minimapRebuildTimer -= dt;
      if (this.minimapRebuildTimer <= 0) this.minimap.invalidateBuildings();
    }
    this.cityMesh.update(simDt, this.player.x, this.player.z, this.atmosphere.nightFactor);
    this.effects.update(simDt, viewScale);
    this.atmosphere.updateShadowFocus(this.player.x, this.player.z);
    this.dialogue.update();

    // Continuous audio
    const car = this.vehicles.playerCar;
    const rpm01 = car ? clamp01(Math.abs(car.speed) / 45 + Math.abs(car.throttle) * 0.2) : (this.vehicles.playerBoat ? clamp01(Math.abs(this.vehicles.playerBoat.throttle) * 0.8) : 0);
    const drift01 = car && car.handbrake && Math.abs(car.speed) > 8 ? 0.85 : (car ? clamp(Math.abs(car.latSpeed) / 14, 0, 1) : 0);

    this.sound.update(dt, {
      rpm01,
      inCar: playing && this.player.inCar,
      boat: playing && this.player.inBoat,
      drift01: playing ? drift01 : 0,
      nitro: playing && this.player.inCar && (this.vehicles.playerCar?.nitroOn ?? false),
      sirenProximity: playing ? this.police.sirenProximity : 0,
      heliProximity: playing && this.police.heliActive ? 0.55 : 0,
      intensity: playing ? clamp01(this.police.stars / 5 + (this.missions.missionRunning ? 0.25 : 0)) : 0.2,
      playing,
    });

    // HUD update at ~20Hz
    this.hudTimer -= dt;
    if (this.hudTimer <= 0) {
      this.hudTimer = 0.05;
      this.pushHud(false);
    }
  }

  // ------------------------------------------------------------------
  // Render (runs every rAF — uncapped for 120Hz+ displays)
  // ------------------------------------------------------------------

  private render(alpha: number): void {
    if (this.disposed) return;
    const now = performance.now();
    const prevClock = this.rafWallClock;
    this.rafWallClock = now;
    if (prevClock > 0) {
      const ms = now - prevClock;
      if (ms > 0 && ms < 500) {
        this.frameMsAvg = this.frameMsAvg * 0.92 + ms * 0.08;
      }
    }

    this.renderer.info.reset();
    if (!this.loaded) {
      // Render sky/loading backdrop once renderer exists
      this.renderer.clear();
      window.__GAME_READY__ = true;
      return;
    }

    const s = this.stateMachine.state;
    const night = this.atmosphere.nightFactor;

    // Update 3D instance matrices & player rig before rendering
    this.vehicles.syncRender(alpha, night, this.camera);
    this.people.syncRender(alpha);
    this.powers.syncRender(alpha, this.camera, this.canvas.clientWidth, this.canvas.clientHeight);

    const dtReal = Math.min(0.1, Math.max(0.001, this.frameMsAvg / 1000));
    if (s === "playing" || s === "paused") {
      this.player.syncRender(alpha, night, this.camera, this.overlay ? 0.0001 : dtReal, s === "playing");
    } else if (s === "gameover") {
      this.player.syncRender(1, night, this.camera, dtReal, false);
      const a = now * 0.00022;
      const px = this.player.x, pz = this.player.z, py = this.player.y;
      this.camera.position.set(px + Math.cos(a) * 16, py + 20, pz + Math.sin(a) * 16);
      this.camera.lookAt(px, py + 0.8, pz);
    } else if (s === "victory") {
      this.player.syncRender(alpha, night, this.camera, dtReal, false);
      const pier = this.world.poi.marinaParty;
      const a = now * 0.00018;
      this.camera.position.set(pier.x + Math.cos(a) * 34, 16, pier.z + Math.sin(a) * 34);
      this.camera.lookAt(pier.x, 8, pier.z);
    }

    this.atmosphere.update(0, this.camera.position);
    this.atmosphere.updateShadowFocus(this.camera.position.x, this.camera.position.z);

    if (this.bloomPass && this.bloomPass.enabled) {
      this.composer.render(dtReal);
    } else {
      this.renderer.render(this.scene, this.camera);
    }
    if (!this.readyNotified) {
      this.readyNotified = true;
      this.onReady?.();
    }

    // Radar drawing direct to 2D canvas (buttery smooth, no React re-render)
    if (this.radarCanvas && (s === "playing" || s === "paused")) {
      this.drawRadarInto(this.radarCanvas);
    }
    if (this.overlay === "map" && this.fullMapCanvas) {
      this.minimap.drawFullMap(this.fullMapCanvas, this.minimapData(), true);
    }

    window.__GAME_READY__ = true;

    // FPS measurement & adaptive quality governor
    this.fpsAccum += Math.min(0.25, Math.max(0.0005, this.frameMsAvg / 1000));
    this.fpsFrames++;
    this.fpsValue = Math.round(1000 / Math.max(1, this.frameMsAvg));

    this.govCooldown -= dtReal;
    if (this.save.settings.quality === "auto" && this.govCooldown <= 0 && s === "playing") {
      const target = this.save.settings.fpsTarget || 120;
      const fpsRatio = this.fpsValue / target;
      if (fpsRatio < 0.72) {
        this.govLowStreak++;
        this.govHighStreak = 0;
        if (this.govLowStreak >= 2) {
          this.govLowStreak = 0;
          this.govCooldown = 2.5;
          if (this.dprScale > 0.56) {
            this.dprScale = Math.max(0.55, this.dprScale - 0.12);
            this.resizeBuffers();
          } else if (this.qualityTier === "high") {
            this.qualityTier = "medium";
            this.applyTierKeepScale();
          } else if (this.qualityTier === "medium") {
            this.qualityTier = "low";
            this.applyTierKeepScale();
          }
        }
      } else if (this.fpsValue >= target * 0.94) {
        this.govHighStreak++;
        this.govLowStreak = 0;
        if (this.govHighStreak >= 6) {
          this.govHighStreak = 0;
          this.govCooldown = 4.0;
          const maxScale = 1.0;
          if (this.qualityTier === "low" && this.dprScale >= 0.9) {
            this.qualityTier = "medium";
            this.applyTierKeepScale();
          } else if (this.qualityTier === "medium" && this.dprScale >= 0.95 && target <= 75) {
            this.qualityTier = "high";
            this.applyTierKeepScale();
          } else if (this.dprScale < maxScale) {
            this.dprScale = Math.min(maxScale, this.dprScale + 0.1);
            this.resizeBuffers();
          }
        }
      } else {
        this.govLowStreak = 0;
        this.govHighStreak = 0;
      }
    }
  }

  private applyTierKeepScale(): void {
    const spec = QUALITY_SPECS[this.qualityTier];
    this.renderer.shadowMap.enabled = spec.shadows;
    this.atmosphere.sun.castShadow = spec.shadows;
    if (this.atmosphere.sun.shadow.mapSize.x !== spec.shadowSize) {
      this.atmosphere.sun.shadow.mapSize.set(spec.shadowSize, spec.shadowSize);
      if (this.atmosphere.sun.shadow.map) {
        this.atmosphere.sun.shadow.map.dispose();
        this.atmosphere.sun.shadow.map = null;
      }
    }
    if (this.bloomPass) this.bloomPass.enabled = spec.bloom;
    this.vehicles.setQualityLimits(spec.maxTraffic, spec.maxPeds);
    this.people.setQualityLimits(spec.maxPeds, spec.drawDistance);
    this.resizeBuffers();
  }

  private drawRadarInto(canvas: HTMLCanvasElement): void {
    this.minimap.drawRadar(canvas, this.minimapData());
  }

  private minimapData(): MinimapContextData {
    return {
      world: this.world,
      player: this.player,
      vehicles: this.vehicles,
      police: this.police,
      people: this.people,
      missions: this.missions,
      customWaypoint: this.missions.customWaypoint,
    };
  }

  // ------------------------------------------------------------------
  // HUD snapshot
  // ------------------------------------------------------------------

  private pushCutIn(d: Omit<CutInData, "id">): void {
    this.cutInId++;
    this.cutIn = { ...d, id: this.cutInId };
    this.cutInUntil = performance.now() + (d.kind === "domain" ? 3100 : d.kind === "story" ? 2500 : 1850);
  }

  pushToast(text: string, color = "#f8fafc"): void {
    this.toastId++;
    this.toasts.push({ id: this.toastId, text, color, until: performance.now() + 4200 });
    if (this.toasts.length > 5) this.toasts.shift();
  }

  addCash(amount: number, _reason: string): void {
    this.save.cash = Math.max(0, Math.round(this.save.cash + amount));
    if (amount > 0) this.save.totalEarned += Math.round(amount);
  }

  computePrompt(): string {
    if (!this.loaded || this.stateMachine.state !== "playing" || this.overlay) return "";
    if (this.player.inCar) {
      return "";
    }
    if (this.player.inBoat) {
      return "E — Leave boat (swim to shore)";
    }
    const mPrompt = this.missions.getStartPrompt();
    if (mPrompt) return mPrompt;

    const px = this.player.x, pz = this.player.z;
    // Nearby shop?
    for (const s of this.world.shops) {
      if (Math.hypot(px - s.x, pz - s.z) < s.radius) {
        const name = s.type === "customs" ? "Pay 'n' Spray Customs" : s.type === "surplus" ? "Ammu-Surplus Weapons" : s.type === "food" ? "Street Food Stall" : s.type === "safehouse" ? "Safehouse Motel" : "Jujutsu Guild Dojo";
        return `E — Open ${name}`;
      }
    }
    const inter = this.people.nearestInteractive(px, pz, 3.3);
    if (inter && inter.role !== "chat") {
      return "E — Talk to Shopkeeper (Bangla)";
    }
    const car = this.vehicles.nearestCar(px, pz, 5.2, (c) => c.ai !== "race");
    const boat = this.vehicles.nearestBoat(px, pz, 6.5);
    const carD = car ? Math.hypot(car.x - px, car.z - pz) : 999;
    if (car && (!inter || carD < 3.2)) {
      return `E — Enter ${car.archetype === "police" ? "Police Cruiser" : car.archetype === "coupe" ? "Sports Coupe" : car.archetype.toUpperCase()}`;
    }
    if (boat && (!inter || Math.hypot(boat.x - px, boat.z - pz) < 3.5)) {
      return "E — Board Speedboat";
    }
    if (inter) {
      return "E — Talk (Bangla) • G — Chat";
    }
    return "";
  }

  computeTutorialHint(): string {
    if (this.save.stats.playSeconds > 75) return "";
    const steps = [
      { until: 15, text: this.touchMode ? "Left joystick to move • Right side of screen to look • E / Tap to enter cars" : "WASD move • Shift sprint • Space jump • Mouse look (click game to lock cursor)" },
      { until: 32, text: this.touchMode ? "Tap 1–10 powers below • HOLD FIRE to use • SWAP [B], HEAL [R], DASH [Q] buttons on right" : "1–0 / Scroll select technique • F or Left Click fire/cast • Q Dash • B Boogie Woogie • R Heal • V Melee" },
      { until: 50, text: "Try 4 Dismantle to slice buildings in half! 9 Malevolent Shrine & 0 Unlimited Void need 100 Cursed Energy." },
      { until: 75, text: "Follow yellow GPS to missions • M Map (click to set waypoint) • T Taxi in a car • Cursed Quarter is north across bridges" },
    ];
    for (const s of steps) if (this.save.stats.playSeconds < s.until) return s.text;
    return "";
  }

  pushHud(force: boolean): void {
    void force;
    if (!this.loaded) {
      const es = this.emptyHud();
      this.lastSnapshotCache = es;
      this.onHud(es);
      return;
    }
    const s = this.stateMachine.state;
    const car = this.vehicles.playerCar;
    const boat = this.vehicles.playerBoat;
    const speedMs = car ? Math.hypot(car.vx, car.vz) : (boat ? Math.abs(boat.speed) : Math.hypot(this.player.vx, this.player.vz));
    const kmh = Math.round(speedMs * 3.6);
    const targetScreen = this.computeTargetScreen();
    const pos = this.player;
    const px = car ? car.x : pos.x;
    const pz = car ? car.z : pos.z;
    const district = districtAt(px, pz);
    if (s === "playing" && district !== this.lastDistrict && this.loaded) {
      if (this.lastDistrict !== "") {
        this.banner = { title: district.toUpperCase(), bn: districtBn(district), sub: streetAt(px, pz) };
        this.bannerUntil = performance.now() + 3600;
      }
      this.lastDistrict = district;
    }

    const hr = Math.floor(this.atmosphere.hour) % 24;
    const mn = Math.floor((this.atmosphere.hour - Math.floor(this.atmosphere.hour)) * 60);

    const domainKind = this.powers.domain.active ? (this.powers.domain.kind === "shrine" ? "shrine" : "void") : null;

    const snap: HudSnapshot = {
      state: s,
      cash: this.save.cash,
      health: Math.round(this.player.health),
      maxHealth: this.player.maxHealth,
      armor: Math.round(this.player.armor),
      nitro: Math.round(this.player.nitro),
      ce: Math.round(this.player.ce),
      maxCe: this.player.maxCe,
      wantedStars: this.police.stars,
      evading: this.police.evading,
      evadeProgress: this.police.evadeProgress,
      bustedProgress: this.police.bustedProgress,
      technique: this.powers.selectedId,
      techniques: this.powers.getTechniqueHud(),
      speedKmh: kmh,
      gear: car ? (car.throttle < -0.05 ? "R" : (speedMs < 1 ? "N" : `${Math.min(6, Math.max(1, Math.floor(speedMs / 8) + 1))}`)) : "—",
      inCar: !!car,
      carName: car ? (car.archetype === "coupe" ? "Cheetah Sport" : car.archetype === "police" ? "LSPD Cruiser" : car.archetype === "suv" ? "Toros SUV" : car.archetype === "hatch" ? "Blista Hatch" : "Washington Sedan") : "",
      carHealth: car ? Math.max(0, Math.round(car.health)) : 100,
      inBoat: !!boat,
      missionRunning: this.missions.missionRunning,
      objectiveTitle: this.missions.objectiveTitle || "Explore Sunset County",
      objectiveBn: this.missions.objectiveBn,
      objectiveText: this.missions.objectiveText,
      objectiveDist: this.missions.targetPos ? Math.round(Math.hypot(px - this.missions.targetPos.x, pz - this.missions.targetPos.z)) : 0,
      timer: this.missions.race && this.missions.race.countdown > 0 ? this.missions.race.countdown : this.missions.timer,
      storyIndex: this.getStoryDisplayIndex(),
      storyTotal: 8,
      district,
      street: streetAt(px, pz),
      clockText: `${String(hr).padStart(2, "0")}:${String(mn).padStart(2, "0")}`,
      isNight: this.atmosphere.nightFactor > 0.5,
      prompt: this.computePrompt(),
      tutorialHint: this.computeTutorialHint(),
      raceActive: !!this.missions.race,
      racePos: this.missions.racePosition,
      raceTotal: 4,
      raceCheckpoint: this.missions.race ? this.missions.race.checkpointIdx : 0,
      raceCheckpoints: this.missions.race ? this.missions.race.checkpoints.length : 0,
      raceTime: this.missions.race ? this.missions.race.time : 0,
      taxiActive: this.missions.taxiActive,
      taxiState: this.missions.taxiState,
      vipActive: this.missions.vipActive,
      vipHealth: this.missions.vipHealth,
      stashesFound: this.save.stashes.length,
      stashesTotal: this.world.stashes.length,
      targetScreen,
      lockTargetScreen: this.powers.lockScreenPos,
      damageFlash: this.damageFlash,
      healFlash: this.healFlash,
      domainTimer: this.powers.domain.timer,
      domainKind,
      domainCuts: this.powers.domain.cuts,
      blackFlashCombo: this.powers.blackFlashCombo,
      waypointsSet: !!this.missions.targetPos,
      waypointCustom: !!this.missions.customWaypoint,
      fps: this.fpsValue,
      frameMs: Math.round(this.frameMsAvg * 10) / 10,
      drawCalls: this.renderer.info.render.calls,
      triangles: this.renderer.info.render.triangles,
      qualityTier: this.save.settings.quality === "auto" ? `${this.qualityTier} (auto)` : this.qualityTier,
      gpuRenderer: this.gpuRenderer,
      overlay: this.overlay ?? "",
      gameOverKind: this.gameOverKind,
      gameOverBn: this.gameOverBn,
      gameOverEn: this.gameOverEn,
      canRetryMission: this.canRetryMission || this.missions.canRetry,
      missionBanner: this.missions.missionBanner,
      subtitle: this.dialogue.subtitle && this.dialogue.subtitle.until > performance.now() ? this.dialogue.subtitle : null,
      cutIn: this.cutIn,
      banner: this.banner,
      toasts: this.toasts.map((t) => ({ id: t.id, text: t.text, color: t.color })),
      save: this.save,
      loaded: this.loaded,
      loadProgress: this.loadProgress,
      loadLabel: this.loadError ? `Load error: ${this.loadError}` : this.loadLabel,
      hasExistingSave: hasSave(),
      touchMode: this.touchMode,
      isPortrait: this.isPortrait && !this.portraitBannerDismissed,
      insideBuildingName: this.player.insideBuildingName,
      muted: this.muted,
      cursedSpiritsKilled: 0,
      fpsTarget: this.save.settings.fpsTarget,
    };
    this.lastSnapshotCache = snap;
    this.onHud(snap);
  }

  private getStoryDisplayIndex(): number {
    if (this.missions.missionRunning) return this.missions.storyIndex + 1;
    return this.save.storyIndex;
  }

  private computeTargetScreen(): { x: number; y: number; onScreen: boolean; angle: number; dist: number } | null {
    const t = this.missions.targetPos;
    if (!t || this.stateMachine.state !== "playing") return null;
    const dx = t.x - this.player.x, dz = t.z - this.player.z;
    const dist = Math.hypot(dx, dz);
    if (dist < 10) return null;
    const fx = -Math.sin(this.player.camYaw), fz = -Math.cos(this.player.camYaw);
    const rx = Math.cos(this.player.camYaw), rz = -Math.sin(this.player.camYaw);
    const forwardDot = dx * fx + dz * fz;
    const rightDot = dx * rx + dz * rz;
    const angle = Math.atan2(rightDot, forwardDot); // 0 = ahead (up), +pi/2 = right
    this.projV.set(t.x, t.y + 2, t.z).project(this.camera);
    const v = this.projV;
    const onScreen = v.z < 1 && v.x > -0.92 && v.x < 0.92 && v.y > -0.86 && v.y < 0.86;
    return { x: (v.x * 0.5 + 0.5), y: (-v.y * 0.5 + 0.5), onScreen, angle, dist: Math.round(dist) };
  }

  private projV = new THREE.Vector3();

  private emptyHud(): HudSnapshot {
    const s: SaveData = this.save;
    return {
      state: this.stateMachine.state,
      cash: s.cash, health: 100, maxHealth: 100, armor: 0, nitro: 100, ce: 100, maxCe: 100,
      wantedStars: 0, evading: false, evadeProgress: 0, bustedProgress: 0,
      technique: "pistol",
      techniques: [],
      speedKmh: 0, gear: "—", inCar: false, carName: "", carHealth: 100, inBoat: false,
      missionRunning: false,
      objectiveTitle: "Loading Sunset County...", objectiveBn: "সানসেট কাউন্টি তৈরি হচ্ছে...", objectiveText: this.loadLabel, objectiveDist: 0, timer: 0,
      storyIndex: s.storyIndex, storyTotal: 8, district: "Ocean Drive", street: "", clockText: "18:21", isNight: false,
      prompt: "", tutorialHint: "", raceActive: false, racePos: 1, raceTotal: 4, raceCheckpoint: 0, raceCheckpoints: 0, raceTime: 0,
      taxiActive: false, taxiState: "off", vipActive: false, vipHealth: 100, stashesFound: s.stashes.length, stashesTotal: 20,
      targetScreen: null, lockTargetScreen: null, damageFlash: 0, healFlash: 0,
      domainTimer: 0, domainKind: null, domainCuts: 0, blackFlashCombo: 0, waypointsSet: false, waypointCustom: false,
      fps: 0, frameMs: 0, drawCalls: 0, triangles: 0, qualityTier: s.settings.quality, gpuRenderer: this.gpuRenderer,
      overlay: "", gameOverKind: "wasted", gameOverBn: "", gameOverEn: "", canRetryMission: false, missionBanner: null,
      subtitle: null, cutIn: null, banner: null, toasts: [], save: s,
      loaded: false, loadProgress: this.loadProgress, loadLabel: this.loadError || this.loadLabel, hasExistingSave: hasSave(),
      touchMode: this.touchMode, isPortrait: this.isPortrait && !this.portraitBannerDismissed,
      insideBuildingName: "", muted: this.muted, cursedSpiritsKilled: 0, fpsTarget: s.settings.fpsTarget,
    };
  }

  // ------------------------------------------------------------------
  // State transitions & menus
  // ------------------------------------------------------------------

  private unlockAudio(): void {
    this.sound.unlock();
  }

  startNewGame(): void {
    this.unlockAudio();
    clearSave();
    this.save = defaultSave();
    this.save.settings.touchControls = this.touchMode;
    writeSave(this.save);
    this.sandboxMode = false;
    this.resetWorldForFreshRun(false);
    this.runStarted = true;
    this.stateMachine.reset("title");
    this.stateMachine.transition("playing");
    this.player.invulnTimer = 4;
    this.pushToast("New game started — Marisol is calling!", "#ffd166");
  }

  continueGame(): void {
    this.unlockAudio();
    if (!this.loaded) {
      this.pendingStart = true;
      return;
    }
    this.save = loadSave();
    this.save.settings.touchControls = this.touchMode;
    this.applySaveToRuntime();
    this.sandboxMode = false;
    this.resetWorldForFreshRun(true);
    this.runStarted = true;
    this.stateMachine.reset("title");
    this.stateMachine.transition("playing");
    this.pushToast(`Welcome back! Cash $${this.save.cash.toLocaleString()}`, "#4ade80");
  }

  startFreeRoam(): void {
    this.unlockAudio();
    this.sandboxMode = true;
    this.addCash(25000, "Sandbox");
    this.save.weapons.smg = true;
    this.save.weapons.shotgun = true;
    this.powers.grantAllWeapons();
    this.missions.suppressAutoStory();
    this.player.armor = 100;
    this.player.ce = this.player.maxCe;
    this.player.heal(100);
    if (!this.stateMachine.is("playing")) {
      this.resetWorldPositionsOnly();
      this.stateMachine.reset("title");
      this.stateMachine.transition("playing");
    } else {
      this.resetWorldPositionsOnly();
    }
    this.powers.selectTechnique("dismantle");
    this.runStarted = true;
    writeSave(this.save);
    this.pushToast("FREE ROAM SANDBOX — $25,000 + All Weapons + Full Cursed Energy!", "#c084fc");
  }

  private resetWorldForFreshRun(keepMissionReset: boolean): void {
    this.police.clearHeat();
    this.powers.resetAll();
    this.effects.clearAllDynamic();
    this.buildings.restoreAll();
    rebuildCollisionGrids(this.world);
    this.minimap.invalidateBuildings();
    this.cityMesh.restoreProps();
    this.vehicles.resetForNewGame();
    this.player.resetToStart();
    this.player.armor = 0;
    this.people.resetAmbient();
    if (keepMissionReset && this.save.storyIndex > 0) {
      this.missions.resetForNewGame(this.save);
      this.missions.suppressAutoStory();
    } else {
      this.missions.resetForNewGame(this.save);
    }
    this.missions.clearRetryFlag();
    this.canRetryMission = false;
    this.overlay = null;
    this.cutIn = null;
    this.banner = null;
    this.dialogue.clearQueue();
    this.input.clearHeld();
    this.atmosphere.setHour(17.55);
    this.powerSelectInitial();
    writeSave(this.save);
  }

  private resetWorldPositionsOnly(): void {
    this.player.resetToStart();
    this.police.clearHeat();
    this.powers.resetAll();
    this.overlay = null;
    this.dialogue.clearQueue();
    this.input.clearHeld();
  }

  private powerSelectInitial(): void {
    this.powers.selectedId = "dismantle";
  }

  pause(): void {
    if (this.stateMachine.is("playing")) {
      this.stateMachine.transition("paused");
      this.input.releasePointerLock();
      this.input.clearHeld();
      this.powers.triggerHeld = false;
      this.pushHud(true);
    }
  }

  resume(): void {
    if (this.stateMachine.is("paused")) {
      this.overlay = null;
      this.stateMachine.transition("playing");
      this.input.clearHeld();
      this.sound.unlock();
      this.pushHud(true);
    }
  }

  backToTitle(): void {
    if (this.stateMachine.is("title")) return;
    if (this.runStarted) writeSave(this.save);
    this.police.clearHeat();
    this.powers.resetAll();
    this.overlay = null;
    this.cutIn = null;
    this.dialogue.clearQueue();
    this.input.clearHeld();
    this.input.releasePointerLock();
    if (!this.stateMachine.is("playing")) {
      this.stateMachine.reset("playing");
    }
    this.stateMachine.transition("title");
    this.pushHud(true);
  }

  triggerGameOver(kind: "busted" | "wasted"): void {
    if (!this.stateMachine.is("playing")) return;
    const wasMission = this.missions.missionRunning || this.missions.race !== null;
    this.missions.onPlayerBustedOrWasted();
    this.canRetryMission = wasMission;
    this.gameOverKind = kind;
    this.gameOverEn = kind === "busted" ? "BUSTED" : "WASTED";
    this.gameOverBn = kind === "busted" ? "ধরা পড়েছো!" : "মারা গেছো!";
    if (kind === "busted") this.save.stats.busts++;
    else this.save.stats.wasted++;
    this.overlay = null;
    this.cutIn = null;
    this.powers.triggerHeld = false;
    this.input.clearHeld();
    this.input.releasePointerLock();
    writeSave(this.save);
    this.sound.wasted();
    this.dialogue.speakById(kind === "busted" ? "busted_bn" : "wasted_bn", { priority: 5, force: true, cooldownMs: 1000 });
    this.stateMachine.transition("gameover");
    this.pushHud(true);
  }

  triggerVictory(): void {
    if (this.stateMachine.is("victory")) return;
    this.cutIn = null;
    this.input.clearHeld();
    this.input.releasePointerLock();
    this.police.clearHeat();
    writeSave(this.save);
    if (this.stateMachine.is("playing")) {
      this.stateMachine.transition("victory");
    }
    this.pushHud(true);
  }

  respawn(): void {
    this.unlockAudio();
    if (!this.stateMachine.is("gameover")) return;
    const fee = Math.min(this.save.cash, this.gameOverKind === "busted" ? 300 : 500);
    this.addCash(-fee, "Hospital/bail fee");
    const poi = this.gameOverKind === "busted" ? this.world.poi.safehouse : this.world.shops.find((s) => s.type === "food") || this.world.poi.diner;
    this.player.resetToStart(poi.x + 4, poi.z + 4, 0);
    this.player.armor = this.gameOverKind === "busted" ? 0 : 25;
    this.police.clearHeat();
    this.powers.resetAll();
    this.missions.dismissBanner();
    this.missions.clearRetryFlag();
    this.canRetryMission = false;
    this.stateMachine.transition("playing");
    this.pushToast(`${this.gameOverKind === "busted" ? "Bailed out" : "Patched up"} — -$${fee}`, "#f87171");
    this.pushHud(true);
  }

  retryMission(): void {
    this.unlockAudio();
    if (!this.missions.canRetry && !this.canRetryMission) {
      // Restart current story index even if failed earlier
      const idx = this.save.storyIndex < 8 ? this.save.storyIndex : this.missions.storyIndex;
      this.missions.storyIndex = Math.min(7, Math.max(0, idx));
    }
    if (this.stateMachine.is("gameover")) {
      const meta = this.missions.storyMeta(Math.min(7, this.missions.storyIndex));
      this.player.resetToStart(meta.startX + 5, meta.startZ + 5, 0);
      this.player.health = this.player.maxHealth;
    }
    this.police.clearHeat();
    this.powers.resetAll();
    this.missions.dismissBanner();
    this.missions.retryMission();
    this.canRetryMission = false;
    if (this.stateMachine.is("gameover")) this.stateMachine.transition("playing");
    else if (this.stateMachine.is("paused")) {
      this.overlay = null;
      this.stateMachine.transition("playing");
    }
    this.pushHud(true);
  }

  abandonMission(): void {
    this.missions.abandonMission();
    this.canRetryMission = false;
    this.pushHud(true);
  }

  continueFreeRoam(): void {
    this.unlockAudio();
    this.police.clearHeat();
    this.player.heal(100);
    this.player.ce = this.player.maxCe;
    this.overlay = null;
    if (this.stateMachine.is("victory")) {
      this.stateMachine.transition("playing");
    } else if (this.stateMachine.is("gameover")) {
      this.respawn();
      return;
    }
    this.pushToast("Free roam — the county is yours!", "#ffd166");
    this.pushHud(true);
  }

  // ------------------------------------------------------------------
  // Controller methods used by React UI & touch buttons
  // ------------------------------------------------------------------

  selectTechnique(id: TechniqueId): void {
    this.powers.selectTechnique(id);
    this.pushHud(true);
  }

  setVirtualKey(code: string, down: boolean): void {
    this.sound.unlock();
    this.input.setVirtualKey(code, down);
  }

  setJoystick(x: number, z: number): void {
    this.input.setVirtualJoystick(x, z);
  }

  triggerInteract(): void {
    if (!this.loaded || !this.stateMachine.is("playing") || this.overlay) return;
    this.sound.unlock();

    // 1) Nearby mission / race / exorcism start markers
    if (this.missions.tryStartNearby()) return;

    const px = this.player.x, pz = this.player.z;

    // 2) Exit vehicle if currently inside one
    if (this.player.inCar || this.player.inBoat) {
      this.player.enterOrExitVehicle();
      return;
    }

    // 3) Shops by zone
    for (const s of this.world.shops) {
      if (Math.hypot(px - s.x, pz - s.z) < s.radius) {
        this.openShop(s.type);
        return;
      }
    }

    // 4) Interactive shopkeeper / ped vs vehicle proximity
    const inter = this.people.nearestInteractive(px, pz, 3.4);
    const car = this.vehicles.nearestCar(px, pz, 5.2, (c) => c.ai !== "race");
    const boat = this.vehicles.nearestBoat(px, pz, 6.5);

    if (inter && inter.role !== "chat") {
      const shopByRole: Record<string, ShopType> = {
        food: "food", tavern: "food", blacksmith: "surplus", potion: "mage", mage: "mage", surplus: "surplus", safehouse: "safehouse",
      };
      this.people.interactWith(inter);
      const st = shopByRole[inter.role];
      if (st) this.openShop(st);
      return;
    }

    const carD = car ? Math.hypot(car.x - px, car.z - pz) : 999;
    const boatD = boat ? Math.hypot(boat.x - px, boat.z - pz) : 999;
    const pedD = inter ? Math.hypot(inter.ped.x - px, inter.ped.z - pz) : 999;

    // Enter vehicle if closer than ped or ped is further than 2.2m
    if (car && carD < 5.2 && carD <= Math.min(pedD, boatD) + 0.3 && carD < 4.8) {
      this.player.enterOrExitVehicle();
      return;
    }
    if (boat && boatD < 6.5 && boatD < pedD && boatD < 6.0) {
      this.player.enterOrExitVehicle();
      return;
    }
    if (inter) {
      this.people.interactWith(inter);
      this.healFlash = 0.15;
      return;
    }
    if (car && carD < 5.5) {
      this.player.enterOrExitVehicle();
    }
  }

  triggerTalk(): void {
    const inter = this.people.nearestInteractive(this.player.x, this.player.z, 4.2);
    if (inter) this.people.interactWith(inter);
    else this.pushToast("Walk closer to someone to talk in Bangla", "#cbd5e1");
  }

  triggerMelee(): void {
    if (this.stateMachine.is("playing") && !this.overlay) this.player.startMelee();
  }

  triggerBoogie(): void {
    if (this.stateMachine.is("playing") && !this.overlay) this.powers.boogieWoogie();
  }

  triggerHeal(): void {
    if (this.stateMachine.is("playing") && !this.overlay) this.powers.reverseCursedTechnique();
  }

  triggerDash(): void {
    if (this.stateMachine.is("playing") && !this.overlay) this.powers.cursedDash();
  }

  triggerHorn(): void {
    if (this.player.inCar) this.sound.horn();
  }

  cycleCamera(): void {
    this.player.camDistPreset = (this.player.camDistPreset + 1) % 3;
  }

  toggleTouchMode(): void {
    this.touchMode = !this.touchMode;
    this.save.settings.touchControls = this.touchMode;
    writeSettings(this.save.settings);
    if (this.touchMode) {
      this.input.releasePointerLock();
    } else {
      this.setJoystick(0, 0);
      this.input.clearHeld();
    }
    this.pushHud(true);
  }

  toggleMute(): void {
    this.muted = this.sound.toggleMute();
    this.dialogue.setMuted(this.muted);
    writeSave(this.save);
    this.pushHud(true);
  }

  toggleMap(): void {
    if (this.overlay === "map") {
      this.closeOverlay();
    } else if (this.stateMachine.is("playing")) {
      this.openOverlay("map");
    }
  }

  openOverlay(kind: OverlayKind): void {
    if (!this.loaded) return;
    this.overlay = kind;
    this.fullMapDirty = true;
    this.input.releasePointerLock();
    this.input.clearHeld();
    this.powers.triggerHeld = false;
    this.sound.ui();
    if (kind === "customs") this.dialogue.speakById("customs_1", { priority: 3, cooldownMs: 12000 });
    if (kind === "surplus") this.dialogue.speakById("surplus_1", { priority: 3, cooldownMs: 12000 });
    this.pushHud(true);
  }

  closeOverlay(): void {
    this.overlay = null;
    this.input.clearHeld();
    this.pushHud(true);
  }

  openShop(type: ShopType): void {
    this.openOverlay(type);
  }

  updateSettings(partial: Partial<SaveData["settings"]>): void {
    this.save.settings = { ...this.save.settings, ...partial };
    if (partial.quality) this.applyQualitySetting(this.save.settings.quality);
    if (partial.sensitivity !== undefined) this.input.sensitivity = partial.sensitivity;
    if (partial.invertY !== undefined) this.input.invertY = partial.invertY;
    if (partial.touchControls !== undefined) this.touchMode = partial.touchControls;
    writeSettings(this.save.settings);
    this.pushHud(true);
  }

  setWaypoint(x: number, z: number): void {
    this.missions.setWaypoint(x, z);
    this.pushHud(true);
  }

  clearWaypoint(): void {
    this.missions.clearWaypoint();
    this.pushHud(true);
  }

  startNextStoryJob(): void {
    if (this.missions.missionRunning || this.missions.race) {
      this.pushToast("Finish or abandon your current mission first (Map menu → Abandon).", "#f87171");
      return;
    }
    this.missions.startNextStoryJob();
  }

  startStoryJobByIndex(index: number): void {
    if (!this.loaded) return;
    if (this.stateMachine.is("paused") || this.stateMachine.is("gameover") || this.stateMachine.is("victory")) {
      if (this.stateMachine.is("gameover")) {
        this.player.resetToStart();
        this.police.clearHeat();
      }
      this.overlay = null;
      this.stateMachine.reset("playing");
    }
    this.missions.startStoryJob(index);
    this.pushHud(true);
  }

  startSideRace(routeId: number): void {
    this.overlay = null;
    if (this.stateMachine.is("paused")) this.resume();
    this.missions.startSideRace(routeId);
  }

  startExorcism(): void {
    this.missions.startExorcismContract();
  }

  cycleTimeOfDay(): void {
    const presets = [17.55, 22.4, 11.5, 6.2];
    const h = presets[this.lastTimeCycleIdx % presets.length];
    this.lastTimeCycleIdx++;
    this.atmosphere.setHour(h);
    this.atmosphere.update(0, this.camera.position, true);
    this.pushToast(`Time of day: ${h === 17.55 ? "Sunset" : h > 20 ? "Neon Night" : h < 8 ? "Sunrise" : "Daylight"}`, "#ffd166");
    this.pushHud(true);
  }

  shopAction(action: string): ShopActionResult {
    this.sound.unlock();
    const cost = (n: number): boolean => {
      if (this.save.cash < n) return false;
      this.addCash(-n, "Shop");
      return true;
    };
    switch (action) {
      case "repair": {
        if (!cost(150)) return this.failShop("Not enough cash ($150 needed)");
        const car = this.vehicles.playerCar || this.vehicles.nearestCar(this.player.x, this.player.z, 18);
        if (!car) { this.addCash(150, "refund"); return this.failShop("Bring a car near the garage first"); }
        this.vehicles.repairCar(car, car.color);
        this.dialogue.speakById("customs_1", { priority: 3, cooldownMs: 8000 });
        return this.okShop("Vehicle fully repaired!");
      }
      case "respray": {
        if (!cost(200)) return this.failShop("Respray costs $200");
        const car = this.vehicles.playerCar || this.vehicles.nearestCar(this.player.x, this.player.z, 18);
        const palette = [0xff2e63, 0x08d9d6, 0xf9ed69, 0xb983ff, 0x4ade80, 0xffffff, 0xff8c42];
        if (car) {
          const col = palette[Math.floor(this.rng() * palette.length)];
          this.vehicles.repairCar(car, col);
          this.police.clearHeat();
          this.dialogue.speakById("customs_2", { priority: 4, cooldownMs: 4000 });
          return this.okShop("Fresh paint & police heat CLEARED!");
        }
        this.police.clearHeat();
        this.dialogue.speakById("customs_2", { priority: 4, cooldownMs: 4000 });
        return this.okShop("Mechanic bribed — police heat CLEARED!");
      }
      case "rebuildCity": {
        if (!cost(1000)) return this.failShop("City reconstruction costs $1,000");
        this.buildings.restoreAll();
        this.cityMesh.restoreProps();
        rebuildCollisionGrids(this.world);
        this.minimap.invalidateBuildings();
        this.effects.clearAllDynamic();
        this.sound.missionPass();
        return this.okShop("Sunset County restored — all buildings rebuilt!");
      }
      case "smg": {
        if (this.save.weapons.smg) return this.failShop("You already own the SMG");
        if (!cost(500)) return this.failShop("SMG costs $500");
        this.save.weapons.smg = true;
        this.powers.buyWeapon("smg");
        this.powers.selectTechnique("smg");
        this.dialogue.speakById("surplus_2", { priority: 3, cooldownMs: 5000 });
        writeSave(this.save);
        return this.okShop("SMG unlocked (slot 2) — 240 rounds included!");
      }
      case "shotgun": {
        if (this.save.weapons.shotgun) return this.failShop("You already own the Shotgun");
        if (!cost(900)) return this.failShop("Shotgun costs $900");
        this.save.weapons.shotgun = true;
        this.powers.buyWeapon("shotgun");
        this.powers.selectTechnique("shotgun");
        this.dialogue.speakById("surplus_1", { priority: 3, cooldownMs: 5000 });
        writeSave(this.save);
        return this.okShop("Combat Shotgun unlocked (slot 3)!");
      }
      case "armor": {
        if (!cost(150)) return this.failShop("Body armor costs $150");
        this.player.armor = 100;
        return this.okShop("Full body armor equipped!");
      }
      case "medkit": {
        if (!cost(100)) return this.failShop("Medkit costs $100");
        this.player.heal(100);
        this.healFlash = 0.5;
        return this.okShop("Health fully restored!");
      }
      case "ce": {
        if (!cost(200)) return this.failShop("Cursed energy pack costs $200");
        this.player.ce = this.player.maxCe;
        return this.okShop("Cursed Energy topped to MAX!");
      }
      case "meal": {
        if (!cost(15)) return this.failShop("Meal costs $15");
        this.player.heal(50);
        this.healFlash = 0.4;
        this.dialogue.speakById("food_1", { priority: 3, cooldownMs: 6000 });
        return this.okShop("+50 Health — delicious!");
      }
      case "feast": {
        if (!cost(40)) return this.failShop("Feast costs $40");
        this.player.heal(100);
        this.player.armor = Math.min(100, this.player.armor + 30);
        this.healFlash = 0.5;
        return this.okShop("Full health + 30 Armor!");
      }
      case "save": {
        writeSave(this.save);
        this.dialogue.speakById("safe_1", { priority: 3, cooldownMs: 8000 });
        return this.okShop("Progress saved to this browser!");
      }
      case "rest": {
        this.player.heal(100);
        this.player.ce = this.player.maxCe;
        this.police.clearHeat();
        this.atmosphere.setHour((this.atmosphere.hour + 6) % 24);
        writeSave(this.save);
        return this.okShop("Rested: health, CE & heat cleared, time +6h");
      }
      case "setSunset":
        this.atmosphere.setHour(17.55);
        this.atmosphere.update(0, this.camera.position, true);
        return this.okShop("Sunset set!");
      case "setNight":
        this.atmosphere.setHour(22.6);
        this.atmosphere.update(0, this.camera.position, true);
        return this.okShop("Neon night set!");
      case "setDay":
        this.atmosphere.setHour(11.2);
        this.atmosphere.update(0, this.camera.position, true);
        return this.okShop("Daylight set!");
      case "blessing": {
        if (!cost(500)) return this.failShop("Blessing costs $500");
        this.player.maxCe = Math.min(240, this.player.maxCe + 20);
        this.player.ce = this.player.maxCe;
        this.dialogue.speakById("mage_1", { priority: 3, cooldownMs: 8000 });
        return this.okShop(`Max Cursed Energy increased to ${this.player.maxCe}!`);
      }
      case "domainCharge": {
        if (!cost(800)) return this.failShop("Domain charge costs $800");
        this.powers.cooldowns.domainShrine = 0;
        this.powers.cooldowns.domainVoid = 0;
        this.player.ce = this.player.maxCe;
        this.dialogue.speakById("jk_domain_malevolent", { priority: 3, cooldownMs: 8000 });
        return this.okShop("Domains ready NOW! Press 9 or 0 to expand!");
      }
      case "ceTraining": {
        if (!cost(600)) return this.failShop("Training costs $600");
        this.player.ceRegen = Math.min(24, this.player.ceRegen + 3);
        return this.okShop(`Cursed Energy regen boosted to ${this.player.ceRegen.toFixed(1)}/s!`);
      }
      default:
        return this.failShop("Unknown service");
    }
  }

  private okShop(message: string): ShopActionResult {
    this.sound.cash();
    this.pushToast(message, "#4ade80");
    this.pushHud(true);
    return { ok: true, message };
  }

  private failShop(message: string): ShopActionResult {
    this.sound.failSting();
    this.pushToast(message, "#f87171");
    this.pushHud(true);
    return { ok: false, message };
  }

  setRadarCanvas(canvas: HTMLCanvasElement | null): void {
    this.radarCanvas = canvas;
  }

  setFullMapCanvas(canvas: HTMLCanvasElement | null): void {
    this.fullMapCanvas = canvas;
  }

  drawFullMapTo(canvas: HTMLCanvasElement): void {
    this.minimap.drawFullMap(canvas, this.minimapData(), true);
  }

  screenToWorldOn(canvas: HTMLCanvasElement, clientX: number, clientY: number): { x: number; z: number } {
    return this.minimap.screenToWorld(canvas, clientX, clientY);
  }

  mapScreenToWorld(clientX: number, clientY: number): { x: number; z: number } | null {
    if (!this.fullMapCanvas) return null;
    return this.minimap.screenToWorld(this.fullMapCanvas, clientX, clientY);
  }

  refreshMinimap(): void {
    this.minimap.invalidateBuildings();
    this.fullMapDirty = true;
  }

  getSaveSnapshot(): SaveData {
    return this.save;
  }

  dismissPortraitBanner(): void {
    this.portraitBannerDismissed = true;
    this.pushHud(true);
  }

  // ------------------------------------------------------------------
  // Debug API (invisible — used for automated end-to-end verification)
  // ------------------------------------------------------------------

  debug: Record<string, (...args: never[]) => unknown> = {};

  private installDebugApi(): void {
    const api = {
      startNewGame: () => { this.startNewGame(); return true; },
      continueGame: () => { this.continueGame(); return true; },
      startFreeRoam: () => { this.startFreeRoam(); return true; },
      pause: () => { this.pause(); return true; },
      resume: () => { this.resume(); return true; },
      backToTitle: () => { this.backToTitle(); return true; },
      getState: () => this.stateMachine.state,
      getSnapshot: () => { this.pushHud(true); return this.lastSnapshotCache; },
      teleport: (x: number, z: number) => {
        const y = groundHeightAt(x, z, this.world);
        this.player.teleportTo(x, y, z);
        this.player.camInitReset();
        return { x: this.player.x, y: this.player.y, z: this.player.z };
      },
      teleportIndoor: (buildingIndex: number) => {
        const b = this.world.buildings[buildingIndex % this.world.buildings.length];
        this.player.teleportTo(b.x, b.yBase + 0.1, b.z);
        this.player.camInitReset();
        return { name: b.name, x: this.player.x, y: this.player.y, z: this.player.z, inside: this.player.insideBuildingName };
      },
      giveCash: (amount: number) => { this.addCash(amount, "debug"); return this.save.cash; },
      fillBars: () => { this.player.health = 100; this.player.armor = 100; this.player.ce = this.player.maxCe; return true; },
      selectTech: (id: string) => { this.powers.selectTechnique(id as TechniqueId); return this.powers.selectedId; },
      castSelected: () => { this.powers.tryUseSelected(); return true; },
      setTrigger: (held: boolean) => { this.powers.triggerHeld = held; return true; },
      castPower: (name: string) => {
        if (name === "dismantle") this.powers.castDismantle();
        else if (name === "red") this.powers.castRed();
        else if (name === "blue") this.powers.castBlue();
        else if (name === "purple") this.powers.castPurple();
        else if (name === "blackflash") this.powers.castBlackFlash();
        else if (name === "domainShrine") this.powers.castDomainShrine();
        else if (name === "domainVoid") this.powers.castDomainVoid();
        else if (name === "boogie") this.powers.boogieWoogie();
        else if (name === "heal") this.powers.reverseCursedTechnique();
        else if (name === "dash") this.powers.cursedDash();
        return true;
      },
      clearCooldowns: () => {
        for (const k of Object.keys(this.powers.cooldowns) as TechniqueId[]) this.powers.cooldowns[k] = 0;
        this.player.ce = this.player.maxCe;
        return true;
      },
      sliceNearestBuilding: () => {
        let best = null as null | (typeof this.world.buildings)[number];
        let bd = 1e9;
        for (const b of this.world.buildings) {
          if (b.destroyed) continue;
          const d = Math.hypot(b.x - this.player.x, b.z - this.player.z);
          if (d < bd) { bd = d; best = b; }
        }
        if (best) {
          return this.buildings.sliceBuilding(best, best.yBase + Math.min(8, best.h * 0.4), 1, 0.4);
        }
        return false;
      },
      buildingStats: () => {
        let destroyed = 0, sliced = 0;
        for (const b of this.world.buildings) {
          if (b.destroyed) destroyed++;
          else if (b.sliceY > 0) sliced++;
        }
        return { total: this.world.buildings.length, destroyed, sliced };
      },
      setWanted: (stars: number) => { this.police.setStars(stars, false); return this.police.stars; },
      clearHeat: () => { this.police.clearHeat(); return this.police.stars; },
      forceBusted: () => { this.triggerGameOver("busted"); return this.stateMachine.state; },
      forceWasted: () => { this.player.health = 0; this.triggerGameOver("wasted"); return this.stateMachine.state; },
      respawn: () => { this.respawn(); return this.stateMachine.state; },
      openShop: (type: ShopType) => { this.openShop(type); return this.overlay; },
      closeOverlay: () => { this.closeOverlay(); return this.overlay; },
      shopAction: (a: string) => this.shopAction(a as never),
      enterNearestCar: () => {
        const c = this.vehicles.nearestCar(this.player.x, this.player.z, 12);
        if (c) { this.vehicles.claimCarForPlayer(c); return c.id; }
        return null;
      },
      exitCar: () => { this.player.exitCar(); return !this.player.inCar; },
      abandonMission: () => { this.missions.abandonMission(); this.canRetryMission = false; return true; },
      startStoryJob: (i: number) => { this.missions.startStoryJob(i as never); return this.missions.stage; },
      retryMission: () => { this.retryMission(); return true; },
      missionInfo: () => ({ running: this.missions.missionRunning, stage: this.missions.stage, storyIndex: this.save.storyIndex, timer: this.missions.timer, banner: this.missions.missionBanner }),
      setMissionStageDirect: (stage: string) => { this.missions.stage = stage; return true; },
      completeStoryJobNow: () => {
        // Teleport to current mission target repeatedly to complete stages naturally in steps
        const t = this.missions.targetPos;
        if (t) {
          this.player.teleportTo(t.x, Math.max(t.y, groundHeightAt(t.x, t.z, this.world)), t.z);
          if (this.player.inCar && this.vehicles.playerCar) {
            this.vehicles.playerCar.x = t.x; this.vehicles.playerCar.z = t.z;
            this.vehicles.playerCar.px = t.x; this.vehicles.playerCar.pz = t.z;
          }
        }
        return true;
      },
      startSideRace: (id: number) => { this.missions.startSideRace(id as never); return !!this.missions.race; },
      toggleTaxi: () => { this.missions.toggleTaxi(); return this.missions.taxiActive; },
      spawnSpirit: (dx: number, dz: number) => { return !!this.people.spawnSpiritNear(this.player.x + dx, this.player.z + dz); },
      startExorcism: () => { this.missions.startExorcismContract(); return true; },
      setHour: (h: number) => { this.atmosphere.setHour(h as never); this.atmosphere.update(0, this.camera.position, true); return this.atmosphere.hour; },
      setTouchMode: (on: boolean) => {
        if (this.touchMode !== on) this.toggleTouchMode();
        return this.touchMode;
      },
      setLoadDoneFlag: () => { window.__GAME_READY__ = true; return true; },
      rebuildCity: () => { this.shopAction("rebuildCity"); this.addCash(2000, "debug"); return true; },
      freeRebuildCity: () => { this.buildings.restoreAll(); this.cityMesh.restoreProps(); rebuildCollisionGrids(this.world); return true; },
      setQuality: (tier: string) => {
        this.updateSettings({ quality: tier as QualitySetting });
        return this.qualityTier;
      },
      setPlayerCamYaw: (yaw: number, pitch?: number) => {
        this.player.camYaw = yaw;
        if (typeof pitch === "number") this.player.camPitch = pitch;
        this.player.camInitReset();
        return true;
      },
      spawnCivNear: (dx: number, dz: number) => {
        const p = this.people.spawnCivAt(this.player.x + dx, this.player.z + dz, 0);
        return p ? { index: p.index, x: p.x, z: p.z } : null;
      },
      policeCarCount: () => this.vehicles.cars.filter((c) => c.active && c.ai === "police").length,
      forceHeliNow: () => { this.police.forceHeliNow(); return true; },
      heliInfo: () => ({ active: this.police.heliActive, hp: this.police.heliHealth }),
      damageHeli: (n: number) => this.police.damageHelicopter(n),
      carStats: () => {
        let active = 0, wrecks = 0;
        for (const c of this.vehicles.cars) { if (!c.active) continue; active++; if (c.ai === "wreck") wrecks++; }
        return { active, wrecks };
      },
      stunnedCount: () => this.people.peds.filter((p) => p.active && p.stunTimer > 0).length,
      activeOrbsCount: () => (this.powers as unknown as { orbs: { active: boolean }[] }).orbs.filter((o) => o.active).length,
      taxiInfo: () => ({ active: (this.missions as any).taxiActive, state: (this.missions as any).taxiState, tx: (this.missions as any).taxiTarget.x, tz: (this.missions as any).taxiTarget.z }),
      raceWinSetup: () => {
        const r = (this.missions as any).race;
        if (!r) return false;
        r.countdown = 0; r.running = true;
        r.checkpointIdx = Math.max(0, r.checkpoints.length - 1);
        for (const id of r.rivalIds) { const c = this.vehicles.cars[id]; if (c && c.active) c.checkpointIdx = 0; }
        const cp = r.checkpoints[r.checkpointIdx];
        if (this.vehicles.playerCar) {
          const car = this.vehicles.playerCar;
          car.x = cp.x + 4; car.z = cp.z; car.px = car.x; car.pz = car.z; car.vx = 0; car.vz = 0;
          return { cx: car.x, cz: car.z, tx: cp.x, tz: cp.z };
        }
        return false;
      },
      firstStashPos: () => {
        const found = this.save.stashes;
        for (const s of this.world.stashes) if (!found.includes(s.id)) return { x: s.x, y: s.y, z: s.z };
        return null;
      },
      hurtSpirits: (n: number) => {
        let killed = 0;
        for (const s of this.people.spirits) {
          if (s.active && s.dying <= 0 && killed < n) { this.people.damageSpirit(s, 9999, 1, 0, true); killed++; }
        }
        return killed;
      },
      activeSpiritCount: () => this.people.activeSpiritCount,
      missionState: () => {
        const m = this.missions as unknown as { packageStep: number; exorcism: { active: boolean; killed: number; target: number } };
        return { running: this.missions.missionRunning, stage: this.missions.stage, storyIndex: this.save.storyIndex, canRetry: this.missions.canRetry, banner: this.missions.missionBanner, target: this.missions.targetPos, packageStep: m.packageStep, exorcism: m.exorcism, timer: this.missions.timer, overlay: this.overlay };
      },
      policeInfo: () => ({ stars: this.police.stars, timeSinceSeen: this.police.timeSinceSeen, evading: this.police.evading, heat: this.police.heat, heatProgress: this.police.evadeProgress }),
      teleportToTarget: () => {
        const t = this.missions.targetPos;
        if (!t) return false;
        const gy = groundHeightAt(t.x, t.z, this.world);
        if (this.vehicles.playerCar) {
          const c = this.vehicles.playerCar;
          c.x = t.x; c.z = t.z; c.px = t.x; c.pz = t.z; c.y = gy; c.py = gy; c.vx = 0; c.vz = 0; c.vy = 0;
        }
        this.player.teleportTo(t.x, gy, t.z);
        return true;
      },
      enterShowroomCar: () => {
        const c = this.vehicles.findShowroomCoupe();
        if (c) { this.vehicles.claimCarForPlayer(c); return c.id; }
        return null;
      },
      nearestCarHealth: () => {
        const c = this.vehicles.nearestCar(this.player.x, this.player.z, 20);
        return c ? c.health : null;
      },
      promptText: () => this.computePrompt(),
      boogieSwapCount: () => 1,
      stepSim: (ticks: number) => {
        const n = Math.min(6000, Math.max(1, Math.round(ticks)));
        let ran = 0;
        for (let i = 0; i < n; i++) {
          if (this.disposed) break;
          if (this.overlay !== null || this.stateMachine.state !== "playing") break;
          this.update(1 / 60);
          ran++;
        }
        return ran;
      },
      prepPlay: () => {
        if (this.stateMachine.state === "gameover") this.respawn();
        else if (this.stateMachine.state === "victory") this.continueFreeRoam();
        else if (this.stateMachine.state === "paused") this.resume();
        this.overlay = null;
        if (!this.stateMachine.is("playing")) {
          if (this.stateMachine.is("title")) { this.stateMachine.transition("playing"); }
        }
        this.player.health = this.player.maxHealth;
        this.player.invulnTimer = 2;
        this.input.clearHeld();
        this.powers.triggerHeld = false;
        return { state: this.stateMachine.state, overlay: this.overlay };
      },
      hitNextStuntRamp: () => {
        const m = this.missions as unknown as { stuntRampHits: Set<number>; selectedStuntRamps: number[] };
        const car = this.vehicles.playerCar;
        if (!car) return false;
        for (const id of m.selectedStuntRamps) {
          if (m.stuntRampHits.has(id)) continue;
          const r = this.world.ramps.find((x) => x.id === id);
          if (!r) continue;
          const fx = Math.sin(r.heading), fz = Math.cos(r.heading);
          car.heading = r.heading; car.pheading = car.heading;
          car.x = r.x - fx * 6; car.z = r.z - fz * 6;
          car.px = car.x; car.pz = car.z;
          car.y = groundHeightAt(car.x, car.z, this.world); car.py = car.y;
          car.vx = fx * 24; car.vz = fz * 24;
          for (let i = 0; i < 20; i++) this.update(1 / 60);
          return true;
        }
        return false;
      },
      raceInfo: () => {
        const r = (this.missions as unknown as { race: { checkpointIdx: number; checkpoints: { x: number; z: number }[]; countdown: number; rivalIds: number[] } | null }).race;
        if (!r) return null;
        return { cp: r.checkpointIdx, total: r.checkpoints.length, countdown: r.countdown, checkpoints: r.checkpoints, rivals: r.rivalIds.map((id) => ({ x: this.vehicles.cars[id].x, z: this.vehicles.cars[id].z })) };
      },
      teleportCarNearPoint: (x: number, z: number) => {
        const c = this.vehicles.playerCar;
        if (!c) return false;
        c.x = x; c.z = z; c.px = x; c.pz = z; c.y = groundHeightAt(x, z, this.world); c.py = c.y; c.vx = 0; c.vz = 0; c.vy = 0;
        this.player.x = x; this.player.z = z; this.player.y = c.y;
        return true;
      },
      nearestBoatSpawn: () => {
        const b = this.vehicles.boats[0];
        return b ? { x: b.x, y: b.y, z: b.z } : null;
      },
      teleportToBoatSide: () => {
        const b = this.vehicles.nearestBoat(this.player.x, this.player.z, 1000) || this.vehicles.boats[0];
        if (!b) return null;
        this.player.teleportTo(b.x + 2.0, b.y + 0.3, b.z);
        this.player.swimming = true;
        return { x: this.player.x, z: this.player.z };
      },
      footGridBlockedAt: (x: number, z: number) => {
        const res = { x, z, hit: false, nx: 0, nz: 0, depth: 0 };
        this.world.footGrid.resolveCircle(x, z, 0.35, 0.2, 1.8, res);
        return Math.hypot(res.x - x, res.z - z) > 0.05;
      },
      setArmor: (n: number) => { this.player.armor = n; return this.player.armor; },
      syncHud: () => { this.pushHud(true); return true; },
      inputDebug: () => ({
        enabled: this.input.enabled,
        actions: Array.from(this.input.actions),
        grounded: this.player.grounded,
        vy: this.player.vy,
        swimming: this.player.swimming,
        state: this.stateMachine.state,
      }),
      aimAtBuilding: (bIndex: number, distOut = 28) => {
        const b = this.world.buildings[bIndex % this.world.buildings.length];
        // Place player out along the building's front door normal on clear side
        const dpos = this.buildings.doorPosition(b);
        let px = dpos.x + dpos.nx * distOut, pz = dpos.z + dpos.nz * distOut;
        // Ensure spot is not inside another building: nudge along road
        const gy0 = groundHeightAt(px, pz, this.world);
        const res = { x: px, z: pz, hit: false, nx: 0, nz: 0, depth: 0 };
        this.world.footGrid.resolveCircle(px, pz, 0.5, gy0 + 0.3, gy0 + 1.7, res);
        if (Math.hypot(res.x - px, res.z - pz) > 0.08) { px = dpos.x + dpos.nx * 12; pz = dpos.z + dpos.nz * 12; }
        this.player.teleportTo(px, groundHeightAt(px, pz, this.world), pz);
        const dx = b.x - px, dz = b.z - pz;
        const ty = b.yBase + Math.min(6, (b.sliceY > 0 ? b.sliceY : b.h) * 0.45);
        const dy = ty - (this.player.y + 1.6);
        this.player.camYaw = Math.atan2(-dx, -dz);
        this.player.camPitch = Math.max(-0.78, Math.min(1.12, Math.atan2(-dy, Math.hypot(dx, dz))));
        this.player.camInitReset();
        return { px, pz, bx: b.x, bz: b.z, name: b.name };
      },
      footGridBlocked: (x: number, z: number) => {
        const res = { x, z, hit: false, nx: 0, nz: 0, depth: 0 };
        this.world.footGrid.resolveCircle(x, z, 0.5, groundHeightAt(x, z, this.world) + 0.3, groundHeightAt(x, z, this.world) + 1.7, res);
        return Math.hypot(res.x - x, res.z - z) > 0.08;
      },
      doorPosOf: (bIndex: number) => {
        const b = this.world.buildings[bIndex % this.world.buildings.length];
        return { ...this.buildings.doorPosition(b), name: b.name, x: b.x, z: b.z };
      },
      spawnCarAt: (x: number, z: number) => {
        const c = this.vehicles.spawnSpecificCar("sedan", x, z, 0, 0xff4f79, "parked");
        return c ? { id: c.id, x: c.x, z: c.z, health: c.health } : null;
      },
      carInfoById: (id: number) => {
        const c = this.vehicles.cars[id];
        return c ? { x: c.x, y: c.y, z: c.z, health: c.health, ai: c.ai, vx: c.vx, vz: c.vz } : null;
      },
      getPerf: () => ({ fps: this.fpsValue, drawCalls: this.renderer.info.render.calls, triangles: this.renderer.info.render.triangles, gpu: this.gpuRenderer, tier: this.qualityTier, dprScale: this.dprScale }),
      facePoint: (x: number, y: number, z: number) => {
        const dx = x - this.player.x, dz = z - this.player.z;
        const dy = y - (this.player.y + 1.6);
        this.player.camYaw = Math.atan2(-dx, -dz);
        this.player.camPitch = Math.max(-0.78, Math.min(1.12, Math.atan2(-dy, Math.hypot(dx, dz))));
        this.player.camInitReset();
        return { yaw: this.player.camYaw, pitch: this.player.camPitch };
      },
      enterStarterCar: () => {
        for (const c of this.vehicles.cars) {
          if (c.active && (c.missionTag === "starter" || c === this.vehicles.cars[0])) {
            this.vehicles.claimCarForPlayer(c);
            this.player.x = c.x; this.player.z = c.z;
            return c.id;
          }
        }
        return null;
      },
      teleportCarTo: (x: number, z: number) => {
        const c = this.vehicles.playerCar;
        if (!c) return false;
        c.x = x; c.z = z; c.px = x; c.pz = z;
        c.y = groundHeightAt(x, z, this.world);
        c.py = c.y; c.vx = 0; c.vz = 0; c.vy = 0;
        return true;
      },
      playerPos: () => ({ x: this.player.x, y: this.player.y, z: this.player.z, heading: this.player.heading, inCar: this.player.inCar, hp: this.player.health, ce: this.player.ce, cash: this.save.cash }),
      getAudioState: () => ({ subtitle: this.dialogue.subtitle, hasVoices: (this.dialogue as unknown as { lines: Map<string, unknown> }).lines.size, muted: this.muted }),
      damagePlayer: (n: number) => { this.player.invulnTimer = 0; this.player.applyDamage(n as never); return this.player.health; },
      sliceCarNear: () => {
        const c = this.vehicles.nearestCar(this.player.x, this.player.z, 30);
        if (c) { this.vehicles.sliceCar(c, 1, 0); return true; }
        return false;
      },
      explodeNear: () => { this.powers.explodeAt(this.player.x + 10, this.player.y + 1, this.player.z - 10, 12, 1, true); return true; },
      drawCallsBreakdown: () => ({ calls: this.renderer.info.render.calls, tris: this.renderer.info.render.triangles, geos: this.renderer.info.memory.geometries, tex: this.renderer.info.memory.textures }),
    } as unknown as Record<string, (...args: never[]) => unknown>;
    this.debug = api;
    window.__gameDebug = api;
  }

  private lastSnapshotCache: HudSnapshot | null = null;

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.loop.stop();
    if (this.runStarted) writeSave(this.save);
    window.removeEventListener("wheel", this.wheelHandler);
    window.removeEventListener("keydown", this.keyHandler);
    window.removeEventListener("mouseup", this.mouseUpHandler);
    window.removeEventListener("blur", this.blurHandler);
    window.removeEventListener("resize", this.orientationHandler);
    window.removeEventListener("orientationchange", this.orientationHandler);
    this.canvas.removeEventListener("mousedown", this.mouseDownHandler);
    this.input?.dispose();
    this.vehicles?.dispose();
    this.buildings?.dispose();
    this.cityMesh?.dispose();
    this.effects?.dispose();
    this.people?.dispose();
    this.player?.dispose();
    this.police?.dispose();
    this.powers?.dispose();
    this.missions?.dispose();
    this.minimap?.dispose();
    this.atmosphere?.dispose();
    this.dialogue?.dispose();
    this.sound?.dispose();
    this.composer?.dispose();
    this.renderer.dispose();
    if (window.__gameProbe) delete window.__gameProbe;
    if (window.__gameDebug) delete window.__gameDebug;
    window.__GAME_READY__ = false;
  }

}

