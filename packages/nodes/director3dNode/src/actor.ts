import { Euler, Group, Object3D, Quaternion } from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import * as SkeletonUtils from "three/examples/jsm/utils/SkeletonUtils.js";
import { ACTOR_MALE_GLB_B64 } from "./actorMaleB64";
import { ACTOR_FEMALE_GLB_B64 } from "./actorFemaleB64";

/**
 * 骨骼人偶（BeefTV Quaternius GLB，男/女各 65 骨骼，面朝 +z，身高约 1.8m）。
 * 复用漫剧武打/多人姿态系统：骨骼名与 toonflow-drama/scripts/actor_*.npz 完全一致。
 * GLB 内联为 base64，不依赖外部静态目录或服务。
 */
export const ACTOR_JOINTS = [
  "root", "pelvis", "spine_01", "spine_02", "spine_03", "neck_01", "Head",
  "clavicle_l", "upperarm_l", "lowerarm_l", "hand_l",
  "index_01_l", "index_02_l", "index_03_l", "index_04_leaf_l",
  "middle_01_l", "middle_02_l", "middle_03_l", "middle_04_leaf_l",
  "pinky_01_l", "pinky_02_l", "pinky_03_l", "pinky_04_leaf_l",
  "ring_01_l", "ring_02_l", "ring_03_l", "ring_04_leaf_l",
  "thumb_01_l", "thumb_02_l", "thumb_03_l", "thumb_04_leaf_l",
  "clavicle_r", "upperarm_r", "lowerarm_r", "hand_r",
  "index_01_r", "index_02_r", "index_03_r", "index_04_leaf_r",
  "middle_01_r", "middle_02_r", "middle_03_r", "middle_04_leaf_r",
  "pinky_01_r", "pinky_02_r", "pinky_03_r", "pinky_04_leaf_r",
  "ring_01_r", "ring_02_r", "ring_03_r", "ring_04_leaf_r",
  "thumb_01_r", "thumb_02_r", "thumb_03_r", "thumb_04_leaf_r",
  "thigh_l", "calf_l", "foot_l", "ball_l", "ball_leaf_l",
  "thigh_r", "calf_r", "foot_r", "ball_r", "ball_leaf_r",
] as const;
export type ActorJoint = typeof ACTOR_JOINTS[number];
export type ActorKind = "male" | "female";

const B64: Record<ActorKind, string> = { male: ACTOR_MALE_GLB_B64, female: ACTOR_FEMALE_GLB_B64 };
const cache = new Map<ActorKind, Promise<Group>>();

function base64ToBuffer(b64: string): ArrayBuffer {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

/** 加载并缓存骨骼人偶模型（返回可克隆的模板 Group）。 */
export function loadActorModel(kind: ActorKind): Promise<Group> {
  let task = cache.get(kind);
  if (!task) {
    task = new Promise<Group>((resolve, reject) => {
      const loader = new GLTFLoader();
      loader.parse(base64ToBuffer(B64[kind]), "", gltf => {
        resolve(gltf.scene);
      }, reject);
    });
    cache.set(kind, task);
  }
  return task;
}

function findBone(root: Object3D, name: string): Object3D | undefined {
  let hit: Object3D | undefined;
  root.traverse(obj => { if (!hit && obj.name === name) hit = obj; });
  return hit;
}

/** 取骨骼绑定姿态：优先用实例上记录的 Quaternion，否则以当前姿态为准并记下。 */
function restOf(obj: Object3D): Quaternion {
  const cached = obj.userData.restQuat;
  if (cached instanceof Quaternion) return cached;
  const rest = obj.quaternion.clone();
  obj.userData.restQuat = rest;
  return rest;
}

/**
 * 实例化一具骨骼人偶并应用初始姿态。
 * 🔴 必须用 SkeletonUtils.clone：普通 clone(true) 的骨骼仍指向模板，
 * 移动/多人时人偶纹丝不动且共用一套骨架（实测 bones_in_clone=0）。
 * pose = { 骨骼名: {x,y,z} }，相对绑定姿态的局部 XYZ 欧拉弧度（与 npz pose_joints 同口径）。
 */
// 绑定姿态是 T-pose（双臂水平张开）。默认给自然垂臂，跟内置低模人偶一致：
// 实测 GLB 上臂垂直向下 = upperarm_l z=-90° / upperarm_r z=+90°（左右镜像）。
// 白膜参考视频里人偶张胳膊会被 H3 学走，所以站姿必须垂臂；武打/关节动画
// 显式给 upperarm 时整体覆盖这里的值（pose 相对 T-pose，与既有招式口径一致）。
const RELAXED_POSE: Record<string, { x: number; y: number; z: number }> = {
  upperarm_l: { x: 0, y: 0, z: -Math.PI / 2 },
  upperarm_r: { x: 0, y: 0, z: Math.PI / 2 },
};

export async function createActor(kind: ActorKind, pose: Record<string, { x: number; y: number; z: number } | undefined> = {}): Promise<Group> {
  const template = await loadActorModel(kind);
  const root = SkeletonUtils.clone(template) as Group;
  // 未显式指定的关节用默认垂臂；指定了（含武打动画）的整组覆盖。
  const effective: Record<string, { x: number; y: number; z: number }> = { ...RELAXED_POSE };
  for (const [name, delta] of Object.entries(pose)) if (delta) effective[name] = delta;
  // SkeletonUtils.clone 会把 userData 走一遍 JSON，Quaternion 变成 Array；
  // 这里以克隆体自身的绑定姿态重新记录 rest，保证 pose / 动画叠加正确。
  root.traverse(obj => {
    restOf(obj);
    const delta = effective[obj.name];
    if (delta) {
      const q = new Quaternion().setFromEuler(new Euler(delta.x, delta.y, delta.z));
      obj.quaternion.copy(restOf(obj)).multiply(q);
    }
  });
  return root;
}

export function applyActorPose(root: Object3D, name: string, euler: { x: number; y: number; z: number }) {
  const bone = findBone(root, name);
  if (!bone) return false;
  const q = new Quaternion().setFromEuler(new Euler(euler.x, euler.y, euler.z));
  bone.quaternion.copy(restOf(bone)).multiply(q);
  return true;
}

export function actorRestQuat(root: Object3D, name: string): Quaternion | undefined {
  const bone = findBone(root, name);
  return bone ? restOf(bone) : undefined;
}
