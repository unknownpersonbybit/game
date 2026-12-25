import * as THREE from "three";
import { SIM } from "./config";
import { mulberry32, clamp } from "./math";
import type { WorldData } from "./worldData";
import { groundHeightAt } from "./worldData";

const Z_AXIS = new THREE.Vector3(0, 0, 1);

class ParticlePool {
  readonly points: THREE.Points;
  readonly max: number;
  private px: Float32Array; private py: Float32Array; private pz: Float32Array;
  private vx: Float32Array; private vy: Float32Array; private vz: Float32Array;
  private life: Float32Array; private maxLife: Float32Array;
  private s0: Float32Array; private s1: Float32Array;
  private grav: Float32Array; private drag: Float32Array;
  private r: Float32Array; private g: Float32Array; private b: Float32Array;
  private a0: Float32Array;
  private next = 0;
  private posAttr: THREE.BufferAttribute;
  private colAttr: THREE.BufferAttribute;
  private sizeAttr: THREE.BufferAttribute;
  private alphaAttr: THREE.BufferAttribute;
  private posArr: Float32Array;
  private colArr: Float32Array;
  private sizeArr: Float32Array;
  private alphaArr: Float32Array;

  constructor(max: number, additive: boolean) {
    this.max = max;
    this.px = new Float32Array(max); this.py = new Float32Array(max); this.pz = new Float32Array(max);
    this.vx = new Float32Array(max); this.vy = new Float32Array(max); this.vz = new Float32Array(max);
    this.life = new Float32Array(max); this.maxLife = new Float32Array(max);
    this.s0 = new Float32Array(max); this.s1 = new Float32Array(max);
    this.grav = new Float32Array(max); this.drag = new Float32Array(max);
    this.r = new Float32Array(max); this.g = new Float32Array(max); this.b = new Float32Array(max);
    this.a0 = new Float32Array(max);
    this.posArr = new Float32Array(max * 3);
    this.colArr = new Float32Array(max * 3);
    this.sizeArr = new Float32Array(max);
    this.alphaArr = new Float32Array(max);

    const geo = new THREE.BufferGeometry();
    this.posAttr = new THREE.BufferAttribute(this.posArr, 3).setUsage(THREE.DynamicDrawUsage);
    this.colAttr = new THREE.BufferAttribute(this.colArr, 3).setUsage(THREE.DynamicDrawUsage);
    this.sizeAttr = new THREE.BufferAttribute(this.sizeArr, 1).setUsage(THREE.DynamicDrawUsage);
    this.alphaAttr = new THREE.BufferAttribute(this.alphaArr, 1).setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute("position", this.posAttr);
    geo.setAttribute("aColor", this.colAttr);
    geo.setAttribute("aSize", this.sizeAttr);
    geo.setAttribute("aAlpha", this.alphaAttr);
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 100000);

    const mat = new THREE.ShaderMaterial({
      uniforms: { uScale: { value: 700 } },
      vertexShader: `
        attribute vec3 aColor;
        attribute float aSize;
        attribute float aAlpha;
        uniform float uScale;
        varying vec3 vColor;
        varying float vAlpha;
        void main() {
          vColor = aColor;
          vAlpha = aAlpha;
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          gl_Position = projectionMatrix * mv;
          float ps = aSize * uScale / max(0.5, -mv.z);
          gl_PointSize = clamp(ps, 0.0, 220.0);
          if (aAlpha <= 0.001) gl_PointSize = 0.0;
        }
      `,
      fragmentShader: additive ? `
        varying vec3 vColor;
        varying float vAlpha;
        void main() {
          vec2 uv = gl_PointCoord - vec2(0.5);
          float d = length(uv) * 2.0;
          if (d > 1.0) discard;
          float glow = pow(1.0 - d, 1.7);
          gl_FragColor = vec4(vColor * glow * vAlpha, glow * vAlpha);
        }
      ` : `
        varying vec3 vColor;
        varying float vAlpha;
        void main() {
          vec2 uv = gl_PointCoord - vec2(0.5);
          float d = length(uv) * 2.0;
          if (d > 1.0) discard;
          float a = smoothstep(1.0, 0.25, d) * vAlpha;
          gl_FragColor = vec4(vColor, a);
        }
      `,
      transparent: true,
      depthWrite: false,
      blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
    });

