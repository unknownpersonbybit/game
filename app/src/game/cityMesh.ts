import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import {
  X_ROADS, Z_ROADS, ROAD_WIDTH, ROAD_HALF, CROSS_STREETS_Z, BRIDGE_XS, WORLD, RIVER_Z0, RIVER_Z1,
} from "./config";
import type { WorldData } from "./worldData";
import { baseTerrainHeight, groundHeightAt } from "./worldData";
import type { Effects } from "./effects";
import { mulberry32 } from "./math";

function nonIndexed(g: THREE.BufferGeometry): THREE.BufferGeometry {
  return g.index ? g.toNonIndexed() : g;
}

function colored(g: THREE.BufferGeometry, hex: number, boost = 1): THREE.BufferGeometry {
  const ng = nonIndexed(g);
  ng.deleteAttribute("uv");
  const n = ng.attributes.position.count;
  const c = new THREE.Color(hex).multiplyScalar(boost);
  const arr = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    arr[i * 3] = c.r; arr[i * 3 + 1] = c.g; arr[i * 3 + 2] = c.b;
  }
  ng.setAttribute("color", new THREE.BufferAttribute(arr, 3));
  return ng;
}

function keepUv(g: THREE.BufferGeometry): THREE.BufferGeometry {
  const ng = nonIndexed(g);
  if (!ng.attributes.uv) {
    ng.setAttribute("uv", new THREE.BufferAttribute(new Float32Array(ng.attributes.position.count * 2), 2));
  }
  return ng;
}

function mergeClean(list: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const m = mergeGeometries(list, false);
  for (const g of list) g.dispose();
  if (!m) throw new Error("city merge failed");
  return m;
}

export class CityMesh {
  readonly group = new THREE.Group();
  private dummy = new THREE.Object3D();
  private cTmp = new THREE.Color();

  // Landmarks
  private wheelPivot = new THREE.Group();
  private wheelSpinner = new THREE.Group();
  private gondolas: THREE.InstancedMesh;
  private gondolaAngles: number[] = [];
  private wheelAngle = 0;
  private lighthouseBeam!: THREE.Mesh;

  // Trees & palms instanced
  private palmTrunks!: THREE.InstancedMesh;
  private palmCrowns!: THREE.InstancedMesh;
  private palmStumps!: THREE.InstancedMesh;
  private treeTrunks!: THREE.InstancedMesh;
  private treeCanopies!: THREE.InstancedMesh;
  private treeStumps!: THREE.InstancedMesh;
  private palmFallSpeed = new Float32Array(0);
  private palmStateTime = new Float32Array(0);
  private treeFallSpeed = new Float32Array(0);
  private stumps: { x: number; y: number; z: number; r: number; palm: boolean }[] = [];

  // Lamps
  private lampPoles!: THREE.InstancedMesh;
  private lampBulbs!: THREE.InstancedMesh;
  private lampPools!: THREE.InstancedMesh;
  private lampBulbMat!: THREE.MeshBasicMaterial;
  private lampPoolMat!: THREE.MeshBasicMaterial;
  private lampFallAngle = new Float32Array(0);

  // Props
  private barrelMesh: THREE.InstancedMesh;
  private barrelBandMesh: THREE.InstancedMesh;
  private hydrantMesh: THREE.InstancedMesh;
  private flowerPatches: { mesh: THREE.InstancedMesh; x: number; z: number }[] = [];

  // Signs
  private signMats: { mat: THREE.MeshBasicMaterial; flicker: boolean; seed: number }[] = [];

  private rng = mulberry32(80210);
  private time = 0;

  onTreeImpact?: (x: number, z: number, radius: number) => void;
  onBarrelExplode?: (x: number, y: number, z: number) => void;
  onBarrelSound?: () => void;

