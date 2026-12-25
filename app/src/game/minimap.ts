import {
  X_ROADS, Z_ROADS, BRIDGE_XS, CROSS_STREETS_Z, RIVER_Z0, RIVER_Z1, ROAD_WIDTH, WORLD, CURSED_MIN_Z,
} from "./config";
import { clamp, wrapAngle } from "./math";
import { districtAt, districtBn, type WorldData } from "./worldData";
import type { PlayerSystem } from "./player";
import type { VehicleSystem } from "./vehicles";
import type { PoliceSystem } from "./police";
import type { PeopleSystem } from "./people";
import type { MissionsSystem } from "./missions";

const EXTENT = 385; // map covers [-385, 385]
const SIZE = 1024;
const SCALE = SIZE / (EXTENT * 2);

export interface MinimapContextData {
  world: WorldData;
  player: PlayerSystem;
  vehicles: VehicleSystem;
  police: PoliceSystem;
  people: PeopleSystem;
  missions: MissionsSystem;
  customWaypoint: { x: number; z: number } | null;
}

export class MinimapRenderer {
  private baseCanvas: HTMLCanvasElement;
  private dirtyBuildings = false;

  constructor(private world: WorldData) {
    this.baseCanvas = document.createElement("canvas");
    this.baseCanvas.width = SIZE;
    this.baseCanvas.height = SIZE;
    this.renderStaticMap();
  }

  invalidateBuildings(): void {
    this.dirtyBuildings = true;
  }

  private w2m(x: number, z: number): [number, number] {
    return [(x + EXTENT) * SCALE, (z + EXTENT) * SCALE];
  }

  private renderStaticMap(): void {
    const ctx = this.baseCanvas.getContext("2d")!;
    const W = SIZE;
    // Ocean background with subtle gradient
    const g = ctx.createLinearGradient(0, 0, W, W);
    g.addColorStop(0, "#0c3b52");
    g.addColorStop(0.5, "#10536b");
    g.addColorStop(1, "#0b3348");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, W);

