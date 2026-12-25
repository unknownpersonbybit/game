import {
  X_ROADS, Z_ROADS, ROAD_HALF, LANE_OFFSET, PLOT_HALF,
  RIVER_Z0, RIVER_Z1, BRIDGE_XS, CROSS_STREETS_Z,
  WORLD,
} from "./config";
import { ObstacleGrid, mulberry32, clamp, lerp } from "./math";
import type { ShopSpot, RampSpot, StashSpot } from "./types";

export type BuildingKind =
  | "hotel" | "office" | "bank" | "diner" | "shop" | "club" | "house" | "motel"
  | "warehouse" | "showroom" | "tavern" | "blacksmith" | "potion" | "guild" | "cottage" | "castle";

export type DoorSide = "x-" | "x+" | "z-" | "z+";
export type InteriorStyle = "modern" | "marble" | "diner" | "club" | "cozy" | "medieval" | "forge" | "potion" | "dojo" | "royal" | "industrial";

export interface FurniturePlacement {
  type: string;
  x: number;
  y: number;
  z: number;
  rot: number;
  s: number;
  color: number;
}

export interface BuildingSpec {
  id: number;
  kind: BuildingKind;
  name: string;
  x: number;
  z: number;
  yBase: number;
  w: number;
  d: number;
  h: number;
  interiorH: number;
  color: number;
  roofColor: number;
  accentColor: number;
  tier: 0 | 1 | 2 | 3;
  style: "deco" | "glass" | "brick" | "timber" | "stone" | "japan";
  interiorStyle: InteriorStyle;
  doorSide: DoorSide;
  doorOffset: number;
  doorWidth: number;
  garageDoor: boolean;
  district: string;
  furniture: FurniturePlacement[];
  hp: number;
  maxHp: number;
  destroyed: boolean;
  sliceY: number; // current top relative to yBase (0 = full h)
  charAmount: number; // 0..0.65 darkening from battle damage
  cutGlow: number; // cursed slice glow timer on cut surface
  lastDamageTime: number;
  npcSpots: { x: number; y: number; z: number; role: string }[]; // shopkeepers inside interiors
}

export interface NeonSignDef {
  x: number;
  y: number;
  z: number;
  w: number;
  h: number;
  text: string;
  sub?: string;
  bn?: string;
  color: string;
  bg: string;
  face: DoorSide;
}

export interface RaceRoute {
  id: number;
  name: string;
  bn: string;
  startX: number;
  startZ: number;
  reward: number;
  checkpoints: { x: number; z: number }[];
}

export interface DeckRect {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  y: number;
}

export class RoadGraph {
  readonly nodes: { x: number; z: number }[] = [];
  readonly neighbors: number[][] = [];
  private keyMap = new Map<string, number>();

  addNode(x: number, z: number): number {
    const k = `${Math.round(x * 10)},${Math.round(z * 10)}`;
    const ex = this.keyMap.get(k);
    if (ex !== undefined) return ex;
    const id = this.nodes.length;
    this.nodes.push({ x, z });
    this.neighbors.push([]);
    this.keyMap.set(k, id);
    return id;
  }

  connect(a: number, b: number): void {
    if (a === b) return;
    if (!this.neighbors[a].includes(b)) this.neighbors[a].push(b);
    if (!this.neighbors[b].includes(a)) this.neighbors[b].push(a);
  }

  linkCoords(x1: number, z1: number, x2: number, z2: number): void {
    this.connect(this.addNode(x1, z1), this.addNode(x2, z2));
  }

  nearestNode(x: number, z: number): number {
    let best = 0;
    let bd = Infinity;
    for (let i = 0; i < this.nodes.length; i++) {
      const n = this.nodes[i];
      const d = (n.x - x) * (n.x - x) + (n.z - z) * (n.z - z);
      if (d < bd) { bd = d; best = i; }
    }
    return best;
  }

  /** Lane target along directed edge from node a to node b (right-hand traffic). */
  laneTarget(a: number, b: number, distAlong: number, laneOffset = LANE_OFFSET): { x: number; z: number } {
    const na = this.nodes[a];
    const nb = this.nodes[b];
    const dx = nb.x - na.x;
    const dz = nb.z - na.z;
    const len = Math.max(0.001, Math.hypot(dx, dz));
    const ux = dx / len;
    const uz = dz / len;
    // Right-hand vector = (-uz, ux)
    const rx = -uz;
    const rz = ux;
    const d = Math.min(distAlong, len);
    return { x: na.x + ux * d + rx * laneOffset, z: na.z + uz * d + rz * laneOffset };
  }

  shortestPath(startId: number, endId: number): number[] {
    const n = this.nodes.length;
    if (startId === endId) return [startId];
    const dist = new Float64Array(n).fill(Infinity);
    const prev = new Int32Array(n).fill(-1);
    const visited = new Uint8Array(n);
    dist[startId] = 0;
    for (let iter = 0; iter < n; iter++) {
      let u = -1;
      let best = Infinity;
      for (let i = 0; i < n; i++) {
        if (!visited[i] && dist[i] < best) { best = dist[i]; u = i; }
      }
      if (u < 0 || u === endId) break;
      visited[u] = 1;
      const un = this.nodes[u];
      for (const v of this.neighbors[u]) {
        if (visited[v]) continue;
        const vn = this.nodes[v];
        const cost = Math.hypot(vn.x - un.x, vn.z - un.z) * (un.z < -222 || vn.z < -222 ? 1.1 : 1);
        if (dist[u] + cost < dist[v]) {
          dist[v] = dist[u] + cost;
          prev[v] = u;
        }
      }
    }
    const path: number[] = [];
    let cur = endId;
    while (cur !== -1) {
      path.push(cur);
      if (cur === startId) break;
      cur = prev[cur];
    }
    if (path[path.length - 1] !== startId) return [startId, endId];
    path.reverse();
    return path;
  }

  buildRoute(x1: number, z1: number, x2: number, z2: number): { x: number; z: number }[] {
    const n1 = this.nearestNode(x1, z1);
    const n2 = this.nearestNode(x2, z2);
    const ids = this.shortestPath(n1, n2);
    const pts: { x: number; z: number }[] = [];
    const first = this.nodes[ids[0]];
    pts.push({ x: first.x, z: first.z });
    // Project start onto nearest road segment so GPS ribbon hugs the street
    const startProj = this.projectOntoNearestEdge(x1, z1);
    for (let k = 1; k < ids.length; k++) {
      const nd = this.nodes[ids[k]];
      const last = pts[pts.length - 1];
      if (Math.hypot(nd.x - last.x, nd.z - last.z) > 2) pts.push({ x: nd.x, z: nd.z });
    }
    const last = pts[pts.length - 1];
    if (Math.hypot(x2 - last.x, z2 - last.z) > 4) pts.push({ x: x2, z: z2 });
    // Prepend clean start stub if far from first node
    if (Math.hypot(startProj.x - pts[0].x, startProj.z - pts[0].z) > 6) {
      pts.unshift({ x: startProj.x, z: startProj.z });
    }
    void x1;
    return pts;
  }

  projectOntoNearestEdge(x: number, z: number): { x: number; z: number } {
    let bx = x, bz = z, bd = Infinity;
    for (let a = 0; a < this.nodes.length; a++) {
      for (const b of this.neighbors[a]) {
        if (b < a) continue;
        const na = this.nodes[a], nb = this.nodes[b];
        const dx = nb.x - na.x, dz = nb.z - na.z;
        const len2 = dx * dx + dz * dz || 1;
        const t = clamp(((x - na.x) * dx + (z - na.z) * dz) / len2, 0, 1);
        const px = na.x + dx * t, pz = na.z + dz * t;
        const d = Math.hypot(x - px, z - pz);
        if (d < bd) { bd = d; bx = px; bz = pz; }
      }
    }
    return { x: bx, z: bz };
  }

  /** Pick a sensible next traffic node from current segment (fromNode -> toNode). */
  nextTrafficNode(fromNode: number, toNode: number, rng: () => number): number {
    const nb = this.neighbors[toNode];
    if (nb.length === 0) return fromNode;
    const options = nb.filter((n) => n !== fromNode);
    if (options.length === 0) return fromNode;
    const cur = this.nodes[toNode];
    const prev = this.nodes[fromNode];
    const inX = cur.x - prev.x;
    const inZ = cur.z - prev.z;
    const straight: number[] = [];
    for (const o of options) {
      const nx = this.nodes[o].x - cur.x;
      const nz = this.nodes[o].z - cur.z;
      if (inX * nx + inZ * nz > 0) straight.push(o);
    }
    if (straight.length > 0 && rng() < 0.62) return straight[Math.floor(rng() * straight.length)];
    return options[Math.floor(rng() * options.length)];
  }
}

export interface WorldData {
  graph: RoadGraph;
  carGrid: ObstacleGrid;
  footGrid: ObstacleGrid;
  buildings: BuildingSpec[];
  signs: NeonSignDef[];
  palms: { x: number; z: number; scale: number; rot: number; state: number; fallAngle: number; fallVx: number; fallVz: number; burn: number }[];
  trees: { x: number; z: number; scale: number; rot: number; color: number; kind: "broad" | "sakura" | "mana" | "pine"; state: number; fallAngle: number; fallVx: number; fallVz: number }[];
  lamps: { x: number; z: number; rot: number; broken: boolean }[];
  umbrellas: { x: number; z: number; color: number }[];
  containers: { x: number; y: number; z: number; w: number; h: number; d: number; color: number }[];
  lawns: { x: number; z: number; w: number; d: number; color: number }[];
  pools: { x: number; z: number; w: number; d: number }[];
  flowerPatches: { x: number; z: number; w: number; d: number; species: 0 | 1 | 2 }[];
  barrels: { x: number; z: number; alive: boolean; respawn: number }[];
  hydrants: { x: number; z: number; broken: boolean; timer: number }[];
  propsSolid: { x: number; z: number; w: number; d: number; h: number; tag: string }[];
  decks: DeckRect[];
  ramps: RampSpot[];
  shops: ShopSpot[];
  stashes: StashSpot[];
  races: RaceRoute[];
  storyRaceCheckpoints: { x: number; z: number }[];
  poi: Record<string, { x: number; z: number; y?: number; label: string; bn?: string }>;
  startPlayer: { x: number; z: number; heading: number };
  startCar: { x: number; z: number; heading: number };
  boatSpawns: { x: number; z: number; heading: number; name: string }[];
}

const AVENUE_NAMES: Record<number, string> = {
  [-192]: "Ocean Drive",
  [-128]: "Coral Avenue",
  [-64]: "Civic Avenue",
  [0]: "Sunset Boulevard",
  [64]: "Neon Avenue",
  [128]: "Harbor Avenue",
  [192]: "Port Causeway",
};

const STREET_NAMES: Record<number, string> = {
  [-192]: "North Riverfront Rd",
  [-128]: "Palm Grove Street",
  [-64]: "Downtown Boulevard",
  [0]: "Neon Strip",
  [64]: "Mercado Street",
  [128]: "Palma Street",
  [192]: "South Point Drive",
  [-232]: "Quay Lantern Street",
  [-272]: "Cherry Blossom Street",
  [-312]: "Shrine Approach",
};

const AVENUE_BN: Record<number, string> = {
  [-192]: "ওশান ড্রাইভ", [-128]: "কোরাল অ্যাভিনিউ", [-64]: "সিভিক অ্যাভিনিউ", [0]: "সানসেট বুলেভার্ড",
  [64]: "নিয়ন অ্যাভিনিউ", [128]: "হারবার অ্যাভিনিউ", [192]: "পোর্ট কজওয়ে",
};

export function districtAt(x: number, z: number): string {
  if (z < RIVER_Z0) return "Cursed Quarter";
  if (z < RIVER_Z1) return "Moonlit River";
  if (x < WORLD.BEACH_TOP_X - 4) return "Sunset Beach";
  if (z < -172) return "Riverfront";
  if (x < -115) return "Ocean Drive";
  if (x > 135) return "Port Sunrise";
  if (z < -38) return "Downtown";
  if (z > 108) return "Little Palma";
  if (x < -12 && z > 8 && z < 56) return "Civic Park";
  return "Neon Market";
}

