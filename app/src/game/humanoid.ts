import { BoxGeometry, BufferGeometry, CapsuleGeometry, Matrix4, Quaternion, SphereGeometry, Vector3, Euler } from "three";

/**
 * Analytic two-bone IK humanoid rig shared by the player and all NPCs.
 * Character-local space: feet at y=0, facing local +Z, character's left at local +X.
 * Ragdoll rotation pivots around the hips so bodies land naturally on the ground.
 */

export const P = {
  PELVIS: 0,
  CHEST: 1,
  HEAD: 2,
  HAIR: 3,
  UARM_L: 4,
  FARM_L: 5,
  UARM_R: 6,
  FARM_R: 7,
  THIGH_L: 8,
  SHIN_L: 9,
  THIGH_R: 10,
  SHIN_R: 11,
  SHOE_L: 12,
  SHOE_R: 13,
  NECK: 14,
  EAR_L: 15,
  EAR_R: 16,
  EYE_L: 17,
  EYE_R: 18,
  IRIS_L: 19,
  IRIS_R: 20,
  NOSE: 21,
  MOUTH: 22,
} as const;

export const PART_COUNT = 23;

export function createHumanoidPartGeometry(part: number): BufferGeometry {
  switch (part) {
    case P.PELVIS:
    case P.CHEST:
    case P.HEAD:
      return new SphereGeometry(0.5, 16, 12);
    case P.HAIR:
      return new SphereGeometry(0.5, 16, 8, 0, Math.PI * 2, 0, Math.PI / 2);
    case P.UARM_L:
    case P.FARM_L:
    case P.UARM_R:
    case P.FARM_R:
    case P.THIGH_L:
    case P.SHIN_L:
    case P.THIGH_R:
    case P.SHIN_R:
      return new CapsuleGeometry(0.5, 0.08, 4, 10);
    case P.NECK:
      return new CapsuleGeometry(0.5, 0.18, 4, 10);
    case P.EAR_L:
    case P.EAR_R:
    case P.EYE_L:
    case P.EYE_R:
    case P.IRIS_L:
    case P.IRIS_R:
    case P.NOSE:
    case P.MOUTH:
      return new SphereGeometry(0.5, 12, 8);
    default:
      return new BoxGeometry(1, 1, 1);
  }
}

export interface HumanoidMotion {
  heading: number;
  phase: number;
  speed: number;
  moveLat: number;
  crouch: number;
  airborne: boolean;
  aim: number;
  aimPitch: number;
  recoil: number;
  meleeT: number;
  meleeKind: number; // 1 left punch, 2 right punch, 3 kick
  ragdoll: number; // 0..1
  bodyPitch: number; // tumble pitch around hips
  bodyRoll: number; // tumble roll around hips
  stun: number; // Unlimited Void stun
  flee: number; // panic arms up
  clap: number; // Boogie Woogie clap
  talk: number; // conversation gestures
  sit: number; // seated in vehicle
  scale: number;
  seed: number;
}

export function advanceGait(phase: number, speed: number, dt: number): number {
  if (speed < 0.08) return phase + dt * 1.5;
  return phase + dt * (2.1 + Math.min(speed, 13) * 1.55);
}

const HIP_H = 0.91;
const THIGH_L = 0.44;
const SHIN_L = 0.42;
const UARM_L = 0.3;
const FARM_L = 0.27;
const UP = new Vector3(0, 1, 0);
const POLE_LEG = new Vector3(0, 0, 1);

const rootM = new Matrix4();
const localRoot = new Matrix4();
const qTiltShared = new Quaternion();
const qYawShared = new Quaternion();
const tmpM = new Matrix4();
const partM = new Matrix4();
const qRoot = new Quaternion();
const qLocal = new Quaternion();
const qOut = new Quaternion();
const qChest = new Quaternion();
const qPelvis = new Quaternion();
const qHead = new Quaternion();
const eul = new Euler(0, 0, 0, "YXZ");
const vDir = new Vector3();
const vPole = new Vector3();
const vPos = new Vector3();
const vScale = new Vector3();
const vMid = new Vector3();
const vEnd = new Vector3();
const tmpOff = new Vector3();
const tmpOff2 = new Vector3();

const footL = new Vector3(), footR = new Vector3();
const handL = new Vector3(), handR = new Vector3();
const kneeL = new Vector3(), kneeR = new Vector3();
const hipJL = new Vector3(), hipJR = new Vector3();
const shL = new Vector3(), shR = new Vector3();
const chestPos = new Vector3(), pelvisPos = new Vector3(), headPos = new Vector3(), hairPos = new Vector3();