    this.points = new THREE.Points(geo, mat);
    this.points.frustumCulled = false;
    this.points.renderOrder = additive ? 20 : 19;
  }

  spawn(
    x: number, y: number, z: number,
    vx: number, vy: number, vz: number,
    life: number, s0: number, s1: number,
    grav: number, drag: number,
    r: number, g: number, b: number, alpha: number,
  ): void {
    const i = this.next;
    this.next = (this.next + 1) % this.max;
    this.px[i] = x; this.py[i] = y; this.pz[i] = z;
    this.vx[i] = vx; this.vy[i] = vy; this.vz[i] = vz;
    this.life[i] = life; this.maxLife[i] = life;
    this.s0[i] = s0; this.s1[i] = s1;
    this.grav[i] = grav; this.drag[i] = drag;
    this.r[i] = r; this.g[i] = g; this.b[i] = b;
    this.a0[i] = alpha;
  }

  update(dt: number, viewScale: number): void {
    (this.points.material as THREE.ShaderMaterial).uniforms.uScale.value = viewScale;
    for (let i = 0; i < this.max; i++) {
      let l = this.life[i];
      if (l <= 0) {
        this.alphaArr[i] = 0;
        this.sizeArr[i] = 0;
        continue;
      }
      l -= dt;
      this.life[i] = l;
      if (l <= 0) {
        this.alphaArr[i] = 0;
        this.sizeArr[i] = 0;
        continue;
      }
      const t = 1 - l / this.maxLife[i];
      const dampF = Math.max(0, 1 - this.drag[i] * dt);
      this.vx[i] *= dampF;
      this.vz[i] *= dampF;
      this.vy[i] = this.vy[i] * dampF + this.grav[i] * dt;
      this.px[i] += this.vx[i] * dt;
      this.py[i] += this.vy[i] * dt;
      this.pz[i] += this.vz[i] * dt;
      if (this.py[i] < -0.4 && this.grav[i] < -1) {
        this.py[i] = -0.4;
        this.vy[i] = 0;
        this.vx[i] *= 0.6;
        this.vz[i] *= 0.6;
      }
      this.posArr[i * 3] = this.px[i];
      this.posArr[i * 3 + 1] = this.py[i];
      this.posArr[i * 3 + 2] = this.pz[i];
      this.colArr[i * 3] = this.r[i];
      this.colArr[i * 3 + 1] = this.g[i];
      this.colArr[i * 3 + 2] = this.b[i];
      this.sizeArr[i] = this.s0[i] + (this.s1[i] - this.s0[i]) * t;
      const fadeIn = t < 0.08 ? t / 0.08 : 1;
      this.alphaArr[i] = this.a0[i] * (1 - t) * fadeIn;
    }
    this.posAttr.needsUpdate = true;
    this.colAttr.needsUpdate = true;
    this.sizeAttr.needsUpdate = true;
    this.alphaAttr.needsUpdate = true;
  }
}

interface Bolt {
  x: number; y: number; z: number;
  dx: number; dy: number; dz: number;
  len: number; thick: number;
  life: number; maxLife: number;
  r: number; g: number; b: number;
}

interface RingEffect {
  x: number; y: number; z: number;
  r0: number; r1: number;
  life: number; maxLife: number;
  r: number; g: number; b: number;
  vertical: boolean;
}

export class Effects {
  readonly group = new THREE.Group();
  private glow: ParticlePool;
  private soft: ParticlePool;
  private rng = mulberry32(99173);

  // Physics debris chunks
  readonly debrisMesh: THREE.InstancedMesh;
  private dMax = SIM.DEBRIS_MAX;
  private dx = new Float32Array(SIM.DEBRIS_MAX);
  private dy = new Float32Array(SIM.DEBRIS_MAX);
  private dz = new Float32Array(SIM.DEBRIS_MAX);
  private dvx = new Float32Array(SIM.DEBRIS_MAX);
  private dvy = new Float32Array(SIM.DEBRIS_MAX);
  private dvz = new Float32Array(SIM.DEBRIS_MAX);
  private drx = new Float32Array(SIM.DEBRIS_MAX);
  private dry = new Float32Array(SIM.DEBRIS_MAX);
  private drz = new Float32Array(SIM.DEBRIS_MAX);
  private avx = new Float32Array(SIM.DEBRIS_MAX);
  private avy = new Float32Array(SIM.DEBRIS_MAX);
  private avz = new Float32Array(SIM.DEBRIS_MAX);
  private dsx = new Float32Array(SIM.DEBRIS_MAX);
  private dsy = new Float32Array(SIM.DEBRIS_MAX);
  private dsz = new Float32Array(SIM.DEBRIS_MAX);
  private dLife = new Float32Array(SIM.DEBRIS_MAX);
  private dRest = new Uint8Array(SIM.DEBRIS_MAX);
  private dPull: { x: number; y: number; z: number; strength: number; until: number } | null = null;
  private dNext = 0;

  // Tracers / bolts / jagged energy segments
  readonly boltMesh: THREE.InstancedMesh;
  private bolts: Bolt[] = [];
  private boltCap = 700;

  // Shockwave rings
  readonly ringMesh: THREE.InstancedMesh;
  private rings: RingEffect[] = [];