export function districtBn(d: string): string {
  const map: Record<string, string> = {
    "Ocean Drive": "ওশান ড্রাইভ",
    Downtown: "ডাউনটাউন",
    "Port Sunrise": "সানরাইজ বন্দর",
    "Little Palma": "লিটল পালমা",
    "Neon Market": "নিয়ন মার্কেট",
    "Civic Park": "সিভিক পার্ক",
    "Sunset Beach": "সানসেট বিচ",
    "Cursed Quarter": "কার্সড কোয়ার্টার",
    "Moonlit River": "মুনলিট নদী",
    Riverfront: "নদীর তীর",
  };
  return map[d] || d;
}

export function streetAt(x: number, z: number): string {
  let best = "";
  let bd = 12;
  for (const rx of X_ROADS) {
    const d = Math.abs(x - rx);
    if (d < bd) { bd = d; best = AVENUE_NAMES[rx] || "Avenue"; }
  }
  for (const rz of [...Z_ROADS, ...CROSS_STREETS_Z]) {
    if (z > RIVER_Z1 && rz < RIVER_Z1) continue;
    if (z < RIVER_Z0 && rz > RIVER_Z0) continue;
    const d = Math.abs(z - rz);
    if (d < bd) { bd = d; best = STREET_NAMES[rz] || "Street"; }
  }
  return best || districtAt(x, z);
}