    // Subtle water contour lines
    ctx.strokeStyle = "rgba(120, 210, 235, 0.06)";
    ctx.lineWidth = 1.5;
    for (let i = 0; i < 40; i++) {
      ctx.beginPath();
      for (let x = 0; x <= W; x += 24) {
        const y = (i * 28 + Math.sin(x * 0.02 + i) * 5);
        if (x === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }

    // West beach sand
    ctx.fillStyle = "#cbb488";
    const [sx0, sz0] = this.w2m(WORLD.SHORE_X, -205);
    const [sx1, sz1] = this.w2m(WORLD.BEACH_TOP_X + 2, 262);
    ctx.fillRect(sx0, sz0, sx1 - sx0, sz1 - sz0);

    // South breakwater spit
    ctx.fillStyle = "#cbb488";
    const [bx0, bz0] = this.w2m(-24, 232);
    const [bx1, bz1] = this.w2m(60, 262);
    ctx.fillRect(bx0, bz0, bx1 - bx0, bz1 - bz0);

    // Main city land mass
    ctx.fillStyle = "#2a323c";
    const [lx0, lz0] = this.w2m(WORLD.BEACH_TOP_X, -202);
    const [lx1, lz1] = this.w2m(262, 260);
    ctx.fillRect(lx0, lz0, lx1 - lx0, lz1 - lz0);

    // Cursed Quarter island north of river
    ctx.fillStyle = "#312d40";
    const [cx0, cz0] = this.w2m(-226, -374);
    const [cx1, cz1] = this.w2m(238, -222);
    ctx.fillRect(cx0, cz0, cx1 - cx0, cz1 - cz0);

    // Grass blocks / parks / lawns
    ctx.fillStyle = "#35543d";
    for (const l of this.world.lawns) {
      const [ax, az] = this.w2m(l.x - l.w / 2, l.z - l.d / 2);
      ctx.fillRect(ax, az, l.w * SCALE, l.d * SCALE);
    }

    // Roads (modern city grid)
    ctx.fillStyle = "#485260";
    for (const rx of X_ROADS) {
      const [x0] = this.w2m(rx - ROAD_WIDTH / 2, 0);
      ctx.fillRect(x0, this.w2m(0, -202)[1], ROAD_WIDTH * SCALE, (404) * SCALE);
    }
    for (const rz of Z_ROADS) {
      const [, z0] = this.w2m(0, rz - ROAD_WIDTH / 2);
      ctx.fillRect(this.w2m(-202, 0)[0], z0, 404 * SCALE, ROAD_WIDTH * SCALE);
    }
    // Boardwalk along beach
    ctx.fillStyle = "#7b6d5c";
    ctx.fillRect(this.w2m(-203, -202)[0], this.w2m(0, -202)[1], 5 * SCALE, 404 * SCALE);

    // Bridges & Cursed Quarter roads
    ctx.fillStyle = "#4a4558";
    for (const bx of BRIDGE_XS) {
      ctx.fillRect(this.w2m(bx - 7, -334)[0], this.w2m(0, -334)[1], 14 * SCALE, (334 + CURSED_MIN_Z + 104) * SCALE);
    }
    for (const rz of CROSS_STREETS_Z) {
      ctx.fillRect(this.w2m(-192, rz - 7)[0], this.w2m(0, rz - 7)[1], 384 * SCALE, 14 * SCALE);
    }

    // Lane center dashes on modern roads
    ctx.strokeStyle = "rgba(230, 210, 130, 0.32)";
    ctx.lineWidth = 1.2;
    ctx.setLineDash([5, 7]);
    for (const rx of X_ROADS) {
      ctx.beginPath();
      ctx.moveTo(this.w2m(rx, 0)[0], this.w2m(0, -198)[1]);
      ctx.lineTo(this.w2m(rx, 0)[0], this.w2m(0, 198)[1]);
      ctx.stroke();
    }
    for (const rz of Z_ROADS) {
      ctx.beginPath();
      ctx.moveTo(this.w2m(-198, rz)[0], this.w2m(0, rz)[1]);
      ctx.lineTo(this.w2m(198, rz)[0], this.w2m(0, rz)[1]);
      ctx.stroke();
    }
    ctx.setLineDash([]);

    // River canal water strip over land (with sandy/stone banks)
    ctx.fillStyle = "#156b85";
    ctx.fillRect(this.w2m(-248, RIVER_Z1)[0], this.w2m(0, RIVER_Z1)[1], (512) * SCALE, (RIVER_Z1 - RIVER_Z0) * SCALE);
    // Redraw bridge spans over river
    ctx.fillStyle = "#535c6b";
    for (const bx of BRIDGE_XS) {
      ctx.fillRect(this.w2m(bx - 7, -224)[0], this.w2m(0, -224)[1], 14 * SCALE, 24 * SCALE);
    }

    // Piers & decks
    ctx.fillStyle = "#8f7b62";
    for (const d of this.world.decks) {
      const [x0, z0] = this.w2m(d.minX, d.minZ);
      ctx.fillRect(x0, z0, (d.maxX - d.minX) * SCALE, (d.maxZ - d.minZ) * SCALE);
    }

    // Building footprints
    for (const b of this.world.buildings) {
      if (b.destroyed) continue;
      const [x0, z0] = this.w2m(b.x - b.w / 2, b.z - b.d / 2);
      ctx.fillStyle = b.district === "Cursed Quarter" ? "#8e84a8" : (b.tier >= 2 ? "#b7c3d4" : "#98a3b2");
      ctx.fillRect(x0, z0, b.w * SCALE, b.d * SCALE);
      ctx.strokeStyle = "rgba(12,16,22,0.65)";
      ctx.lineWidth = 1;
      ctx.strokeRect(x0, z0, b.w * SCALE, b.d * SCALE);
    }
    this.dirtyBuildings = false;
  }

  /** Draws radar into a square (or slightly wide) canvas. */
  drawRadar(canvas: HTMLCanvasElement, d: MinimapContextData): void {
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const w = canvas.width, h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    const px = d.player.x, pz = d.player.z;
    const yaw = d.player.inCar && d.vehicles.playerCar
      ? wrapAngle(d.player.camYaw)
      : d.player.camYaw;
    const radiusPx = Math.min(w, h) * 0.5 - 2;
    const viewMeters = 105; // meters radius shown on radar
    const scale = radiusPx / viewMeters;

    // Circular radar mask (GTA style circle bottom-left)
    ctx.save();
    ctx.beginPath();
    ctx.arc(w / 2, h / 2, radiusPx, 0, Math.PI * 2);
    ctx.clip();

    ctx.fillStyle = "#123444";
    ctx.fillRect(0, 0, w, h);

    ctx.save();
    ctx.translate(w / 2, h / 2);
    ctx.rotate(yaw);
    const mapPx = (px + EXTENT) * SCALE;
    const mapPz = (pz + EXTENT) * SCALE;
    // Draw region around player from baseCanvas using transform
    const k = scale / SCALE;
    ctx.scale(k, k);
    ctx.drawImage(this.baseCanvas, -mapPx, -mapPz);

    // GPS route polyline in rotated frame
    const gps = d.missions.gpsPoints;
    if (gps.length >= 2) {
      ctx.strokeStyle = "#ffd166";
      ctx.lineWidth = 5.5 / k;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.beginPath();
      ctx.moveTo((gps[0].x - px), (gps[0].z - pz));
      for (let i = 1; i < gps.length; i++) ctx.lineTo(gps[i].x - px, gps[i].z - pz);
      if (d.missions.targetPos) ctx.lineTo(d.missions.targetPos.x - px, d.missions.targetPos.z - pz);
      ctx.stroke();
    }

    // Rubble / destroyed buildings overlay in radar view
    ctx.fillStyle = "rgba(35, 28, 32, 0.85)";
    for (const b of this.world.buildings) {
      if (!b.destroyed && b.sliceY <= 0) continue;
      if (Math.abs(b.x - px) > viewMeters * 1.5 || Math.abs(b.z - pz) > viewMeters * 1.5) continue;
      ctx.fillRect(b.x - b.w / 2, b.z - b.d / 2, b.w, b.d);
    }

    ctx.restore(); // back to unrotated screen space

    // Helper: world -> radar screen coords
    const cosY = Math.cos(yaw), sinY = Math.sin(yaw);
    const toScreen = (wx: number, wz: number): [number, number] => {
      const rx = (wx - px) * scale, rz = (wz - pz) * scale;
      return [w / 2 + rx * cosY - rz * sinY, h / 2 + rx * sinY + rz * cosY];
    };

    // Shops icons
    for (const s of this.world.shops) {
      const [sx, sy] = toScreen(s.x, s.z);
      if (Math.hypot(sx - w / 2, sy - h / 2) > radiusPx - 8) continue;
      ctx.fillStyle = s.type === "customs" ? "#4ade80" : s.type === "surplus" ? "#fb923c" : s.type === "food" ? "#f472b6" : s.type === "mage" ? "#c084fc" : "#60a5fa";
      ctx.strokeStyle = "#0b0f18";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.rect(sx - 5, sy - 5, 10, 10);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "#071018";
      ctx.font = "bold 8px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(s.type === "customs" ? "C" : s.type === "surplus" ? "G" : s.type === "food" ? "F" : s.type === "mage" ? "M" : "H", sx, sy + 0.5);
    }

    // Race start flags
    for (const r of this.world.races) {
      const [sx, sy] = toScreen(r.startX, r.startZ);
      if (Math.hypot(sx - w / 2, sy - h / 2) > radiusPx - 9) continue;
      ctx.fillStyle = "#e2e8f0";
      ctx.fillRect(sx - 5, sy - 5, 10, 10);
      ctx.fillStyle = "#0f172a";
      ctx.fillRect(sx - 5, sy - 5, 5, 5);
      ctx.fillRect(sx, sy, 5, 5);
    }

    // Nearby police cars
    for (const c of d.vehicles.cars) {
      if (!c.active || c.ai !== "police") continue;
      if (Math.abs(c.x - px) > viewMeters || Math.abs(c.z - pz) > viewMeters) continue;
      const [sx, sy] = toScreen(c.x, c.z);
      const flash = d.police.stars > 0 && Math.floor(performance.now() / 200) % 2 === 0;
      ctx.fillStyle = flash ? "#38bdf8" : "#ef4444";
      ctx.strokeStyle = "#fff";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(sx, sy, 4, 0, Math.PI * 2);
      ctx.fill(); ctx.stroke();
    }

    // Race rivals
    if (d.missions.race) {
      for (const id of d.missions.race.rivalIds) {
        const c = d.vehicles.cars[id];
        if (!c || !c.active) continue;
        const [sx, sy] = toScreen(c.x, c.z);
        ctx.fillStyle = "#ff5d8f";
        ctx.beginPath(); ctx.arc(sx, sy, 4, 0, Math.PI * 2); ctx.fill();
      }
    }

    // Nearby cursed spirits (purple dots)
    for (const s of d.people.spirits) {
      if (!s.active || s.dying > 0) continue;
      if (Math.hypot(s.x - px, s.z - pz) > viewMeters) continue;
      const [sx, sy] = toScreen(s.x, s.z);
      ctx.fillStyle = "#c084fc";
      ctx.beginPath(); ctx.arc(sx, sy, 3.8, 0, Math.PI * 2); ctx.fill();
    }

    // Stashes within radar range
    for (const st of this.world.stashes) {
      if (Math.hypot(st.x - px, st.z - pz) > viewMeters * 0.7) continue;
      const [sx, sy] = toScreen(st.x, st.z);
      ctx.fillStyle = "#4ade80";
      ctx.fillRect(sx - 2.5, sy - 2.5, 5, 5);
    }

    // Objective target star (clamped to edge of radar if far!)
    if (d.missions.targetPos) {
      const t = d.missions.targetPos;
      const [sx, sy] = toScreen(t.x, t.z);
      const dx = sx - w / 2, dy = sy - h / 2;
      const dist = Math.hypot(dx, dy);
      const maxR = radiusPx - 11;
      const ex = dist > maxR ? w / 2 + (dx / dist) * maxR : sx;
      const ey = dist > maxR ? h / 2 + (dy / dist) * maxR : sy;
      this.drawStar(ctx, ex, ey, 8, d.missions.missionRunning ? "#22d3ee" : "#ffd166");
    }

    // Custom waypoint marker
    if (d.missions.customWaypoint) {
      const t = d.missions.customWaypoint;
      const [sx, sy] = toScreen(t.x, t.z);
      ctx.fillStyle = "#c084fc";
      ctx.beginPath(); ctx.arc(clamp(sx, 12, w - 12), clamp(sy, 12, h - 12), 5, 0, Math.PI * 2); ctx.fill();
    }

    // Helicopter blip
    if (d.police.heliActive) {
      // Approximate heli position from searchlight? Draw at player's vicinity edge toward heli — use searchTarget world position if exposed
      const heliObj = (d.police as unknown as { heliX: number; heliZ: number }).heliX;
      const hz = (d.police as unknown as { heliX: number; heliZ: number }).heliZ;
      void heliObj;
      const [sx, sy] = toScreen(heliObj, hz);
      ctx.strokeStyle = "#fff";
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(sx - 5, sy); ctx.lineTo(sx + 5, sy);
      ctx.moveTo(sx, sy - 5); ctx.lineTo(sx, sy + 5);
      ctx.stroke();
    }

    // Player arrow (center, pointing up)
    ctx.save();
    ctx.translate(w / 2, h / 2);
    ctx.fillStyle = "#ffffff";
    ctx.strokeStyle = "#0b1220";
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.moveTo(0, -8);
    ctx.lineTo(6.2, 6.5);
    ctx.lineTo(0, 3.4);
    ctx.lineTo(-6.2, 6.5);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();

    // North indicator on rim (N is at world -Z)
    // North world dir (0, -1): rotated by yaw gives (sin(yaw), -cos(yaw))
    const nx = Math.sin(yaw), ny = -Math.cos(yaw);
    const nxPos = w / 2 + nx * (radiusPx - 13), nyPos = h / 2 + ny * (radiusPx - 13);
    ctx.fillStyle = "#f8fafc";
    ctx.font = "bold 13px sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("N", nxPos, nyPos);

    ctx.restore(); // end circular clip

    // Outer ring
    ctx.strokeStyle = "rgba(226, 232, 240, 0.55)";
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(w / 2, h / 2, radiusPx, 0, Math.PI * 2);
    ctx.stroke();

    if (this.dirtyBuildings) {
      // Rebuild static map occasionally when destruction happened (throttled by Game)
      this.renderStaticMap();
    }
  }

  private drawStar(ctx: CanvasRenderingContext2D, cx: number, cy: number, r: number, color: string): void {
    ctx.save();
    ctx.translate(cx, cy);
    ctx.fillStyle = color;
    ctx.strokeStyle = "#0b1220";
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (let i = 0; i < 10; i++) {
      const a = -Math.PI / 2 + (i * Math.PI) / 5;
      const rad = i % 2 === 0 ? r : r * 0.45;
      if (i === 0) ctx.moveTo(Math.cos(a) * rad, Math.sin(a) * rad);
      else ctx.lineTo(Math.cos(a) * rad, Math.sin(a) * rad);
    }
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  /** Full-screen interactive map render. Clicking converts screen coords via screenToWorld. */
  drawFullMap(canvas: HTMLCanvasElement, d: MinimapContextData, showLabels = true): void {
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const cw = canvas.width, ch = canvas.height;
    ctx.clearRect(0, 0, cw, ch);
    ctx.fillStyle = "#0b2636";
    ctx.fillRect(0, 0, cw, ch);

    // Fit whole map preserving aspect ratio (square source)
    const side = Math.min(cw, ch);
    const ox = (cw - side) / 2, oy = (ch - side) / 2;
    ctx.drawImage(this.baseCanvas, ox, oy, side, side);

    const w2s = (wx: number, wz: number): [number, number] => [
      ox + ((wx + EXTENT) / (EXTENT * 2)) * side,
      oy + ((wz + EXTENT) / (EXTENT * 2)) * side,
    ];

    // Destroyed buildings tinted dark
    ctx.fillStyle = "rgba(22, 18, 24, 0.85)";
    for (const b of this.world.buildings) {
      if (!b.destroyed && b.sliceY <= 0) continue;
      const [x0, z0] = w2s(b.x - b.w / 2, b.z - b.d / 2);
      ctx.fillRect(x0, z0, (b.w / (EXTENT * 2)) * side, (b.d / (EXTENT * 2)) * side);
    }

    if (showLabels) {
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      // District labels
      const districts: { x: number; z: number; label: string; bn?: string }[] = [
        { x: -168, z: 30, label: "OCEAN DRIVE" },
        { x: -20, z: -110, label: "DOWNTOWN" },
        { x: 64, z: -18, label: "NEON MARKET" },
        { x: -40, z: 145, label: "LITTLE PALMA" },
        { x: 195, z: -45, label: "PORT SUNRISE" },
        { x: -222, z: 95, label: "SUNSET BEACH" },
        { x: 10, z: -272, label: "CURSED QUARTER", bn: "অভিশপ্ত কোয়ার্টার" },
        { x: 0, z: -335, label: "CASTLE COURTYARD" },
      ];
      for (const dd of districts) {
        const [tx, ty] = w2s(dd.x, dd.z);
        ctx.font = `700 ${Math.round(side * 0.018)}px DisplayFont, sans-serif`;
        ctx.fillStyle = "rgba(9, 14, 24, 0.78)";
        const text = dd.label;
        const mw = ctx.measureText(text).width;
        ctx.fillRect(tx - mw / 2 - 6, ty - 10, mw + 12, dd.bn ? 32 : 20);
        ctx.fillStyle = "#f1f5f9";
        ctx.fillText(text, tx, ty);
        if (dd.bn) {
          ctx.font = `600 ${Math.round(side * 0.016)}px BengaliFont, sans-serif`;
          ctx.fillStyle = "#d8b4fe";
          ctx.fillText(dd.bn, tx, ty + 15);
        }
      }

      // POI markers
      for (const key of Object.keys(this.world.poi)) {
        const p = this.world.poi[key];
        const [px2, py2] = w2s(p.x, p.z);
        ctx.fillStyle = "#ffd166";
        ctx.beginPath(); ctx.arc(px2, py2, 4.5, 0, Math.PI * 2); ctx.fill();
      }
      for (const s of this.world.shops) {
        const [sx, sy] = w2s(s.x, s.z);
        ctx.fillStyle = s.type === "customs" ? "#4ade80" : s.type === "surplus" ? "#fb923c" : s.type === "food" ? "#f472b6" : s.type === "mage" ? "#c084fc" : "#60a5fa";
        ctx.strokeStyle = "#0b1220";
        ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(sx, sy, 7, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        ctx.fillStyle = "#0b1220";
        ctx.font = "bold 10px sans-serif";
        ctx.fillText(s.type === "customs" ? "C" : s.type === "surplus" ? "G" : s.type === "food" ? "F" : s.type === "mage" ? "M" : "H", sx, sy + 0.5);
      }
      // Race flags
      for (const r of this.world.races) {
        const [rx2, ry2] = w2s(r.startX, r.startZ);
        ctx.fillStyle = "#e2e8f0";
        ctx.fillRect(rx2 - 6, ry2 - 6, 12, 12);
        ctx.fillStyle = "#0f172a";
        ctx.fillRect(rx2 - 6, ry2 - 6, 6, 6);
        ctx.fillRect(rx2, ry2, 6, 6);
        ctx.font = `600 ${Math.round(side * 0.015)}px sans-serif`;
        ctx.fillStyle = "#e2e8f0";
        ctx.fillText(r.name, rx2, ry2 + 17);
      }
    }

    // GPS polyline on full map
    if (d.missions.gpsPoints.length >= 2) {
      ctx.strokeStyle = "#ffd166";
      ctx.lineWidth = 3;
      ctx.beginPath();
      const pts = d.missions.gpsPoints;
      const [sx0, sz0] = w2s(d.player.x, d.player.z);
      ctx.moveTo(sx0, sz0);
      for (const p of pts) {
        const [px2, pz2] = w2s(p.x, p.z);
        ctx.lineTo(px2, pz2);
      }
      if (d.missions.targetPos) {
        const [tx2, tz2] = w2s(d.missions.targetPos.x, d.missions.targetPos.z);
        ctx.lineTo(tx2, tz2);
      }
      ctx.stroke();
    }

    // Target star
    if (d.missions.targetPos) {
      const [tx, tz] = w2s(d.missions.targetPos.x, d.missions.targetPos.z);
      this.drawStar(ctx, tx, tz, 11, d.missions.missionRunning ? "#22d3ee" : "#ffd166");
    }

    // Custom waypoint
    if (d.missions.customWaypoint) {
      const [wx2, wz2] = w2s(d.missions.customWaypoint.x, d.missions.customWaypoint.z);
      ctx.fillStyle = "#c084fc";
      ctx.strokeStyle = "#fff";
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(wx2, wz2, 8, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    }

    // Player arrow
    const [px, pz] = w2s(d.player.x, d.player.z);
    ctx.save();
    ctx.translate(px, pz);
    const fx = d.player.inCar && d.vehicles.playerCar ? Math.sin(d.vehicles.playerCar.heading) : -Math.sin(d.player.camYaw);
    const fz = d.player.inCar && d.vehicles.playerCar ? Math.cos(d.vehicles.playerCar.heading) : -Math.cos(d.player.camYaw);
    ctx.rotate(Math.atan2(fx, -fz));
    ctx.fillStyle = "#ffffff";
    ctx.strokeStyle = "#0b1220";
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(0, -11); ctx.lineTo(8, 9); ctx.lineTo(0, 4.5); ctx.lineTo(-8, 9);
    ctx.closePath();
    ctx.fill(); ctx.stroke();
    ctx.restore();

    // District footer text under cursor not needed; compass N label
    ctx.fillStyle = "#f8fafc";
    ctx.font = `700 ${Math.round(side * 0.024)}px DisplayFont, sans-serif`;
    ctx.fillText("N ↑", ox + side / 2, oy + 18);
  }

  screenToWorld(canvas: HTMLCanvasElement, clientX: number, clientY: number): { x: number; z: number } {
    const rect = canvas.getBoundingClientRect();
    const u = (clientX - rect.left) / rect.width;
    const v = (clientY - rect.top) / rect.height;
    const cw = canvas.width, ch = canvas.height;
    const side = Math.min(cw, ch);
    const ox = (cw - side) / 2, oy = (ch - side) / 2;
    const px = u * cw, py = v * ch;
    const x = ((px - ox) / side) * (EXTENT * 2) - EXTENT;
    const z = ((py - oy) / side) * (EXTENT * 2) - EXTENT;
    return { x: clamp(x, -360, 360), z: clamp(z, -360, 360) };
  }

  districtText(x: number, z: number): { name: string; bn: string } {
    const d = districtAt(x, z);
    return { name: d, bn: districtBn(d) };
  }

  dispose(): void {
    this.baseCanvas.width = 1;
    this.baseCanvas.height = 1;
  }
}
