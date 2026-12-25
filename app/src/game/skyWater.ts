import * as THREE from "three";
import { WORLD, RIVER_Z0, RIVER_Z1, BRIDGE_XS } from "./config";
import { clamp, lerp } from "./math";

interface SkyStop {
  h: number;
  zenith: number;
  mid: number;
  horizon: number;
  fog: number;
  sunCol: number;
  sunI: number;
  hemiI: number;
}

const STOPS: SkyStop[] = [
  { h: 0, zenith: 0x060b22, mid: 0x0e183a, horizon: 0x23305c, fog: 0x121a33, sunCol: 0x9cb8ff, sunI: 0.5, hemiI: 0.52 },
  { h: 4.8, zenith: 0x0b1434, mid: 0x1f2b5c, horizon: 0x4b3c6e, fog: 0x1f2748, sunCol: 0x9cb8ff, sunI: 0.55, hemiI: 0.58 },
  { h: 6.3, zenith: 0x4a6fb8, mid: 0xd98ca6, horizon: 0xffc493, fog: 0xd7a3a3, sunCol: 0xffb37a, sunI: 1.8, hemiI: 0.95 },
  { h: 12.5, zenith: 0x2b7ce0, mid: 0x6ab6f2, horizon: 0xc4e9ff, fog: 0xb8e0f5, sunCol: 0xfff4dc, sunI: 3.1, hemiI: 1.45 },
  { h: 17.4, zenith: 0x3f5da8, mid: 0xe88a7a, horizon: 0xffb072, fog: 0xe7a587, sunCol: 0xffc27a, sunI: 2.5, hemiI: 1.15 },
  { h: 18.35, zenith: 0x2d3675, mid: 0xc24e86, horizon: 0xff8c5a, fog: 0xe88476, sunCol: 0xffb066, sunI: 2.2, hemiI: 1.0 },
  { h: 19.6, zenith: 0x17204d, mid: 0x5e3a75, horizon: 0xd85f78, fog: 0x6b3f6a, sunCol: 0xff8455, sunI: 0.8, hemiI: 0.72 },
  { h: 20.9, zenith: 0x080d26, mid: 0x101a40, horizon: 0x253163, fog: 0x131b37, sunCol: 0xaac4ff, sunI: 0.52, hemiI: 0.56 },
  { h: 24, zenith: 0x060b22, mid: 0x0e183a, horizon: 0x23305c, fog: 0x121a33, sunCol: 0x9cb8ff, sunI: 0.5, hemiI: 0.52 },
];

export class Atmosphere {
  readonly group = new THREE.Group();
  readonly hemi: THREE.HemisphereLight;
  readonly sun: THREE.DirectionalLight;
  hour = 17.55;
  nightFactor = 0;
  dayFactor = 1;
  private skyMesh: THREE.Mesh;
  private skyMat: THREE.ShaderMaterial;
  private waterMat: THREE.ShaderMaterial;
  readonly waterMesh: THREE.Mesh;
  private fog: THREE.FogExp2;
  private envTargets: THREE.WebGLRenderTarget[] = [];
  private envIndex = -1;

  private cA = new THREE.Color();
  private cB = new THREE.Color();
  private zenith = new THREE.Color();
  private mid = new THREE.Color();
  private horizon = new THREE.Color();
  private fogCol = new THREE.Color();
  private sunCol = new THREE.Color();
  private sunDir = new THREE.Vector3(-0.85, 0.16, -0.45).normalize();
  private lightDir = new THREE.Vector3();