export function buildWorldData(): WorldData {
  const rng = mulberry32(6192026);
  const graph = new RoadGraph();
  const buildings: BuildingSpec[] = [];
  const signs: NeonSignDef[] = [];
  const palms: WorldData["palms"] = [];
  const trees: WorldData["trees"] = [];
  const lamps: WorldData["lamps"] = [];
  const umbrellas: WorldData["umbrellas"] = [];
  const containers: WorldData["containers"] = [];
  const lawns: WorldData["lawns"] = [];
  const pools: WorldData["pools"] = [];
  const flowerPatches: WorldData["flowerPatches"] = [];
  const barrels: WorldData["barrels"] = [];
  const hydrants: WorldData["hydrants"] = [];
  const propsSolid: WorldData["propsSolid"] = [];
  const decks: DeckRect[] = [];
  const ramps: RampSpot[] = [];

  // ---- Road graph (modern grid + bridges + Cursed Quarter cobbles) ----
  for (const rz of Z_ROADS) {
    for (let i = 0; i < X_ROADS.length - 1; i++) graph.linkCoords(X_ROADS[i], rz, X_ROADS[i + 1], rz);
  }
  for (const rx of X_ROADS) {
    for (let j = 0; j < Z_ROADS.length - 1; j++) graph.linkCoords(rx, Z_ROADS[j], rx, Z_ROADS[j + 1]);
  }
  for (const bx of BRIDGE_XS) {
    graph.linkCoords(bx, -192, bx, -212);
    graph.linkCoords(bx, -212, bx, -232);
    // Pier/bridge mid node
    graph.addNode(bx, -212);
  }
  const XC = [-192, -128, -64, 0, 64, 128, 192];
  for (const cz of CROSS_STREETS_Z) {
    for (let i = 0; i < XC.length - 1; i++) graph.linkCoords(XC[i], cz, XC[i + 1], cz);
  }
  for (const cx of XC) {
    for (let j = 0; j < CROSS_STREETS_Z.length - 1; j++) {
      graph.linkCoords(cx, CROSS_STREETS_Z[j], cx, CROSS_STREETS_Z[j + 1]);
    }
  }
  // Castle spur from Shrine Approach to forecourt on bridge avenues
  for (const bx of BRIDGE_XS) graph.linkCoords(bx, -312, bx, -332);

  // Decks (piers over water)
  // West Sunset Pier & Ferris wheel platform
  decks.push({ minX: -308, maxX: -244, minZ: 12, maxZ: 36, y: WORLD.PIER_DECK_Y });
  decks.push({ minX: -310, maxX: -282, minZ: 2, maxZ: 46, y: WORLD.PIER_DECK_Y });
  // East harbor piers
  for (const pz of [-132, -40, 52, 144]) {
    decks.push({ minX: 258, maxX: 304, minZ: pz - 7, maxZ: pz + 7, y: 0.28 });
  }

  // POIs and clear zones
  const startPlayer = { x: -188.2, z: 46, heading: Math.PI };
  const startCar = { x: -188.2, z: 24, heading: Math.PI };

  const poi = {
    diner: { x: -176, z: -32, label: "Marisol's Diner", bn: "মারিসলের ডাইনার" },
    lockup: { x: 138, z: 32, label: "Vic's Harbor Lockup", bn: "ভিকের লকআপ" },
    showroom: { x: 14, z: -32, label: "Apex Auto Gallery", bn: "অ্যাপেক্স শোরুম" },
    raceStart: { x: -188.6, z: -104, label: "Ocean Drive Strip", bn: "ওশান ড্রাইভ স্ট্রিপ" },
    clubNova: { x: 14, z: 32, label: "Club Nova", bn: "ক্লাব নোভা" },
    warehouse: { x: 212, z: -96, label: "Harbor Warehouse 9", bn: "ওয়্যারহাউস নাইন" },
    bank: { x: -32, z: -18, label: "Crown County Bank", bn: "ক্রাউন ব্যাংক" },
    marinaParty: { x: -278, z: 24, y: 0.32, label: "Sunset Pier Party", bn: "সানসেট পিয়ার পার্টি" },
    safehouse: { x: -96, z: 176, label: "Sunset Palms Motel", bn: "সানসেট পামস মোটেল" },
    lighthouse: { x: 24, z: 240, label: "South Breakwater", bn: "সাউথ ব্রেকওয়াটার" },
    castle: { x: 0, z: -334, label: "Castle Courtyard", bn: "দুর্গ চত্বর" },
    tavern: { x: -20, z: -252, label: "Blue Lotus Tavern", bn: "ব্লু লোটাস টাভার্ন" },
    guild: { x: 20, z: -292, label: "Jujutsu Guild Hall", bn: "জুজুৎসু গিল্ড" },
  };

  const clearZones: { x: number; z: number; r: number }[] = [
    { x: startPlayer.x, z: startPlayer.z, r: 16 },
    { x: startCar.x, z: startCar.z, r: 14 },
    ...Object.values(poi).map((p) => ({ x: p.x, z: p.z, r: 13 })),
  ];
  const inClearZone = (x: number, z: number, pad = 0): boolean => {
    for (const c of clearZones) {
      if (Math.hypot(c.x - x, c.z - z) < c.r + pad) return true;
    }
    return false;
  };

  // Shops (placed on open aprons, all clear of obstacles)
  const shops: ShopSpot[] = [
    { id: "customs-west", type: "customs", name: "Gulfside Pay 'n' Spray", x: -168, z: 178, radius: 8.5, color: 0xff9f1c },
    { id: "customs-north", type: "customs", name: "Riverfront Spray Shop", x: 32, z: -180, radius: 8.5, color: 0xff9f1c },
    { id: "customs-port", type: "customs", name: "Harbor Spray Works", x: 214, z: 92, radius: 8.5, color: 0xff9f1c },
    { id: "surplus-1", type: "surplus", name: "Sunline Surplus — Market", x: 74, z: -42, radius: 7, color: 0xef476f },
    { id: "surplus-2", type: "surplus", name: "Sunline Surplus — Palma", x: -96, z: 124, radius: 7, color: 0xef476f },
    { id: "safehouse-1", type: "safehouse", name: "Sunset Palms Motel (Save & Rest)", x: poi.safehouse.x, z: poi.safehouse.z, radius: 7.5, color: 0x2de2e6 },
    { id: "food-diner", type: "food", name: "Marisol's Tacos ($15)", x: -177, z: -19, radius: 6, color: 0x8ac926 },
    { id: "food-beach", type: "food", name: "Boardwalk Shakes ($15)", x: -203, z: 58, radius: 6, color: 0x8ac926 },
    { id: "food-cq", type: "food", name: "Lantern Ramen Stand ($15)", x: 12, z: -262, radius: 6, color: 0x8ac926 },
    { id: "mage-guild", type: "mage", name: "Jujutsu Guild Master", x: poi.guild.x, z: poi.guild.z, radius: 8, color: 0xb14eff },
  ];
  for (const s of shops) clearZones.push({ x: s.x, z: s.z, r: s.radius + 4 });

  const decoColors = [0xffb3c6, 0x9bf6d4, 0xffd6a5, 0xfdffb6, 0xa0e7ff, 0xe0bbff, 0xfff1d0, 0xffadad];
  const glassColors = [0x3d5a80, 0x4f6d8f, 0x6d8ea0, 0x2f4858, 0x8fa3b0, 0x5e6f82, 0x9fb4c7];
  const brickColors = [0xc96f53, 0xd9a066, 0xe6ccb2, 0x8d99ae, 0xb08968, 0xf2d492];
  const houseColors = [0xfff3b0, 0xffc6ac, 0xbde0fe, 0xcaffbf, 0xfcd5ce, 0xe2cfc4, 0xfae1dd, 0xd8f3dc];
  const roofColors = [0xb5533c, 0x4a5568, 0x2a6f73, 0x7f5539, 0x5d4e6d];
  const timberWallColors = [0xf1e3c6, 0xead7b7, 0xf7efe0, 0xe5d3b3, 0xdcc8a5, 0xf3e9d2];
  const thatchRoofColors = [0x7a3b2e, 0x553c2e, 0x3d4f5d, 0x6b2d3c, 0x4a3b32, 0x2f4a4e];
  const containerColors = [0xd64545, 0x2a9d8f, 0xe9c46a, 0x264653, 0xe76f51, 0x457b9d, 0xf1faee];

  const centers = [-160, -96, -32, 32, 96, 160];
  const nextBuildingId = { v: 0 };

  const addBuilding = (spec: Omit<BuildingSpec, "id" | "furniture" | "npcSpots" | "hp" | "maxHp" | "destroyed" | "sliceY" | "charAmount" | "cutGlow" | "lastDamageTime"> & { furniture?: FurniturePlacement[]; npcSpots?: { x: number; y: number; z: number; role: string }[] }): BuildingSpec => {
    const b: BuildingSpec = {
      ...spec,
      id: nextBuildingId.v++,
      doorOffset: clamp(spec.doorOffset, -Math.max(0, (spec.doorSide === "z-" || spec.doorSide === "z+" ? spec.w : spec.d) / 2 - spec.doorWidth / 2 - 2.2), Math.max(0, (spec.doorSide === "z-" || spec.doorSide === "z+" ? spec.w : spec.d) / 2 - spec.doorWidth / 2 - 2.2)),
      furniture: spec.furniture || [],
      npcSpots: spec.npcSpots || [],
      hp: 500, maxHp: 500, destroyed: false, sliceY: 0, charAmount: 0, cutGlow: 0, lastDamageTime: 0,
    };
    b.maxHp = Math.round(220 + b.w * b.d * 0.16 + b.h * 7);
    b.hp = b.maxHp;
    buildings.push(b);
    return b;
  };

  // Modern blocks (6x6)
  for (const bx of centers) {
    for (const bz of centers) {
      // Civic Park
      if (bx === -32 && bz === 32) {
        lawns.push({ x: bx, z: bz, w: 42, d: 42, color: 0x4f9e57 });
        // Fountain collision box in propsSolid
        propsSolid.push({ x: bx, z: bz, w: 9, d: 9, h: 1.1, tag: "fountain" });
        flowerPatches.push({ x: bx - 13, z: bz, w: 8, d: 18, species: 0 });
        flowerPatches.push({ x: bx + 13, z: bz, w: 8, d: 18, species: 1 });
        flowerPatches.push({ x: bx, z: bz - 14, w: 16, d: 6, species: 2 });
        for (let i = 0; i < 16; i++) {
          const ang = (i / 16) * Math.PI * 2;
          const tx = bx + Math.cos(ang) * 18;
          const tz = bz + Math.sin(ang) * 18;
          trees.push({ x: tx, z: tz, scale: 0.95 + rng() * 0.3, rot: rng() * 6, color: 0xffffff, kind: "broad", state: 0, fallAngle: 0, fallVx: 0, fallVz: 0 });
        }
        for (let i = 0; i < 6; i++) {
          palms.push({ x: bx - 20 + i * 8, z: bz - 20, scale: 1, rot: rng() * 6, state: 0, fallAngle: 0, fallVx: 0, fallVz: 0, burn: 0 });
          palms.push({ x: bx - 20 + i * 8, z: bz + 20, scale: 1, rot: rng() * 6, state: 0, fallAngle: 0, fallVx: 0, fallVz: 0, burn: 0 });
        }
        continue;
      }

      // Ocean Drive column
      if (bx === -160) {
        // Marisol's Diner on bz = -32
        if (bz === -32) {
          const w = 22, d = 18, h = 7.5;
          const hx = -154, hz = -32;
          addBuilding({
            kind: "diner", name: "Marisol's Diner", x: hx, z: hz, yBase: 0, w, d, h, interiorH: 4.4,
            color: 0xd8e4ea, roofColor: 0xff4f79, accentColor: 0xff4f79, tier: 0, style: "deco", interiorStyle: "diner",
            doorSide: "x-", doorOffset: 0, doorWidth: 3.6, garageDoor: false, district: "Ocean Drive",
          });
          // Dining booths, counter, stools, kitchen
          const furn: FurniturePlacement[] = [];
          for (let i = -1; i <= 1; i++) {
            furn.push({ type: "dinerBooth", x: hx + 4, y: 0, z: hz + i * 5, rot: -Math.PI / 2, s: 1, color: 0xff3d6e });
          }
          furn.push({ type: "counter", x: hx - 3, y: 0, z: hz, rot: Math.PI / 2, s: 1.4, color: 0xffd6a5 });
          for (let i = -2; i <= 2; i++) furn.push({ type: "stool", x: hx - 5.2, y: 0, z: hz + i * 1.5, rot: 0, s: 1, color: 0xff4f79 });
          furn.push({ type: "kitchen", x: hx + 6, y: 0, z: hz + 6.5, rot: 0, s: 1, color: 0xcfd6de });
          buildings[buildings.length - 1].furniture = furn;
          buildings[buildings.length - 1].npcSpots.push({ x: hx - 1, y: 0, z: hz + 1, role: "food" });
          signs.push({ x: hx - w / 2 - 0.3, y: 6.2, z: hz, w: 3.4, h: 11, text: "MARISOL'S", sub: "DINER", bn: "ডাইনার", color: "#ffcf56", bg: "#2a1028", face: "x-" });
          signs.push({ x: hx, y: 8.6, z: hz - d / 2 - 0.25, w: 15, h: 2.4, text: "DINER", color: "#2de2e6", bg: "#151a2e", face: "z-" });
          continue;
        }
        // Motel / Custom garage on some blocks
        if (bz === 160) {
          // Gulfside Customs open garage near custom-west marker (-168, 178)
          const gx = -150, gz = 156;
          addBuilding({
            kind: "warehouse", name: "Gulfside Customs Garage", x: gx, z: gz, yBase: 0, w: 24, d: 18, h: 9, interiorH: 5.2,
            color: 0x6c7a89, roofColor: 0xff9f1c, accentColor: 0xff9f1c, tier: 0, style: "brick", interiorStyle: "industrial",
            doorSide: "z+", doorOffset: 0, doorWidth: 7, garageDoor: true, district: "Ocean Drive",
            furniture: [
              { type: "crate", x: gx - 8, y: 0, z: gz - 5, rot: 0.2, s: 1.4, color: 0xb08968 },
              { type: "crate", x: gx - 6, y: 0, z: gz - 6, rot: 0, s: 1.2, color: 0xb08968 },
              { type: "counter", x: gx + 8, y: 0, z: gz - 4, rot: -Math.PI / 2, s: 1, color: 0x8d99ae },
            ],
          });
          signs.push({ x: gx, y: 10.5, z: gz + 9.3, w: 16, h: 2.6, text: "PAY 'N' SPRAY", bn: "কাস্টমস", color: "#ff9f1c", bg: "#1d1b2e", face: "z+" });
          continue;
        }
        // Art-deco hotels with pools & walk-in lobbies
        const col = decoColors[Math.floor(rng() * decoColors.length)];
        const hx = bx - 2, hz = bz;
        const w = 24, d = 30, h = 20 + Math.floor(rng() * 4) * 4;
        const furn: FurniturePlacement[] = [
          { type: "counter", x: hx + 4, y: 0, z: hz - 6, rot: -Math.PI / 2, s: 1.2, color: 0xd4af37 },
          { type: "sofa", x: hx - 3, y: 0, z: hz + 5, rot: Math.PI / 2, s: 1.2, color: 0x3ec1b0 },
          { type: "sofa", x: hx - 3, y: 0, z: hz - 5, rot: Math.PI / 2, s: 1.2, color: 0x3ec1b0 },
          { type: "roundTable", x: hx - 4, y: 0, z: hz, rot: 0, s: 1, color: 0xffffff },
          { type: "plant", x: hx - 8, y: 0, z: hz - 10, rot: 0, s: 1.3, color: 0x2f8f4e },
          { type: "plant", x: hx - 8, y: 0, z: hz + 10, rot: 0, s: 1.3, color: 0x2f8f4e },
          { type: "chandelier", x: hx, y: 5.4, z: hz, rot: 0, s: 1.2, color: 0xffd166 },
          { type: "rug", x: hx - 2, y: 0.02, z: hz, rot: 0, s: 1.4, color: 0xc1121f },
        ];
        addBuilding({
          kind: "hotel", name: "Ocean Palms Hotel", x: hx, z: hz, yBase: 0, w, d, h, interiorH: 5.4,
          color: col, roofColor: 0xffffff, accentColor: 0xffffff, tier: h > 28 ? 2 : 1, style: "deco", interiorStyle: "marble",
          doorSide: "x-", doorOffset: 0, doorWidth: 3.8, garageDoor: false, district: "Ocean Drive", furniture: furn,
        });
        pools.push({ x: bx + 16, z: bz, w: 7, d: 15 });
        const hotelNames = [["OCEAN", "PALMS"], ["HOTEL", "LUNA"], ["PINK", "FLAMINGO"], ["CORAL", "REEF"], ["STARDUST", "MOTEL"]];
        const pair = hotelNames[Math.floor((bz + 200) / 64) % hotelNames.length];
        signs.push({ x: hx - w / 2 - 0.35, y: h * 0.65, z: hz - d * 0.3, w: 3.3, h: 10.5, text: pair[0], sub: pair[1], color: "#ff4fa3", bg: "#17142b", face: "x-" });
        signs.push({ x: hx - w / 2 - 0.3, y: 4.8, z: hz + 5, w: 8, h: 2, text: pair[1], color: "#2de2e6", bg: "#101d2b", face: "x-" });
        for (const pz of [-17, -9, 9, 17]) {
          palms.push({ x: bx - 20.5, z: bz + pz, scale: 1.1, rot: rng() * 6, state: 0, fallAngle: 0, fallVx: 0, fallVz: 0, burn: 0 });
        }
        continue;
      }

      // Little Palma residential south rows (bz >= 96, bx < 130)
      if (bz >= 96 && bx < 130) {
        // Safehouse motel block near (-96, 176) — motel on (-96, 160) north of safehouse marker
        if (bx === -96 && bz === 160) {
          const hx = -96, hz = 148;
          addBuilding({
            kind: "motel", name: "Sunset Palms Motel", x: hx, z: hz, yBase: 0, w: 32, d: 14, h: 8.5, interiorH: 3.8,
            color: 0xffd6a5, roofColor: 0x2a6f73, accentColor: 0x2de2e6, tier: 0, style: "deco", interiorStyle: "cozy",
            doorSide: "z+", doorOffset: 0, doorWidth: 3.2, garageDoor: false, district: "Little Palma",
            furniture: [
              { type: "bed", x: hx - 9, y: 0, z: hz, rot: Math.PI / 2, s: 1.1, color: 0x2de2e6 },
              { type: "bed", x: hx - 2, y: 0, z: hz, rot: Math.PI / 2, s: 1.1, color: 0xff5e7e },
              { type: "bed", x: hx + 6, y: 0, z: hz, rot: Math.PI / 2, s: 1.1, color: 0xffcf56 },
              { type: "counter", x: hx + 12, y: 0, z: hz - 2, rot: -Math.PI / 2, s: 1, color: 0xb08968 },
              { type: "sofa", x: hx + 10, y: 0, z: hz + 4, rot: 0, s: 1, color: 0x6c7ae0 },
            ],
          });
          signs.push({ x: hx, y: 10, z: hz + 7.3, w: 22, h: 2.8, text: "SUNSET PALMS MOTEL", bn: "সেফহাউস", color: "#2de2e6", bg: "#14283b", face: "z+" });
          continue;
        }
        // Sunline Surplus #2 building near (-96, 124) shop marker — shop at (-108, 136)? Keep marker clear, build shop behind
        if (bx === -96 && bz === 128) {
          const hx = -96, hz = 136;
          addBuilding({
            kind: "shop", name: "Sunline Surplus — Palma", x: hx, z: hz, yBase: 0, w: 20, d: 16, h: 8, interiorH: 4.2,
            color: 0x8d99ae, roofColor: 0xef476f, accentColor: 0xef476f, tier: 0, style: "brick", interiorStyle: "industrial",
            doorSide: "z-", doorOffset: 0, doorWidth: 3.4, garageDoor: false, district: "Little Palma",
          });
          continue;
        }
        lawns.push({ x: bx, z: bz, w: 42, d: 42, color: 0x65ad5f });
        for (const ox of [-11, 11]) {
          for (const oz of [-11, 11]) {
            const hx = bx + ox, hz = bz + oz;
            if (inClearZone(hx, hz, 8)) continue;
            const w = 11.5, d = 10.5, h = 5.2;
            const furn: FurniturePlacement[] = [
              { type: "bed", x: hx - 2.6, y: 0, z: hz - 2.2, rot: 0, s: 1, color: houseColors[Math.floor(rng() * houseColors.length)] },
              { type: "table", x: hx + 2.5, y: 0, z: hz - 2, rot: 0, s: 1, color: 0x9c6644 },
              { type: "chair", x: hx + 2.5, y: 0, z: hz - 0.4, rot: Math.PI, s: 1, color: 0x7f5539 },
              { type: "sofa", x: hx + 2.4, y: 0, z: hz + 2.6, rot: Math.PI, s: 0.95, color: 0x3a86ff },
              { type: "kitchen", x: hx - 3.2, y: 0, z: hz + 3.6, rot: Math.PI, s: 0.9, color: 0xe9ecef },
              { type: "floorLamp", x: hx - 4, y: 0, z: hz + 4, rot: 0, s: 1, color: 0xffd166 },
              { type: "rug", x: hx, y: 0.02, z: hz, rot: 0, s: 0.9, color: 0x8ac926 },
            ];
            const hc = houseColors[Math.floor(rng() * houseColors.length)];
            addBuilding({
              kind: "house", name: "Palma Bungalow", x: hx, z: hz, yBase: 0, w, d, h, interiorH: 3.5,
              color: hc, roofColor: roofColors[Math.floor(rng() * roofColors.length)], accentColor: 0xffffff, tier: 0, style: "brick", interiorStyle: "cozy",
              doorSide: "z+", doorOffset: 0, doorWidth: 2.2, garageDoor: false, district: "Little Palma", furniture: furn,
            });
            flowerPatches.push({ x: hx, z: hz + 8.5, w: 9, d: 2.4, species: 0 });
            if (rng() > 0.4) {
              palms.push({ x: hx + (rng() > 0.5 ? 8 : -8), z: hz - 7, scale: 0.9, rot: rng() * 6, state: 0, fallAngle: 0, fallVx: 0, fallVz: 0, burn: 0 });
            }
          }
        }
        continue;
      }

      // Downtown towers (north-central)
      if (bx >= -64 && bx <= 32 && bz <= -64) {
        // Crown Bank at (-32, -32)? That's Neon Market row — put bank here at (-32, -64) north part? Keep bank on (-32, -32) handled below. Downtown tower:
        for (let k = 0; k < 2; k++) {
          const layoutFlip = ((bx + bz) / 64) % 2 === 0;
          const ox = layoutFlip ? (k === 0 ? -10.5 : 10.5) : 0;
          const oz = layoutFlip ? 0 : (k === 0 ? -10.5 : 10.5);
          const w = layoutFlip ? 17 : 28;
          const d = layoutFlip ? 28 : 17;
          const h = 42 + Math.floor(rng() * 12) * 4.2;
          const col = glassColors[Math.floor(rng() * glassColors.length)];
          const furn: FurniturePlacement[] = [
            { type: "counter", x: bx + ox, y: 0, z: bz + oz - d * 0.28, rot: 0, s: 1.3, color: 0xe9ecef },
            { type: "desk", x: bx + ox - w * 0.26, y: 0, z: bz + oz, rot: 0, s: 1, color: 0x6c757d },
            { type: "desk", x: bx + ox + w * 0.26, y: 0, z: bz + oz, rot: 0, s: 1, color: 0x6c757d },
            { type: "sofa", x: bx + ox - w * 0.28, y: 0, z: bz + oz + d * 0.3, rot: Math.PI, s: 1, color: 0x2b2d42 },
            { type: "plant", x: bx + ox + w * 0.32, y: 0, z: bz + oz - d * 0.32, rot: 0, s: 1.2, color: 0x2f8f4e },
          ];
          addBuilding({
            kind: "office", name: "Downtown Tower", x: bx + ox, z: bz + oz, yBase: 0, w, d, h, interiorH: 4.8,
            color: col, roofColor: 0xced4da, accentColor: 0x2de2e6, tier: h > 68 ? 3 : 2, style: "glass", interiorStyle: "modern",
            doorSide: oz !== 0 ? (oz > 0 ? "z+" : "z-") : (ox > 0 ? "x+" : "x-"),
            doorOffset: 0, doorWidth: 3.8, garageDoor: false, district: "Downtown", furniture: furn,
          });
        }
        continue;
      }

      // Apex showroom block (32, -32)
      if (bx === 32 && bz === -32) {
        const sx = 40, sz = -32;
        addBuilding({
          kind: "showroom", name: "Apex Auto Gallery", x: sx, z: sz, yBase: 0, w: 22, d: 28, h: 9.5, interiorH: 5.5,
          color: 0xdee2e6, roofColor: 0x2b2d42, accentColor: 0xff2a3a, tier: 1, style: "glass", interiorStyle: "modern",
          doorSide: "x-", doorOffset: 0, doorWidth: 6.5, garageDoor: true, district: "Neon Market",
          furniture: [
            { type: "counter", x: sx + 6, y: 0, z: sz - 8, rot: -Math.PI / 2, s: 1, color: 0xffffff },
            { type: "sofa", x: sx + 6, y: 0, z: sz + 8, rot: -Math.PI / 2, s: 1, color: 0xd90429 },
          ],
        });
        signs.push({ x: sx, y: 11.5, z: sz - 14.3, w: 16, h: 2.4, text: "APEX AUTO", bn: "শোরুম", color: "#ff3355", bg: "#151521", face: "z-" });
        continue;
      }

      // Crown Bank on block (-32, -32): tower north half, cash marker on south plaza (-32,-18)
      if (bx === -32 && bz === -32) {
        const bxB = -32, bzB = -39;
        const furn: FurniturePlacement[] = [];
        for (let i = -2; i <= 2; i++) furn.push({ type: "counter", x: bxB + i * 4.2, y: 0, z: bzB - 4, rot: 0, s: 1, color: 0xd4af37 });
        furn.push({ type: "pillar", x: bxB - 7, y: 0, z: bzB + 3, rot: 0, s: 1.2, color: 0xffffff });
        furn.push({ type: "pillar", x: bxB + 7, y: 0, z: bzB + 3, rot: 0, s: 1.2, color: 0xffffff });
        furn.push({ type: "altar", x: bxB, y: 0, z: bzB - 10, rot: 0, s: 1.2, color: 0xd4af37 }); // vault chest stand
        addBuilding({
          kind: "bank", name: "Crown County Bank", x: bxB, z: bzB, yBase: 0, w: 30, d: 24, h: 84, interiorH: 6.2,
          color: 0xd8dee9, roofColor: 0xffd166, accentColor: 0xffd166, tier: 3, style: "deco", interiorStyle: "marble",
          doorSide: "z+", doorOffset: 0, doorWidth: 4.6, garageDoor: false, district: "Downtown", furniture: furn,
        });
        signs.push({ x: bxB, y: 10, z: bzB + 12.3, w: 15, h: 2.6, text: "CROWN BANK", bn: "ক্রাউন ব্যাংক", color: "#ffd166", bg: "#1d2030", face: "z+" });
        continue;
      }

      // Club Nova at (32, 32)
      if (bx === 32 && bz === 32) {
        const cx = 40, cz = 32;
        addBuilding({
          kind: "club", name: "Club Nova", x: cx, z: cz, yBase: 0, w: 24, d: 26, h: 12, interiorH: 6.5,
          color: 0x2b2440, roofColor: 0xff3d8b, accentColor: 0xff3d8b, tier: 1, style: "brick", interiorStyle: "club",
          doorSide: "x-", doorOffset: 0, doorWidth: 4, garageDoor: false, district: "Neon Market",
          furniture: [
            { type: "djbooth", x: cx + 7, y: 0, z: cz, rot: -Math.PI / 2, s: 1.2, color: 0xff3d8b },
            { type: "counter", x: cx, y: 0, z: cz - 9, rot: 0, s: 1.4, color: 0x9b5de5 },
            { type: "sofa", x: cx - 6, y: 0, z: cz - 8, rot: 0, s: 1.2, color: 0xf15bb5 },
            { type: "sofa", x: cx - 6, y: 0, z: cz + 8, rot: Math.PI, s: 1.2, color: 0x00bbf9 },
            { type: "chandelier", x: cx, y: 6.4, z: cz, rot: 0, s: 1.4, color: 0xff3d8b },
          ],
        });
        signs.push({ x: cx, y: 11.2, z: cz - 13.3, w: 15, h: 4, text: "CLUB NOVA", bn: "নোভা", color: "#ff3d8b", bg: "#140b24", face: "z-" });
        signs.push({ x: cx - 12.3, y: 9, z: cz, w: 3.6, h: 11, text: "NOVA", color: "#2de2e6", bg: "#121026", face: "x-" });
        continue;
      }

      // Vic's lockup garage block (160, 32): garage north half, lockup apron at (138, 32)
      if (bx === 160 && bz === 32) {
        const gx = 156, gz = 26;
        addBuilding({
          kind: "warehouse", name: "Vic's Lockup Warehouse", x: gx, z: gz, yBase: 0, w: 26, d: 18, h: 10, interiorH: 5.6,
          color: 0x9c8c7c, roofColor: 0x3d405b, accentColor: 0xffcf56, tier: 0, style: "brick", interiorStyle: "industrial",
          doorSide: "x-", doorOffset: 0, doorWidth: 7, garageDoor: true, district: "Port Sunrise",
          furniture: [
            { type: "crate", x: gx + 8, y: 0, z: gz - 5, rot: 0, s: 1.4, color: 0xb08968 },
            { type: "crate", x: gx + 8, y: 0, z: gz + 5, rot: 0.3, s: 1.4, color: 0x8d99ae },
            { type: "barrel", x: gx + 4, y: 0, z: gz - 7, rot: 0, s: 1, color: 0xef233c },
          ],
        });
        continue;
      }

      // Port Sunrise east industrial column (x = 160, z < 90) — warehouses & container yards
      if (bx === 160 && bz < 108) {
        if (bz === -32 || bz === 96) {
          // Open container yard
          for (let k = 0; k < 3; k++) {
            const cx = bx - 14 + k * 13, cz = bz - 15;
            containers.push({ x: cx, y: 0, z: cz, w: 11, h: 2.55, d: 4.8, color: containerColors[Math.floor(rng() * containerColors.length)] });
            if (rng() > 0.5) containers.push({ x: cx, y: 2.55, z: cz, w: 11, h: 2.55, d: 4.8, color: containerColors[Math.floor(rng() * containerColors.length)] });
            propsSolid.push({ x: cx, z: cz, w: 11, d: 4.8, h: 5.2, tag: "container" });
          }
          continue;
        }
        const w = 30, d = 24, h = 11;
        addBuilding({
          kind: "warehouse", name: "Sunrise Harbor Warehouse", x: bx, z: bz, yBase: 0, w, d, h, interiorH: 6,
          color: brickColors[Math.floor(rng() * brickColors.length)], roofColor: 0x495057, accentColor: 0xf4a261, tier: 0, style: "brick", interiorStyle: "industrial",
          doorSide: "x-", doorOffset: 0, doorWidth: 7, garageDoor: true, district: "Port Sunrise",
          furniture: [
            { type: "crate", x: bx - 8, y: 0, z: bz - 7, rot: 0, s: 1.5, color: 0xb08968 },
            { type: "crate", x: bx - 5, y: 0, z: bz - 7, rot: 0, s: 1.2, color: 0xb08968 },
            { type: "crate", x: bx + 8, y: 0, z: bz + 7, rot: 0.4, s: 1.6, color: 0x8d99ae },
            { type: "barrel", x: bx + 10, y: 0, z: bz - 5, rot: 0, s: 1.1, color: 0xef233c },
          ],
        });
        continue;
      }

      // Generic Neon Market mid-rises (with 2 buildings + courtyard alley)
      const col = brickColors[Math.floor(rng() * brickColors.length)];
      // Surplus #1 shop near (74, -42) marker — block (96, -32): place gun shop on west half with door facing marker
      if (bx === 96 && bz === -32) {
        addBuilding({
          kind: "shop", name: "Sunline Surplus — Market", x: 92, z: -32, yBase: 0, w: 22, d: 20, h: 9, interiorH: 4.4,
          color: 0x495057, roofColor: 0xef476f, accentColor: 0xef476f, tier: 1, style: "brick", interiorStyle: "industrial",
          doorSide: "x-", doorOffset: 0, doorWidth: 3.6, garageDoor: false, district: "Neon Market",
          furniture: [
            { type: "counter", x: 96, y: 0, z: -32, rot: Math.PI / 2, s: 1.3, color: 0x6c757d },
            { type: "weaponRack", x: 100, y: 0, z: -38, rot: -Math.PI / 2, s: 1.2, color: 0x343a40 },
            { type: "weaponRack", x: 100, y: 0, z: -26, rot: -Math.PI / 2, s: 1.2, color: 0x343a40 },
          ],
          npcSpots: [{ x: 97.5, y: 0, z: -32, role: "surplus" }],
        });
        signs.push({ x: 80.7, y: 7.5, z: -32, w: 3, h: 10, text: "GUNS", color: "#ef476f", bg: "#1d1120", face: "x-" });
        continue;
      }

      const orientX = rng() > 0.5;
      for (const off of [-11.2, 11.2]) {
        const ox = orientX ? off : 0;
        const oz = orientX ? 0 : off;
        const w = orientX ? 14.5 : 34;
        const d = orientX ? 34 : 14.5;
        const h = 13 + Math.floor(rng() * 5) * 4;
        const furn: FurniturePlacement[] = [
          { type: "desk", x: bx + ox - 2, y: 0, z: bz + oz - 3, rot: 0, s: 1, color: 0x8d99ae },
          { type: "table", x: bx + ox + 2.5, y: 0, z: bz + oz + 2, rot: 0.3, s: 1, color: 0xb08968 },
          { type: "chair", x: bx + ox + 2.5, y: 0, z: bz + oz + 3.6, rot: Math.PI, s: 1, color: 0x6c757d },
          { type: "bookshelf", x: bx + ox - w * 0.32, y: 0, z: bz + oz - d * 0.3, rot: Math.PI / 2, s: 1, color: 0x7f5539 },
          { type: "plant", x: bx + ox + 4, y: 0, z: bz + oz - 4, rot: 0, s: 1, color: 0x2f8f4e },
          { type: "sofa", x: bx + ox - 2, y: 0, z: bz + oz + 4, rot: Math.PI, s: 1, color: 0xe76f51 },
        ];
        addBuilding({
          kind: rng() > 0.75 ? "shop" : "office", name: "Neon Market Block", x: bx + ox, z: bz + oz, yBase: 0, w, d, h, interiorH: 4.2,
          color: col, roofColor: 0xced4da, accentColor: 0xffcf56, tier: h >= 22 ? 2 : 1, style: "brick", interiorStyle: "modern",
          doorSide: orientX ? (ox > 0 ? "x+" : "x-") : (oz > 0 ? "z+" : "z-"),
          doorOffset: 0, doorWidth: 3.4, garageDoor: false, district: districtAt(bx, bz), furniture: furn,
        });
      }
    }
  }

  // ---- Cursed Quarter (northern isekai town) ----
  const cqCentersX = [-160, -96, -32, 32, 96, 160];
  const cqCentersZ = [-252, -292];

  for (const bx of cqCentersX) {
    for (const bz of cqCentersZ) {
      // Landmark plot (-32, -252): Blue Lotus Tavern (east-facing door toward avenue x=0)
      if (bx === -32 && bz === -252) {
        const tx = -24, tz = -252;
        addBuilding({
          kind: "tavern", name: "Blue Lotus Tavern", x: tx, z: tz, yBase: 0, w: 20, d: 22, h: 10.5, interiorH: 4.6,
          color: 0xf3e9d2, roofColor: 0x7a3b2e, accentColor: 0x4a3222, tier: 0, style: "timber", interiorStyle: "medieval",
          doorSide: "x+", doorOffset: 0, doorWidth: 3.6, garageDoor: false, district: "Cursed Quarter",
          furniture: buildTavernFurniture(tx, tz),
          npcSpots: [{ x: tx - 5.5, y: 0, z: tz, role: "tavern" }],
        });
        signs.push({ x: tx + 10.4, y: 5.2, z: tz, w: 3.2, h: 8, text: "TAVERN", bn: "টাভার্ন", color: "#ffcf56", bg: "#2b170e", face: "x+" });
        flowerPatches.push({ x: tx - 2, z: tz - 12, w: 14, d: 2.5, species: 0 });
        continue;
      }
      // Blacksmith on (32, -252), door west toward avenue x=0
      if (bx === 32 && bz === -252) {
        const fx = 24, fz = -252;
        addBuilding({
          kind: "blacksmith", name: "Crimson Hammer Forge", x: fx, z: fz, yBase: 0, w: 18, d: 20, h: 9, interiorH: 5.2,
          color: 0x9c8c7c, roofColor: 0x4a3530, accentColor: 0xff6b35, tier: 0, style: "stone", interiorStyle: "forge",
          doorSide: "x-", doorOffset: 0, doorWidth: 4, garageDoor: false, district: "Cursed Quarter",
          furniture: [
            { type: "forge", x: fx + 5, y: 0, z: fz - 5, rot: -Math.PI / 2, s: 1.3, color: 0x5c4d42 },
            { type: "anvil", x: fx + 1, y: 0, z: fz - 2, rot: 0.4, s: 1.2, color: 0x343a40 },
            { type: "weaponRack", x: fx + 6, y: 0, z: fz + 5, rot: -Math.PI / 2, s: 1.2, color: 0x495057 },
            { type: "table", x: fx - 2, y: 0, z: fz + 5, rot: 0, s: 1.3, color: 0x6f4518 },
            { type: "barrel", x: fx - 4, y: 0, z: fz - 6, rot: 0, s: 1.2, color: 0x7f5539 },
            { type: "barrel", x: fx - 5.5, y: 0, z: fz - 5, rot: 0, s: 1.2, color: 0x7f5539 },
          ],
          npcSpots: [{ x: fx + 2.5, y: 0, z: fz - 3, role: "blacksmith" }],
        });
        continue;
      }
      // Potion shop on (-32, -292), door east toward avenue
      if (bx === -32 && bz === -292) {
        const px = -24, pz = -292;
        addBuilding({
          kind: "potion", name: "Witch's Apothecary", x: px, z: pz, yBase: 0, w: 19, d: 21, h: 11.5, interiorH: 4.8,
          color: 0xdcc8a5, roofColor: 0x553b70, accentColor: 0x9d4edd, tier: 0, style: "timber", interiorStyle: "potion",
          doorSide: "x+", doorOffset: 0, doorWidth: 3.2, garageDoor: false, district: "Cursed Quarter",
          furniture: [
            { type: "cauldron", x: px - 4, y: 0, z: pz, rot: 0, s: 1.3, color: 0x2b2d42 },
            { type: "potionShelf", x: px - 7, y: 0, z: pz - 6, rot: Math.PI / 2, s: 1.2, color: 0x6f4518 },
            { type: "potionShelf", x: px - 7, y: 0, z: pz + 6, rot: Math.PI / 2, s: 1.2, color: 0x6f4518 },
            { type: "bookshelf", x: px, y: 0, z: pz - 8.5, rot: 0, s: 1.2, color: 0x5e3d24 },
            { type: "table", x: px - 2, y: 0, z: pz + 6, rot: 0.4, s: 1.1, color: 0x7f5539 },
            { type: "crystal", x: px - 2, y: 1.05, z: pz + 6, rot: 0, s: 0.6, color: 0xc77dff },
            { type: "chandelier", x: px, y: 4.8, z: pz, rot: 0, s: 1, color: 0xc77dff },
          ],
          npcSpots: [{ x: px - 3, y: 0, z: pz - 2, role: "potion" }],
        });
        continue;
      }
      // Jujutsu Guild Hall on (32, -292), door west toward avenue x=0 (guild marker at (20,-292) forecourt)
      if (bx === 32 && bz === -292) {
        const gx = 26, gz = -292;
        addBuilding({
          kind: "guild", name: "Jujutsu Cursed Guild", x: gx, z: gz, yBase: 0, w: 22, d: 24, h: 15, interiorH: 6,
          color: 0xe8dcc8, roofColor: 0x23202e, accentColor: 0xb14eff, tier: 1, style: "japan", interiorStyle: "dojo",
          doorSide: "x-", doorOffset: 0, doorWidth: 4.2, garageDoor: false, district: "Cursed Quarter",
          furniture: [
            { type: "altar", x: gx + 6, y: 0, z: gz, rot: -Math.PI / 2, s: 1.4, color: 0xb14eff },
            { type: "pillar", x: gx - 4, y: 0, z: gz - 7, rot: 0, s: 1.1, color: 0x5e3d24 },
            { type: "pillar", x: gx - 4, y: 0, z: gz + 7, rot: 0, s: 1.1, color: 0x5e3d24 },
            { type: "pillar", x: gx + 3, y: 0, z: gz - 7, rot: 0, s: 1.1, color: 0x5e3d24 },
            { type: "pillar", x: gx + 3, y: 0, z: gz + 7, rot: 0, s: 1.1, color: 0x5e3d24 },
            { type: "rug", x: gx, y: 0.03, z: gz, rot: Math.PI / 2, s: 2.2, color: 0x6a1b9a },
            { type: "weaponRack", x: gx - 5, y: 0, z: gz - 9, rot: 0, s: 1.2, color: 0x2b2d42 },
            { type: "weaponRack", x: gx - 5, y: 0, z: gz + 9, rot: Math.PI, s: 1.2, color: 0x2b2d42 },
            { type: "bannerStand", x: gx + 8, y: 0, z: gz - 8, rot: 0, s: 1.3, color: 0xb14eff },
            { type: "bannerStand", x: gx + 8, y: 0, z: gz + 8, rot: 0, s: 1.3, color: 0xb14eff },
          ],
          npcSpots: [{ x: gx + 5, y: 0, z: gz + 2, role: "mage" }],
        });
        // Floating cursed crystal above guild tower placed by cityMesh via poi/landmark
        continue;
      }

      // Generic medieval cottage clusters (3 cottages per plot around courtyard)
      const spots: [number, number, DoorSide][] = [
        [bx - 8.5, bz - 6.5, "z+"],
        [bx + 8.5, bz - 6.5, "z+"],
        [bx, bz + 8, "z-"],
      ];
      for (let ci = 0; ci < spots.length; ci++) {
        const [cx, cz, side] = spots[ci];
        const w = ci === 2 ? 12 : 10.5;
        const d = ci === 2 ? 9.5 : 11;
        const h = 7.5 + Math.floor(rng() * 3) * 1.4;
        const furn: FurniturePlacement[] = [
          { type: "bed", x: cx - w * 0.28, y: 0, z: cz - d * 0.22, rot: 0, s: 0.95, color: [0x9b2226, 0x2a6f73, 0x7b2cbf][ci] },
          { type: "table", x: cx + 2.2, y: 0, z: cz + 0.5, rot: 0, s: 0.95, color: 0x7f5539 },
          { type: "chair", x: cx + 2.2, y: 0, z: cz + 2, rot: Math.PI, s: 1, color: 0x6f4518 },
          { type: "hearth", x: cx - w * 0.3, y: 0, z: cz + d * 0.3, rot: 0, s: 0.9, color: 0x6c757d },
          { type: "barrel", x: cx + w * 0.3, y: 0, z: cz - d * 0.28, rot: 0, s: 1, color: 0x7f5539 },
          { type: "bookshelf", x: cx + 0.5, y: 0, z: cz - d * 0.36, rot: 0, s: 0.85, color: 0x6f4518 },
          { type: "rug", x: cx, y: 0.02, z: cz, rot: 0, s: 0.75, color: 0x9d4edd },
        ];
        const wc = timberWallColors[Math.floor(rng() * timberWallColors.length)];
        addBuilding({
          kind: "cottage", name: "Cursed Quarter Cottage", x: cx, z: cz, yBase: 0, w, d, h, interiorH: 3.5,
          color: wc, roofColor: thatchRoofColors[Math.floor(rng() * thatchRoofColors.length)], accentColor: 0x4a3222, tier: 0, style: "timber", interiorStyle: "medieval",
          doorSide: side, doorOffset: 0, doorWidth: 2.3, garageDoor: false, district: "Cursed Quarter", furniture: furn,
        });
      }
      // Cherry blossoms & flower courtyards between cottages
      trees.push({ x: bx - 11, z: bz + 11, scale: 0.95, rot: rng() * 6, color: 0xffb7d5, kind: "sakura", state: 0, fallAngle: 0, fallVx: 0, fallVz: 0 });
      flowerPatches.push({ x: bx + 8, z: bz + 12, w: 5, d: 2.5, species: ciSpecies(bx, bz) });
      // Lantern strings across alleys handled in cityMesh
    }
  }

  function ciSpecies(x: number, z: number): 0 | 1 | 2 {
    return (Math.abs(Math.round(x + z)) % 3) as 0 | 1 | 2;
  }

  // Castle keep on northern terrace (yBase 2.5)
  addBuilding({
    kind: "castle", name: "Castle of the Cursed Crown", x: 0, z: -352, yBase: 2.5, w: 38, d: 24, h: 34, interiorH: 8.5,
    color: 0xc9c2d4, roofColor: 0x342a4d, accentColor: 0xb14eff, tier: 2, style: "stone", interiorStyle: "royal",
    doorSide: "z+", doorOffset: 0, doorWidth: 6.5, garageDoor: true, district: "Cursed Quarter",
    furniture: [
      { type: "throne", x: 0, y: 0, z: -360, rot: 0, s: 1.5, color: 0xffd166 },
      { type: "altar", x: 0, y: 0, z: -359, rot: 0, s: 1.6, color: 0x7b2cbf },
      { type: "rug", x: 0, y: 0.04, z: -349, rot: 0, s: 2.4, color: 0x9b1b30 },
      { type: "pillar", x: -9, y: 0, z: -357, rot: 0, s: 1.6, color: 0xe5e5e5 },
      { type: "pillar", x: 9, y: 0, z: -357, rot: 0, s: 1.6, color: 0xe5e5e5 },
      { type: "pillar", x: -9, y: 0, z: -349, rot: 0, s: 1.6, color: 0xe5e5e5 },
      { type: "pillar", x: 9, y: 0, z: -349, rot: 0, s: 1.6, color: 0xe5e5e5 },
      { type: "pillar", x: -9, y: 0, z: -342, rot: 0, s: 1.6, color: 0xe5e5e5 },
      { type: "pillar", x: 9, y: 0, z: -342, rot: 0, s: 1.6, color: 0xe5e5e5 },
      { type: "brazier", x: -5, y: 0, z: -344, rot: 0, s: 1.3, color: 0x495057 },
      { type: "brazier", x: 5, y: 0, z: -344, rot: 0, s: 1.3, color: 0x495057 },
      { type: "brazier", x: -5, y: 0, z: -354, rot: 0, s: 1.3, color: 0x495057 },
      { type: "brazier", x: 5, y: 0, z: -354, rot: 0, s: 1.3, color: 0x495057 },
    ],
  });

  // Perimeter castle/fantasy stone wall towers in Cursed Quarter (scenic propsSolid + spires in cityMesh)
  for (const tx of [-214, -80, 80, 216]) {
    propsSolid.push({ x: tx, z: -358, w: 9, d: 9, h: 16, tag: "watchtower" });
  }
  for (const wx of [-218, 220]) {
    for (const wz of [-345, -305, -265]) {
      propsSolid.push({ x: wx, z: wz, w: 7, d: 7, h: 13, tag: "watchtower" });
    }
  }

  // Port east container yard & cranes ground
  for (const bz of [-160, -96, -32, 32, 96, 160]) {
    for (let k = 0; k < 2; k++) {
      const cx = 236 + k * 14, cz = bz - 10 + k * 18;
      if (inClearZone(cx, cz, 7)) continue;
      if (Math.abs(cz - -96) < 12 && cx < 242) continue;
      containers.push({ x: cx, y: 0, z: cz, w: 11.5, h: 2.55, d: 5, color: containerColors[Math.floor(rng() * containerColors.length)] });
      if (k === 0) containers.push({ x: cx, y: 2.55, z: cz, w: 11.5, h: 2.55, d: 5, color: containerColors[Math.floor(rng() * containerColors.length)] });
      propsSolid.push({ x: cx, z: cz, w: 11.5, d: 5, h: k === 0 ? 5.1 : 2.6, tag: "container" });
    }
  }

  // Warehouse 9 distinct building near briefcase pickup (212,-96): big warehouse east of marker
  // (Place additional warehouse clear of pickup radius 11 — pickup at 212,-96, building at 226? Containers there; put sign banner instead.)
  signs.push({ x: 212, y: 8, z: -112, w: 14, h: 2.4, text: "WAREHOUSE 09", bn: "গুদাম ৯", color: "#ff9f1c", bg: "#1c1c26", face: "z+" });

  // Stunt ramps (on straight roads, over beach access, in Cursed Quarter & bridge approaches — clear zones)
  const rampDefs: [number, number, number][] = [
    [-188.6, -60, Math.PI], // Ocean Drive northbound
    [-188.6, 100, 0], // Ocean Drive southbound
    [0, -70, Math.PI], // Sunset Blvd northbound toward bridge
    [0, -146, Math.PI], // approach central bridge
    [128, -160, Math.PI], // harbor avenue toward bridge
    [-60, 192, Math.PI / 2], // south boulevard eastbound
    [-222, -160, -Math.PI / 2], // beach straight
    [212, 0, 0], // port road southbound
    [-64, -252, 0], // Cursed Quarter cross? (-64,-252 is cottage plot — move to cobble avenue!)
  ];
  // Fix last ramp to cobble avenue x=-128 (real street)
  rampDefs[rampDefs.length - 1] = [-128, -288, Math.PI];
  rampDefs.forEach(([x, z, heading], i) => {
    const length = 13, height = 2.9, width = 7.5;
    ramps.push({ id: i, x, z, heading, width, length, height });
    clearZones.push({ x, z, r: 11 });
  });

  // Sidewalk palms and lamps (off travel lanes, clear of mission markers & ramps)
  for (const rx of X_ROADS) {
    for (let z = -186; z <= 186; z += 24) {
      const side = ((Math.round(z / 24) & 1) === 0) ? 1 : -1;
      const px = rx + side * 9.2;
      if (rx === -192) continue; // Ocean Drive palms handled by hotel row & beach
      if (inClearZone(px, z, 1.2)) continue;
      if (ramps.some((r) => Math.hypot(r.x - px, r.z - z) < 11)) continue;
      palms.push({ x: px, z, scale: 0.9 + rng() * 0.22, rot: rng() * 6.28, state: 0, fallAngle: 0, fallVx: 0, fallVz: 0, burn: 0 });
    }
  }
  // Beach row palms along boardwalk (x = -203)
  for (let z = -186; z <= 236; z += 16) {
    if (Math.abs(z - 24) < 14) continue; // pier entrance
    if (inClearZone(-203, z, 1.5)) continue;
    palms.push({ x: -203.5, z, scale: 1.05 + rng() * 0.25, rot: rng() * 6.28, state: 0, fallAngle: 0, fallVx: 0, fallVz: 0, burn: 0 });
  }
  // Sakura & mana trees lining Cursed Quarter avenues
  for (const cx of XC) {
    for (const cz of [-244, -264, -282, -302, -322]) {
      for (const side of [-1, 1]) {
        const px = cx + side * 7.4;
        if (px < -208 || px > 212) continue;
        if (inClearZone(px, cz, 1.2)) continue;
        if (ramps.some((r) => Math.hypot(r.x - px, r.z - cz) < 9)) continue;
        const isMana = rng() > 0.78;
        trees.push({
          x: px, z: cz, scale: 0.85 + rng() * 0.25, rot: rng() * 6,
          color: isMana ? 0xc77dff : [0xffb7d5, 0xffc9de, 0xff9ec4][Math.floor(rng() * 3)],
          kind: isMana ? "mana" : "sakura", state: 0, fallAngle: 0, fallVx: 0, fallVz: 0,
        });
      }
    }
  }
  // Broadleaf trees along modern streets (certain sidewalks)
  for (const rz of Z_ROADS) {
    for (let x = -176; x <= 176; x += 44) {
      const pz = rz + ((x / 44) % 2 === 0 ? 9.4 : -9.4);
      if (inClearZone(x, pz, 1.5)) continue;
      if (ramps.some((r) => Math.hypot(r.x - x, r.z - pz) < 11)) continue;
      if (districtAt(x, pz) === "Port Sunrise" && x > 130) continue;
      trees.push({ x, z: pz, scale: 0.85 + rng() * 0.3, rot: rng() * 6, color: [0xd8ffd0, 0xc4f5b5, 0xfff4b8][Math.floor(rng() * 3)], kind: "broad", state: 0, fallAngle: 0, fallVx: 0, fallVz: 0 });
    }
  }

  // Street lamps
  for (const rx of X_ROADS) {
    for (let z = -180; z <= 184; z += 32) {
      lamps.push({ x: rx - 8.8, z: z + 6, rot: 0, broken: false });
      lamps.push({ x: rx + 8.8, z: z + 22, rot: Math.PI, broken: false });
    }
  }
  for (const rz of Z_ROADS) {
    for (let x = -168; x <= 176; x += 56) {
      lamps.push({ x: x + 14, z: rz - 8.8, rot: Math.PI / 2, broken: false });
      lamps.push({ x: x - 14, z: rz + 8.8, rot: -Math.PI / 2, broken: false });
    }
  }
  // Cursed Quarter lantern posts (rot used to flip arm)
  for (const cz of CROSS_STREETS_Z) {
    for (let x = -184; x <= 184; x += 32) {
      lamps.push({ x, z: cz - 7.5, rot: Math.PI / 2, broken: false });
      lamps.push({ x: x + 16, z: cz + 7.5, rot: -Math.PI / 2, broken: false });
    }
  }
  // Bridge lamps (lighted deck at night)
  for (const bx of BRIDGE_XS) {
    lamps.push({ x: bx - 7.6, z: -206, rot: 0, broken: false });
    lamps.push({ x: bx + 7.6, z: -218, rot: Math.PI, broken: false });
  }
  // Pier lamps
  for (let x = -252; x >= -304; x -= 13) {
    lamps.push({ x, z: 13.2, rot: Math.PI / 2, broken: false });
    lamps.push({ x, z: 34.8, rot: -Math.PI / 2, broken: false });
  }

  // Beach umbrellas & flower beds along Ocean Drive & boardwalk
  const umbColors = [0xff5e7e, 0x2de2e6, 0xffcf56, 0xa06cd5, 0x80ed99, 0xff9f1c];
  for (let i = 0; i < 90; i++) {
    const x = -240 + rng() * 32;
    const z = -185 + rng() * 420;
    if (z > -222 && z < -200) continue; // river
    if (Math.abs(z - 24) < 15) continue; // pier
    if (inClearZone(x, z, 2)) continue;
    umbrellas.push({ x, z, color: umbColors[i % umbColors.length] });
  }
  // Flower beds along Ocean Drive sidewalks & Cursed Quarter gardens
  for (let z = -180; z <= 180; z += 36) {
    flowerPatches.push({ x: -200, z, w: 2.2, d: 14, species: (Math.abs(z / 36) % 3) as 0 | 1 | 2 });
    flowerPatches.push({ x: -184, z: z + 12, w: 2.2, d: 12, species: 1 });
  }
  for (let x = -180; x <= 180; x += 36) {
    flowerPatches.push({ x, z: -226, w: 14, d: 2.5, species: (Math.abs(x / 36) % 3) as 0 | 1 | 2 });
  }

  // Explosive barrels & fire hydrants
  for (let i = 0; i < 64; i++) {
    const rx = X_ROADS[Math.floor(rng() * X_ROADS.length)];
    const rz = Z_ROADS[Math.floor(rng() * Z_ROADS.length)];
    const onX = rng() > 0.5;
    const bx = onX ? rx + (rng() > 0.5 ? 10.6 : -10.6) : rx + rng() * 40 - 20;
    const bz = onX ? rz + rng() * 40 - 20 : rz + (rng() > 0.5 ? 10.6 : -10.6);
    if (inClearZone(bx, bz, 0) || ramps.some((r) => Math.hypot(r.x - bx, r.z - bz) < 10)) continue;
    barrels.push({ x: bx, z: bz, alive: true, respawn: 0 });
  }
  // Extra barrels in port & Cursed Quarter
  for (const p of [[204, -60], [208, -64], [220, 40], [214, 124], [40, -320], [-40, -320], [12, -322], [-18, -244]]) {
    if (!inClearZone(p[0], p[1], 0)) barrels.push({ x: p[0], z: p[1], alive: true, respawn: 0 });
  }
  for (const rx of X_ROADS) {
    for (let z = -168; z <= 180; z += 48) {
      const hx = rx + 10.2, hz = z;
      if (!inClearZone(hx, hz, 0.5)) hydrants.push({ x: hx, z: hz, broken: false, timer: 0 });
    }
  }

  // Generic neon commercial signs on brick buildings
  const neonTexts = [
    ["NEON STRIP", "#2de2e6"], ["TACOS", "#ffcf56"], ["ARCADE", "#ff3d8b"], ["24HR MART", "#80ed99"],
    ["PALMS FM", "#ff9f1c"], ["SURF SHOP", "#2de2e6"], ["KARAOKE", "#ff3d8b"], ["PAWN SHOP", "#ffd166"],
  ];
  let signIdx = 0;
  for (const b of buildings) {
    if (b.style !== "brick" || b.district === "Cursed Quarter") continue;
    if (rng() > 0.55) continue;
    const nt = neonTexts[signIdx++ % neonTexts.length];
    const faceZ = rng() > 0.5;
    const dir = rng() > 0.5 ? 1 : -1;
    if (faceZ) {
      signs.push({ x: b.x, y: Math.min(b.h - 2, 6.5), z: b.z + dir * (b.d / 2 + 0.25), w: 7, h: 2.1, text: nt[0], color: nt[1], bg: "#141629", face: dir > 0 ? "z+" : "z-" });
    } else {
      signs.push({ x: b.x + dir * (b.w / 2 + 0.25), y: Math.min(b.h - 2, 6.5), z: b.z, w: 7, h: 2.1, text: nt[0], color: nt[1], bg: "#141629", face: dir > 0 ? "x+" : "x-" });
    }
  }

  // 20 hidden stashes
  const stashCoords: [number, number, string][] = [
    [-24, -32, "Civic Fountain Garden"],
    [-96, -96, "Downtown Alley"],
    [-24, -128, "Civic Backlot"],
    [96, -96, "Neon Service Alley"],
    [-160, 176, "Motel West Lawn"],
    [-240, -180, "North Beach Dune"],
    [-240, 176, "South Beach Dune"],
    [-304, 24, "Ferris Pier End"],
    [252, -180, "Port North Stacks"],
    [250, 180, "Port South Stacks"],
    [72, 72, "Mercado Courtyard"],
    [-160, 32, "Hotel Courtyard"],
    [160, -128, "Harbor Warehouse Rooflot"],
    [-64, -264, "Cursed Quarter Alley"],
    [64, -272, "Cherry Street Garden"],
    [0, -326, "Castle Forecourt Shrine"],
    [-14, -352, "Castle Throne Hall (west)"],
    [-32, -252, "Tavern Hearthside"],
    [26, -292, "Guild Dojo Inner"],
    [0, -252, "Lantern Avenue Center"],
  ];
  const stashes: StashSpot[] = stashCoords.map(([x, z, label], id) => ({
    id, x, y: 1.0, z, label,
  }));

  // Races
  const races: RaceRoute[] = [
    {
      id: 0, name: "Ocean Drive Sprint", bn: "ওশান ড্রাইভ স্প্রিন্ট",
      startX: -188.6, startZ: -90, reward: 650,
      checkpoints: [
        { x: -192, z: -128 }, { x: -192, z: -192 }, { x: -128, z: -192 }, { x: -64, z: -192 },
        { x: 0, z: -192 }, { x: 0, z: -128 }, { x: 0, z: -64 }, { x: -64, z: -64 },
        { x: -128, z: -64 }, { x: -192, z: -32 }, { x: -192, z: 32 },
      ],
    },
    {
      id: 1, name: "Cross-Realm Grand Prix", bn: "ক্রস-রিয়েলম গ্রাঁ প্রি",
      startX: 0, startZ: -150, reward: 1100,
      checkpoints: [
        { x: 0, z: -192 }, { x: 0, z: -212 }, { x: 0, z: -232 }, { x: 0, z: -272 },
        { x: -64, z: -272 }, { x: -128, z: -272 }, { x: -128, z: -232 }, { x: -128, z: -212 },
        { x: -128, z: -192 }, { x: -64, z: -192 }, { x: -64, z: -128 }, { x: 0, z: -128 },
      ],
    },
    {
      id: 2, name: "Neon Harbor Circuit", bn: "নিয়ন হারবার সার্কিট",
      startX: 3.4, startZ: -30, reward: 850,
      checkpoints: [
        { x: 0, z: -64 }, { x: 64, z: -64 }, { x: 128, z: -64 }, { x: 128, z: 0 },
        { x: 128, z: 64 }, { x: 64, z: 64 }, { x: 0, z: 64 }, { x: 0, z: 0 },
      ],
    },
  ];

  const storyRaceCheckpoints = [
    { x: -192, z: -64 }, { x: -128, z: -64 }, { x: -64, z: -64 }, { x: 0, z: -64 },
    { x: 64, z: -64 }, { x: 128, z: -64 }, { x: 128, z: 0 }, { x: 128, z: 64 },
    { x: 64, z: 64 }, { x: 0, z: 64 }, { x: -64, z: 64 }, { x: -128, z: 64 },
    { x: -192, z: 64 }, { x: -192, z: 0 },
  ];

  const boatSpawns = [
    { x: -251, z: 4, heading: -Math.PI / 2, name: "Marlin 220 Speedboat" },
    { x: -258, z: -48, heading: -Math.PI / 2, name: "Cayman Jet 400" },
    { x: 282, z: -40, heading: Math.PI / 2, name: "Port Runner" },
  ];

  const world: WorldData = {
    graph,
    carGrid: new ObstacleGrid(),
    footGrid: new ObstacleGrid(),
    buildings,
    signs,
    palms,
    trees,
    lamps,
    umbrellas,
    containers,
    lawns,
    pools,
    flowerPatches,
    barrels,
    hydrants,
    propsSolid,
    decks,
    ramps,
    shops,
    stashes,
    races,
    storyRaceCheckpoints,
    poi,
    startPlayer,
    startCar,
    boatSpawns,
  };

  rebuildCollisionGrids(world);
  return world;
}