  constructor(private world: WorldData, private effects: Effects) {
    this.buildTerrain();
    this.buildRoads();
    this.buildBridgesAndPiers();
    this.buildProps();

    // Barrels & hydrants
    this.barrelMesh = new THREE.InstancedMesh(
      new THREE.CylinderGeometry(0.48, 0.48, 1.25, 12).translate(0, 0.625, 0),
      new THREE.MeshStandardMaterial({ color: 0xd62828, roughness: 0.45, metalness: 0.35 }),
      Math.max(16, world.barrels.length),
    );
    this.barrelBandMesh = new THREE.InstancedMesh(
      new THREE.CylinderGeometry(0.495, 0.495, 0.2, 12).translate(0, 0.85, 0),
      new THREE.MeshStandardMaterial({ color: 0xf9c74f, roughness: 0.5 }),
      Math.max(16, world.barrels.length),
    );
    this.barrelMesh.castShadow = true;
    this.barrelMesh.frustumCulled = false;
    this.barrelBandMesh.frustumCulled = false;
    this.group.add(this.barrelMesh, this.barrelBandMesh);
    this.initBarrelMatrices();

    this.hydrantMesh = new THREE.InstancedMesh(
      mergePartsColored([
        colored(new THREE.CylinderGeometry(0.18, 0.22, 0.75, 10).translate(0, 0.38, 0), 0xd62828),
        colored(new THREE.SphereGeometry(0.2, 10, 8).translate(0, 0.78, 0), 0xd62828),
        colored(new THREE.BoxGeometry(0.56, 0.16, 0.2).translate(0, 0.55, 0), 0xb91c1c),
      ]),
      new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.45, metalness: 0.3 }),
      Math.max(8, world.hydrants.length),
    );
    this.hydrantMesh.castShadow = true;
    this.hydrantMesh.frustumCulled = false;
    for (let i = 0; i < world.hydrants.length; i++) {
      const h = world.hydrants[i];
      this.dummy.position.set(h.x, 0, h.z);
      this.dummy.rotation.set(0, 0, 0);
      this.dummy.scale.set(1, 1, 1);
      this.dummy.updateMatrix();
      this.hydrantMesh.setMatrixAt(i, this.dummy.matrix);
    }
    this.hydrantMesh.count = world.hydrants.length;
    this.group.add(this.hydrantMesh);

    this.buildPalmsAndTrees();

    // Placeholder assignments before landmark creation (assigned below)
    this.gondolas = new THREE.InstancedMesh(
      new THREE.BoxGeometry(1.9, 2.0, 1.9),
      new THREE.MeshStandardMaterial({ roughness: 0.4, metalness: 0.2 }),
      16,
    );
    for (let i = 0; i < 16; i++) {
      this.gondolas.setColorAt(i, this.cTmp.setHex([0xff3d8b, 0x2de2e6, 0xffcf56, 0x9b5de5][i % 4]));
      this.gondolaAngles.push(0);
    }
    this.gondolas.frustumCulled = false;
    this.gondolas.castShadow = true;
    this.group.add(this.gondolas);

    // Lighthouse on south breakwater (24, 246)
    this.buildLighthouse(24, 246);
    this.lighthouseBeam = this.group.getObjectByName("lighthouseBeam") as THREE.Mesh;
    this.buildLandmarksAndSigns();
    this.buildLamps();
    this.buildFlowers();
  }

  // ------------------------------------------------------------------
  // Terrain, roads, markings, bridges, piers
  // ------------------------------------------------------------------

  private buildTerrain(): void {
    // Subdivided terrain plane from x [-380, 390], z [-430, 340]
    const w = 770, d = 770;
    const geo = new THREE.PlaneGeometry(w, d, 220, 220);
    geo.rotateX(-Math.PI / 2);
    const pos = geo.attributes.position as THREE.BufferAttribute;
    const colors = new Float32Array(pos.count * 3);
    const cSand = new THREE.Color(0xdec493);
    const cGrass = new THREE.Color(0x639c5b);
    const cCity = new THREE.Color(0x5c636e);
    const cCqGround = new THREE.Color(0x7fa46b);
    const cBed = new THREE.Color(0x556454);
    const c = new THREE.Color();

    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i) + 5; // center x = 5
      const z = pos.getZ(i) - 45; // center z = -45
      const h = baseTerrainHeight(x, z);
      pos.setXYZ(i, x, h, z);

      if (h < -1.4) c.copy(cBed);
      else if (x < -200 || h < -0.15) c.copy(cSand);
      else if (z < RIVER_Z0) c.copy(cCqGround);
      else c.copy(cCity);
      colors[i * 3] = c.r;
      colors[i * 3 + 1] = c.g;
      colors[i * 3 + 2] = c.b;
    }
    geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    geo.computeVertexNormals();
    const ground = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.92, metalness: 0.02 }));
    ground.receiveShadow = true;
    this.group.add(ground);

    // Outer ocean floor far around island (dark seabed so gaps never show white sky)
    const seabed = new THREE.Mesh(new THREE.PlaneGeometry(7000, 7000).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0x163344, roughness: 1 }));
    seabed.position.y = -3.4;
    this.group.add(seabed);

    // Lawns (merged, lifted slightly)
    const lawnGeos: THREE.BufferGeometry[] = [];
    for (const l of this.world.lawns) {
      const g = new THREE.PlaneGeometry(l.w, l.d).rotateX(-Math.PI / 2).translate(l.x, 0.025, l.z);
      const ng = nonIndexed(g);
      ng.deleteAttribute("uv");
      const n = ng.attributes.position.count;
      const col = new THREE.Color(l.color);
      const ca = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) { ca[i * 3] = col.r; ca[i * 3 + 1] = col.g; ca[i * 3 + 2] = col.b; }
      ng.setAttribute("color", new THREE.BufferAttribute(ca, 3));
      lawnGeos.push(ng);
    }
    if (lawnGeos.length) {
      const lm = new THREE.Mesh(mergeClean(lawnGeos), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.92 }));
      lm.receiveShadow = true;
      this.group.add(lm);
    }

    // Sidewalk slabs per modern block + flowerbed soil borders
    const swGeo = new THREE.BoxGeometry(1, 0.08, 1);
    const swPositions: [number, number, number, number, number][] = [];
    const centers = [-160, -96, -32, 32, 96, 160];
    for (const bx of centers) for (const bz of centers) swPositions.push([bx, bz, 49.5, 49.5, 0x9aa3ad]);
    for (const l of this.world.lawns) swPositions.push([l.x, l.z, l.w + 1, l.d + 1, 0x8d99a6]); // subtle plaza underlay

    const swMesh = new THREE.InstancedMesh(swGeo, new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.86 }), swPositions.length);
    swMesh.receiveShadow = true;
    for (let i = 0; i < swPositions.length; i++) {
      const [x, z, sx, sz, col] = swPositions[i];
      this.dummy.position.set(x, 0.015, z);
      this.dummy.rotation.set(0, 0, 0);
      this.dummy.scale.set(sx, 1, sz);
      this.dummy.updateMatrix();
      swMesh.setMatrixAt(i, this.dummy.matrix);
      swMesh.setColorAt(i, this.cTmp.setHex(col));
    }
    this.group.add(swMesh);

    // Flowerbed soil & stone borders (static merged)
    const soilGeos: THREE.BufferGeometry[] = [];
    for (const fp of this.world.flowerPatches) {
      soilGeos.push(colored(new THREE.BoxGeometry(fp.w + 0.3, 0.14, fp.d + 0.3).translate(fp.x, 0.06, fp.z), 0x8e9299));
      soilGeos.push(colored(new THREE.BoxGeometry(fp.w, 0.15, fp.d).translate(fp.x, 0.075, fp.z), 0x3f2d20));
    }
    const soil = new THREE.Mesh(mergeClean(soilGeos), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95 }));
    soil.receiveShadow = true;
    this.group.add(soil);

    // Pools water in hotel courtyards
    for (const p of this.world.pools) {
      const pm = new THREE.Mesh(new THREE.BoxGeometry(p.w, 0.08, p.d), new THREE.MeshStandardMaterial({ color: 0x19b8c9, roughness: 0.1, metalness: 0.5, emissive: 0x0b5563, emissiveIntensity: 0.4 }));
      pm.position.set(p.x, 0.12, p.z);
      this.group.add(pm);
    }
  }

  private buildRoads(): void {
    const asphaltTex = makeAsphaltTexture();
    const cobbleTex = makeCobbleTexture();
    const roadGeos: THREE.BufferGeometry[] = [];
    const cobbleGeos: THREE.BufferGeometry[] = [];
    const markGeos: THREE.BufferGeometry[] = [];

    const addRoadStrip = (cx: number, cz: number, w: number, d: number, target: THREE.BufferGeometry[]) => {
      const g = new THREE.PlaneGeometry(w, d).rotateX(-Math.PI / 2).translate(cx, 0.02, cz);
      const uv = g.attributes.uv as THREE.BufferAttribute;
      for (let i = 0; i < uv.count; i++) {
        const u = uv.getX(i), v = uv.getY(i);
        uv.setXY(i, u * (w / 12), v * (d / 12));
      }
      target.push(nonIndexed(g));
    };

    // Modern avenues (along Z at each X_ROADS) and streets (along X at each Z_ROADS), non-overlapping
    const zMin = -202, zMax = 202;
    const xMin = -200, xMax = 198;
    const sortedZ = [...Z_ROADS].sort((a, b) => a - b);
    for (const rx of X_ROADS) {
      // Segment ends
      addRoadStrip(rx, (zMin + (sortedZ[0] - ROAD_HALF)) * 0.5, ROAD_WIDTH, (sortedZ[0] - ROAD_HALF) - zMin, roadGeos);
      addRoadStrip(rx, ((sortedZ[sortedZ.length - 1] + ROAD_HALF) + zMax) * 0.5, ROAD_WIDTH, zMax - (sortedZ[sortedZ.length - 1] + ROAD_HALF), roadGeos);
      for (let j = 0; j < sortedZ.length - 1; j++) {
        const a = sortedZ[j] + ROAD_HALF;
        const b = sortedZ[j + 1] - ROAD_HALF;
        addRoadStrip(rx, (a + b) * 0.5, ROAD_WIDTH, b - a, roadGeos);
      }
      // Double yellow center lines on segments
      for (let j = 0; j < sortedZ.length - 1; j++) {
        const a = sortedZ[j] + 10.5;
        const b = sortedZ[j + 1] - 10.5;
        markGeos.push(colored(new THREE.PlaneGeometry(0.18, b - a).rotateX(-Math.PI / 2).translate(rx - 0.2, 0.04, (a + b) / 2), 0xf4c542));
        markGeos.push(colored(new THREE.PlaneGeometry(0.18, b - a).rotateX(-Math.PI / 2).translate(rx + 0.2, 0.04, (a + b) / 2), 0xf4c542));
      }
    }
    const sortedX = [...X_ROADS].sort((a, b) => a - b);
    for (const rz of Z_ROADS) {
      addRoadStrip((xMin + (sortedX[0] - ROAD_HALF)) * 0.5, rz, (sortedX[0] - ROAD_HALF) - xMin, ROAD_WIDTH, roadGeos);
      addRoadStrip(((sortedX[sortedX.length - 1] + ROAD_HALF) + xMax) * 0.5, rz, xMax - (sortedX[sortedX.length - 1] + ROAD_HALF), ROAD_WIDTH, roadGeos);
      for (let i = 0; i < sortedX.length - 1; i++) {
        const a = sortedX[i] + ROAD_HALF;
        const b = sortedX[i + 1] - ROAD_HALF;
        addRoadStrip((a + b) * 0.5, rz, b - a, ROAD_WIDTH, roadGeos);
        // White dashed lane markings
        for (let x = a + 3; x < b - 3; x += 8) {
          // No lane dashes overlapping center line — use single yellow dashed offset lines
          markGeos.push(colored(new THREE.PlaneGeometry(3.2, 0.12).rotateX(-Math.PI / 2).translate(x, 0.035, rz - 3.4), 0xe8e8e8));
        }
      }
    }
    // Intersection boxes at all modern intersections
    for (const rx of X_ROADS) {
      for (const rz of Z_ROADS) {
        addRoadStrip(rx, rz, ROAD_WIDTH, ROAD_WIDTH, roadGeos);
        // Crosswalk zebras on all 4 approaches
        for (const side of [-1, 1]) {
          for (let s = -5.4; s <= 5.4; s += 1.8) {
            markGeos.push(colored(new THREE.PlaneGeometry(0.9, 2.4).rotateX(-Math.PI / 2).translate(rx + s, 0.045, rz + side * (ROAD_HALF - 1.8)), 0xe5e7eb));
            markGeos.push(colored(new THREE.PlaneGeometry(2.4, 0.9).rotateX(-Math.PI / 2).translate(rx + side * (ROAD_HALF - 1.8), 0.045, rz + s), 0xe5e7eb));
          }
        }
      }
    }

    // Bridge decks asphalt over river + south/north approaches
    for (const bx of BRIDGE_XS) {
      addRoadStrip(bx, -212, 14, 32, roadGeos);
      // Approaches inclined: build sloped strips between z=-197 (y=0) and z=-204 (y=1.3)
      const southRamp = makeSlopedStrip(bx, -197, 0, -204, 1.3, 14);
      roadGeos.push(southRamp);
      const northRamp = makeSlopedStrip(bx, -220, 1.3, -228, 0, 14);
      roadGeos.push(northRamp);
      // Bridge centerline stripe
      markGeos.push(colored(new THREE.BoxGeometry(0.22, 0.03, 15.5).translate(bx, 1.32, -212), 0xf4c542));
    }

    // Cursed Quarter cobblestone avenues & cross streets (non-overlapping intersections)
    const czSorted = [...CROSS_STREETS_Z].sort((a, b) => a - b);
    for (const cx of X_ROADS) {
      // Quay to z=-312 + castle spur on bridge avenues
      const zStart = -232;
      const zEnd = cx === -128 || cx === 0 || cx === 128 ? -334 : -312;
      for (let j = 0; j < czSorted.length - 1; j++) {
        const a = czSorted[j] + 6;
        const b = czSorted[j + 1] - 6;
        addRoadStrip(cx, (a + b) * 0.5, 12, b - a, cobbleGeos);
      }
      // Between north bank (-227) and first cross street (-232)
      addRoadStrip(cx, (zStart + -226.5) * 0.5, 12, Math.abs(zStart - -226.5), cobbleGeos);
      // Below last cross street down to zEnd
      const lastCz = czSorted[czSorted.length - 1];
      if (zEnd < lastCz - 6) {
        addRoadStrip(cx, ((lastCz - 6) + zEnd) * 0.5, 12, (lastCz - 6) - zEnd, cobbleGeos);
      }
    }
    for (const cz of CROSS_STREETS_Z) {
      for (let i = 0; i < X_ROADS.length - 1; i++) {
        const a = X_ROADS[i] + 6;
        const b = X_ROADS[i + 1] - 6;
        addRoadStrip((a + b) * 0.5, cz, b - a, 12, cobbleGeos);
      }
      for (const cx of X_ROADS) addRoadStrip(cx, cz, 12, 12, cobbleGeos);
    }
    // Castle forecourt cobble plaza & courtyard terrace
    addRoadStrip(0, -322, 44, 18, cobbleGeos);
    const terraceTop = new THREE.PlaneGeometry(52, 30).rotateX(-Math.PI / 2).translate(0, 2.53, -353);
    cobbleGeos.push(nonIndexed(terraceTop));
    // Castle ramp surface
    cobbleGeos.push(makeSlopedStrip(0, -330, 0.03, -338, 2.53, 23));

    const roadMesh = new THREE.Mesh(mergeClean(roadGeos), new THREE.MeshStandardMaterial({ map: asphaltTex, roughness: 0.5, metalness: 0.14, color: 0xb8bcc4 }));
    roadMesh.receiveShadow = true;
    this.group.add(roadMesh);

    const cobbleMesh = new THREE.Mesh(mergeClean(cobbleGeos), new THREE.MeshStandardMaterial({ map: cobbleTex, roughness: 0.8, color: 0xd8cfc4 }));
    cobbleMesh.receiveShadow = true;
    this.group.add(cobbleMesh);

    const markMesh = new THREE.Mesh(mergeClean(markGeos), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.65 }));
    markMesh.receiveShadow = true;
    this.group.add(markMesh);
  }

  private buildBridgesAndPiers(): void {
    // Bridge stone railings & side parapets + piers + arches
    const bGeos: THREE.BufferGeometry[] = [];
    for (const bx of BRIDGE_XS) {
      for (const side of [-1, 1]) {
        const rx = bx + side * 7.2;
        // Sloped rail parapets on ramps approximated by stepped low stone walls along full span
        bGeos.push(colored(new THREE.BoxGeometry(0.55, 2.3, 15.5).translate(rx, 1.3 + 0.9, -212), 0xc9c2d4));
        bGeos.push(colored(new THREE.BoxGeometry(0.6, 1.5, 7.5).rotateX(0.18 * side * 0).translate(rx, 0.8, -200.5), 0xbdb5c8));
        bGeos.push(colored(new THREE.BoxGeometry(0.6, 1.5, 8).translate(rx, 0.8, -224), 0xbdb5c8));
        // Lantern caps on bridge posts
        for (const pz of [-204.5, -212, -219.5]) {
          bGeos.push(colored(new THREE.BoxGeometry(0.85, 1.1, 0.85).translate(rx, 3.1, pz), 0x9d95b0));
        }
      }
      // Bridge support piers into river water
      for (const pz of [-207, -217]) {
        for (const px of [bx - 5, bx + 5]) {
          bGeos.push(colored(new THREE.BoxGeometry(1.6, 4.5, 2.2).translate(px, -1.2, pz), 0x8e879e));
        }
      }
    }
    // River promenade stone edge walls along south and north banks (with gaps for bridges)
    for (let x = -236; x <= 256; x += 8) {
      const nearBridge = BRIDGE_XS.some((bx) => Math.abs(x - bx) < 10);
      if (nearBridge) continue;
      bGeos.push(colored(new THREE.BoxGeometry(7.8, 0.7, 0.6).translate(x, 0.35, -201.4), 0xb5aebf));
      bGeos.push(colored(new THREE.BoxGeometry(7.8, 0.7, 0.6).translate(x, 0.35, -222.6), 0xb5aebf));
    }

    const bm = new THREE.Mesh(mergeClean(bGeos), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85 }));
    bm.castShadow = true;
    bm.receiveShadow = true;
    this.group.add(bm);

    // Piers (wood planks + pilings)
    const plankTex = makeWoodPlankTexture();
    const deckGeos: THREE.BufferGeometry[] = [];
    const pilingGeos: THREE.BufferGeometry[] = [];
    for (const d of this.world.decks) {
      const g = new THREE.BoxGeometry(d.maxX - d.minX, 0.32, d.maxZ - d.minZ);
      g.translate((d.minX + d.maxX) / 2, d.y - 0.16, (d.minZ + d.maxZ) / 2);
      const uv = g.attributes.uv as THREE.BufferAttribute;
      for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * ((d.maxX - d.minX) / 6), uv.getY(i) * ((d.maxZ - d.minZ) / 6));
      deckGeos.push(nonIndexed(g));
      for (let px = d.minX + 2; px <= d.maxX - 1; px += 8) {
        for (const pz of [d.minZ + 0.8, d.maxZ - 0.8]) {
          pilingGeos.push(colored(new THREE.CylinderGeometry(0.32, 0.36, 4.5, 8).translate(px, d.y - 2.3, pz), 0x4d3826));
        }
      }
    }
    // Boardwalk along beach top (x from -204 to -199, z -200 to 200 excluding pier)
    const bw = new THREE.BoxGeometry(4.5, 0.12, 400).translate(-201.2, 0.05, 0);
    const bwUv = bw.attributes.uv as THREE.BufferAttribute;
    for (let i = 0; i < bwUv.count; i++) bwUv.setXY(i, bwUv.getX(i) * 0.8, bwUv.getY(i) * 66);
    deckGeos.push(nonIndexed(bw));

    const dm = new THREE.Mesh(mergeClean(deckGeos), new THREE.MeshStandardMaterial({ map: plankTex, roughness: 0.82 }));
    dm.receiveShadow = true;
    dm.castShadow = true;
    this.group.add(dm);
    const pm = new THREE.Mesh(mergeClean(pilingGeos), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9 }));
    this.group.add(pm);
  }

  private buildProps(): void {
    // Umbrellas (poles + canopies)
    const u = this.world.umbrellas;
    const poleMesh = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.04, 0.05, 2.3, 6).translate(0, 1.15, 0), new THREE.MeshStandardMaterial({ color: 0xe5e5e5 }), Math.max(4, u.length));
    const canopyMesh = new THREE.InstancedMesh(new THREE.ConeGeometry(1.65, 0.75, 10).translate(0, 2.35, 0), new THREE.MeshStandardMaterial({ roughness: 0.75 }), Math.max(4, u.length));
    poleMesh.castShadow = true;
    canopyMesh.castShadow = true;
    for (let i = 0; i < u.length; i++) {
      const p = u[i];
      this.dummy.position.set(p.x, groundHeightAt(p.x, p.z, this.world), p.z);
      this.dummy.rotation.set(0, (i % 7) * 0.5, 0.06);
      this.dummy.scale.set(1, 1, 1);
      this.dummy.updateMatrix();
      poleMesh.setMatrixAt(i, this.dummy.matrix);
      canopyMesh.setMatrixAt(i, this.dummy.matrix);
      canopyMesh.setColorAt(i, this.cTmp.setHex(p.color));
    }
    this.group.add(poleMesh, canopyMesh);

    // Containers
    const contTex = makeCorrugatedTexture();
    const contMesh = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ map: contTex, roughness: 0.62, metalness: 0.35 }), Math.max(4, this.world.containers.length));
    contMesh.castShadow = true;
    contMesh.receiveShadow = true;
    for (let i = 0; i < this.world.containers.length; i++) {
      const c = this.world.containers[i];
      this.dummy.position.set(c.x, c.y + c.h * 0.5, c.z);
      this.dummy.rotation.set(0, 0, 0);
      this.dummy.scale.set(c.w, c.h, c.d);
      this.dummy.updateMatrix();
      contMesh.setMatrixAt(i, this.dummy.matrix);
      contMesh.setColorAt(i, this.cTmp.setHex(c.color));
    }
    this.group.add(contMesh);

    // Park benches
    const benchParts: THREE.BufferGeometry[] = [];
    const parkX = -32, parkZ = 32;
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2;
      const bx = parkX + Math.cos(a) * 9, bz = parkZ + Math.sin(a) * 9;
      const g = mergePartsColored([
        colored(new THREE.BoxGeometry(1.9, 0.08, 0.5), 0x8d5b3c),
        colored(new THREE.BoxGeometry(1.9, 0.45, 0.08).translate(0, 0.3, -0.22), 0x8d5b3c),
        colored(new THREE.BoxGeometry(0.08, 0.45, 0.45).translate(-0.8, -0.2, 0), 0x343a40),
        colored(new THREE.BoxGeometry(0.08, 0.45, 0.45).translate(0.8, -0.2, 0), 0x343a40),
      ]);
      g.translate(0, 0.48, 0);
      g.rotateY(-a + Math.PI / 2);
      g.translate(bx, 0, bz);
      benchParts.push(g);
    }
    this.group.add(new THREE.Mesh(mergeClean(benchParts), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.8 })));
  }

  private buildPalmsAndTrees(): void {
    const texLoader = new THREE.TextureLoader();
    const loadTex = (name: string, srgb = true) => {
      const t = texLoader.load(new URL("textures/" + name, document.baseURI).href);
      if (srgb) t.colorSpace = THREE.SRGBColorSpace;
      t.anisotropy = 4;
      return t;
    };
    const barkTex = loadTex("bark.png");
    const frondTex = loadTex("palm_frond.png");
    const leafTex = loadTex("leaf_cluster_gray.png");

    // Palms
    const palms = this.world.palms;
    const trunkGeo = makePalmTrunkGeo();
    this.palmTrunks = new THREE.InstancedMesh(trunkGeo, new THREE.MeshStandardMaterial({ map: barkTex, roughness: 0.92 }), palms.length);
    const crownGeo = makePalmCrownGeo();
    this.palmCrowns = new THREE.InstancedMesh(crownGeo, new THREE.MeshStandardMaterial({ map: frondTex, alphaTest: 0.42, side: THREE.DoubleSide, roughness: 0.72 }), palms.length);
    this.palmStumps = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.26, 0.33, 0.55, 8).translate(0, 0.27, 0), new THREE.MeshStandardMaterial({ color: 0x8d6e53, roughness: 0.95 }), palms.length);
    this.palmTrunks.castShadow = true;
    this.palmTrunks.receiveShadow = true;
    this.palmCrowns.castShadow = true;
    this.palmTrunks.frustumCulled = false;
    this.palmCrowns.frustumCulled = false;
    this.palmStumps.frustumCulled = false;
    this.palmFallSpeed = new Float32Array(palms.length);
    this.palmStateTime = new Float32Array(palms.length);

    for (let i = 0; i < palms.length; i++) {
      this.writePalmMatrix(i);
    }
    this.palmTrunks.instanceMatrix.needsUpdate = true;
    this.palmCrowns.instanceMatrix.needsUpdate = true;
    this.group.add(this.palmTrunks, this.palmCrowns, this.palmStumps);
    this.repackPalmStumps();

    // Trees (broadleaf, sakura, mana)
    const trees = this.world.trees;
    const tTrunkGeo = makeTreeTrunkGeo();
    this.treeTrunks = new THREE.InstancedMesh(tTrunkGeo, new THREE.MeshStandardMaterial({ map: barkTex, roughness: 0.95 }), trees.length);
    const tCanopyGeo = makeCanopyGeo(991);
    this.treeCanopies = new THREE.InstancedMesh(tCanopyGeo, new THREE.MeshStandardMaterial({ map: leafTex, alphaTest: 0.45, side: THREE.DoubleSide, roughness: 0.86 }), trees.length);
    this.treeStumps = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.28, 0.36, 0.6, 9).translate(0, 0.3, 0), new THREE.MeshStandardMaterial({ map: barkTex, roughness: 0.95 }), trees.length);
    this.treeTrunks.castShadow = true;
    this.treeTrunks.receiveShadow = true;
    this.treeCanopies.castShadow = true;
    this.treeTrunks.frustumCulled = false;
    this.treeCanopies.frustumCulled = false;
    this.treeStumps.frustumCulled = false;
    this.treeFallSpeed = new Float32Array(trees.length);

    for (let i = 0; i < trees.length; i++) {
      this.writeTreeMatrix(i);
      this.treeCanopies.setColorAt(i, this.cTmp.setHex(trees[i].color));
    }
    this.treeTrunks.instanceMatrix.needsUpdate = true;
    this.treeCanopies.instanceMatrix.needsUpdate = true;
    if (this.treeCanopies.instanceColor) this.treeCanopies.instanceColor.needsUpdate = true;
    this.group.add(this.treeTrunks, this.treeCanopies, this.treeStumps);
    this.repackTreeStumps();
  }

  private writePalmMatrix(i: number): void {
    const p = this.world.palms[i];
    const y = groundHeightAt(p.x, p.z, this.world);
    this.dummy.position.set(p.x, y, p.z);
    this.dummy.rotation.set(0, p.rot, 0);
    this.dummy.scale.set(p.scale, p.scale, p.scale);
    this.dummy.updateMatrix();

    if (p.state === 0) {
      this.palmTrunks.setMatrixAt(i, this.dummy.matrix);
      this.palmCrowns.setMatrixAt(i, this.dummy.matrix);
    } else if (p.state === 1 || p.state === 2) {
      // Falling / fallen: rotate around base pivot toward fall vector, then apply palm yaw
      const fl = Math.hypot(p.fallVx, p.fallVz) || 1;
      const fx = p.fallVx / fl, fz = p.fallVz / fl;
      const qFall = qScratch.setFromAxisAngle(axisScratch.set(fz, 0, -fx).normalize(), p.fallAngle);
      const qYaw = qYawScratch.setFromAxisAngle(yAxisScratch, p.rot);
      qScratch.multiplyQuaternions(qFall, qYaw);
      this.dummy.position.set(p.x, y, p.z);
      this.dummy.quaternion.copy(qScratch);
      this.dummy.scale.set(p.scale, p.scale, p.scale);
      this.dummy.updateMatrix();
      this.palmTrunks.setMatrixAt(i, this.dummy.matrix);
      if (p.state === 1) this.palmCrowns.setMatrixAt(i, this.dummy.matrix);
      else {
        // Fallen palm loses its leafy crown (only bare trunk remains)
        vZeroScale.set(p.x, -60, p.z);
        this.dummy.position.copy(vZeroScale);
        this.dummy.scale.set(0, 0, 0);
        this.dummy.updateMatrix();
        this.palmCrowns.setMatrixAt(i, this.dummy.matrix);
      }
    } else {
      // Cut stump or gone: trunk & crown hidden (stump rendered separately)
      this.dummy.scale.set(0, 0, 0);
      this.dummy.updateMatrix();
      this.palmTrunks.setMatrixAt(i, this.dummy.matrix);
      this.palmCrowns.setMatrixAt(i, this.dummy.matrix);
    }
  }

  private writeTreeMatrix(i: number): void {
    const t = this.world.trees[i];
    const y = groundHeightAt(t.x, t.z, this.world);
    if (t.state === 0) {
      this.dummy.position.set(t.x, y, t.z);
      this.dummy.rotation.set(0, t.rot, 0);
      this.dummy.scale.set(t.scale, t.scale, t.scale);
      this.dummy.updateMatrix();
      this.treeTrunks.setMatrixAt(i, this.dummy.matrix);
      this.treeCanopies.setMatrixAt(i, this.dummy.matrix);
    } else if (t.state === 1 || t.state === 2) {
      const fl = Math.hypot(t.fallVx, t.fallVz) || 1;
      const fx = t.fallVx / fl, fz = t.fallVz / fl;
      qFall.setFromAxisAngle(axisScratch.set(fz, 0, -fx).normalize(), t.fallAngle);
      qYawScratch.setFromAxisAngle(yAxisScratch, t.rot);
      qFall.multiply(qYawScratch);
      this.dummy.position.set(t.x, y, t.z);
      this.dummy.quaternion.copy(qFall);
      this.dummy.scale.set(t.scale, t.scale, t.scale);
      this.dummy.updateMatrix();
      this.treeTrunks.setMatrixAt(i, this.dummy.matrix);
      if (t.state === 1) this.treeCanopies.setMatrixAt(i, this.dummy.matrix);
      else {
        this.dummy.scale.set(0, 0, 0);
        this.dummy.updateMatrix();
        this.treeCanopies.setMatrixAt(i, this.dummy.matrix);
      }
    } else {
      this.dummy.scale.set(0, 0, 0);
      this.dummy.updateMatrix();
      this.treeTrunks.setMatrixAt(i, this.dummy.matrix);
      this.treeCanopies.setMatrixAt(i, this.dummy.matrix);
    }
  }

  private repackPalmStumps(): void {
    let n = 0;
    for (const p of this.world.palms) {
      if (p.state !== 3) continue;
      this.dummy.position.set(p.x, groundHeightAt(p.x, p.z, this.world), p.z);
      this.dummy.rotation.set(0, p.rot, 0);
      this.dummy.scale.set(p.scale, p.scale, p.scale);
      this.dummy.updateMatrix();
      this.palmStumps.setMatrixAt(n++, this.dummy.matrix);
    }
    this.palmStumps.count = n;
    this.palmStumps.instanceMatrix.needsUpdate = true;
  }

  private repackTreeStumps(): void {
    let n = 0;
    for (const t of this.world.trees) {
      if (t.state !== 3) continue;
      this.dummy.position.set(t.x, groundHeightAt(t.x, t.z, this.world), t.z);
      this.dummy.rotation.set(0, t.rot, 0);
      this.dummy.scale.set(t.scale, t.scale, t.scale);
      this.dummy.updateMatrix();
      this.treeStumps.setMatrixAt(n++, this.dummy.matrix);
    }
    this.treeStumps.count = n;
    this.treeStumps.instanceMatrix.needsUpdate = true;
  }

  private buildLamps(): void {
    const lamps = this.world.lamps;
    // Lamp geometry: origin at base, arm extends toward +Z when rot=0 (we rotate by yaw)
    const poleGeo = mergePartsColored([
      colored(new THREE.CylinderGeometry(0.08, 0.12, 6.2, 8).translate(0, 3.1, 0), 0x2c323d),
      colored(new THREE.BoxGeometry(0.1, 0.1, 1.5).translate(0, 6.2, 0.65), 0x2c323d),
      colored(new THREE.BoxGeometry(0.34, 0.14, 0.62).translate(0, 6.12, 1.25), 0x222833),
      colored(new THREE.BoxGeometry(0.32, 0.5, 0.32).translate(0, 0.25, 0), 0x232935),
    ]);
    this.lampPoles = new THREE.InstancedMesh(poleGeo, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6, metalness: 0.4 }), lamps.length);
    this.lampPoles.castShadow = true;
    this.lampPoles.frustumCulled = false;

    this.lampBulbMat = new THREE.MeshBasicMaterial({ color: 0xffd89a, toneMapped: false });
    this.lampBulbs = new THREE.InstancedMesh(new THREE.BoxGeometry(0.28, 0.08, 0.5), this.lampBulbMat, lamps.length);
    this.lampBulbs.frustumCulled = false;

    // Soft additive ground light pools at night
    const poolGeo = new THREE.PlaneGeometry(13, 13).rotateX(-Math.PI / 2);
    this.lampPoolMat = new THREE.MeshBasicMaterial({ map: makeGlowPoolTexture(), color: 0xffb65c, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, opacity: 0 });
    this.lampPools = new THREE.InstancedMesh(poolGeo, this.lampPoolMat, lamps.length);
    this.lampPools.frustumCulled = false;

    this.lampFallAngle = new Float32Array(lamps.length);
    for (let i = 0; i < lamps.length; i++) {
      this.writeLampMatrix(i, true);
    }
    this.lampPoles.instanceMatrix.needsUpdate = true;
    this.lampBulbs.instanceMatrix.needsUpdate = true;
    this.lampPools.instanceMatrix.needsUpdate = true;
    this.group.add(this.lampPoles, this.lampBulbs, this.lampPools);
  }

  private writeLampMatrix(i: number, full: boolean): void {
    const l = this.world.lamps[i];
    // Convert stored rot so lamp arm faces road: arm local +Z rotated by rot — choose yaw matching desired direction
    const y = groundHeightAt(l.x, l.z, this.world);
    const angle = this.lampFallAngle[i];
    this.dummy.position.set(l.x, y, l.z);
    if (angle > 0.01) {
      // Topple outward away from road
      const away = new THREE.Vector3(Math.sin(l.rot + Math.PI), 0, Math.cos(l.rot + Math.PI));
      qScratch.setFromAxisAngle(axisScratch.set(away.z, 0, -away.x), angle);
      qYawScratch.setFromAxisAngle(yAxisScratch, l.rot);
      qScratch.multiply(qYawScratch);
      this.dummy.quaternion.copy(qScratch);
    } else {
      this.dummy.rotation.set(0, l.rot, 0);
    }
    this.dummy.scale.set(1, 1, 1);
    this.dummy.updateMatrix();
    this.lampPoles.setMatrixAt(i, this.dummy.matrix);

    if (full || angle > 0.01) {
      // Bulb local position (0, 6.08, 1.25) transformed by dummy matrix
      vTmp.set(0, 6.08, 1.25).applyMatrix4(this.dummy.matrix);
      if (l.broken && angle >= 1.35) {
        this.dummy.position.set(0, -60, 0);
        this.dummy.scale.set(0, 0, 0);
        this.dummy.updateMatrix();
        this.lampBulbs.setMatrixAt(i, this.dummy.matrix);
        this.lampPools.setMatrixAt(i, this.dummy.matrix);
      } else {
        this.dummy.position.copy(vTmp);
        this.dummy.rotation.set(0, l.rot, 0);
        this.dummy.scale.set(1, 1, 1);
        this.dummy.updateMatrix();
        this.lampBulbs.setMatrixAt(i, this.dummy.matrix);

        // Light pool at ground under bulb
        const px = vTmp.x, pz = vTmp.z;
        this.dummy.position.set(px, groundHeightAt(px, pz, this.world) + 0.08, pz);
        this.dummy.rotation.set(0, 0, 0);
        this.dummy.scale.set(1, 1, 1);
        this.dummy.updateMatrix();
        this.lampPools.setMatrixAt(i, this.dummy.matrix);
      }
    }
  }

  private buildFlowers(): void {
    const loader = new THREE.TextureLoader();
    const names = ["flowers_daisy_mix.png", "flowers_tulip_rose.png", "flowers_lavender.png"];
    const mats = names.map((n) => {
      const t = loader.load(new URL("textures/" + n, document.baseURI).href);
      t.colorSpace = THREE.SRGBColorSpace;
      t.anisotropy = 4;
      return new THREE.MeshStandardMaterial({ map: t, alphaTest: 0.45, side: THREE.DoubleSide, roughness: 0.8 });
    });
    const clumpGeo = mergeClean([
      nonIndexed(new THREE.PlaneGeometry(1.15, 1.15)),
      nonIndexed(new THREE.PlaneGeometry(1.15, 1.15).rotateY(Math.PI / 3)),
      nonIndexed(new THREE.PlaneGeometry(1.15, 1.15).rotateY((Math.PI * 2) / 3)),
    ]);
    clumpGeo.translate(0, 0.54, 0);

    for (const fp of this.world.flowerPatches) {
      const cols = Math.max(1, Math.floor(fp.w / 0.85));
      const rows = Math.max(1, Math.floor(fp.d / 0.85));
      const count = cols * rows;
      const im = new THREE.InstancedMesh(clumpGeo, mats[fp.species], count);
      im.receiveShadow = true;
      let idx = 0;
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const x = fp.x - fp.w / 2 + (c + 0.5) * (fp.w / cols) + (this.rng() - 0.5) * 0.35;
          const z = fp.z - fp.d / 2 + (r + 0.5) * (fp.d / rows) + (this.rng() - 0.5) * 0.35;
          this.dummy.position.set(x, 0.13, z);
          this.dummy.rotation.set(0, this.rng() * Math.PI, 0);
          const s = 0.8 + this.rng() * 0.45;
          this.dummy.scale.set(s, s * (0.85 + this.rng() * 0.35), s);
          this.dummy.updateMatrix();
          im.setMatrixAt(idx, this.dummy.matrix);
          im.setColorAt(idx, this.cTmp.setRGB(0.9 + this.rng() * 0.2, 0.9 + this.rng() * 0.2, 0.9 + this.rng() * 0.2));
          idx++;
        }
      }
      im.instanceMatrix.needsUpdate = true;
      this.group.add(im);
      this.flowerPatches.push({ mesh: im, x: fp.x, z: fp.z });
    }
  }

  private buildLighthouse(x: number, z: number): void {
    const g = new THREE.Group();
    const stripes: THREE.BufferGeometry[] = [];
    for (let i = 0; i < 7; i++) {
      const rBot = 3.2 - i * 0.26;
      const rTop = 3.2 - (i + 1) * 0.26;
      const c = new THREE.CylinderGeometry(rTop, rBot, 3.4, 20).translate(0, 1.7 + i * 3.4, 0);
      stripes.push(colored(c, i % 2 === 0 ? 0xf8f9fa : 0xe63946));
    }
    stripes.push(colored(new THREE.CylinderGeometry(1.9, 1.9, 0.5, 20).translate(0, 24, 0), 0x2b2d42));
    stripes.push(colored(new THREE.ConeGeometry(2.1, 2.6, 20).translate(0, 28, 0), 0xe63946));
    const body = new THREE.Mesh(mergeClean(stripes), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.7 }));
    body.castShadow = true;
    g.add(body);
    const lampRoom = new THREE.Mesh(new THREE.CylinderGeometry(1.3, 1.3, 2.6, 16), new THREE.MeshBasicMaterial({ color: 0xfff2b2, toneMapped: false }));
    lampRoom.position.y = 25.5;
    g.add(lampRoom);

    // Rotating beam cone pointing horizontally outward
    const coneGeo = new THREE.ConeGeometry(9, 85, 24, 1, true).rotateZ(Math.PI / 2).translate(42.5, 0, 0);
    const beam = new THREE.Mesh(coneGeo, new THREE.MeshBasicMaterial({ color: 0xfff3b0, transparent: true, opacity: 0.09, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, toneMapped: false }));
    beam.name = "lighthouseBeam";
    beam.position.y = 25.5;
    g.add(beam);

    g.position.set(x, groundHeightAt(x, z, this.world), z);
    this.group.add(g);
  }

  private buildLandmarksAndSigns(): void {
    // Ferris wheel at Sunset Pier end
    const wx = -296, wz = 24, hubY = 27.5;
    const supportParts: THREE.BufferGeometry[] = [];
    for (const sx of [-4.5, 4.5]) {
      for (const sz of [-13, 13]) {
        const leg = new THREE.CylinderGeometry(0.55, 0.8, 31, 10);
        const dx = 0, dz = -sz;
        const ang = Math.atan2(dz, hubY - 0.32);
        leg.rotateX(-ang);
        leg.translate(wx + sx, 14, wz + sz * 0.5);
        supportParts.push(colored(leg, 0xe5e7eb));
      }
    }
    supportParts.push(colored(new THREE.BoxGeometry(12, 1.2, 32).translate(wx, 0.6, wz), 0x9d95b0));
    this.group.add(new THREE.Mesh(mergeClean(supportParts), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55, metalness: 0.3 })));

    // Spinner geometry in XY plane
    const spinParts: THREE.BufferGeometry[] = [];
    for (const zOff of [-1.4, 1.4]) {
      const rim = new THREE.TorusGeometry(22, 0.28, 8, 72).translate(0, 0, zOff);
      spinParts.push(colored(rim, 0xf1f5f9));
      const inner = new THREE.TorusGeometry(19.5, 0.16, 6, 64).translate(0, 0, zOff);
      spinParts.push(colored(inner, 0xf1f5f9));
    }
    for (let i = 0; i < 16; i++) {
      const a = (i / 16) * Math.PI * 2;
      const spoke = new THREE.CylinderGeometry(0.11, 0.11, 22, 6);
      spoke.translate(0, 11, 0);
      spoke.rotateZ(a);
      spinParts.push(colored(spoke, 0xd1d5db));
      // Radial struts to cabins
      const brace = new THREE.CylinderGeometry(0.06, 0.06, 4.4, 5);
      brace.rotateX(Math.PI / 2);
      brace.translate(Math.sin(-a) * 0, Math.cos(a) * 22, 0);
      void brace;
    }
    spinParts.push(colored(new THREE.CylinderGeometry(1.2, 1.2, 4.2, 16).rotateX(Math.PI / 2), 0xef476f));
    this.wheelSpinner.add(new THREE.Mesh(mergeClean(spinParts), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.45, metalness: 0.35 })));

    // Neon rings on Ferris wheel
    const neonRing1 = new THREE.Mesh(new THREE.TorusGeometry(22.4, 0.16, 6, 72), new THREE.MeshBasicMaterial({ color: new THREE.Color(0xff3d8b).multiplyScalar(2.2), toneMapped: false }));
    neonRing1.position.z = 1.65;
    const neonRing2 = new THREE.Mesh(new THREE.TorusGeometry(22.4, 0.16, 6, 72), new THREE.MeshBasicMaterial({ color: new THREE.Color(0x2de2e6).multiplyScalar(2.2), toneMapped: false }));
    neonRing2.position.z = -1.65;
    this.wheelSpinner.add(neonRing1, neonRing2);

    this.wheelPivot.add(this.wheelSpinner);
    this.wheelPivot.position.set(wx, hubY, wz);
    this.wheelPivot.rotation.y = Math.PI / 2;
    this.group.add(this.wheelPivot);

    // Torii gates (vermilion) at bridges and guild
    const toriiGeo = mergePartsColored([
      colored(new THREE.CylinderGeometry(0.5, 0.6, 10.5, 12).translate(-7.6, 5.25, 0), 0xd62828),
      colored(new THREE.CylinderGeometry(0.5, 0.6, 10.5, 12).translate(7.6, 5.25, 0), 0xd62828),
      colored(new THREE.CylinderGeometry(0.85, 0.85, 0.5, 12).translate(-7.6, 0.25, 0), 0x2b2d42),
      colored(new THREE.CylinderGeometry(0.85, 0.85, 0.5, 12).translate(7.6, 0.25, 0), 0x2b2d42),
      colored(new THREE.BoxGeometry(18.6, 0.65, 1.2).translate(0, 10.4, 0), 0xd62828),
      colored(new THREE.BoxGeometry(19.4, 0.35, 1.4).translate(0, 10.85, 0), 0x2b2d42),
      colored(new THREE.BoxGeometry(15.8, 0.5, 0.9).translate(0, 8.9, 0), 0xd62828),
      colored(new THREE.BoxGeometry(1.4, 1.7, 0.5).translate(0, 9.65, 0), 0xffd166),
    ]);
    const toriiMesh = new THREE.InstancedMesh(toriiGeo, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55 }), 6);
    const toriiPos: [number, number, number][] = [
      [-128, -228.5, 0], [0, -228.5, 0], [128, -228.5, 0], [13, -292, Math.PI / 2], [0, -334, 0],
    ];
    for (let i = 0; i < toriiPos.length; i++) {
      const [tx, tz, rot] = toriiPos[i];
      this.dummy.position.set(tx, groundHeightAt(tx, tz, this.world), tz);
      this.dummy.rotation.set(0, rot, 0);
      this.dummy.scale.set(1, 1, 1);
      this.dummy.updateMatrix();
      toriiMesh.setMatrixAt(i, this.dummy.matrix);
    }
    toriiMesh.count = toriiPos.length;
    toriiMesh.castShadow = true;
    this.group.add(toriiMesh);

    // Harbor gantry cranes at east docks
    const craneParts: THREE.BufferGeometry[] = [];
    for (const cz of [-132, -40, 52, 144]) {
      const cx = 254;
      // 4 legs
      for (const lx of [-5, 5]) for (const lz of [-5, 5]) {
        craneParts.push(colored(new THREE.BoxGeometry(1.0, 26, 1.0).translate(cx + lx, 13, cz + lz), 0xe67e22));
      }
      // Top gantry & boom extending over water (+X)
      craneParts.push(colored(new THREE.BoxGeometry(42, 2.4, 2.2).translate(cx + 8, 26.5, cz), 0xf39c12));
      craneParts.push(colored(new THREE.BoxGeometry(14, 4, 12).translate(cx, 24, cz), 0xe67e22));
      craneParts.push(colored(new THREE.BoxGeometry(2.4, 12, 2.4).translate(cx - 5, 31, cz), 0xe67e22));
      // Cable
      craneParts.push(colored(new THREE.CylinderGeometry(0.08, 0.08, 15, 4).translate(cx + 20, 18, cz), 0x2b2d42));
      craneParts.push(colored(new THREE.BoxGeometry(2.5, 1, 1.5).translate(cx + 20, 10, cz), 0xf1c40f));
    }
    const cranes = new THREE.Mesh(mergeClean(craneParts), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55, metalness: 0.35 }));
    cranes.castShadow = true;
    this.group.add(cranes);

    // Paper lantern strings in Cursed Quarter (glowing at dusk & night)
    const lanternPositions: [number, number, number][] = [];
    const wirePts: number[] = [];
    for (const cz of CROSS_STREETS_Z) {
      for (let x = -176; x <= 176; x += 28) {
        // Span across cross street along Z from cz-7.5 to cz+7.5
        let prevX = x, prevY = 5.6, prevZ = cz - 7.5;
        for (let s = 1; s <= 8; s++) {
          const t = s / 8;
          const px = x;
          const pz = (cz - 7.5) + t * 15;
          const py = 5.6 - Math.sin(t * Math.PI) * 1.1;
          wirePts.push(prevX, prevY, prevZ, px, py, pz);
          prevX = px; prevY = py; prevZ = pz;
          if (s % 2 === 0 && s < 8) lanternPositions.push([px, py - 0.32, pz]);
        }
      }
    }
    const lanternGeo = new THREE.SphereGeometry(0.34, 10, 8);
    lanternGeo.scale(1, 1.3, 1);
    this.lanternMat = new THREE.MeshBasicMaterial({ color: 0xff9d4d, toneMapped: false });
    const lanternMesh = new THREE.InstancedMesh(lanternGeo, this.lanternMat, lanternPositions.length);
    for (let i = 0; i < lanternPositions.length; i++) {
      const [x, y, z] = lanternPositions[i];
      this.dummy.position.set(x, y, z);
      this.dummy.rotation.set(0, 0, 0);
      this.dummy.scale.set(1, 1, 1);
      this.dummy.updateMatrix();
      lanternMesh.setMatrixAt(i, this.dummy.matrix);
    }
    this.group.add(lanternMesh);
    const wg = new THREE.BufferGeometry();
    wg.setAttribute("position", new THREE.Float32BufferAttribute(wirePts, 3));
    this.group.add(new THREE.LineSegments(wg, new THREE.LineBasicMaterial({ color: 0x1f1a17 })));

    // Neon signs
    for (let i = 0; i < this.world.signs.length; i++) {
      const s = this.world.signs[i];
      const tex = makeNeonSignTexture(s.text, s.sub, s.bn, s.color, s.bg, s.w / s.h);
      const mat = new THREE.MeshBasicMaterial({ map: tex, transparent: true, toneMapped: false, side: THREE.DoubleSide });
      this.signMats.push({ mat, flicker: i % 9 === 3, seed: i * 13.7 });
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(s.w, s.h), mat);
      mesh.position.set(s.x, s.y, s.z);
      let nx = 0, nz = 0;
      if (s.face === "x-") nx = -1;
      else if (s.face === "x+") nx = 1;
      else if (s.face === "z-") nz = -1;
      else nz = 1;
      mesh.rotation.y = Math.atan2(nx, nz);
      this.group.add(mesh);
    }
  }

  private lanternMat!: THREE.MeshBasicMaterial;

  // ------------------------------------------------------------------
  // Destruction interactions on world props & vegetation
  // ------------------------------------------------------------------

  private palmStumpDirty = false;
  private treeStumpDirty = false;
  private lampMatrixDirty = false;
  private barrelMatrixDirty = false;
  private pendingBarrels: { idx: number; delay: number }[] = [];
  private hydrantTimer = 0;

  /** Hit trees/palms with explosion or power shockwave; fells trees and cuts crowns off. */
  damageTrees(x: number, y: number, z: number, radius: number, forceX: number, forceZ: number, cleanCut = false): number {
    let hitCount = 0;
    const r2 = radius * radius;
    for (let i = 0; i < this.world.palms.length; i++) {
      const p = this.world.palms[i];
      if (p.state !== 0) continue;
      const dx = p.x - x, dz = p.z - z;
      const d2 = dx * dx + dz * dz;
      if (d2 > r2) continue;
      // Vertical range check (don't fell trees 40 m above explosion)
      const py = groundHeightAt(p.x, p.z, this.world) + 3;
      if (y !== undefined && Math.abs(py - y) > radius + 9) continue;
      hitCount++;
      this.damagePalm(i, x, z, forceX, forceZ, cleanCut);
    }
    for (let i = 0; i < this.world.trees.length; i++) {
      const t = this.world.trees[i];
      if (t.state !== 0) continue;
      const dx = t.x - x, dz = t.z - z;
      if (dx * dx + dz * dz > r2) continue;
      hitCount++;
      this.damageTree(i, x, z, forceX, forceZ, cleanCut);
    }
    if (this.palmStumpDirty) { this.repackPalmStumps(); this.palmStumpDirty = false; }
    if (this.treeStumpDirty) { this.repackTreeStumps(); this.treeStumpDirty = false; }
    return hitCount;
  }

  damagePalm(i: number, fromX: number, fromZ: number, forceX: number, forceZ: number, cleanCut: boolean): void {
    const p = this.world.palms[i];
    if (p.state !== 0) return;
    if (cleanCut) {
      p.state = 3;
      this.palmStumpDirty = true;
      this.effects.woodChips(p.x, groundHeightAt(p.x, p.z, this.world) + 1.1, p.z, 10);
      this.effects.leaves(p.x, groundHeightAt(p.x, p.z, this.world) + 5, p.z, 16);
      // Launch severed palm top crown into air as flying debris pieces + cursed petals
      this.effects.cursed(p.x, groundHeightAt(p.x, p.z, this.world) + 1.2, p.z, 0xff6b8b, 10, 6, 0.4);
      for (let k = 0; k < 8; k++) {
        this.effects.spawnDebris(p.x, groundHeightAt(p.x, p.z, this.world) + 6, p.z, (this.rng() - 0.5) * 10 + forceX * 0.3, 4 + this.rng() * 8, (this.rng() - 0.5) * 10 + forceZ * 0.3, 1.4, 0.12, 0.45, 0x4d8f3a);
      }
      this.writePalmMatrix(i);
    } else {
      p.state = 1;
      p.fallVx = Math.abs(forceX) + Math.abs(forceZ) > 0.01 ? forceX : p.x - fromX + 0.01;
      p.fallVz = Math.abs(forceX) + Math.abs(forceZ) > 0.01 ? forceZ : p.z - fromZ;
      p.fallAngle = 0.06;
      this.palmFallSpeed[i] = 0.9;
      this.effects.leaves(p.x, groundHeightAt(p.x, p.z, this.world) + 5, p.z, 20);
      this.writePalmMatrix(i);
    }
    this.palmTrunks.instanceMatrix.needsUpdate = true;
    this.palmCrowns.instanceMatrix.needsUpdate = true;
  }

  damageTree(i: number, fromX: number, fromZ: number, forceX: number, forceZ: number, cleanCut: boolean): void {
    const t = this.world.trees[i];
    if (t.state !== 0) return;
    const y = groundHeightAt(t.x, t.z, this.world);
    if (cleanCut) {
      t.state = 3;
      this.treeStumpDirty = true;
      this.effects.woodChips(t.x, y + 1.2, t.z, 14);
      this.effects.leaves(t.x, y + 4.5, t.z, 26);
      // Crown tumbles off as a large heavy block + leaves shower
      this.effects.spawnDebris(t.x, y + 4, t.z, forceX * 0.45 + (this.rng() - 0.5) * 5, 4, forceZ * 0.45 + (this.rng() - 0.5) * 5, 2.8, 2.4, 2.8, t.kind === "sakura" ? 0xff9ec4 : 0x4f9e57);
      this.writeTreeMatrix(i);
    } else {
      t.state = 1;
      t.fallVx = Math.abs(forceX) + Math.abs(forceZ) > 0.01 ? forceX : t.x - fromX + 0.01;
      t.fallVz = Math.abs(forceX) + Math.abs(forceZ) > 0.01 ? forceZ : t.z - fromZ;
      t.fallAngle = 0.05;
      this.treeFallSpeed[i] = 0.8;
      this.effects.leaves(t.x, y + 4.5, t.z, 26);
      this.writeTreeMatrix(i);
    }
    this.treeTrunks.instanceMatrix.needsUpdate = true;
    this.treeCanopies.instanceMatrix.needsUpdate = true;
  }

  /** Slice trees cleanly along a 3D segment (Dismantle / slash rays cut trunks!). */
  cutTreesAlongRay(x1: number, y1: number, z1: number, x2: number, y2: number, z2: number, cutHeight: number, dirX: number, dirZ: number): number {
    let count = 0;
    const mx = (x1 + x2) * 0.5, mz = (z1 + z2) * 0.5;
    const mr = Math.hypot(x2 - x1, z2 - z1) * 0.5 + 2;
    for (let i = 0; i < this.world.trees.length; i++) {
      const t = this.world.trees[i];
      if (t.state !== 0) continue;
      if (Math.abs(t.x - mx) > mr || Math.abs(t.z - mz) > mr) continue;
      // 2D segment distance to trunk
      if (distToSegment2D(t.x, t.z, x1, z1, x2, z2) < 0.75) {
        this.damageTree(i, x1, z1, dirX, dirZ, true);
        this.effects.addBolt(t.x - 1.4, cutHeight, t.z, t.x + 1.4, cutHeight, t.z, 0xd18cff, 0.12, 0.3, 3);
        count++;
      }
    }
    for (let i = 0; i < this.world.palms.length; i++) {
      const p = this.world.palms[i];
      if (p.state !== 0) continue;
      if (Math.abs(p.x - mx) > mr || Math.abs(p.z - mz) > mr) continue;
      if (distToSegment2D(p.x, p.z, x1, z1, x2, z2) < 0.7) {
        this.damagePalm(i, x1, z1, dirX, dirZ, true);
        count++;
      }
    }
    if (this.palmStumpDirty) { this.repackPalmStumps(); this.palmStumpDirty = false; }
    if (this.treeStumpDirty) { this.repackTreeStumps(); this.treeStumpDirty = false; }
    return count;
  }

  damageLamps(x: number, z: number, radius: number): number {
    let count = 0;
    const r2 = radius * radius;
    for (let i = 0; i < this.world.lamps.length; i++) {
      const l = this.world.lamps[i];
      if (l.broken) continue;
      const dx = l.x - x, dz = l.z - z;
      if (dx * dx + dz * dz > r2) continue;
      l.broken = true;
      this.lampFallAngle[i] = 0.15;
      this.effects.sparks(l.x, groundHeightAt(l.x, l.z, this.world) + 5.5, l.z, 0, 0, 1, 14);
      count++;
    }
    if (count > 0) this.lampMatrixDirty = true;
    return count;
  }

  damageBarrelsAt(x: number, z: number, radius: number): number {
    let count = 0;
    const r2 = radius * radius;
    for (let i = 0; i < this.world.barrels.length; i++) {
      const b = this.world.barrels[i];
      if (!b.alive) continue;
      const dx = b.x - x, dz = b.z - z;
      if (dx * dx + dz * dz > r2) continue;
      b.alive = false;
      b.respawn = 60;
      this.pendingBarrels.push({ idx: i, delay: count * 0.06 });
      this.barrelMatrixDirty = true;
      count++;
    }
    if (this.barrelMatrixDirty) {
      for (let i = 0; i < this.world.barrels.length; i++) this.writeBarrel(i);
      this.barrelMesh.instanceMatrix.needsUpdate = true;
      this.barrelBandMesh.instanceMatrix.needsUpdate = true;
      this.barrelMatrixDirty = false;
    }
    return count;
  }

  damageHydrantsAt(x: number, z: number, radius: number): number {
    let count = 0;
    const r2 = radius * radius;
    for (const h of this.world.hydrants) {
      if (h.broken) continue;
      const dx = h.x - x, dz = h.z - z;
      if (dx * dx + dz * dz > r2) continue;
      h.broken = true;
      h.timer = 45;
      count++;
    }
    return count;
  }

  petalBurstNear(x: number, z: number, radius: number): void {
    for (const fp of this.world.flowerPatches) {
      if (Math.hypot(fp.x - x, fp.z - z) < radius + Math.max(fp.w, fp.d) * 0.5) {
        this.effects.petals(x, 0.5, z, 14);
        return;
      }
    }
  }

  private writeBarrel(i: number): void {
    const b = this.world.barrels[i];
    if (!b.alive) {
      this.dummy.position.set(0, -60, 0);
      this.dummy.scale.set(0, 0, 0);
      this.dummy.updateMatrix();
      this.barrelMesh.setMatrixAt(i, this.dummy.matrix);
      this.barrelBandMesh.setMatrixAt(i, this.dummy.matrix);
      return;
    }
    this.dummy.position.set(b.x, groundHeightAt(b.x, b.z, this.world), b.z);
    this.dummy.rotation.set(0, 0, 0);
    this.dummy.scale.set(1, 1, 1);
    this.dummy.updateMatrix();
    this.barrelMesh.setMatrixAt(i, this.dummy.matrix);
    this.barrelBandMesh.setMatrixAt(i, this.dummy.matrix);
  }

  // ------------------------------------------------------------------
  // Frame update
  // ------------------------------------------------------------------

  update(dt: number, px: number, pz: number, nightFactor: number): void {
    this.time += dt;

    // Ferris wheel rotation & upright hanging gondolas
    this.wheelAngle += dt * 0.13;
    this.wheelSpinner.rotation.z = this.wheelAngle;
    this.wheelPivot.updateMatrixWorld(true);
    for (let i = 0; i < 16; i++) {
      const a = (i / 16) * Math.PI * 2 + this.wheelAngle;
      vTmp.set(Math.cos(a) * 22, Math.sin(a) * 22, 0).applyMatrix4(this.wheelPivot.matrixWorld);
      this.dummy.position.set(vTmp.x, vTmp.y - 1.35, vTmp.z);
      this.dummy.rotation.set(0, Math.PI / 2, 0);
      this.dummy.scale.set(1, 1, 1);
      this.dummy.updateMatrix();
      this.gondolas.setMatrixAt(i, this.dummy.matrix);
    }
    this.gondolas.instanceMatrix.needsUpdate = true;

    // Lighthouse rotating beam
    if (this.lighthouseBeam) {
      this.lighthouseBeam.rotation.y += dt * 0.42;
      (this.lighthouseBeam.material as THREE.MeshBasicMaterial).opacity = 0.025 + nightFactor * 0.11;
    }

    // Neon lantern & sign brightness
    this.lanternMat.color.setHex(0xff9d4d).multiplyScalar(0.5 + nightFactor * 2.0);
    for (let i = 0; i < this.signMats.length; i++) {
      const s = this.signMats[i];
      let b = 0.72 + nightFactor * 1.35;
      if (s.flicker && Math.sin(this.time * 23 + s.seed) > 0.94) b *= 0.35;
      s.mat.color.setRGB(b, b, b);
    }

    // Lamps night glow & falling lamp poles
    this.lampBulbMat.color.setHex(0xffe0a8).multiplyScalar(0.18 + nightFactor * 2.8);
    this.lampPoolMat.opacity = Math.max(0, (nightFactor - 0.12)) * 0.38;
    this.lampPools.visible = nightFactor > 0.15;

    let lampFallTouched = false;
    for (let i = 0; i < this.world.lamps.length; i++) {
      if (!this.world.lamps[i].broken || this.lampFallAngle[i] >= 1.42) continue;
      this.lampFallAngle[i] = Math.min(1.42, this.lampFallAngle[i] + dt * (1.6 + this.lampFallAngle[i] * 3));
      this.writeLampMatrix(i, true);
      lampFallTouched = true;
    }
    if (lampFallTouched || this.lampMatrixDirty) {
      this.lampPoles.instanceMatrix.needsUpdate = true;
      this.lampBulbs.instanceMatrix.needsUpdate = true;
      this.lampPools.instanceMatrix.needsUpdate = true;
      this.lampMatrixDirty = false;
    }

    // Falling palms
    let palmTouched = false;
    for (let i = 0; i < this.world.palms.length; i++) {
      const p = this.world.palms[i];
      if (p.state !== 1) continue;
      this.palmFallSpeed[i] += dt * 3.1;
      p.fallAngle += this.palmFallSpeed[i] * dt;
      if (p.fallAngle >= 1.45) {
        p.fallAngle = 1.45;
        p.state = 2;
        const fl = Math.hypot(p.fallVx, p.fallVz) || 1;
        const tipX = p.x + (p.fallVx / fl) * 5.5;
        const tipZ = p.z + (p.fallVz / fl) * 5.5;
        this.effects.dustPlume(tipX, groundHeightAt(tipX, tipZ, this.world), tipZ, 0.7);
        this.onTreeImpact?.(tipX, tipZ, 5);
      }
      this.writePalmMatrix(i);
      palmTouched = true;
    }
    if (palmTouched) {
      this.palmTrunks.instanceMatrix.needsUpdate = true;
      this.palmCrowns.instanceMatrix.needsUpdate = true;
    }

    // Falling trees
    let treeTouched = false;
    for (let i = 0; i < this.world.trees.length; i++) {
      const t = this.world.trees[i];
      if (t.state !== 1) continue;
      this.treeFallSpeed[i] += dt * 3.0;
      t.fallAngle += this.treeFallSpeed[i] * dt;
      if (t.fallAngle >= 1.44) {
        t.fallAngle = 1.44;
        t.state = 2;
        const fl = Math.hypot(t.fallVx, t.fallVz) || 1;
        const tipX = t.x + (t.fallVx / fl) * 4.8;
        const tipZ = t.z + (t.fallVz / fl) * 4.8;
        this.effects.dustPlume(tipX, groundHeightAt(tipX, tipZ, this.world), tipZ, 0.8);
        this.effects.leaves(tipX, groundHeightAt(tipX, tipZ, this.world) + 0.5, tipZ, 24);
        this.onTreeImpact?.(tipX, tipZ, 5.5);
      }
      this.writeTreeMatrix(i);
      treeTouched = true;
    }
    if (treeTouched) {
      this.treeTrunks.instanceMatrix.needsUpdate = true;
      this.treeCanopies.instanceMatrix.needsUpdate = true;
    }

    // Queued barrel chain detonations
    for (let i = this.pendingBarrels.length - 1; i >= 0; i--) {
      const p = this.pendingBarrels[i];
      p.delay -= dt;
      if (p.delay <= 0) {
        const b = this.world.barrels[p.idx];
        this.onBarrelExplode?.(b.x, groundHeightAt(b.x, b.z, this.world) + 0.6, b.z);
        this.pendingBarrels.splice(i, 1);
      }
    }
    // Barrel respawns
    let barrelDirty = false;
    for (let i = 0; i < this.world.barrels.length; i++) {
      const b = this.world.barrels[i];
      if (!b.alive && b.respawn > 0) {
        b.respawn -= dt;
        if (b.respawn <= 0) {
          b.alive = true;
          this.writeBarrel(i);
          barrelDirty = true;
        }
      }
    }
    if (barrelDirty) {
      this.barrelMesh.instanceMatrix.needsUpdate = true;
      this.barrelBandMesh.instanceMatrix.needsUpdate = true;
    }

    // Fire hydrant fountains
    this.hydrantTimer -= dt;
    if (this.hydrantTimer <= 0) {
      this.hydrantTimer = 0.05;
      for (const h of this.world.hydrants) {
        if (!h.broken) continue;
        if (Math.hypot(h.x - px, h.z - pz) > 90) continue;
        this.effects.waterSplash(h.x, 1.2, h.z, 4, 1.1);
        // Add vertical jet droplets via waterSplash + glow bolt stream
        if (Math.sin(this.time * 31) > 0.2) {
          this.effects.addBolt(h.x, 0.8, h.z, h.x + (this.rng() - 0.5) * 0.3, 5.5, h.z + (this.rng() - 0.5) * 0.3, 0x9be8ff, 0.42, 0.12, 1.2);
        }
      }
    }

    // Flower patches culled by distance (zero matrix recompute)
    for (const fp of this.flowerPatches) {
      const dx = fp.x - px, dz = fp.z - pz;
      fp.mesh.visible = dx * dx + dz * dz < 115 * 115;
    }
  }

  // Initialize barrel matrices helper invoked after constructor setup
  initBarrelMatrices(): void {
    for (let i = 0; i < this.world.barrels.length; i++) this.writeBarrel(i);
    this.barrelMesh.instanceMatrix.needsUpdate = true;
    this.barrelBandMesh.instanceMatrix.needsUpdate = true;
  }

  restoreProps(): void {
    for (const p of this.world.palms) { p.state = 0; p.fallAngle = 0; this.palmFallSpeed[this.world.palms.indexOf(p)] = 0; }
    for (const t of this.world.trees) { t.state = 0; t.fallAngle = 0; }
    for (const l of this.world.lamps) { l.broken = false; }
    this.lampFallAngle.fill(0);
    for (let i = 0; i < this.world.palms.length; i++) this.writePalmMatrix(i);
    for (let i = 0; i < this.world.trees.length; i++) this.writeTreeMatrix(i);
    for (let i = 0; i < this.world.lamps.length; i++) this.writeLampMatrix(i, true);
    this.palmTrunks.instanceMatrix.needsUpdate = true;
    this.palmCrowns.instanceMatrix.needsUpdate = true;
    this.treeTrunks.instanceMatrix.needsUpdate = true;
    this.treeCanopies.instanceMatrix.needsUpdate = true;
    this.lampPoles.instanceMatrix.needsUpdate = true;
    this.lampBulbs.instanceMatrix.needsUpdate = true;
    this.lampPools.instanceMatrix.needsUpdate = true;
    this.repackPalmStumps();
    this.repackTreeStumps();
    for (let i = 0; i < this.world.barrels.length; i++) { this.world.barrels[i].alive = true; this.writeBarrel(i); }
    this.barrelMesh.instanceMatrix.needsUpdate = true;
    this.barrelBandMesh.instanceMatrix.needsUpdate = true;
    for (const h of this.world.hydrants) { h.broken = false; h.timer = 0; }
    this.pendingBarrels.length = 0;
  }

  dispose(): void {
    const geos = new Set<THREE.BufferGeometry>();
    const mats = new Set<THREE.Material>();
    this.group.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.geometry) geos.add(m.geometry);
      if (m.material) {
        const list = Array.isArray(m.material) ? m.material : [m.material];
        for (const mt of list) mats.add(mt);
      }
    });
    for (const g of geos) g.dispose();
    for (const mt of mats) {
      const std = mt as THREE.MeshStandardMaterial;
      if (std.map) std.map.dispose();
      mt.dispose();
    }
  }
}