  constructor(private scene: THREE.Scene, private renderer: THREE.WebGLRenderer) {
    this.fog = new THREE.FogExp2(0xe88476, 0.00135);
    scene.fog = this.fog;

    this.skyMat = new THREE.ShaderMaterial({
      uniforms: {
        uZenith: { value: new THREE.Color() },
        uMid: { value: new THREE.Color() },
        uHorizon: { value: new THREE.Color() },
        uSunDir: { value: new THREE.Vector3(0, 1, 0) },
        uSunColor: { value: new THREE.Color(0xffc27a) },
        uNight: { value: 0 },
        uTime: { value: 0 },
      },
      vertexShader: `
        varying vec3 vDir;
        void main() {
          vDir = position;
          vec4 wp = modelMatrix * vec4(position, 1.0);
          gl_Position = projectionMatrix * viewMatrix * wp;
          gl_Position.z = gl_Position.w * 0.99999;
        }
      `,
      fragmentShader: `
        uniform vec3 uZenith;
        uniform vec3 uMid;
        uniform vec3 uHorizon;
        uniform vec3 uSunDir;
        uniform vec3 uSunColor;
        uniform float uNight;
        uniform float uTime;
        varying vec3 vDir;

        float hash13(vec3 p) {
          p = fract(p * 0.1031);
          p += dot(p, p.zyx + 31.32);
          return fract((p.x + p.y) * p.z);
        }

        void main() {
          vec3 d = normalize(vDir);
          float h = clamp(d.y, 0.0, 1.0);
          vec3 col = mix(uHorizon, uMid, smoothstep(0.0, 0.24, h));
          col = mix(col, uZenith, smoothstep(0.22, 0.85, h));
          // Below horizon blend to horizon haze
          if (d.y < 0.0) col = mix(uHorizon, uHorizon * 0.55, clamp(-d.y * 4.0, 0.0, 1.0));

          float sd = max(dot(d, normalize(uSunDir)), 0.0);
          // Broad atmospheric sun glow
          float glow = pow(sd, 6.0) * 0.38 + pow(sd, 36.0) * 0.85;
          col += uSunColor * glow * (1.0 - uNight * 0.75);

          // Sun disc (bright HDR for bloom)
          float disc = smoothstep(0.99935, 0.99965, sd);
          col += uSunColor * disc * 9.0 * (1.0 - uNight);

          // Stars at night
          if (uNight > 0.52 && d.y > 0.12) {
            vec3 cell = floor(d * 420.0);
            float r = hash13(cell);
            if (r > 0.994) {
              vec3 center = (cell + 0.5) / 420.0;
              float dist = length(normalize(center) - d);
              float star = smoothstep(0.0022, 0.0003, dist);
              float twinkle = 0.7 + 0.3 * sin(uTime * 2.5 + r * 900.0);
              col += vec3(0.9, 0.95, 1.0) * star * twinkle * 1.8 * smoothstep(0.52, 0.95, uNight) * smoothstep(0.12, 0.38, d.y);
            }
          }
          gl_FragColor = vec4(col, 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
    });

    this.skyMesh = new THREE.Mesh(new THREE.SphereGeometry(1800, 36, 20), this.skyMat);
    this.skyMesh.frustumCulled = false;
    this.skyMesh.renderOrder = -100;
    this.group.add(this.skyMesh);

    this.hemi = new THREE.HemisphereLight(0xffd6c2, 0x3b3a50, 1.0);
    this.group.add(this.hemi);

    this.sun = new THREE.DirectionalLight(0xffc27a, 2.2);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    this.sun.shadow.camera.left = -95;
    this.sun.shadow.camera.right = 95;
    this.sun.shadow.camera.top = 95;
    this.sun.shadow.camera.bottom = -95;
    this.sun.shadow.camera.near = 1;
    this.sun.shadow.camera.far = 380;
    this.sun.shadow.bias = -0.00045;
    this.sun.shadow.normalBias = 0.035;
    this.group.add(this.sun);
    this.group.add(this.sun.target);

    // Realistic water material
    this.waterMat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uCamPos: { value: new THREE.Vector3() },
        uZenith: { value: new THREE.Color() },
        uMid: { value: new THREE.Color() },
        uHorizon: { value: new THREE.Color() },
        uSunDir: { value: new THREE.Vector3() },
        uSunColor: { value: new THREE.Color() },
        uNight: { value: 0 },
        uLightDir: { value: new THREE.Vector3(0, 1, 0) },
      },
      vertexShader: `
        varying vec3 vWorldPos;
        void main() {
          vec4 wp = modelMatrix * vec4(position, 1.0);
          vWorldPos = wp.xyz;
          gl_Position = projectionMatrix * viewMatrix * wp;
        }
      `,
      fragmentShader: `
        uniform float uTime;
        uniform vec3 uCamPos;
        uniform vec3 uZenith;
        uniform vec3 uMid;
        uniform vec3 uHorizon;
        uniform vec3 uSunDir;
        uniform vec3 uSunColor;
        uniform float uNight;
        uniform vec3 uLightDir;
        varying vec3 vWorldPos;

        vec3 skyEval(vec3 d) {
          float h = clamp(d.y, 0.0, 1.0);
          vec3 c = mix(uHorizon, uMid, smoothstep(0.0, 0.24, h));
          c = mix(c, uZenith, smoothstep(0.22, 0.85, h));
          return c;
        }

        // Sum of directional waves -> exact partial derivatives for normal
        vec3 waveNormal(vec2 p, float detail) {
          float t = uTime;
          float dx = 0.0, dz = 0.0;
          float h = 0.0;
          // Wavelengths from 34m down to 0.7m
          vec2 d1 = normalize(vec2(1.0, 0.3));
          vec2 d2 = normalize(vec2(0.4, -0.9));
          vec2 d3 = normalize(vec2(-0.7, 0.65));
          vec2 d4 = normalize(vec2(0.9, -0.4));
          vec2 d5 = normalize(vec2(-0.3, -0.95));
          vec2 d6 = normalize(vec2(0.6, 0.8));
          float a;
          a = 0.10 * cos(dot(p, d1) * 0.19 + t * 1.15); dx += a * d1.x * 0.19; dz += a * d1.y * 0.19; h += sin(dot(p, d1) * 0.19 + t * 1.15) * 0.10;
          a = 0.08 * cos(dot(p, d2) * 0.29 + t * 1.5); dx += a * d2.x * 0.29; dz += a * d2.y * 0.29; h += sin(dot(p, d2) * 0.29 + t * 1.5) * 0.08;
          a = 0.045 * cos(dot(p, d3) * 0.62 + t * 2.1) * detail; dx += a * d3.x * 0.62 * detail; dz += a * d3.y * 0.62 * detail;
          a = 0.028 * cos(dot(p, d4) * 1.25 + t * 2.8) * detail; dx += a * d4.x * 1.25 * detail; dz += a * d4.y * 1.25 * detail;
          a = 0.016 * cos(dot(p, d5) * 2.9 + t * 3.9) * detail; dx += a * d5.x * 2.9 * detail; dz += a * d5.y * 2.9 * detail;
          a = 0.009 * cos(dot(p, d6) * 6.2 + t * 5.1) * detail; dx += a * d6.x * 6.2 * detail; dz += a * d6.y * 6.2 * detail;
          return normalize(vec3(-dx, 1.0, -dz));
        }

        void main() {
          vec3 toCam = uCamPos - vWorldPos;
          float dist = length(toCam);
          vec3 V = toCam / max(0.001, dist);
          float detail = exp(-dist * 0.0045);
          vec3 N = waveNormal(vWorldPos.xz, detail);

          // Distance into water from nearest shoreline (>= 0 on water, 0 at waterline)
          bool inRiverZ = vWorldPos.z > (${RIVER_Z0.toFixed(1)}) && vWorldPos.z < (${RIVER_Z1.toFixed(1)});
          bool inIslandX = vWorldPos.x > -250.0 && vWorldPos.x < 266.0;
          float shoreD = 999.0;
          if (inRiverZ && inIslandX) {
            shoreD = min(vWorldPos.z - (${(RIVER_Z0 - 1.75).toFixed(2)}), (${(RIVER_Z1 - 1.75).toFixed(2)}) - vWorldPos.z);
          } else if (vWorldPos.x < -247.0) {
            shoreD = -247.3 - vWorldPos.x;
          } else if (vWorldPos.x > 264.5 && vWorldPos.x < 340.0) {
            shoreD = vWorldPos.x - 264.5;
          }

          vec3 R = reflect(-V, N);
          R.y = abs(R.y);
          vec3 refl = skyEval(R);

          // Fresnel Schlick
          float ndv = max(dot(N, V), 0.0);
          float fres = 0.03 + 0.97 * pow(1.0 - ndv, 5.0);

          vec3 deepCol = mix(vec3(0.012, 0.085, 0.15), vec3(0.006, 0.035, 0.075), uNight);
          vec3 shallowCol = mix(vec3(0.03, 0.28, 0.3), vec3(0.015, 0.08, 0.13), uNight);
          float shallow = exp(-max(0.0, shoreD) * 0.09);
          if (inRiverZ && inIslandX) shallow = 0.25;
          vec3 body = mix(deepCol, shallowCol, shallow);

          vec3 col = mix(body, refl, clamp(fres * 0.88 + 0.06, 0.0, 1.0));

          // Sun / moon specular glitter
          vec3 L = normalize(uLightDir);
          vec3 H = normalize(V + L);
          float ndh = max(dot(N, H), 0.0);
          float spec = pow(ndh, 300.0) * 7.5 + pow(ndh, 45.0) * 0.32;
          col += uSunColor * spec;

          // Night neon reflections along waterfront (cyan, magenta, gold shimmer bands)
          if (uNight > 0.05) {
            float nearCity = exp(-abs(vWorldPos.x + 222.0) * 0.012) * (1.0 - smoothstep(250.0, 420.0, abs(vWorldPos.z - 20.0)));
            float w1 = sin(vWorldPos.z * 0.55 + N.x * 22.0 + uTime * 0.6);
            float w2 = sin(vWorldPos.z * 0.23 - N.z * 18.0);
            vec3 neon = mix(vec3(1.0, 0.15, 0.5), vec3(0.1, 0.85, 1.0), 0.5 + 0.5 * sin(vWorldPos.z * 0.08));
            col += neon * nearCity * uNight * pow(max(0.0, w1 * w2), 3.0) * 0.65;
          }

          // Shoreline foam (animated lapping edge)
          float foam = 0.0;
          if (shoreD < 4.0) {
            float wave = sin(shoreD * 2.4 - uTime * 2.2 + sin(vWorldPos.z * 0.3) * 2.0);
            foam = smoothstep(0.55, 0.95, wave) * smoothstep(4.0, 0.6, shoreD) * 0.75;
          }
          col = mix(col, vec3(0.85, 0.92, 0.96), foam);

          // Distance atmospheric fade to horizon color
          float fogF = 1.0 - exp(-dist * 0.0011);
          col = mix(col, uHorizon * (1.0 - uNight * 0.4), clamp(fogF, 0.0, 0.92));

          gl_FragColor = vec4(col, 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
      fog: false,
    });

    this.waterMesh = new THREE.Mesh(new THREE.PlaneGeometry(6000, 6000).rotateX(-Math.PI / 2), this.waterMat);
    this.waterMesh.position.y = WORLD.WATER_Y;
    this.waterMesh.frustumCulled = false;
    this.waterMesh.receiveShadow = false;
    this.group.add(this.waterMesh);

    this.buildEnvironmentMaps();
    this.update(0, new THREE.Vector3(), true);
  }

  private buildEnvironmentMaps(): void {
    // Bake 3 PMREM environment maps (day, sunset, night) for realistic car & glass reflections
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    const presets = [
      { h: 12.5, name: "day" },
      { h: 18.35, name: "sunset" },
      { h: 22.5, name: "night" },
    ];
    for (const pr of presets) {
      const envScene = new THREE.Scene();
      const st = sampleStop(pr.h);
      const sky = new THREE.Mesh(
        new THREE.SphereGeometry(50, 24, 16),
        new THREE.ShaderMaterial({
          uniforms: { top: { value: new THREE.Color(st.zenith) }, mid: { value: new THREE.Color(st.mid) }, bot: { value: new THREE.Color(st.horizon) } },
          vertexShader: `varying vec3 vP; void main(){ vP = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }`,
          fragmentShader: `uniform vec3 top; uniform vec3 mid; uniform vec3 bot; varying vec3 vP; void main(){ float h = normalize(vP).y; vec3 c = h > 0.0 ? mix(bot, top, clamp(h*1.4,0.0,1.0)) : mix(bot, vec3(0.06,0.06,0.08), clamp(-h*3.0,0.0,1.0)); gl_FragColor = vec4(c,1.0); }`,
          side: THREE.BackSide,
        }),
      );
      envScene.add(sky);
      // Bright horizon bounce strips so car sides catch crisp studio-like sky reflections
      const rt = pmrem.fromScene(envScene, 0.03);
      this.envTargets.push(rt);
      sky.geometry.dispose();
      (sky.material as THREE.Material).dispose();
    }
    pmrem.dispose();
  }

  private updateEnvironment(): void {
    const idx = this.dayFactor > 0.75 ? 0 : this.dayFactor > 0.2 ? 1 : 2;
    if (idx !== this.envIndex) {
      this.envIndex = idx;
      this.scene.environment = this.envTargets[idx].texture;
    }
  }

  setHour(h: number): void {
    this.hour = ((h % 24) + 24) % 24;
  }

  update(dt: number, camPos: THREE.Vector3, force = false): void {
    this.hour = (this.hour + dt * (1 / 26)) % 24; // full day/night cycle ~10.4 min, sunset -> night in ~40s
    void force;
    const s = sampleStop(this.hour);
    this.zenith.setHex(s.zenith);
    this.mid.setHex(s.mid);
    this.horizon.setHex(s.horizon);
    this.fogCol.setHex(s.fog);
    this.sunCol.setHex(s.sunCol);

    // Sun position: sunrise in east (+X) at 6h, overhead at 12.5h, sunset in west (-X) over ocean at 18.35h
    const phase = ((this.hour - 6) / 12.35) * Math.PI; // 6h -> 0, 18.35h -> PI
    const elevAngle = Math.sin(phase) * 1.08;
    const cosE = Math.max(0.04, Math.cos(Math.asin(clamp(elevAngle, -0.99, 1))));
    // Azimuth swings from east to west
    this.sunDir.set(-Math.cos(phase), Math.sin(phase) * 1.15, -0.38).normalize();
    void cosE;

    const elev = this.sunDir.y;
    this.dayFactor = clamp((elev - 0.02) / 0.28, 0, 1);
    this.nightFactor = clamp(1 - (elev + 0.08) / 0.24, 0, 1);

    // Moon direction opposite sun when night
    if (elev > -0.08) {
      this.lightDir.copy(this.sunDir);
      if (this.lightDir.y < 0.06) this.lightDir.y = 0.06;
      this.lightDir.normalize();
    } else {
      this.lightDir.set(0.45, 0.72, 0.52).normalize();
    }

    this.hemi.color.copy(this.horizon).lerp(this.zenith, 0.35);
    this.hemi.groundColor.setHex(0x3c3b4e);
    this.hemi.intensity = s.hemiI * (0.55 + 0.45 * (1 - this.nightFactor * 0.5));

    this.sun.color.copy(this.sunCol);
    if (elev <= -0.08) this.sun.color.setHex(0x9cb8ff);
    this.sun.intensity = s.sunI;
    this.fog.color.copy(this.fogCol);
    this.fog.density = lerp(0.00115, 0.00155, this.nightFactor);
    this.scene.background = this.fogCol;

    // Sky uniforms
    const su = this.skyMat.uniforms;
    su.uZenith.value.copy(this.zenith);
    su.uMid.value.copy(this.mid);
    su.uHorizon.value.copy(this.horizon);
    su.uSunDir.value.copy(this.sunDir);
    su.uSunColor.value.copy(this.sunCol);
    su.uNight.value = this.nightFactor;
    su.uTime.value += dt;

    this.skyMesh.position.copy(camPos);
    this.waterMesh.position.x = camPos.x;
    this.waterMesh.position.z = camPos.z;

    const wu = this.waterMat.uniforms;
    wu.uTime.value += dt;
    wu.uCamPos.value.copy(camPos);
    wu.uZenith.value.copy(this.zenith);
    wu.uMid.value.copy(this.mid);
    wu.uHorizon.value.copy(this.horizon);
    wu.uSunDir.value.copy(this.sunDir);
    wu.uSunColor.value.copy(this.sunCol);
    wu.uNight.value = this.nightFactor;
    wu.uLightDir.value.copy(this.lightDir);

    this.updateEnvironment();
  }

  /** Position shadow-casting sun light around a focus point. */
  updateShadowFocus(px: number, pz: number): void {
    const qx = Math.round(px / 4) * 4;
    const qz = Math.round(pz / 4) * 4;
    const d = this.lightDir;
    this.sun.position.set(qx + d.x * 170, Math.max(20, d.y * 170), qz + d.z * 170);
    this.sun.target.position.set(qx, 0, qz);
    this.sun.target.updateMatrixWorld();
  }

  dispose(): void {
    this.skyMesh.geometry.dispose();
    this.skyMat.dispose();
    this.waterMesh.geometry.dispose();
    this.waterMat.dispose();
    for (const rt of this.envTargets) rt.dispose();
  }
}

function sampleStop(hour: number): SkyStop {
  const h = ((hour % 24) + 24) % 24;
  let i = 0;
  while (i < STOPS.length - 2 && STOPS[i + 1].h <= h) i++;
  const a = STOPS[i];
  const b = STOPS[i + 1];
  const t = clamp((h - a.h) / Math.max(0.001, b.h - a.h), 0, 1);
  const s = t * t * (3 - 2 * t);
  const mixHex = (x: number, y: number) => {
    _ca.setHex(x);
    _cb.setHex(y);
    return _ca.lerp(_cb, s).getHex();
  };
  return {
    h,
    zenith: mixHex(a.zenith, b.zenith),
    mid: mixHex(a.mid, b.mid),
    horizon: mixHex(a.horizon, b.horizon),
    fog: mixHex(a.fog, b.fog),
    sunCol: mixHex(a.sunCol, b.sunCol),
    sunI: lerp(a.sunI, b.sunI, s),
    hemiI: lerp(a.hemiI, b.hemiI, s),
  };
}

export { sampleStop };
const _ca = new THREE.Color();
const _cb = new THREE.Color();