function buildTavernFurniture(tx: number, tz: number): FurniturePlacement[] {
  const f: FurniturePlacement[] = [];
  // Long bar counter along west wall with stools & barrels behind
  f.push({ type: "counter", x: tx - 5.5, y: 0, z: tz, rot: Math.PI / 2, s: 1.8, color: 0x7f5539 });
  for (let i = -3; i <= 3; i++) f.push({ type: "stool", x: tx - 3.2, y: 0, z: tz + i * 1.5, rot: 0, s: 1, color: 0x6f4518 });
  f.push({ type: "barrel", x: tx - 8, y: 0, z: tz - 6, rot: 0, s: 1.2, color: 0x7f5539 });
  f.push({ type: "barrel", x: tx - 8, y: 0, z: tz - 4.5, rot: 0, s: 1.2, color: 0x7f5539 });
  f.push({ type: "barrel", x: tx - 8, y: 0, z: tz + 6, rot: 0, s: 1.2, color: 0x7f5539 });
  // Round tables + chairs in seating area
  for (const oz of [-6, 0, 6]) {
    f.push({ type: "roundTable", x: tx + 2.5, y: 0, z: tz + oz, rot: 0, s: 1.15, color: 0x8d5b3c });
    f.push({ type: "chair", x: tx + 4.4, y: 0, z: tz + oz, rot: -Math.PI / 2, s: 1, color: 0x6f4518 });
    f.push({ type: "chair", x: tx + 0.6, y: 0, z: tz + oz + 0.4, rot: Math.PI / 2, s: 1, color: 0x6f4518 });
  }
  // Fireplace on north wall, bookshelves, banners, chandelier
  f.push({ type: "hearth", x: tx, y: 0, z: tz - 9.5, rot: 0, s: 1.6, color: 0x6c757d });
  f.push({ type: "bookshelf", x: tx + 4, y: 0, z: tz - 9.5, rot: 0, s: 1.2, color: 0x6f4518 });
  f.push({ type: "chandelier", x: tx + 1, y: 4.5, z: tz, rot: 0, s: 1.4, color: 0xffb703 });
  f.push({ type: "rug", x: tx + 1, y: 0.02, z: tz, rot: 0, s: 1.5, color: 0x9b2226 });
  f.push({ type: "bannerStand", x: tx - 8, y: 0, z: tz + 9, rot: 0, s: 1.1, color: 0x9b2226 });
  return f;
}