// ---------------------------------------------------------------------------
// Geometry & texture helpers
// ---------------------------------------------------------------------------

function mergePartsColored(list: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const all = list.every((g) => !!g.attributes.uv);
  if (all) {
    // Ensure all have color too
  }
  return mergeClean(list);
}

function distToSegment2D(px: number, pz: number, x1: number, z1: number, x2: number, z2: number): number {
  const dx = x2 - x1, dz = z2 - z1;
  const l2 = dx * dx + dz * dz || 1;
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (pz - z1) * dz) / l2));
  return Math.hypot(px - (x1 + dx * t), pz - (z1 + dz * t));
}

const vTmp = new THREE.Vector3();
const vZeroScale = new THREE.Vector3();
const qScratch = new THREE.Quaternion();
const qYawScratch = new THREE.Quaternion();
const qFall = new THREE.Quaternion();
const axisScratch = new THREE.Vector3();
const yAxisScratch = new THREE.Vector3(0, 1, 0);

function makeSlopedStrip(cx: number, zA: number, yA: number, zB: number, yB: number, w: number): THREE.BufferGeometry {
  const v0 = [cx - w / 2, yA, zA];
  const v1 = [cx + w / 2, yA, zA];
  const v2 = [cx + w / 2, yB, zB];
  const v3 = [cx - w / 2, yB, zB];
  const pos = new Float32Array([...v0, ...v1, ...v2, ...v0, ...v2, ...v3]);
  const uv = new Float32Array([0, 0, w / 12, 0, w / 12, 3, 0, 0, w / 12, 3, 0, 3]);
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  g.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
  g.computeVertexNormals();
  return g;
}