function solveTwoBone(j: Vector3, t: Vector3, L1: number, L2: number, pole: Vector3, outMid: Vector3, outEnd: Vector3): void {
  vDir.subVectors(t, j);
  const rawD = vDir.length();
  const d = Math.max(0.08, Math.min(L1 + L2 - 0.008, rawD));
  if (rawD < 1e-5) vDir.set(0, -1, 0); else vDir.multiplyScalar(1 / rawD);
  outEnd.copy(j).addScaledVector(vDir, d);
  const cosA = Math.max(-1, Math.min(1, (L1 * L1 + d * d - L2 * L2) / (2 * L1 * d)));
  const sinA = Math.sqrt(Math.max(0, 1 - cosA * cosA));
  vPole.copy(pole).addScaledVector(vDir, -pole.dot(vDir));
  if (vPole.lengthSq() < 1e-8) vPole.set(0, 0, 1);
  vPole.normalize();
  outMid.copy(j).addScaledVector(vDir, L1 * cosA).addScaledVector(vPole, L1 * sinA);
}

function writeSegment(buf: Float32Array, partIdx: number, a: Vector3, b: Vector3, wx: number, wz: number, s: number): void {
  vDir.subVectors(b, a);
  const len = Math.max(0.02, vDir.length());
  vDir.multiplyScalar(1 / len);
  qLocal.setFromUnitVectors(UP, vDir);
  vPos.addVectors(a, b).multiplyScalar(0.5).multiplyScalar(s).applyMatrix4(localRoot).applyMatrix4(rootM);
  qOut.multiplyQuaternions(qRoot, qLocal);
  vScale.set(wx * s, len * s, wz * s);
  partM.compose(vPos, qOut, vScale);
  partM.toArray(buf, partIdx * 16);
}

function writeBlock(buf: Float32Array, partIdx: number, localPos: Vector3, quat: Quaternion, sx: number, sy: number, sz: number, s: number): void {
  vPos.copy(localPos).multiplyScalar(s).applyMatrix4(localRoot).applyMatrix4(rootM);
  qOut.multiplyQuaternions(qRoot, quat);
  vScale.set(sx * s, sy * s, sz * s);
  partM.compose(vPos, qOut, vScale);
  partM.toArray(buf, partIdx * 16);
}

function smooth01(t: number): number {
  const c = Math.max(0, Math.min(1, t));
  return c * c * (3 - 2 * c);
}

function lerpVec(a: Vector3, b: Vector3, t: number): void {
  a.x += (b.x - a.x) * t;
  a.y += (b.y - a.y) * t;
  a.z += (b.z - a.z) * t;
}