// ---------------------------------------------------------------------------
// Furniture collision metadata & collision grid construction
// ---------------------------------------------------------------------------

export const FURNITURE_META: Record<string, { colW: number; colD: number; colH: number; collides: boolean }> = {
  table: { colW: 1.5, colD: 1.0, colH: 0.85, collides: true },
  roundTable: { colW: 1.3, colD: 1.3, colH: 0.85, collides: true },
  chair: { colW: 0.55, colD: 0.55, colH: 1.0, collides: false }, // chairs non-blocking so interiors never trap player
  stool: { colW: 0.45, colD: 0.45, colH: 0.7, collides: false },
  sofa: { colW: 2.0, colD: 0.9, colH: 0.85, collides: true },
  bed: { colW: 1.6, colD: 2.2, colH: 0.65, collides: true },
  counter: { colW: 3.4, colD: 0.85, colH: 1.1, collides: true },
  bookshelf: { colW: 2.0, colD: 0.5, colH: 2.2, collides: true },
  potionShelf: { colW: 2.0, colD: 0.5, colH: 2.2, collides: true },
  barrel: { colW: 0.85, colD: 0.85, colH: 1.05, collides: true },
  crate: { colW: 1.2, colD: 1.2, colH: 1.2, collides: true },
  pillar: { colW: 0.85, colD: 0.85, colH: 6.0, collides: true },
  floorLamp: { colW: 0.4, colD: 0.4, colH: 1.7, collides: false },
  rug: { colW: 2.5, colD: 2.5, colH: 0.05, collides: false },
  hearth: { colW: 2.0, colD: 0.9, colH: 1.8, collides: true },
  forge: { colW: 2.2, colD: 1.6, colH: 1.8, collides: true },
  throne: { colW: 1.5, colD: 1.3, colH: 2.2, collides: true },
  brazier: { colW: 0.8, colD: 0.8, colH: 1.3, collides: false },
  cauldron: { colW: 1.2, colD: 1.2, colH: 1.1, collides: true },
  anvil: { colW: 1.0, colD: 0.5, colH: 0.9, collides: true },
  weaponRack: { colW: 2.2, colD: 0.5, colH: 2.0, collides: true },
  plant: { colW: 0.7, colD: 0.7, colH: 1.6, collides: false },
  dinerBooth: { colW: 2.2, colD: 1.8, colH: 1.2, collides: true },
  kitchen: { colW: 2.4, colD: 0.8, colH: 1.05, collides: true },
  desk: { colW: 1.5, colD: 0.8, colH: 0.85, collides: true },
  djbooth: { colW: 2.6, colD: 1.2, colH: 1.4, collides: true },
  altar: { colW: 1.4, colD: 1.0, colH: 1.2, collides: true },
  chandelier: { colW: 1.2, colD: 1.2, colH: 0.6, collides: false },
  bannerStand: { colW: 0.4, colD: 0.4, colH: 2.8, collides: false },
  crystal: { colW: 0.5, colD: 0.5, colH: 0.8, collides: false },
};

