import type { CarArchetype } from "./types";

export const INPUT_CONFIG = {
  MOUSE_SENS_X: 0.0028,
  MOUSE_SENS_Y: 0.0022,
  INVERT_X: false,
} as const;

/** Modern city roads (64 m pitch, 7 x 7 roads = 36 dense blocks). */
export const X_ROADS = [-192, -128, -64, 0, 64, 128, 192] as const;
export const Z_ROADS = [-192, -128, -64, 0, 64, 128, 192] as const;
export const ROAD_WIDTH = 14;
export const ROAD_HALF = ROAD_WIDTH / 2;
export const LANE_OFFSET = 3.4;
export const CURB_DIST = 7;
export const PLOT_HALF = 21.5; // inner sidewalk edge from block center to plot wall

/** Cursed Quarter (northern fantasy / isekai town across the river canal). */
export const RIVER_Z0 = -222; // north bank land edge
export const RIVER_Z1 = -202; // south bank land edge
export const BRIDGE_XS = [-128, 0, 128] as const;
export const CROSS_STREETS_Z = [-232, -272, -312] as const;
export const CURSED_MIN_Z = -370;
export const CURSED_MAX_Z = -222;
export const CURSED_MIN_X = -224;
export const CURSED_MAX_X = 236;

export const WORLD = {
  WATER_Y: -0.62,
  RIVER_BED_Y: -2.3,
  SHORE_X: -248, // west beach waterline
  BEACH_TOP_X: -201, // boardwalk inner edge
  BEACH_SLOPE_X: -236, // flat beach ends, slope begins
  PIER_Z0: 12,
  PIER_Z1: 36,
  PIER_END_X: -308,
  PIER_DECK_Y: 0.32,
  LAND_MIN_X: -248,
  LAND_MAX_X: 264,
  LAND_MIN_Z: -370,
  LAND_MAX_Z: 262,
  MAP_EXTENT: 385, // square map covers [-385, 385] in X and Z
  OUTER_BOUND: 1100, // boat sailing boundary
} as const;

export const SIM = {
  STEP: 1 / 60,
  MAX_TRAFFIC: 28,
  PARKED_COUNT: 24,
  POLICE_POOL: 10,
  PED_CIV_COUNT: 64,
  PED_COP_SLOTS: 14,
  PARTICLE_ADD_MAX: 1600,
  PARTICLE_ALPHA_MAX: 1400,
  DEBRIS_MAX: 650,
  SKID_MAX: 360,
  DECAL_MAX: 420,
  BLOOD_DECAL_MAX: 450,
} as const;

export interface CarTune {
  maxSpeed: number;
  reverseSpeed: number;
  accel: number;
  brake: number;
  steerRate: number;
  grip: number;
  mass: number;
}

export const CAR_TUNES: Record<CarArchetype, CarTune> = {
  coupe: { maxSpeed: 47, reverseSpeed: 13, accel: 30, brake: 48, steerRate: 2.55, grip: 7.0, mass: 1.0 },
  sedan: { maxSpeed: 35, reverseSpeed: 11, accel: 20, brake: 38, steerRate: 2.25, grip: 8.0, mass: 1.15 },
  suv: { maxSpeed: 37, reverseSpeed: 12, accel: 22, brake: 38, steerRate: 2.05, grip: 8.5, mass: 1.45 },
  hatch: { maxSpeed: 32, reverseSpeed: 11, accel: 23, brake: 38, steerRate: 2.85, grip: 7.5, mass: 0.9 },
  police: { maxSpeed: 45, reverseSpeed: 13, accel: 28, brake: 46, steerRate: 2.5, grip: 7.6, mass: 1.25 },
};

export const TRAFFIC_COLORS = [
  0xf4f1ea, 0x20252f, 0x2fb8c6, 0xff4f79, 0xf6c453, 0x6c7ae0,
  0xe85d3f, 0x8ac926, 0xc8d0da, 0x3a4354, 0xf7a8c4, 0x1f9d8b,
  0xd9b382, 0x7c4dff, 0x11131a,
] as const;

export type QualityTier = "low" | "medium" | "high";
export type QualitySetting = "auto" | QualityTier;

export interface QualitySpec {
  dprCap: number;
  shadows: boolean;
  shadowSize: number;
  bloom: boolean;
  maxTraffic: number;
  maxPeds: number;
  drawDistance: number;
}

export const RENDER_TARGET = { width: 2560, height: 1440 } as const;

export const QUALITY_SPECS: Record<QualityTier, QualitySpec> = {
  low: { dprCap: 0.8, shadows: false, shadowSize: 512, bloom: false, maxTraffic: 16, maxPeds: 36, drawDistance: 380 },
  medium: { dprCap: 1.0, shadows: true, shadowSize: 1024, bloom: false, maxTraffic: 23, maxPeds: 52, drawDistance: 500 },
  high: { dprCap: 2.0, shadows: true, shadowSize: 2048, bloom: true, maxTraffic: 28, maxPeds: 64, drawDistance: 640 },
};

export const WEAPONS = {
  pistol: { id: "pistol", name: "Pistol", slot: 1, damage: 32, interval: 0.25, range: 85, pellets: 1, spread: 0.01, price: 0 },
  smg: { id: "smg", name: "SMG", slot: 2, damage: 16, interval: 0.08, range: 64, pellets: 1, spread: 0.04, price: 500 },
  shotgun: { id: "shotgun", name: "Shotgun", slot: 3, damage: 15, interval: 0.62, range: 36, pellets: 8, spread: 0.11, price: 900 },
} as const;

export type TechniqueId =
  | "pistol" | "smg" | "shotgun"
  | "dismantle" | "red" | "blue" | "purple" | "blackflash"
  | "domainShrine" | "domainVoid";

export const TECHNIQUES: { id: TechniqueId; key: string; name: string; bn: string; ce: number; cd: number; color: string; kind: "gun" | "power" }[] = [
  { id: "pistol", key: "1", name: "Pistol", bn: "পিস্তল", ce: 0, cd: 0, color: "#ffd166", kind: "gun" },
  { id: "smg", key: "2", name: "SMG", bn: "এসএমজি", ce: 0, cd: 0, color: "#ffd166", kind: "gun" },
  { id: "shotgun", key: "3", name: "Shotgun", bn: "শটগান", ce: 0, cd: 0, color: "#ffd166", kind: "gun" },
  { id: "dismantle", key: "4", name: "Dismantle", bn: "ডিসম্যান্টেল", ce: 10, cd: 0.35, color: "#c77dff", kind: "power" },
  { id: "red", key: "5", name: "Cursed: Red", bn: "কার্সড রেড", ce: 22, cd: 1.2, color: "#ff3355", kind: "power" },
  { id: "blue", key: "6", name: "Cursed: Blue", bn: "কার্সড ব্লু", ce: 26, cd: 2.0, color: "#29b6ff", kind: "power" },
  { id: "purple", key: "7", name: "Hollow Purple", bn: "হলো পার্পেল", ce: 62, cd: 5.0, color: "#b14eff", kind: "power" },
  { id: "blackflash", key: "8", name: "Black Flash", bn: "ব্ল্যাক ফ্ল্যাশ", ce: 0, cd: 1.1, color: "#ff1e42", kind: "power" },
  { id: "domainShrine", key: "9", name: "Malevolent Shrine", bn: "ম্যালেভোলেন্ট শ্রাইন", ce: 100, cd: 18, color: "#ff2a4b", kind: "power" },
  { id: "domainVoid", key: "0", name: "Unlimited Void", bn: "আনলিমিটেড ভয়েড", ce: 100, cd: 20, color: "#7c4dff", kind: "power" },
];
