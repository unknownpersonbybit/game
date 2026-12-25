import type { GameState } from "./state";
import type { QualitySetting, TechniqueId } from "./config";
import type { SaveData } from "./storage";

export type CarArchetype = "coupe" | "sedan" | "suv" | "hatch" | "police";
export type AiMode = "parked" | "traffic" | "player" | "police" | "race" | "chase" | "flee" | "wreck";

export interface Car {
  id: number;
  active: boolean;
  archetype: CarArchetype;
  x: number;
  y: number;
  z: number;
  px: number;
  py: number;
  pz: number;
  heading: number;
  pheading: number;
  vx: number;
  vz: number;
  vy: number;
  speed: number;
  latSpeed: number;
  steer: number;
  throttle: number;
  braking: boolean;
  handbrake: boolean;
  nitroOn: boolean;
  airborne: boolean;
  roll: number;
  pitch: number;
  health: number;
  maxHealth: number;
  color: number;
  ai: AiMode;
  nodeA: number; // traffic graph segment endpoints
  nodeB: number;
  tx: number; // current waypoint target
  tz: number;
  stuckTimer: number;
  reverseTimer: number;
  hornTimer: number;
  panicTimer: number;
  fireTimer: number;
  wreckTimer: number;
  sirenSeed: number;
  missionTag: string;
  checkpointIdx: number;
  raceProgress: number;
  sliceFlash: number; // bright cut flash when sliced
  cutY: number; // if sliced into lower half height
  inWaterTime: number;
  tirePopped: number; // spike strip timer
  targetCarId: number;
  wallCd: number;
  hasDriver: boolean;
  doorOpened: number;
  road: number; // next node index for traffic segment turn (-1 = none)
}

export interface Boat {
  id: number;
  active: boolean;
  name: string;
  x: number;
  y: number;
  z: number;
  px: number;
  py: number;
  pz: number;
  heading: number;
  pheading: number;
  speed: number;
  steer: number;
  throttle: number;
  occupiedByPlayer?: boolean;
}

export type WeaponId = "pistol" | "smg" | "shotgun";

export interface WeaponDef {
  id: WeaponId;
  name: string;
  slot: number;
  damage: number;
  interval: number;
  range: number;
  pellets: number;
  spread: number;
  price: number;
}

export interface Ped {
  index: number;
  active: boolean;
  kind: "civ" | "cop" | "sorcerer";
  variant: number; // 0 casual, 1 suit, 2 isekai robe, 3 knight armor, 4 mage
  x: number;
  y: number;
  z: number;
  px: number;
  py: number;
  pz: number;
  heading: number;
  phase: number;
  speed: number;
  targetSpeed: number;
  state: "walk" | "chat" | "flee" | "idle" | "dead" | "combat" | "stunned";
  timer: number;
  talkTimer: number;
  shirt: number;
  skin: number;
  pants: number;
  hairColor: number;
  dir: 1 | -1;
  axis: 0 | 1;
  roadCoord: number;
  sideSign: number;
  shootCd: number;
  burstLeft: number;
  reloadTimer: number;
  vx: number;
  vz: number;
  vy: number;
  deadTimer: number;
  ragdoll: number;
  bodyPitch: number;
  bodyRoll: number;
  stunTimer: number;
  fleeTimer: number;
  barkCd: number;
  stuckTimer: number;
  targetX: number;
  targetZ: number;
  scale: number;
  seed: number;
  indoorBuilding: number; // -1 outside, else building id
}

export type ShopType = "customs" | "surplus" | "safehouse" | "food" | "mage";

export interface ShopSpot {
  id: string;
  type: ShopType;
  name: string;
  x: number;
  z: number;
  radius: number;
  color: number;
}

export interface RampSpot {
  id: number;
  x: number;
  z: number;
  heading: number;
  width: number;
  length: number;
  height: number;
}

export interface StashSpot {
  id: number;
  x: number;
  y: number;
  z: number;
  label: string;
}

export interface SubtitleData {
  speaker: string;
  bn: string;
  en: string;
  until: number; // performance clock ms
  voice: boolean;
}

export interface CutInData {
  id: number;
  title: string;
  bn: string;
  sub: string;
  color: string;
  kind: "power" | "domain" | "story" | "blackflash";
}

export interface TechniqueHud {
  id: TechniqueId;
  key: string;
  name: string;
  bn: string;
  ce: number;
  cd: number; // cooldown seconds
  cdMax: number;
  color: string;
  kind: "gun" | "power";
  owned: boolean;
}

export interface HudSnapshot {
  state: GameState;
  cash: number;
  health: number;
  maxHealth: number;
  armor: number;
  nitro: number;
  ce: number;
  maxCe: number;
  wantedStars: number;
  evading: boolean;
  evadeProgress: number;
  bustedProgress: number;
  technique: TechniqueId;
  techniques: TechniqueHud[];
  speedKmh: number;
  gear: string;
  inCar: boolean;
  carName: string;
  carHealth: number;
  inBoat: boolean;
  missionRunning: boolean;
  objectiveTitle: string;
  objectiveBn: string;
  objectiveText: string;
  objectiveDist: number;
  timer: number;
  storyIndex: number;
  storyTotal: number;
  district: string;
  street: string;
  clockText: string;
  isNight: boolean;
  prompt: string;
  tutorialHint: string;
  raceActive: boolean;
  racePos: number;
  raceTotal: number;
  raceCheckpoint: number;
  raceCheckpoints: number;
  raceTime: number;
  taxiActive: boolean;
  taxiState: string;
  vipActive: boolean;
  vipHealth: number;
  stashesFound: number;
  stashesTotal: number;
  targetScreen: { x: number; y: number; onScreen: boolean; angle: number; dist: number } | null;
  lockTargetScreen: { x: number; y: number; locked: boolean } | null;
  damageFlash: number;
  healFlash: number;
  domainTimer: number;
  domainKind: "shrine" | "void" | null;
  domainCuts: number;
  blackFlashCombo: number;
  waypointsSet: boolean;
  waypointCustom: boolean;
  fps: number;
  frameMs: number;
  drawCalls: number;
  triangles: number;
  qualityTier: string;
  gpuRenderer: string;
  overlay: string;
  gameOverKind: "busted" | "wasted";
  gameOverBn: string;
  gameOverEn: string;
  canRetryMission: boolean;
  missionBanner: { kind: "passed" | "failed"; title: string; bn: string; detail: string } | null;
  subtitle: SubtitleData | null;
  cutIn: CutInData | null;
  banner: { title: string; bn: string; sub: string } | null;
  toasts: { id: number; text: string; color: string }[];
  save: SaveData;
  loaded: boolean;
  loadProgress: number;
  loadLabel: string;
  hasExistingSave: boolean;
  touchMode: boolean;
  isPortrait: boolean;
  insideBuildingName: string;
  muted: boolean;
  cursedSpiritsKilled: number;
  fpsTarget: number;
}