interface WallOpening {
  c: number;
  halfW: number;
  y0: number; // relative to yBase
  y1: number;
}

function emitWallSpan(
  grid: ObstacleGrid,
  axis: "x" | "z", // 'x' = wall runs along X at fixed z, 'z' = wall runs along Z at fixed x
  fixedCoord: number,
  from: number,
  to: number,
  thick: number,
  yBase: number,
  effH: number,
  openings: WallOpening[],
  tag: string,
  refId: number,
): void {
  if (to - from < 0.15 || effH <= 0.2) return;
  openings.sort((a, b) => a.c - b.c);
  let cursor = from;
  const emitBox = (a: number, b: number, minY: number, maxY: number) => {
    if (b - a < 0.08 || maxY - minY < 0.08) return;
    if (axis === "x") {
      grid.add(a, b, fixedCoord - thick / 2, fixedCoord + thick / 2, maxY, tag, minY, refId);
    } else {
      grid.add(fixedCoord - thick / 2, fixedCoord + thick / 2, a, b, maxY, tag, minY, refId);
    }
  };

  for (const op of openings) {
    const l = Math.max(from, op.c - op.halfW);
    const r = Math.min(to, op.c + op.halfW);
    if (r <= l) continue;
    emitBox(cursor, l, yBase, yBase + effH);
    if (op.y0 > 0.05) emitBox(l, r, yBase, yBase + Math.min(effH, op.y0));
    if (op.y1 < effH - 0.05) emitBox(l, r, yBase + op.y1, yBase + effH);
    cursor = Math.max(cursor, r);
  }
  emitBox(cursor, to, yBase, yBase + effH);
}