  // Skid marks & bullet decals & blood pools
  readonly skidMesh: THREE.InstancedMesh;
  private skidNext = 0;
  readonly decalMesh: THREE.InstancedMesh;
  private decalNext = 0;
  readonly bloodMesh: THREE.InstancedMesh;
  private bloodNext = 0;

  private dummy = new THREE.Object3D();
  private vDir = new THREE.Vector3();
  private qTmp = new THREE.Quaternion();
  private cTmp = new THREE.Color();

  constructor(private world: WorldData) {
    this.glow = new ParticlePool(SIM.PARTICLE_ADD_MAX, true);
    this.soft = new ParticlePool(SIM.PARTICLE_ALPHA_MAX, false);
    this.group.add(this.glow.points);
    this.group.add(this.soft.points);

    // Debris instanced mesh
    this.debrisMesh = new THREE.InstancedMesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshStandardMaterial({ roughness: 0.85, metalness: 0.12 }),
      this.dMax,
    );
    this.debrisMesh.castShadow = true;
    this.debrisMesh.receiveShadow = true;
    this.debrisMesh.frustumCulled = false;
    this.debrisMesh.count = 0;
    this.debrisMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.group.add(this.debrisMesh);

    // Bolts instanced mesh (additive glow lines/slashes)
    this.boltMesh = new THREE.InstancedMesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }),
      this.boltCap,
    );
    this.boltMesh.frustumCulled = false;
    this.boltMesh.count = 0;
    this.boltMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.group.add(this.boltMesh);

    // Rings
    const ringGeo = new THREE.RingGeometry(0.86, 1, 56);
    ringGeo.rotateX(-Math.PI / 2);
    this.ringMesh = new THREE.InstancedMesh(
      ringGeo,
      new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, toneMapped: false }),
      32,
    );
    this.ringMesh.frustumCulled = false;
    this.ringMesh.count = 0;
    this.ringMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.group.add(this.ringMesh);

    // Skids
    const quadGeo = new THREE.PlaneGeometry(1, 1);
    quadGeo.rotateX(-Math.PI / 2);
    this.skidMesh = new THREE.InstancedMesh(quadGeo, new THREE.MeshBasicMaterial({ color: 0x0e1014, transparent: true, opacity: 0.48, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2 }), SIM.SKID_MAX);
    this.skidMesh.frustumCulled = false;
    for (let i = 0; i < SIM.SKID_MAX; i++) {
      this.dummy.position.set(0, -50, 0);
      this.dummy.scale.set(0, 0, 0);
      this.dummy.updateMatrix();
      this.skidMesh.setMatrixAt(i, this.dummy.matrix);
    }
    this.group.add(this.skidMesh);

    // Bullet hole / scorch decals
    const holeTex = makeBulletHoleTexture();
    const decalGeo = new THREE.PlaneGeometry(1, 1);
    this.decalMesh = new THREE.InstancedMesh(
      decalGeo,
      new THREE.MeshBasicMaterial({ map: holeTex, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -4, side: THREE.DoubleSide }),
      SIM.DECAL_MAX,
    );
    this.decalMesh.frustumCulled = false;
    for (let i = 0; i < SIM.DECAL_MAX; i++) {
      this.dummy.position.set(0, -50, 0);
      this.dummy.scale.set(0, 0, 0);
      this.dummy.updateMatrix();
      this.decalMesh.setMatrixAt(i, this.dummy.matrix);
    }
    this.group.add(this.decalMesh);

    // Blood pools on ground
    const bloodTex = makeBloodPoolTexture();
    const bloodGeo = new THREE.PlaneGeometry(1, 1);
    bloodGeo.rotateX(-Math.PI / 2);
    this.bloodMesh = new THREE.InstancedMesh(
      bloodGeo,
      new THREE.MeshBasicMaterial({ map: bloodTex, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -5 }),
      SIM.BLOOD_DECAL_MAX,
    );
    this.bloodMesh.frustumCulled = false;
    for (let i = 0; i < SIM.BLOOD_DECAL_MAX; i++) {
      this.dummy.position.set(0, -50, 0);
      this.dummy.scale.set(0, 0, 0);
      this.dummy.updateMatrix();
      this.bloodMesh.setMatrixAt(i, this.dummy.matrix);
    }
    this.group.add(this.bloodMesh);
  }

  private R(): number { return this.rng(); }
  private RR(a: number, b: number): number { return a + (b - a) * this.rng(); }

  // ---------------- Particle presets ----------------

  blood(x: number, y: number, z: number, n = 16, power = 1): void {
    for (let i = 0; i < n; i++) {
      const a = this.R() * Math.PI * 2;
      const sp = this.RR(1.5, 8) * power;
      const shade = this.RR(0.45, 0.95);
      this.soft.spawn(
        x + this.RR(-0.2, 0.2), y + this.RR(-0.2, 0.2), z + this.RR(-0.2, 0.2),
        Math.cos(a) * sp, this.RR(1, 7) * power, Math.sin(a) * sp,
        this.RR(0.45, 1.1), this.RR(0.25, 0.6), this.RR(0.7, 1.5), -12, 1.5,
        0.48 * shade, 0.015 * shade, 0.03 * shade, 0.88,
      );
    }
    if (this.R() > 0.25) this.addBloodPool(x, z, this.RR(1.2, 2.8) * Math.min(1.5, power));
  }

  sparks(x: number, y: number, z: number, nx: number, ny: number, nz: number, n = 12): void {
    for (let i = 0; i < n; i++) {
      this.glow.spawn(
        x, y, z,
        nx * this.RR(2, 9) + this.RR(-5, 5), ny * 3 + this.RR(0, 7), nz * this.RR(2, 9) + this.RR(-5, 5),
        this.RR(0.15, 0.42), 0.22, 0.03, -18, 0.8,
        4.0, this.RR(2.2, 3.2), 0.7, 1,
      );
    }
  }

  concreteDust(x: number, y: number, z: number, n = 10, scale = 1): void {
    for (let i = 0; i < n; i++) {
      const s = this.RR(0.55, 0.72);
      this.soft.spawn(
        x + this.RR(-0.3, 0.3) * scale, y + this.RR(-0.3, 0.3) * scale, z + this.RR(-0.3, 0.3) * scale,
        this.RR(-3, 3) * scale, this.RR(1, 5) * scale, this.RR(-3, 3) * scale,
        this.RR(0.9, 2.2), 0.7 * scale, 3.2 * scale, -0.8, 2.2,
        s, s * 0.94, s * 0.87, 0.3,
      );
    }
  }

  dustPlume(x: number, y: number, z: number, scale = 1): void {
    for (let i = 0; i < 40; i++) {
      const a = this.R() * Math.PI * 2;
      const sp = this.RR(3, 18) * scale;
      const shade = this.RR(0.45, 0.68);
      this.soft.spawn(
        x, y + this.RR(0, 2), z,
        Math.cos(a) * sp, this.RR(2, 12) * scale, Math.sin(a) * sp,
        this.RR(2.2, 4.5), 2.5 * scale, 9 * scale, -0.4, 1.8,
        shade, shade * 0.92, shade * 0.84, 0.36,
      );
    }
  }

  smoke(x: number, y: number, z: number, dark = 0.3, size = 1.4): void {
    this.soft.spawn(
      x + this.RR(-0.3, 0.3), y, z + this.RR(-0.3, 0.3),
      this.RR(-0.8, 0.8), this.RR(1.8, 4.5), this.RR(-0.8, 0.8),
      this.RR(1.3, 2.4), size * 0.55, size * 2.0, 0.6, 1.1,
      Math.max(0.16, dark), Math.max(0.15, dark), Math.max(0.16, dark * 1.05), 0.3,
    );
  }

  fire(x: number, y: number, z: number, size = 1): void {
    this.glow.spawn(
      x + this.RR(-0.3, 0.3), y, z + this.RR(-0.3, 0.3),
      this.RR(-1.5, 1.5), this.RR(3, 8), this.RR(-1.5, 1.5),
      this.RR(0.3, 0.75), size * 1.2, size * 0.25, 2, 1,
      4.2, this.RR(1.1, 2.4), 0.25, 1,
    );
  }

  explosion(x: number, y: number, z: number, scale = 1): void {
    // Core flash
    for (let i = 0; i < 34; i++) {
      const a = this.R() * Math.PI * 2;
      const sp = this.RR(3, 22) * scale;
      this.glow.spawn(
        x, y + 0.5, z,
        Math.cos(a) * sp, this.RR(3, 22) * scale, Math.sin(a) * sp,
        this.RR(0.35, 0.9), this.RR(2.2, 4.5) * scale, 0.4, -4, 2.2,
        5, this.RR(1.4, 3.5), 0.4, 1,
      );
    }
    // Fire smoke
    for (let i = 0; i < 38; i++) {
      const a = this.R() * Math.PI * 2;
      const sp = this.RR(2, 12) * scale;
      const shade = this.RR(0.1, 0.24);
      this.soft.spawn(
        x + this.RR(-2, 2) * scale, y + this.RR(0, 3) * scale, z + this.RR(-2, 2) * scale,
        Math.cos(a) * sp, this.RR(4, 14) * scale, Math.sin(a) * sp,
        this.RR(1.6, 3.0), 2.2 * scale, 5.2 * scale, 1.2, 1.6,
        shade + 0.08, shade + 0.07, shade + 0.06, 0.36,
      );
    }
    // Sparks & hot embers
    this.sparks(x, y + 1, z, 0, 1, 0, 30);
    // Debris chunks flying out
    for (let i = 0; i < 18; i++) {
      const a = this.R() * Math.PI * 2;
      const sp = this.RR(4, 18) * scale;
      this.spawnDebris(x, y + 0.8, z, Math.cos(a) * sp, this.RR(5, 16), Math.sin(a) * sp,
        this.RR(0.18, 0.5) * scale, this.RR(0.15, 0.4) * scale, this.RR(0.2, 0.6) * scale, 0x2b2b30);
    }
    this.addShockwave(x, y + 0.2, z, 1, 16 * scale, 0.55, 0xff8c2a, 3.2);
    this.decalScorch(x, z, 6 * scale);
  }

  cursed(x: number, y: number, z: number, colorHex: number, n = 20, spread = 8, size = 0.6): void {
    const c = this.cTmp.setHex(colorHex);
    for (let i = 0; i < n; i++) {
      const a = this.R() * Math.PI * 2;
      const el = this.RR(-0.6, 1.2);
      const sp = this.RR(spread * 0.25, spread);
      this.glow.spawn(
        x, y, z,
        Math.cos(a) * sp, Math.sin(el) * sp + 2, Math.sin(a) * sp,
        this.RR(0.35, 1.1), size, size * 0.1, -2, 2.5,
        c.r * 3.2, c.g * 3.2, c.b * 3.2, 1,
      );
    }
  }

  leaves(x: number, y: number, z: number, n = 24): void {
    for (let i = 0; i < n; i++) {
      const g = this.RR(0.35, 0.65);
      this.soft.spawn(
        x + this.RR(-1.5, 1.5), y + this.RR(-1, 2), z + this.RR(-1.5, 1.5),
        this.RR(-4, 4), this.RR(-2, 5), this.RR(-4, 4),
        this.RR(1.8, 3.5), 0.38, 0.3, -2.2, 1.4,
        g * 0.55, g, g * 0.4, 0.95,
      );
    }
  }

  petals(x: number, y: number, z: number, n = 18): void {
    const cols = [[1, 0.4, 0.6], [1, 0.85, 0.3], [0.8, 0.5, 1], [1, 1, 1]];
    for (let i = 0; i < n; i++) {
      const c = cols[i % cols.length];
      this.soft.spawn(
        x + this.RR(-2, 2), y + 0.3, z + this.RR(-2, 2),
        this.RR(-4, 4), this.RR(1, 5), this.RR(-4, 4),
        this.RR(1.2, 2.5), 0.22, 0.18, -1.5, 1.8,
        c[0], c[1], c[2], 0.95,
      );
    }
  }

  waterSplash(x: number, y: number, z: number, n = 18, scale = 1): void {
    for (let i = 0; i < n; i++) {
      const a = this.R() * Math.PI * 2;
      const sp = this.RR(1, 6) * scale;
      this.soft.spawn(
        x, y + 0.1, z,
        Math.cos(a) * sp, this.RR(3, 10) * scale, Math.sin(a) * sp,
        this.RR(0.5, 1.1), 0.6 * scale, 1.6 * scale, -12, 0.8,
        0.82, 0.94, 1, 0.7,
      );
    }
  }

  woodChips(x: number, y: number, z: number, n = 14): void {
    for (let i = 0; i < n; i++) {
      this.spawnDebris(x, y, z, this.RR(-6, 6), this.RR(2, 8), this.RR(-6, 6),
        0.18, 0.06, 0.4, 0x8d6e53);
    }
  }

  // ---------------- Debris ----------------

  spawnDebris(x: number, y: number, z: number, vx: number, vy: number, vz: number, sx: number, sy: number, sz: number, colorHex: number): void {
    const i = this.dNext;
    this.dNext = (this.dNext + 1) % this.dMax;
    this.dx[i] = x; this.dy[i] = y; this.dz[i] = z;
    this.dvx[i] = vx; this.dvy[i] = vy; this.dvz[i] = vz;
    this.drx[i] = this.R() * 6; this.dry[i] = this.R() * 6; this.drz[i] = this.R() * 6;
    this.avx[i] = this.RR(-6, 6); this.avy[i] = this.RR(-6, 6); this.avz[i] = this.RR(-6, 6);
    this.dsx[i] = sx; this.dsy[i] = sy; this.dsz[i] = sz;
    this.dLife[i] = 35;
    this.dRest[i] = 0;
    this.saveColor(i, colorHex);
  }

  pullDebris(x: number, y: number, z: number, strength: number, duration: number): void {
    this.dPull = { x, y, z, strength, until: performance.now() + duration * 1000 };
  }

  clearPull(): void {
    this.dPull = null;
  }

  // ---------------- Lines / slashes / lightning ----------------

  addBolt(x1: number, y1: number, z1: number, x2: number, y2: number, z2: number, colorHex: number, thickness = 0.12, life = 0.12, intensity = 3): boolean {
    if (this.bolts.length >= this.boltCap) return false;
    const dx = x2 - x1, dy = y2 - y1, dz = z2 - z1;
    const len = Math.hypot(dx, dy, dz);
    if (len < 0.05) return false;
    const c = this.cTmp.setHex(colorHex);
    this.bolts.push({
      x: (x1 + x2) * 0.5, y: (y1 + y2) * 0.5, z: (z1 + z2) * 0.5,
      dx: dx / len, dy: dy / len, dz: dz / len,
      len, thick: thickness, life, maxLife: life,
      r: c.r * intensity, g: c.g * intensity, b: c.b * intensity,
    });
    return true;
  }

  addLightning(x1: number, y1: number, z1: number, x2: number, y2: number, z2: number, colorHex: number, thickness = 0.2, life = 0.3, jag = 3.5): void {
    const segs = 9;
    let px = x1, py = y1, pz = z1;
    for (let i = 1; i <= segs; i++) {
      const t = i / segs;
      const nx = i === segs ? x2 : x1 + (x2 - x1) * t + this.RR(-jag, jag);
      const ny = i === segs ? y2 : y1 + (y2 - y1) * t + this.RR(-jag, jag) * 0.5;
      const nz = i === segs ? z2 : z1 + (z2 - z1) * t + this.RR(-jag, jag);
      this.addBolt(px, py, pz, nx, ny, nz, colorHex, thickness, life, 4.5);
      px = nx; py = ny; pz = nz;
    }
  }

  // ---------------- Shockwaves ----------------

  addShockwave(x: number, y: number, z: number, r0: number, r1: number, dur: number, colorHex: number, intensity = 2.5): void {
    if (this.rings.length >= 32) this.rings.shift();
    const c = new THREE.Color(colorHex);
    this.rings.push({ x, y, z, r0, r1, life: dur, maxLife: dur, r: c.r * intensity, g: c.g * intensity, b: c.b * intensity, vertical: false });
  }

  // ---------------- Skids & decals ----------------

  addSkid(x: number, z: number, heading: number, length: number, width = 0.32): void {
    const y = groundHeightAt(x, z, this.world) + 0.035;
    this.dummy.position.set(x, y, z);
    this.dummy.rotation.set(0, heading, 0);
    this.dummy.scale.set(width, 1, Math.max(0.2, length));
    this.dummy.updateMatrix();
    this.skidMesh.setMatrixAt(this.skidNext, this.dummy.matrix);
    this.skidMesh.instanceMatrix.needsUpdate = true;
    this.skidNext = (this.skidNext + 1) % SIM.SKID_MAX;
  }

  addBulletHole(x: number, y: number, z: number, nx: number, ny: number, nz: number, size = 0.28): void {
    this.vDir.set(nx, ny, nz);
    if (this.vDir.lengthSq() < 0.001) this.vDir.set(0, 1, 0);
    this.vDir.normalize();
    this.qTmp.setFromUnitVectors(Z_AXIS, this.vDir);
    this.dummy.position.set(x + nx * 0.03, y + ny * 0.03, z + nz * 0.03);
    this.dummy.quaternion.copy(this.qTmp);
    this.dummy.rotateZ(this.R() * 6.28);
    this.dummy.scale.set(size, size, size);
    this.dummy.updateMatrix();
    this.decalMesh.setMatrixAt(this.decalNext, this.dummy.matrix);
    this.decalMesh.instanceMatrix.needsUpdate = true;
    this.decalNext = (this.decalNext + 1) % SIM.DECAL_MAX;
  }

  decalScorch(x: number, z: number, size: number): void {
    const y = groundHeightAt(x, z, this.world) + 0.05;
    this.dummy.position.set(x, y, z);
    this.dummy.rotation.set(-Math.PI / 2, 0, this.R() * 6.28);
    this.dummy.scale.set(size, size, size);
    this.dummy.updateMatrix();
    this.decalMesh.setMatrixAt(this.decalNext, this.dummy.matrix);
    this.decalMesh.instanceMatrix.needsUpdate = true;
    this.decalNext = (this.decalNext + 1) % SIM.DECAL_MAX;
  }

  addBloodPool(x: number, z: number, size: number): void {
    const y = groundHeightAt(x, z, this.world) + 0.055;
    this.dummy.position.set(x, y, z);
    this.dummy.rotation.set(0, this.R() * 6.28, 0);
    this.dummy.scale.set(size, 1, size * this.RR(0.7, 1.2));
    this.dummy.updateMatrix();
    this.bloodMesh.setMatrixAt(this.bloodNext, this.dummy.matrix);
    this.bloodMesh.instanceMatrix.needsUpdate = true;
    this.bloodNext = (this.bloodNext + 1) % SIM.BLOOD_DECAL_MAX;
  }

  clearAllDynamic(): void {
    this.bolts.length = 0;
    this.rings.length = 0;
    for (let i = 0; i < this.dMax; i++) this.dLife[i] = 0;
  }

  update(dt: number, viewScale: number): void {
    this.glow.update(dt, viewScale);
    this.soft.update(dt, viewScale);

    // Debris physics (compacted into packed instance slots each frame — one draw call)
    let dCount = 0;
    const now = performance.now();
    for (let i = 0; i < this.dMax; i++) {
      if (this.dLife[i] <= 0) continue;
      this.dLife[i] -= dt;
      if (this.dLife[i] <= 0) continue;
      if (this.dRest[i] === 0) {
        if (this.dPull && now < this.dPull.until) {
          const px = this.dPull.x - this.dx[i];
          const py = this.dPull.y - this.dy[i];
          const pz = this.dPull.z - this.dz[i];
          const d = Math.max(1, Math.hypot(px, py, pz));
          const f = this.dPull.strength / Math.max(4, d * 0.35);
          this.dvx[i] += (px / d) * f * dt;
          this.dvy[i] += (py / d) * f * dt;
          this.dvz[i] += (pz / d) * f * dt;
        }
        this.dvy[i] -= 20 * dt;
        this.dx[i] += this.dvx[i] * dt;
        this.dy[i] += this.dvy[i] * dt;
        this.dz[i] += this.dvz[i] * dt;
        this.drx[i] += this.avx[i] * dt;
        this.dry[i] += this.avy[i] * dt;
        this.drz[i] += this.avz[i] * dt;
        const gh = groundHeightAt(this.dx[i], this.dz[i], this.world);
        const halfH = this.dsy[i] * 0.5;
        if (this.dy[i] < gh + halfH) {
          this.dy[i] = gh + halfH;
          this.dvy[i] = -this.dvy[i] * 0.28;
          this.dvx[i] *= 0.58;
          this.dvz[i] *= 0.58;
          this.avx[i] *= 0.5;
          this.avy[i] *= 0.5;
          this.avz[i] *= 0.5;
          if (Math.abs(this.dvy[i]) < 1.2 && Math.hypot(this.dvx[i], this.dvz[i]) < 0.8) {
            this.dRest[i] = 1;
          }
        }
      }
      // Sink into ground during last 3s of lifetime
      const sink = this.dLife[i] < 3 ? (3 - this.dLife[i]) / 3 : 0;
      this.dummy.position.set(this.dx[i], this.dy[i] - sink * this.dsy[i] * 1.3, this.dz[i]);
      this.dummy.rotation.set(this.drx[i], this.dry[i], this.drz[i]);
      this.dummy.scale.set(this.dsx[i], this.dsy[i], this.dsz[i]);
      this.dummy.updateMatrix();
      this.debrisMesh.setMatrixAt(dCount, this.dummy.matrix);
      // Colors were assigned by pool index; copy matching color via stored? Since packing changes slot index, store color in dCol arrays.
      dCount++;
    }
    this.debrisMesh.count = dCount;
    if (dCount > 0) this.debrisMesh.instanceMatrix.needsUpdate = true;
    this.repackDebrisColors(dCount);

    // Bolts packed compactly
    let bCount = 0;
    for (let i = this.bolts.length - 1; i >= 0; i--) {
      const b = this.bolts[i];
      b.life -= dt;
      if (b.life <= 0) {
        this.bolts[i] = this.bolts[this.bolts.length - 1];
        this.bolts.pop();
      }
    }
    for (let i = 0; i < this.bolts.length && bCount < this.boltCap; i++) {
      const b = this.bolts[i];
      const fade = Math.max(0, b.life / b.maxLife);
      this.dummy.position.set(b.x, b.y, b.z);
      this.vDir.set(b.dx, b.dy, b.dz);
      this.dummy.quaternion.setFromUnitVectors(Z_AXIS, this.vDir);
      this.dummy.scale.set(b.thick * (0.4 + fade * 0.6), b.thick * (0.4 + fade * 0.6), b.len);
      this.dummy.updateMatrix();
      this.boltMesh.setMatrixAt(bCount, this.dummy.matrix);
      this.cTmp.setRGB(b.r * fade, b.g * fade, b.b * fade);
      this.boltMesh.setColorAt(bCount, this.cTmp);
      bCount++;
    }
    this.boltMesh.count = bCount;
    if (bCount > 0) {
      this.boltMesh.instanceMatrix.needsUpdate = true;
      if (this.boltMesh.instanceColor) this.boltMesh.instanceColor.needsUpdate = true;
    }

    // Rings
    let rCount = 0;
    for (let i = this.rings.length - 1; i >= 0; i--) {
      const r = this.rings[i];
      r.life -= dt;
      if (r.life <= 0) {
        this.rings[i] = this.rings[this.rings.length - 1];
        this.rings.pop();
      }
    }
    for (let i = 0; i < this.rings.length && rCount < 32; i++) {
      const r = this.rings[i];
      const t = 1 - r.life / r.maxLife;
      const e = 1 - (1 - t) * (1 - t);
      const rad = r.r0 + (r.r1 - r.r0) * e;
      const fade = (1 - t) * (1 - t);
      this.dummy.position.set(r.x, r.y, r.z);
      this.dummy.rotation.set(0, 0, 0);
      this.dummy.scale.set(rad, 1, rad);
      this.dummy.updateMatrix();
      this.ringMesh.setMatrixAt(rCount, this.dummy.matrix);
      this.cTmp.setRGB(r.r * fade, r.g * fade, r.b * fade);
      this.ringMesh.setColorAt(rCount, this.cTmp);
      rCount++;
    }
    this.ringMesh.count = rCount;
    if (rCount > 0) {
      this.ringMesh.instanceMatrix.needsUpdate = true;
      if (this.ringMesh.instanceColor) this.ringMesh.instanceColor.needsUpdate = true;
    }
  }

  private dColorsR = new Float32Array(SIM.DEBRIS_MAX);
  private dColorsG = new Float32Array(SIM.DEBRIS_MAX);
  private dColorsB = new Float32Array(SIM.DEBRIS_MAX);
  private dPackedIdx = new Int32Array(SIM.DEBRIS_MAX);

  private repackDebrisColors(count: number): void {
    // Track mapping by storing color arrays in original slot and writing to packed slots:
    // Since original pool index i was iterated in ascending order and packed into dCount order, we recompute mapping by second pass
    // (kept simple and zero-allocation).
    let k = 0;
    for (let i = 0; i < this.dMax && k < count; i++) {
      if (this.dLife[i] <= 0) continue;
      this.cTmp.setRGB(this.dColorsR[i], this.dColorsG[i], this.dColorsB[i]);
      this.debrisMesh.setColorAt(k, this.cTmp);
      k++;
    }
    void this.dPackedIdx;
    if (this.debrisMesh.instanceColor) this.debrisMesh.instanceColor.needsUpdate = true;
  }

  // Hook into spawnDebris to save linear color components (called via prototype-safe wrapper)
  protected saveColor(i: number, colorHex: number): void {
    this.cTmp.setHex(colorHex);
    this.dColorsR[i] = this.cTmp.r;
    this.dColorsG[i] = this.cTmp.g;
    this.dColorsB[i] = this.cTmp.b;
  }

  dispose(): void {
    this.group.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.geometry) m.geometry.dispose();
      if (m.material) {
        const mats = Array.isArray(m.material) ? m.material : [m.material];
        for (const mt of mats) {
          const std = mt as THREE.MeshBasicMaterial;
          if (std.map) std.map.dispose();
          mt.dispose();
        }
      }
    });
  }
}

