export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function damp(a: number, b: number, k: number, dt: number): number {
  return lerp(a, b, 1 - Math.exp(-k * dt));
}

export function wrapAngle(a: number): number {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

export function lerpAngle(a: number, b: number, t: number): number {
  return a + wrapAngle(b - a) * t;
}

export function dist2D(ax: number, az: number, bx: number, bz: number): number {
  return Math.hypot(bx - ax, bz - az);
}

export interface BoxObstacle {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
  tag: string;
  disabled: boolean;
  refId: number; // building or object id, -1 otherwise
}

export interface ResolveResult {
  x: number;
  z: number;
  hit: boolean;
  nx: number;
  nz: number;
  depth: number;
}

export interface RayHit {
  hit: boolean;
  t: number;
  x: number;
  y: number;
  z: number;
  nx: number;
  ny: number;
  nz: number;
  boxIndex: number;
  tag: string;
  refId: number;
}

/**
 * 3D-aware uniform spatial hash over axis-aligned boxes in XZ.
 * Wall segments with doorways/lintels and furniture share the same query engine.
 * Zero allocations in queries.
 */
export class ObstacleGrid {
  readonly cell = 24;
  readonly origin = -420;
  readonly dim = 38; // covers [-420, 492]
  private cells: number[][] = [];
  readonly boxes: BoxObstacle[] = [];
  private stamps = new Int32Array(0);
  private stampSeq = 0;
  private _queryBuf: number[] = [];

  constructor() {
    for (let i = 0; i < this.dim * this.dim; i++) this.cells.push([]);
  }

  add(minX: number, maxX: number, minZ: number, maxZ: number, maxY: number, tag = "", minY = 0, refId = -1): number {
    const idx = this.boxes.length;
    this.boxes.push({ minX, maxX, minY, maxY, minZ, maxZ, tag, disabled: false, refId });
    return idx;
  }

  build(): void {
    for (const c of this.cells) c.length = 0;
    for (let i = 0; i < this.boxes.length; i++) {
      const b = this.boxes[i];
      if (b.disabled || b.maxY <= b.minY) continue;
      const x0 = Math.max(0, Math.floor((b.minX - this.origin) / this.cell));
      const x1 = Math.min(this.dim - 1, Math.floor((b.maxX - this.origin) / this.cell));
      const z0 = Math.max(0, Math.floor((b.minZ - this.origin) / this.cell));
      const z1 = Math.min(this.dim - 1, Math.floor((b.maxZ - this.origin) / this.cell));
      for (let z = z0; z <= z1; z++) {
        for (let x = x0; x <= x1; x++) this.cells[z * this.dim + x].push(i);
      }
    }
    this.stamps = new Int32Array(this.boxes.length);
  }

  query(x: number, z: number, r: number, out: number[]): number[] {
    out.length = 0;
    this.stampSeq++;
    const seq = this.stampSeq;
    const x0 = Math.max(0, Math.floor((x - r - this.origin) / this.cell));
    const x1 = Math.min(this.dim - 1, Math.floor((x + r - this.origin) / this.cell));
    const z0 = Math.max(0, Math.floor((z - r - this.origin) / this.cell));
    const z1 = Math.min(this.dim - 1, Math.floor((z + r - this.origin) / this.cell));
    for (let cz = z0; cz <= z1; cz++) {
      for (let cx = x0; cx <= x1; cx++) {
        const cell = this.cells[cz * this.dim + cx];
        for (let k = 0; k < cell.length; k++) {
          const idx = cell[k];
          if (this.stamps[idx] === seq) continue;
          this.stamps[idx] = seq;
          const b = this.boxes[idx];
          if (!b.disabled && b.maxX >= x - r && b.minX <= x + r && b.maxZ >= z - r && b.minZ <= z + r) out.push(idx);
        }
      }
    }
    return out;
  }

  resolveCircle(x: number, z: number, radius: number, footY: number, headY: number, res: ResolveResult): void {
    res.x = x;
    res.z = z;
    res.hit = false;
    res.nx = 0;
    res.nz = 0;
    res.depth = 0;
    const ids = this._queryBuf;
    this.query(res.x, res.z, radius + 1, ids);
    for (let pass = 0; pass < 3; pass++) {
      let moved = false;
      for (let k = 0; k < ids.length; k++) {
        const b = this.boxes[ids[k]];
        if (b.maxY <= footY + 0.32 || b.minY >= headY - 0.12) continue; // step over curbs, duck under lintels
        const cx = clamp(res.x, b.minX, b.maxX);
        const cz = clamp(res.z, b.minZ, b.maxZ);
        let dx = res.x - cx;
        let dz = res.z - cz;
        const d2 = dx * dx + dz * dz;
        if (d2 >= radius * radius) continue;
        moved = true;
        res.hit = true;
        if (d2 > 1e-8) {
          const d = Math.sqrt(d2);
          const pen = radius - d;
          dx /= d;
          dz /= d;
          res.x += dx * pen;
          res.z += dz * pen;
          res.nx = dx;
          res.nz = dz;
          res.depth = Math.max(res.depth, pen);
        } else {
          const left = res.x - b.minX;
          const right = b.maxX - res.x;
          const top = res.z - b.minZ;
          const bot = b.maxZ - res.z;
          const m = Math.min(left, right, top, bot);
          if (m === left) { res.x = b.minX - radius; res.nx = -1; res.nz = 0; }
          else if (m === right) { res.x = b.maxX + radius; res.nx = 1; res.nz = 0; }
          else if (m === top) { res.z = b.minZ - radius; res.nx = 0; res.nz = -1; }
          else { res.z = b.maxZ + radius; res.nx = 0; res.nz = 1; }
          res.depth = Math.max(res.depth, m + radius);
        }
      }
      if (!moved) break;
    }
  }

  /** 3D segment raycast against boxes; writes result into out and returns true on hit. */
  raycast3D(x1: number, y1: number, z1: number, x2: number, y2: number, z2: number, out: RayHit): boolean {
    out.hit = false;
    out.t = 2;
    out.boxIndex = -1;
    const dx = x2 - x1;
    const dy = y2 - y1;
    const dz = z2 - z1;
    const mx = (x1 + x2) * 0.5;
    const mz = (z1 + z2) * 0.5;
    const r = Math.hypot(dx, dz) * 0.5 + 1.5;
    const ids = this.query(mx, mz, r, this._queryBuf);
    let best = 2;
    let bestNx = 0, bestNy = 0, bestNz = 0, bestBox = -1;
    for (let k = 0; k < ids.length; k++) {
      const bi = ids[k];
      const b = this.boxes[bi];
      let t0 = 0;
      let t1 = 1;
      let nx = 0, ny = 0, nz = 0;
      // X slab
      if (Math.abs(dx) < 1e-9) {
        if (x1 < b.minX || x1 > b.maxX) continue;
      } else {
        let ta = (b.minX - x1) / dx;
        let tb = (b.maxX - x1) / dx;
        let sign = -1;
        if (ta > tb) { const tmp = ta; ta = tb; tb = tmp; sign = 1; }
        if (ta > t0) { t0 = ta; nx = sign; ny = 0; nz = 0; }
        t1 = Math.min(t1, tb);
        if (t0 > t1) continue;
      }
      // Y slab
      if (Math.abs(dy) < 1e-9) {
        if (y1 < b.minY || y1 > b.maxY) continue;
      } else {
        let ta = (b.minY - y1) / dy;
        let tb = (b.maxY - y1) / dy;
        let sign = -1;
        if (ta > tb) { const tmp = ta; ta = tb; tb = tmp; sign = 1; }
        if (ta > t0) { t0 = ta; nx = 0; ny = sign; nz = 0; }
        t1 = Math.min(t1, tb);
        if (t0 > t1) continue;
      }
      // Z slab
      if (Math.abs(dz) < 1e-9) {
        if (z1 < b.minZ || z1 > b.maxZ) continue;
      } else {
        let ta = (b.minZ - z1) / dz;
        let tb = (b.maxZ - z1) / dz;
        let sign = -1;
        if (ta > tb) { const tmp = ta; ta = tb; tb = tmp; sign = 1; }
        if (ta > t0) { t0 = ta; nx = 0; ny = 0; nz = sign; }
        t1 = Math.min(t1, tb);
        if (t0 > t1) continue;
      }
      if (t0 >= 0 && t0 <= 1 && t0 < best) {
        best = t0;
        bestNx = nx; bestNy = ny; bestNz = nz;
        bestBox = bi;
      }
    }
    if (bestBox >= 0) {
      out.hit = true;
      out.t = best;
      out.x = x1 + dx * best;
      out.y = y1 + dy * best;
      out.z = z1 + dz * best;
      out.nx = bestNx;
      out.ny = bestNy;
      out.nz = bestNz;
      out.boxIndex = bestBox;
      out.tag = this.boxes[bestBox].tag;
      out.refId = this.boxes[bestBox].refId;
      return true;
    }
    return false;
  }

  /** Quick 2D horizontal segment LOS against solid boxes at eye height. */
  hasLineOfSight(ax: number, az: number, bx: number, bz: number, eyeY = 1.55): boolean {
    outLos.x = ax; outLos.y = eyeY; outLos.z = az;
    return !this.raycast3D(ax, eyeY, az, bx, eyeY, bz, outLos);
  }
}

const outLos: RayHit = { hit: false, t: 0, x: 0, y: 0, z: 0, nx: 0, ny: 0, nz: 0, boxIndex: -1, tag: "", refId: -1 };