export interface WallOpeningList { side: DoorSide; fixed: number; ops: WallOpening[] }

export function computeBuildingOpenings(b: BuildingSpec, effH: number): WallOpeningList[] {
  const t = 0.45;
  const x0 = b.x - b.w / 2;
  const x1 = b.x + b.w / 2;
  const z0 = b.z - b.d / 2;
  const z1 = b.z + b.d / 2;
  const roomCeil = Math.max(2.6, Math.min(b.interiorH, effH - 0.15));
  const garageMinY = b.garageDoor ? 4.5 : 3.2;

  const sideOpenings = (side: DoorSide, wallMin: number, wallMax: number, len: number): WallOpening[] => {
    const ops: WallOpening[] = [];
    const center = (wallMin + wallMax) * 0.5;
    if (side === b.doorSide) {
      const doorC = center + clamp(b.doorOffset, -len / 2 + b.doorWidth / 2 + 1, len / 2 - b.doorWidth / 2 - 1);
      ops.push({ c: doorC, halfW: b.doorWidth / 2, y0: 0, y1: garageMinY });
      if (len >= 16 && b.doorWidth < 6) {
        const flank = b.doorWidth / 2 + 3.4;
        if (doorC - flank - 1.2 > wallMin + 1.5) ops.push({ c: doorC - flank, halfW: 1.0, y0: 1.0, y1: Math.min(2.65, roomCeil - 0.25) });
        if (doorC + flank + 1.2 < wallMax - 1.5) ops.push({ c: doorC + flank, halfW: 1.0, y0: 1.0, y1: Math.min(2.65, roomCeil - 0.25) });
      }
    } else {
      const count = Math.max(1, Math.floor(len / 6.5));
      const winTop = Math.min(2.6, roomCeil - 0.35);
      if (winTop > 1.7) {
        for (let i = 0; i < count; i++) {
          const c = wallMin + (len * (i + 0.5)) / count;
          if (wallMin + 2 < c - 1 && wallMax - 2 > c + 1) ops.push({ c, halfW: 0.95, y0: 0.95, y1: winTop });
        }
      }
    }
    return ops;
  };

  return [
    { side: "z-", fixed: z0 + t / 2, ops: sideOpenings("z-", x0, x1, b.w) },
    { side: "z+", fixed: z1 - t / 2, ops: sideOpenings("z+", x0, x1, b.w) },
    { side: "x-", fixed: x0 + t / 2, ops: sideOpenings("x-", z0 + t, z1 - t, b.d - 2 * t) },
    { side: "x+", fixed: x1 - t / 2, ops: sideOpenings("x+", z0 + t, z1 - t, b.d - 2 * t) },
  ];
}