function makePalmTrunkGeo(): THREE.BufferGeometry {
  const segs = 10, rad = 8;
  const positions: number[] = [];
  const uvs: number[] = [];
  const idx: number[] = [];
  const pt = (t: number): [number, number, number] => {
    const x = 2 * (1 - t) * t * 0.12 + t * t * 0.85;
    const y = 2 * (1 - t) * t * 3.8 + t * t * 7.6;
    const z = t * t * 0.2;
    return [x, y, z];
  };
  for (let s = 0; s <= segs; s++) {
    const t = s / segs;
    const [x, y, z] = pt(t);
    const r = 0.33 - t * 0.15;
    for (let k = 0; k <= rad; k++) {
      const a = (k / rad) * Math.PI * 2;
      positions.push(x + Math.cos(a) * r, y, z + Math.sin(a) * r);
      uvs.push(k / rad, t * 3);
    }
  }
  for (let s = 0; s < segs; s++) {
    for (let k = 0; k < rad; k++) {
      const a = s * (rad + 1) + k;
      const b = a + 1;
      const c = a + (rad + 1);
      const d = c + 1;
      idx.push(a, c, b, b, c, d);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  g.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return nonIndexed(g);
}

function makeSingleFrond(len: number, width: number): THREE.BufferGeometry {
  // Ribbon along +X with arch, V-fold cross section (3 verts across)
  const segs = 5;
  const pos: number[] = [];
  const uv: number[] = [];
  const colsPerRow = 3;
  for (let s = 0; s <= segs; s++) {
    const u = s / segs;
    const x = u * len;
    const y = Math.sin(u * Math.PI * 0.85) * 0.85 - u * u * 1.45;
    const hw = width * 0.5 * (0.25 + 0.85 * Math.sin(Math.min(1, u * 1.05) * Math.PI * 0.92));
    pos.push(x, y + 0.08, -hw);
    pos.push(x, y - 0.05, 0);
    pos.push(x, y + 0.08, hw);
    uv.push(u, 0, u, 0.5, u, 1);
  }
  const indices: number[] = [];
  for (let s = 0; s < segs; s++) {
    const a = s * colsPerRow, b = a + colsPerRow;
    // Left half: (a, a+1, b) etc oriented upward — DoubleSide material renders both sides
    indices.push(a, b, a + 1, a + 1, b, b + 1);
    indices.push(a + 1, b + 1, a + 2, a + 2, b + 1, b + 2);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(indices);
  g.computeVertexNormals();
  return nonIndexed(g);
}

function makePalmCrownGeo(): THREE.BufferGeometry {
  const fronds: THREE.BufferGeometry[] = [];
  const base = makeSingleFrond(4.3, 1.15);
  const top = new THREE.Vector3(0.85, 7.6, 0.2);
  for (let i = 0; i < 12; i++) {
    const g = base.clone();
    const angle = (i / 12) * Math.PI * 2 + (i % 2) * 0.12;
    const tier = i % 3;
    const tilt = tier === 0 ? 0.42 : tier === 1 ? 0.12 : -0.16;
    const m = new THREE.Matrix4().makeRotationZ(tilt);
    m.premultiply(new THREE.Matrix4().makeRotationY(angle));
    m.setPosition(top.x, top.y, top.z);
    g.applyMatrix4(m);
    fronds.push(g);
  }
  base.dispose();
  // Small crown bud at center
  return mergeClean(fronds);
}

function makeTreeTrunkGeo(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  parts.push(colored(new THREE.CylinderGeometry(0.22, 0.36, 4.2, 8).translate(0, 2.1, 0), 0x8b6f55));
  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * Math.PI * 2 + 0.4;
    const b = new THREE.CylinderGeometry(0.08, 0.17, 2.8, 6);
    b.translate(0, 1.4, 0);
    b.rotateZ(0.6);
    b.rotateY(a);
    b.translate(0, 3.1, 0);
    parts.push(colored(b, 0x7d624c));
  }
  return mergeClean(parts);
}

function makeCanopyGeo(seed: number): THREE.BufferGeometry {
  const rng = mulberry32(seed);
  const cards: THREE.BufferGeometry[] = [];
  const N = 46;
  for (let i = 0; i < N; i++) {
    const size = 2.7 + rng() * 1.4;
    const g = nonIndexed(new THREE.PlaneGeometry(size, size));
    const a = rng() * Math.PI * 2;
    const elev = (rng() - 0.35) * Math.PI * 0.85;
    const r = Math.pow(rng(), 0.45) * 3.1;
    const x = Math.cos(a) * r * Math.cos(elev * 0.4);
    const y = 4.8 + Math.sin(elev) * 2.2;
    const z = Math.sin(a) * r * Math.cos(elev * 0.4);
    const m = new THREE.Matrix4();
    const e = new THREE.Euler((rng() - 0.5) * 1.2, rng() * Math.PI * 2, (rng() - 0.5) * 0.8);
    m.makeRotationFromEuler(e);
    m.setPosition(x, y, z);
    g.applyMatrix4(m);
    cards.push(g);
  }
  return mergeClean(cards);
}

function makeAsphaltTexture(): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 256; c.height = 256;
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = "#a5a8ae";
  ctx.fillRect(0, 0, 256, 256);
  const rng = mulberry32(55);
  for (let i = 0; i < 6000; i++) {
    const v = 120 + Math.floor(rng() * 90);
    ctx.fillStyle = `rgba(${v},${v},${v},0.5)`;
    ctx.fillRect(rng() * 256, rng() * 256, 1.5, 1.5);
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = 4;
  return t;
}

function makeCobbleTexture(): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 256; c.height = 256;
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = "#8c8478";
  ctx.fillRect(0, 0, 256, 256);
  const rng = mulberry32(77);
  for (let row = 0; row < 16; row++) {
    for (let col = 0; col < 10; col++) {
      const x = col * 26 + (row % 2) * 13 - 13;
      const y = row * 16;
      const v = 155 + Math.floor(rng() * 50);
      ctx.fillStyle = `rgb(${v},${v - 6},${v - 12})`;
      ctx.beginPath();
      ctx.roundRect(x + 1.5, y + 1.5, 23, 13, 4);
      ctx.fill();
    }
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = 4;
  return t;
}

function makeWoodPlankTexture(): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 256; c.height = 256;
  const ctx = c.getContext("2d")!;
  const rng = mulberry32(91);
  for (let y = 0; y < 256; y += 16) {
    const s = 110 + Math.floor(rng() * 40);
    ctx.fillStyle = `rgb(${s + 20},${Math.round(s * 0.78)},${Math.round(s * 0.55)})`;
    ctx.fillRect(0, y, 256, 15);
    ctx.fillStyle = "rgba(30,20,10,0.45)";
    ctx.fillRect(0, y + 15, 256, 1);
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = 4;
  return t;
}

function makeCorrugatedTexture(): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 128; c.height = 128;
  const ctx = c.getContext("2d")!;
  for (let x = 0; x < 128; x += 8) {
    ctx.fillStyle = "#e8e8e8";
    ctx.fillRect(x, 0, 4, 128);
    ctx.fillStyle = "#bdbdbd";
    ctx.fillRect(x + 4, 0, 4, 128);
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return t;
}

function makeGlowPoolTexture(): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 128; c.height = 128;
  const ctx = c.getContext("2d")!;
  const g = ctx.createRadialGradient(64, 64, 2, 64, 64, 62);
  g.addColorStop(0, "rgba(255,255,255,0.85)");
  g.addColorStop(0.4, "rgba(255,255,255,0.32)");
  g.addColorStop(1, "rgba(255,255,255,0)");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 128, 128);
  return new THREE.CanvasTexture(c);
}