function makeBulletHoleTexture(): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 64; c.height = 64;
  const ctx = c.getContext("2d")!;
  ctx.clearRect(0, 0, 64, 64);
  const g = ctx.createRadialGradient(32, 32, 2, 32, 32, 30);
  g.addColorStop(0, "rgba(8,8,10,0.96)");
  g.addColorStop(0.35, "rgba(22,20,22,0.85)");
  g.addColorStop(0.7, "rgba(60,56,52,0.4)");
  g.addColorStop(1, "rgba(60,56,52,0)");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 64, 64);
  ctx.strokeStyle = "rgba(20,20,22,0.7)";
  ctx.lineWidth = 1.5;
  for (let i = 0; i < 7; i++) {
    const a = (i / 7) * Math.PI * 2 + 0.3;
    ctx.beginPath();
    ctx.moveTo(32, 32);
    ctx.lineTo(32 + Math.cos(a) * 22, 32 + Math.sin(a) * 22);
    ctx.stroke();
  }
  const t = new THREE.CanvasTexture(c);
  return t;
}

function makeBloodPoolTexture(): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 128; c.height = 128;
  const ctx = c.getContext("2d")!;
  ctx.clearRect(0, 0, 128, 128);
  const rng = mulberry32(77);
  ctx.fillStyle = "rgba(120, 6, 14, 0.85)";
  ctx.beginPath();
  for (let i = 0; i < 40; i++) {
    const a = (i / 40) * Math.PI * 2;
    const r = 34 + rng() * 16;
    const x = 64 + Math.cos(a) * r;
    const y = 64 + Math.sin(a) * r;
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  }
  ctx.closePath();
  ctx.fill();
  for (let i = 0; i < 14; i++) {
    const a = rng() * Math.PI * 2;
    const d = 40 + rng() * 20;
    const x = 64 + Math.cos(a) * d, y = 64 + Math.sin(a) * d;
    const r = 2 + rng() * 5;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }
  const t = new THREE.CanvasTexture(c);
  return t;
}