function buildBuildingWalls(world: WorldData, b: BuildingSpec, effH: number, grid: ObstacleGrid, forCars: boolean): void {
  const t = 0.45;
  const yBase = b.yBase;
  const roomCeil = Math.max(2.6, Math.min(b.interiorH, effH - 0.15));
  const x0 = b.x - b.w / 2;
  const x1 = b.x + b.w / 2;
  const z0 = b.z - b.d / 2;
  const z1 = b.z + b.d / 2;
  const sides = computeBuildingOpenings(b, effH);
  const z0s = sides[0].ops;
  const z1s = sides[1].ops;
  const x0s = sides[2].ops;
  const x1s = sides[3].ops;

  emitWallSpan(grid, "x", z0 + t / 2, x0, x1, t, yBase, effH, z0s, "wall", b.id);
  emitWallSpan(grid, "x", z1 - t / 2, x0, x1, t, yBase, effH, z1s, "wall", b.id);
  emitWallSpan(grid, "z", x0 + t / 2, z0 + t, z1 - t, t, yBase, effH, x0s, "wall", b.id);
  emitWallSpan(grid, "z", x1 - t / 2, z0 + t, z1 - t, t, yBase, effH, x1s, "wall", b.id);

  if (!forCars) {
    // Interior ceiling slab prevents jumping into hollow roof cavity
    const ceilY = yBase + roomCeil;
    grid.add(x0, x1, z0, z1, ceilY + 0.45, "ceiling", ceilY, b.id);
  }
}

export function rebuildCollisionGrids(world: WorldData): void {
  const carGrid = new ObstacleGrid();
  const footGrid = new ObstacleGrid();

  for (const b of world.buildings) {
    const effH = b.destroyed ? 0 : (b.sliceY > 0 ? b.sliceY : b.h);
    const x0 = b.x - b.w / 2, x1 = b.x + b.w / 2;
    const z0 = b.z - b.d / 2, z1 = b.z + b.d / 2;
    if (effH < 1.2) {
      // Rubble mound cover after collapse
      const rw = b.w * 0.72, rd = b.d * 0.72;
      carGrid.add(b.x - rw / 2, b.x + rw / 2, b.z - rd / 2, b.z + rd / 2, 1.35, "rubble", 0, b.id);
      footGrid.add(b.x - rw / 2, b.x + rw / 2, b.z - rd / 2, b.z + rd / 2, 1.2, "rubble", 0, b.id);
      continue;
    }
    if (b.garageDoor) {
      buildBuildingWalls(world, b, effH, carGrid, true);
    } else {
      carGrid.add(x0, x1, z0, z1, b.yBase + effH, "building", b.yBase, b.id);
    }
    buildBuildingWalls(world, b, effH, footGrid, false);

    const roomCeil = yFloorCeil(b, effH);
    for (const f of b.furniture) {
      const m = FURNITURE_META[f.type];
      if (!m || !m.collides) continue;
      if (f.y - b.yBase > roomCeil - 0.3) continue;
      const cs = Math.abs(Math.cos(f.rot));
      const sn = Math.abs(Math.sin(f.rot));
      const hw = (m.colW * f.s * cs + m.colD * f.s * sn) * 0.5;
      const hd = (m.colW * f.s * sn + m.colD * f.s * cs) * 0.5;
      const topY = f.y + m.colH * f.s;
      footGrid.add(f.x - hw, f.x + hw, f.z - hd, f.z + hd, topY, "furniture", f.y, b.id);
      if (m.colH * f.s > 0.9 && b.garageDoor) {
        carGrid.add(f.x - hw, f.x + hw, f.z - hd, f.z + hd, topY, "furniture", f.y, b.id);
      }
    }
  }

  // Static solid props
  for (const p of world.propsSolid) {
    carGrid.add(p.x - p.w / 2, p.x + p.w / 2, p.z - p.d / 2, p.z + p.d / 2, p.h, p.tag, 0, -1);
    footGrid.add(p.x - p.w / 2, p.x + p.w / 2, p.z - p.d / 2, p.z + p.d / 2, p.h, p.tag, 0, -1);
  }

  // Bridge railings (keep cars and pedestrians safely on bridge decks, let boats pass underneath)
  for (const bx of BRIDGE_XS) {
    for (const side of [-1, 1]) {
      const rx = bx + side * 7.2;
      carGrid.add(rx - 0.3, rx + 0.3, -219.5, -204.5, 3.3, "railing", 1.1, -1);
      footGrid.add(rx - 0.3, rx + 0.3, -219.5, -204.5, 3.3, "railing", 1.1, -1);
    }
  }
  // Pier side hulls: block boats at water level, ignored by cars driving on top of decks
  for (const d of world.decks) {
    carGrid.add(d.minX, d.maxX, d.minZ, d.maxZ, d.y - 0.06, "pier", -4, -1);
  }

  carGrid.build();
  footGrid.build();
  world.carGrid = carGrid;
  world.footGrid = footGrid;
}

function yFloorCeil(b: BuildingSpec, effH: number): number {
  return Math.max(2.6, Math.min(b.interiorH, effH - 0.15));
}

/** Terrain & structure ground height (includes river slopes, bridges, piers, ramps, castle terrace). */
export function baseTerrainHeight(x: number, z: number): number {
  // Bridge approaches & decks (width 14 m, half 7 m)
  for (let i = 0; i < BRIDGE_XS.length; i++) {
    const bx = BRIDGE_XS[i];
    if (Math.abs(x - bx) <= 7.0) {
      if (z <= -197 && z > -204) return ((-197 - z) / 7) * 1.3;
      if (z <= -204 && z >= -220) return 1.3;
      if (z < -220 && z >= -228) return ((z + 228) / 8) * 1.3;
    }
  }

  // West pier gentle ramp from beach up to deck
  if (z >= WORLD.PIER_Z0 && z <= WORLD.PIER_Z1 && x >= -246 && x <= -237) {
    const t = (-237 - x) / 9;
    const bh = beachHeight(x);
    return Math.max(bh, clamp(t, 0, 1) * WORLD.PIER_DECK_Y);
  }

  // Castle terrace & broad approach ramp
  if (Math.abs(x) <= 26 && z <= -338 && z >= -368) return 2.5;
  if (Math.abs(x) <= 11.5 && z > -338 && z <= -330) return ((-330 - z) / 8) * 2.5;

  // River canal channel
  if (z < RIVER_Z1 && z > RIVER_Z0) {
    const slopeW = 6.5;
    if (z > RIVER_Z1 - slopeW) {
      const t = (RIVER_Z1 - z) / slopeW;
      return lerp(0, WORLD.RIVER_BED_Y, t);
    }
    if (z < RIVER_Z0 + slopeW) {
      const t = (z - RIVER_Z0) / slopeW;
      return lerp(0, WORLD.RIVER_BED_Y, t);
    }
    return WORLD.RIVER_BED_Y;
  }

  if (x < WORLD.BEACH_SLOPE_X) return beachHeight(x);
  return 0;
}

function beachHeight(x: number): number {
  const slope = -0.056 * (x - WORLD.BEACH_SLOPE_X);
  return Math.max(WORLD.WATER_Y - 0.65, slope);
}

export function groundHeightAt(x: number, z: number, world: WorldData): number {
  let h = baseTerrainHeight(x, z);
  // Pier decks sit above beach/water
  for (let i = 0; i < world.decks.length; i++) {
    const d = world.decks[i];
    if (x >= d.minX && x <= d.maxX && z >= d.minZ && z <= d.maxZ && d.y > h) h = d.y;
  }
  for (let i = 0; i < world.ramps.length; i++) {
    const r = world.ramps[i];
    const dx = x - r.x, dz = z - r.z;
    const sh = Math.sin(r.heading), ch = Math.cos(r.heading);
    const u = dx * sh + dz * ch + r.length * 0.5;
    if (u < 0 || u > r.length) continue;
    const v = dx * ch - dz * sh;
    if (Math.abs(v) > r.width * 0.5) continue;
    const rh = (u / r.length) * r.height;
    if (rh > h) h = rh;
  }
  return h;
}

export function onPierDeck(x: number, z: number, world: WorldData): boolean {
  for (let i = 0; i < world.decks.length; i++) {
    const d = world.decks[i];
    if (x >= d.minX && x <= d.maxX && z >= d.minZ && z <= d.maxZ) return true;
  }
  return false;
}

export function isInWater(x: number, z: number, world: WorldData): boolean {
  if (onPierDeck(x, z, world)) return false;
  // Outside main island coastlines
  const inIsland = x >= -247.3 && x <= 264.5 && z >= -370 && z <= 262;
  if (!inIsland) return true;
  return baseTerrainHeight(x, z) < WORLD.WATER_Y - 0.1;
}

export function isNavigableBoatWater(x: number, z: number, world: WorldData): boolean {
  if (onPierDeck(x, z, world)) return false;
  // Bridge decks over water block boats if too tall — allow passage under deck (clearance checked separately)
  if (x >= -248 && x <= 265 && z >= -370 && z <= 262) {
    return baseTerrainHeight(x, z) < WORLD.WATER_Y - 0.32;
  }
  // Offshore water around island (within boat boundary)
  return Math.hypot(x * 0.8, z * 0.65) < WORLD.OUTER_BOUND;
}