export function computeHumanoid(m: HumanoidMotion, x: number, y: number, z: number, out: Float32Array): void {
  const s = m.scale;
  // Build localRoot: pivot around hips (0, hipPivot, 0) for bodyPitch/bodyRoll ragdoll, then place on ground.
  const pivotY = m.sit > 0.5 ? 0.52 : HIP_H;
  const rag = m.ragdoll;
  const groundLift = rag * 0.34;
  // Tilt around hip pivot in local (un-yawed) space, then yaw by heading around world Y.
  eul.set(m.bodyPitch * rag, 0, m.bodyRoll * rag, "YXZ");
  qTiltShared.setFromEuler(eul);
  localRoot.makeRotationFromQuaternion(qTiltShared);
  tmpM.makeTranslation(0, -pivotY * s, 0);
  localRoot.multiply(tmpM); // R * T(-p)
  tmpM.makeTranslation(0, pivotY * s, 0);
  partM.multiplyMatrices(tmpM, localRoot); // T(p) * R * T(-p)
  localRoot.copy(partM);

  eul.set(0, m.heading, 0, "YXZ");
  qYawShared.setFromEuler(eul);
  qRoot.multiplyQuaternions(qYawShared, qTiltShared);
  rootM.makeRotationFromQuaternion(qYawShared);
  rootM.setPosition(x, y + groundLift, z);

  const spd = Math.min(m.speed, 13);
  const moveAmt = smooth01(spd / 1.8);
  const runAmt = smooth01((spd - 3) / 5);
  const crouchDrop = m.crouch * 0.26 + m.sit * 0.36;
  const hipY = (m.sit > 0.5 ? 0.52 : HIP_H - crouchDrop) + (m.airborne ? 0.06 : 0);
  const bob = moveAmt * Math.sin(m.phase * 2) * (0.022 + runAmt * 0.025) + Math.sin(m.phase * 0.5 + m.seed) * 0.006 * (1 - moveAmt);
  const pelvisY = hipY + bob;

  // Gait cycle with 62% planted stance
  const cyc = ((m.phase / (Math.PI * 2)) % 1 + 1) % 1;
  const cL = cyc;
  const cR = (cL + 0.5) % 1;
  const strideLen = Math.max(0.14, Math.min(0.92, spd * 0.135));
  footTarget(cL, strideLen, moveAmt, m, footL, 1);
  footTarget(cR, strideLen, moveAmt, m, footR, -1);

  if (m.airborne) {
    footL.set(0.12, pelvisY - 0.74, 0.14);
    footR.set(-0.12, pelvisY - 0.66, -0.1);
  }
  if (m.sit > 0) {
    footL.set(0.14, 0.12, 0.4 * m.sit);
    footR.set(-0.14, 0.12, 0.4 * m.sit);
  }
  if (m.meleeKind === 3 && m.meleeT > 0) {
    const k = Math.sin(Math.min(1, m.meleeT) * Math.PI);
    footR.set(-0.06, 0.12 + k * 0.85, k * 0.95);
  }
  if (rag > 0.01) {
    footL.x += 0.2 * rag; footL.y = 0.06; footL.z = -0.12 * rag;
    footR.x -= 0.2 * rag; footR.y = 0.06; footR.z = 0.14 * rag;
  }

  hipJL.set(0.11, pelvisY, 0);
  hipJR.set(-0.11, pelvisY, 0);

  // Solve legs and save ankle endpoints cleanly
  solveTwoBone(hipJL, footL, THIGH_L, SHIN_L, POLE_LEG, kneeL, vEnd);
  const axL = vEnd.x, ayL = vEnd.y, azL = vEnd.z;
  writeSegment(out, P.THIGH_L, hipJL, kneeL, 0.155, 0.155, s);
  writeSegment(out, P.SHIN_L, kneeL, vEnd, 0.125, 0.125, s);

  solveTwoBone(hipJR, footR, THIGH_L, SHIN_L, POLE_LEG, kneeR, vEnd);
  const axR = vEnd.x, ayR = vEnd.y, azR = vEnd.z;
  writeSegment(out, P.THIGH_R, hipJR, kneeR, 0.155, 0.155, s);
  writeSegment(out, P.SHIN_R, kneeR, vEnd, 0.125, 0.125, s);

  // Shoes (oriented with body root yaw unless ragdoll)
  eul.set(0, 0, 0, "YXZ");
  qLocal.setFromEuler(eul);
  vPos.set(axL, ayL - 0.03, azL + 0.045).multiplyScalar(s).applyMatrix4(localRoot).applyMatrix4(rootM);
  qOut.multiplyQuaternions(qRoot, qLocal);
  vScale.set(0.13 * s, 0.09 * s, 0.27 * s);
  partM.compose(vPos, qOut, vScale);
  partM.toArray(out, P.SHOE_L * 16);

  vPos.set(axR, ayR - 0.03, azR + 0.045).multiplyScalar(s).applyMatrix4(localRoot).applyMatrix4(rootM);
  partM.compose(vPos, qOut, vScale);
  partM.toArray(out, P.SHOE_R * 16);

  // Pelvis
  pelvisPos.set(0, pelvisY - 0.05, 0);
  const sway = Math.sin(m.phase) * 0.05 * moveAmt * (1 - rag);
  eul.set(m.crouch * 0.2, 0, sway * 0.5, "YXZ");
  qPelvis.setFromEuler(eul);
  writeBlock(out, P.PELVIS, pelvisPos, qPelvis, 0.32, 0.19, 0.22, s);

  // Chest
  const twist = Math.sin(m.phase) * (0.07 + runAmt * 0.1) * moveAmt * (1 - m.aim);
  const lean = (spd * 0.024) * (1 - rag) + m.crouch * 0.35 + m.sit * 0.08 - m.stun * 0.16;
  const chestYaw = twist + (m.aim > 0 ? -0.26 * m.aim : 0) + (m.meleeKind === 2 ? -0.35 * Math.sin(m.meleeT * Math.PI) : 0);
  eul.set(lean, chestYaw, sway * 1.3, "YXZ");
  qChest.setFromEuler(eul);
  chestPos.set(0, pelvisY + 0.25, 0.02);
  writeBlock(out, P.CHEST, chestPos, qChest, 0.41, 0.54, 0.25, s);

  // Head & hair (upper block sits from pelvis upward)
  headPos.set(0, 0.41, 0.02).applyQuaternion(qChest).add(chestPos);
  const headYaw = (m.aim > 0 ? m.aim * 0.3 : -twist * 1.1) + Math.sin(m.phase * 0.37 + m.seed) * 0.06 * (1 - moveAmt) * (1 - m.aim);
  const headPitch = -m.aimPitch * 0.7 - m.stun * 0.4 + m.recoil * 0.07 + m.talk * Math.sin(m.phase * 2.7) * 0.06;
  eul.set(headPitch, headYaw, m.stun * 0.2 + Math.sin(m.phase * 0.9 + m.seed) * 0.02, "YXZ");
  qHead.setFromEuler(eul);
  writeBlock(out, P.HEAD, headPos, qHead, 0.23, 0.26, 0.24, s);
  hairPos.set(0, 0.09, -0.018).applyQuaternion(qHead).add(headPos);
  writeBlock(out, P.HAIR, hairPos, qHead, 0.245, 0.12, 0.255, s);
  tmpOff.set(0, pelvisY + 0.54, 0.015);
  writeBlock(out, P.NECK, tmpOff, qChest, 0.09, 0.16, 0.09, s);
  tmpOff.set(0.116, 0, 0).applyQuaternion(qHead).add(headPos);
  writeBlock(out, P.EAR_L, tmpOff, qHead, 0.03, 0.05, 0.032, s);
  tmpOff.set(-0.116, 0, 0).applyQuaternion(qHead).add(headPos);
  writeBlock(out, P.EAR_R, tmpOff, qHead, 0.03, 0.05, 0.032, s);
  tmpOff.set(0.052, 0.018, 0.108).applyQuaternion(qHead).add(headPos);
  writeBlock(out, P.EYE_L, tmpOff, qHead, 0.026, 0.018, 0.014, s);
  tmpOff.set(-0.052, 0.018, 0.108).applyQuaternion(qHead).add(headPos);
  writeBlock(out, P.EYE_R, tmpOff, qHead, 0.026, 0.018, 0.014, s);
  tmpOff.set(0.052, 0.018, 0.12).applyQuaternion(qHead).add(headPos);
  writeBlock(out, P.IRIS_L, tmpOff, qHead, 0.012, 0.014, 0.008, s);
  tmpOff.set(-0.052, 0.018, 0.12).applyQuaternion(qHead).add(headPos);
  writeBlock(out, P.IRIS_R, tmpOff, qHead, 0.012, 0.014, 0.008, s);
  tmpOff.set(0, -0.02, 0.116).applyQuaternion(qHead).add(headPos);
  writeBlock(out, P.NOSE, tmpOff, qHead, 0.027, 0.038, 0.032, s);
  tmpOff.set(0, -0.072, 0.104).applyQuaternion(qHead).add(headPos);
  writeBlock(out, P.MOUTH, tmpOff, qHead, 0.04, 0.009, 0.012, s);

  // Shoulders
  shL.set(0.235, 0.2, 0.01).applyQuaternion(qChest).add(chestPos);
  shR.set(-0.235, 0.2, 0.01).applyQuaternion(qChest).add(chestPos);

  computeHands(m, pelvisY, chestPos, qChest, handL, handR, runAmt, moveAmt);

  vPole.set(0.3, -0.32, -1.0);
  solveTwoBone(shL, handL, UARM_L, FARM_L, vPole, vMid, vEnd);
  writeSegment(out, P.UARM_L, shL, vMid, 0.115, 0.115, s);
  writeSegment(out, P.FARM_L, vMid, vEnd, 0.095, 0.095, s);

  vPole.set(-0.3, -0.32, -1.0);
  solveTwoBone(shR, handR, UARM_L, FARM_L, vPole, vMid, vEnd);
  writeSegment(out, P.UARM_R, shR, vMid, 0.115, 0.115, s);
  writeSegment(out, P.FARM_R, vMid, vEnd, 0.095, 0.095, s);
}

