// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { Euler, Matrix4, Quaternion, Vector3 } from 'three';
import { getFieldDescriptor } from '../engine/rv-component-registry';

/** XYZ-Euler angles of a world matrix, in DEGREES — the unit the quick-edit shows. */
export function eulerFromMatrix(m: Matrix4): [number, number, number] {
  const q = new Quaternion();
  const p = new Vector3();
  const s = new Vector3();
  m.decompose(p, q, s);
  const e = new Euler().setFromQuaternion(q, 'XYZ');
  const r = 180 / Math.PI;
  return [e.x * r, e.y * r, e.z * r];
}

/**
 * The world pose a pose argument asks for, starting from `current`.
 *
 * Position in METERS and orientation as XYZ-Euler DEGREES, each optional: an
 * omitted half keeps what `current` has. The composed matrix carries unit
 * scale deliberately — a waypoint's pose is position and rotation (Unity's
 * `RobotIK` reads exactly those two off a target and never its scale), and
 * {@link localPoseUnder} takes the parent's scale back out.
 */
export function buildWorldPose(
  current: Matrix4, positionJson?: string, rotationJson?: string,
): { world: Matrix4; position: [number, number, number]; euler: [number, number, number] } | { error: string } {
  const p = new Vector3();
  const q = new Quaternion();
  const s = new Vector3();
  current.decompose(p, q, s);
  let position: [number, number, number] = [p.x, p.y, p.z];
  let euler = eulerFromMatrix(current);

  if (positionJson !== undefined) {
    const v = parseTriple(positionJson, 'positionJson');
    if ('error' in v) return v;
    position = v.value;
  }
  if (rotationJson !== undefined) {
    const v = parseTriple(rotationJson, 'rotationJson');
    if ('error' in v) return v;
    euler = v.value;
  }
  const d = Math.PI / 180;
  const quat = new Quaternion().setFromEuler(new Euler(euler[0] * d, euler[1] * d, euler[2] * d, 'XYZ'));
  const world = new Matrix4().compose(new Vector3(position[0], position[1], position[2]), quat, new Vector3(1, 1, 1));
  return { world, position, euler };
}

/** A JSON triple of finite numbers, or a refusal naming the parameter. */
function parseTriple(json: string, param: string): { value: [number, number, number] } | { error: string } {
  let parsed: unknown;
  try { parsed = JSON.parse(json); } catch { return { error: `${param} must be a JSON array of three numbers, e.g. "[1.2,0,0.5]".` }; }
  if (!Array.isArray(parsed) || parsed.length !== 3 || parsed.some((v) => !Number.isFinite(Number(v)))) {
    return { error: `${param} must be a JSON array of exactly three finite numbers, e.g. "[1.2,0,0.5]".` };
  }
  return { value: [Number(parsed[0]), Number(parsed[1]), Number(parsed[2])] };
}

/**
 * The `IKTarget` fields of a `fieldsJson` argument, validated by NAME.
 *
 * Like `web_execute("component.setFields", …)`, this checks names against the
 * registered schema. It additionally refuses the two kinds of field that are
 * not the caller's to type.
 */
export function parseTargetFields(json?: string): { fields: Record<string, unknown> } | { error: string } {
  if (json === undefined || json.trim() === '') return { fields: {} };
  let parsed: unknown;
  try { parsed = JSON.parse(json); } catch { return { error: 'fieldsJson must be a JSON object, e.g. {"InterpolationToTarget":"Linear"}.' }; }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { error: 'fieldsJson must be a JSON OBJECT of IKTarget field names, e.g. {"BlendRadius":40}.' };
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (key === 'AxisPos') {
      return {
        error: 'AxisPos is solved, not typed: it is written by ik.target.add / _set / _solve_target together '
          + 'with the pose it belongs to. Setting it by hand is how a pose and its joint angles drift apart.',
      };
    }
    if (key === 'gripTarget') return { error: 'gripTarget is a Grip reference. Use ik.target.setGrip with targetPath and gripPath (or null to clear).' };
    if (!getFieldDescriptor('IKTarget', key)) {
      return {
        error: `"${key}" is not an IKTarget field. Known: InterpolationToTarget, SpeedToTarget, LinearSpeedToTarget, `
          + 'LinearAcceleration, EnableBlending, BlendRadius, WaitForSeconds, SetSignalDuration, TurnCorrection, '
          + 'PickAndPlace, Pick, Place, FollowInEditMode, SetSignal, WaitForSignal. '
          + 'web_component_schema("IKTarget") prints the types.',
      };
    }
    out[key] = value;
  }
  return { fields: out };
}