function makeNeonSignTexture(text: string, sub: string | undefined, bn: string | undefined, color: string, bg: string, aspect: number): THREE.CanvasTexture {
  const vertical = aspect < 0.68;
  const W = vertical ? 192 : 512;
  const H = vertical ? 640 : Math.max(128, Math.round(512 / Math.max(1, aspect)));
  const c = document.createElement("canvas");
  c.width = W;
  c.height = Math.min(1024, H);
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, c.width, c.height);
  // Neon outer border
  ctx.strokeStyle = color;
  ctx.lineWidth = 6;
  ctx.shadowColor = color;
  ctx.shadowBlur = 18;
  ctx.strokeRect(10, 10, c.width - 20, c.height - 20);

  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  if (vertical) {
    const chars = text.replace(/\s+/g, "").split("");
    const step = Math.min(86, (c.height - (sub || bn ? 130 : 60)) / Math.max(1, chars.length));
    ctx.font = '700 62px DisplayFont, "Liberation Sans Narrow", sans-serif';
    chars.forEach((ch, i) => {
      const y = 62 + i * step + step * 0.5;
      ctx.fillStyle = color;
      ctx.fillText(ch, c.width / 2, y);
      ctx.shadowBlur = 4;
      ctx.fillStyle = "#ffffff";
      ctx.font = '700 58px DisplayFont, "Liberation Sans Narrow", sans-serif';
      ctx.fillText(ch, c.width / 2, y);
      ctx.shadowBlur = 18;
      ctx.font = '700 62px DisplayFont, "Liberation Sans Narrow", sans-serif';
    });
    if (sub || bn) {
      ctx.font = bn ? '700 32px BengaliFont, sans-serif' : '700 30px DisplayFont, sans-serif';
      ctx.fillStyle = "#2de2e6";
      ctx.shadowColor = "#2de2e6";
      ctx.fillText(bn || sub || "", c.width / 2, c.height - 52);
    }
  } else {
    const mainSize = bn ? Math.min(88, Math.round(c.height * 0.46)) : Math.min(96, Math.round(c.height * 0.58));
    ctx.font = `700 ${mainSize}px DisplayFont, "Liberation Sans Narrow", sans-serif`;
    // Fit text width
    const measured = ctx.measureText(text).width;
    if (measured > c.width - 50) {
      ctx.font = `700 ${Math.floor(mainSize * ((c.width - 50) / measured))}px DisplayFont, "Liberation Sans Narrow", sans-serif`;
    }
    const ty = bn || sub ? c.height * 0.42 : c.height * 0.52;
    ctx.fillStyle = color;
    ctx.fillText(text, c.width / 2, ty);
    ctx.shadowBlur = 4;
    ctx.fillStyle = "#ffffff";
    ctx.fillText(text, c.width / 2, ty);
    if (bn || sub) {
      ctx.shadowBlur = 14;
      ctx.shadowColor = "#2de2e6";
      ctx.fillStyle = "#2de2e6";
      ctx.font = bn ? '700 38px BengaliFont, sans-serif' : '700 34px DisplayFont, sans-serif';
      ctx.fillText(bn || sub || "", c.width / 2, c.height * 0.8);
    }
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

/** Detailed speedboat model (local forward +Z). */
export function createSpeedboatMesh(accentHex: number): THREE.Group {
  const g = new THREE.Group();
  const hullMat = new THREE.MeshStandardMaterial({ color: 0xf8f9fa, roughness: 0.25, metalness: 0.2 });
  const accentMat = new THREE.MeshStandardMaterial({ color: accentHex, roughness: 0.3, metalness: 0.35 });
  const darkMat = new THREE.MeshStandardMaterial({ color: 0x1c2331, roughness: 0.5, metalness: 0.3 });
  const glassMat = new THREE.MeshStandardMaterial({ color: 0x1e3a4c, roughness: 0.1, metalness: 0.7, transparent: true, opacity: 0.8 });

  // Lofted hull: stern width 2.5 -> bow point at z = +3.6
  const sections: [number, number, number][] = [
    // z, halfWidth, keelY
    [-3.1, 1.25, -0.32],
    [-1.6, 1.32, -0.42],
    [0.0, 1.26, -0.42],
    [1.6, 1.05, -0.38],
    [2.8, 0.58, -0.24],
    [3.7, 0.03, 0.12],
  ];
  const pos: number[] = [];
  const pushTri = (a: number[], b: number[], c: number[]) => { pos.push(...a, ...b, ...c); };
  const deckY = 0.52;
  for (let i = 0; i < sections.length - 1; i++) {
    const [z0, w0, k0] = sections[i];
    const [z1, w1, k1] = sections[i + 1];
    // Port side (-X) and starboard (+X) outer faces (deckY top to keel bottom)
    // Starboard +X (outward normal +X): (z0,-w) -> top -> bottom
    pushTri([-w0, deckY, z0], [-w0, k0, z0], [-w1, k1, z1]);
    pushTri([-w0, deckY, z0], [-w1, k1, z1], [-w1, deckY, z1]);
    pushTri([w0, deckY, z0], [w1, k1, z1], [w0, k0, z0]);
    pushTri([w0, deckY, z0], [w1, deckY, z1], [w1, k1, z1]);
    // Bottom V-hull
    pushTri([-w0, k0, z0], [0, k0 - 0.2, z0], [0, k1 - 0.2, z1]);
    pushTri([-w0, k0, z0], [0, k1 - 0.2, z1], [-w1, k1, z1]);
    pushTri([w0, k0, z0], [w1, k1, z1], [0, k1 - 0.2, z1]);
    pushTri([w0, k0, z0], [0, k1 - 0.2, z1], [0, k0 - 0.2, z0]);
    // Top deck cap
    pushTri([-w0, deckY, z0], [-w1, deckY, z1], [w1, deckY, z1]);
    pushTri([-w0, deckY, z0], [w1, deckY, z1], [w0, deckY, z0]);
  }
  // Transom stern cap
  pushTri([-1.25, deckY, -3.1], [-1.25, -0.32, -3.1], [1.25, -0.32, -3.1]);
  pushTri([-1.25, deckY, -3.1], [1.25, -0.32, -3.1], [1.25, deckY, -3.1]);
  const hullGeo = new THREE.BufferGeometry();
  hullGeo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  hullGeo.computeVertexNormals();
  const hull = new THREE.Mesh(hullGeo, hullMat);
  hull.castShadow = true;
  hull.material.side = THREE.DoubleSide;
  g.add(hull);

  // Accent rub rail along sides & stripe
  const stripe = new THREE.Mesh(new THREE.BoxGeometry(2.58, 0.12, 4.4), accentMat);
  stripe.position.set(0, 0.48, -0.8);
  g.add(stripe);

  // Slanted windshield (V-shaped glass)
  const ws = new THREE.Mesh(new THREE.BoxGeometry(2.2, 0.65, 0.08), glassMat);
  ws.position.set(0, 0.88, 0.65);
  ws.rotation.x = -0.45;
  g.add(ws);

  // Console + seats + rear bench
  const consoleBox = new THREE.Mesh(new THREE.BoxGeometry(0.7, 0.45, 0.55), darkMat);
  consoleBox.position.set(-0.42, 0.72, 0.1);
  g.add(consoleBox);
  for (const sx of [-0.45, 0.45]) {
    const seat = new THREE.Mesh(new THREE.BoxGeometry(0.62, 0.5, 0.22), accentMat);
    seat.position.set(sx, 0.72, -0.5);
    g.add(seat);
  }
  const bench = new THREE.Mesh(new THREE.BoxGeometry(1.9, 0.32, 0.6), accentMat);
  bench.position.set(0, 0.65, -1.85);
  g.add(bench);

  // Outboard motor on stern
  const motor = new THREE.Mesh(new THREE.BoxGeometry(0.68, 0.85, 0.75), darkMat);
  motor.position.set(0, 0.48, -3.32);
  g.add(motor);
  const motorTop = new THREE.Mesh(new THREE.BoxGeometry(0.74, 0.22, 0.82), accentMat);
  motorTop.position.set(0, 0.98, -3.32);
  g.add(motorTop);

  // Bow nav lights (red port -X, green starboard +X)
  const navL = new THREE.Mesh(new THREE.SphereGeometry(0.09, 8, 6), new THREE.MeshBasicMaterial({ color: 0xff2244, toneMapped: false }));
  navL.position.set(-0.75, 0.6, 2.4);
  const navR = new THREE.Mesh(new THREE.SphereGeometry(0.09, 8, 6), new THREE.MeshBasicMaterial({ color: 0x22ff66, toneMapped: false }));
  navR.position.set(0.75, 0.6, 2.4);
  g.add(navL, navR);

  return g;
}