function footTarget(c: number, stride: number, moveAmt: number, m: HumanoidMotion, out: Vector3, side: number): void {
  let z = 0;
  let lift = 0;
  if (c < 0.62) {
    const t = c / 0.62;
    z = (0.5 - t) * 2 * stride * moveAmt;
  } else {
    const t = (c - 0.62) / 0.38;
    const e = smooth01(t);
    z = (-0.5 + e) * 2 * stride * moveAmt;
    lift = Math.sin(t * Math.PI) * (0.07 + Math.min(m.speed, 10) * 0.022) * moveAmt;
  }
  out.set(side * (0.13 + m.crouch * 0.05), 0.055 + lift, z);
}

function computeHands(
  m: HumanoidMotion,
  pelvisY: number,
  chestPos: Vector3,
  qChest: Quaternion,
  outL: Vector3,
  outR: Vector3,
  runAmt: number,
  moveAmt: number,
): void {
  const armSwing = (0.2 + runAmt * 0.32) * moveAmt;
  const sL = -Math.sin(m.phase) * armSwing;
  const sR = Math.sin(m.phase) * armSwing;
  outL.set(0.245, pelvisY - 0.14 + Math.abs(sL) * 0.06 + runAmt * 0.17, sL * 1.3 + 0.03 + m.talk * 0.16);
  outR.set(-0.245, pelvisY - 0.14 + Math.abs(sR) * 0.06 + runAmt * 0.17, sR * 1.3 + 0.03);
  outL.y += m.talk * (0.12 + Math.sin(m.phase * 3.1) * 0.12);

  if (m.aim > 0.01) {
    const rec = m.recoil * 0.07;
    const pitchY = Math.sin(m.aimPitch) * 0.42;
    tmpOff.set(-0.09, pitchY + 0.08, 0.46 - rec).applyQuaternion(qChest).add(chestPos);
    lerpVec(outR, tmpOff, m.aim);
    tmpOff.set(0.04, pitchY * 0.85 + 0.06, 0.36 - rec * 0.8).applyQuaternion(qChest).add(chestPos);
    lerpVec(outL, tmpOff, m.aim);
  }
  if (m.flee > 0.01) {
    tmpOff.set(0.32, pelvisY + 0.94 + Math.sin(m.phase * 2.4) * 0.08, 0.12);
    lerpVec(outL, tmpOff, m.flee);
    tmpOff.set(-0.32, pelvisY + 0.92 + Math.cos(m.phase * 2.4) * 0.08, 0.12);
    lerpVec(outR, tmpOff, m.flee);
  }
  if (m.stun > 0.01) {
    tmpOff.set(0.3 + Math.sin(m.phase * 13) * 0.012, pelvisY + 0.05, 0.06);
    lerpVec(outL, tmpOff, m.stun);
    tmpOff.set(-0.3 + Math.cos(m.phase * 13) * 0.012, pelvisY + 0.05, 0.06);
    lerpVec(outR, tmpOff, m.stun);
  }
  if (m.clap > 0.001) {
    const cl = Math.min(1, m.clap);
    const k = Math.sin(cl * Math.PI);
    const spread = (1 - smooth01(cl * 1.5)) * 0.32;
    tmpOff2.set(spread, chestPos.y + 0.12, 0.22 + k * 0.26);
    lerpVec(outL, tmpOff2, Math.min(1, cl * 2.5));
    tmpOff2.set(-spread, chestPos.y + 0.12, 0.22 + k * 0.26);
    lerpVec(outR, tmpOff2, Math.min(1, cl * 2.5));
  }
  if (m.meleeT > 0 && (m.meleeKind === 1 || m.meleeKind === 2)) {
    const k = Math.sin(Math.min(1, m.meleeT) * Math.PI);
    const target = m.meleeKind === 1 ? outL : outR;
    target.x *= 1 - k * 0.65;
    target.y = chestPos.y + 0.05;
    target.z = 0.25 + k * 0.64;
  }
  if (m.ragdoll > 0.01) {
    tmpOff.set(0.38, pelvisY + 0.24 + Math.sin(m.phase + m.seed) * 0.22 * m.ragdoll, -0.1);
    lerpVec(outL, tmpOff, m.ragdoll);
    tmpOff.set(-0.38, pelvisY + 0.2 + Math.cos(m.phase + m.seed) * 0.22 * m.ragdoll, 0.12);
    lerpVec(outR, tmpOff, m.ragdoll);
  }
}
