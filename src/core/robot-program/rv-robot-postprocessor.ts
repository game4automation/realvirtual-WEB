// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-robot-postprocessor.ts — the abstract vendor postprocessor (plan-773
 * Phase 5, F17). Port of `RobotPostProcessor.cs`
 * (`Packages/io.realvirtual.professional/Runtime/IK/Export/`).
 *
 * Its C# header states the shape this file inherits, and it is worth repeating
 * because it is the whole architecture:
 *
 * > Mirrors the RoboDK RobotPost method set (MoveJ/MoveL/MoveC, SetTool,
 * > SetFrame, SetDigitalOutput, WaitDigitalInput, WaitTime) and adds realvirtual
 * > hooks (DisplayName, FileExtension, GetFileName, Header, Footer).
 * > … The generated output is a copy-paste text template for the target
 * > controller's program editor — NOT a complete, ready-to-run robot program.
 *
 * Everything numeric was already decided by {@link ikPathToProgram} and
 * `rv-robot-coord.ts`. A vendor below this class formats text and nothing else:
 * it never converts a frame, never scales, never solves.
 *
 * ## What this port ADDS to the C# original: the refusals of E9
 *
 * Unity cannot decline — it has no tier and no bake that can lose a tool. The
 * web has both, and plan-773 E9 says the two halves of a program are not worth
 * the same:
 *
 * > the axis-based export takes precedence over the Cartesian one … a vendor
 * > must REFUSE at `'none'` instead of formatting zeros.
 *
 * So {@link RobotPostProcessor.emit} is a gate and not just a renderer:
 *
 * | condition | verdict | why |
 * |---|---|---|
 * | `prog.refusal` already set | passed through | the licence gate / F21 already spoke |
 * | no instructions | refused (`angles`) | an empty file is worse than a sentence |
 * | any `AnglesSource === 'none'` | refused (`angles`) | zeros are a valid-LOOKING joint vector and would drive a real robot home |
 * | Cartesian mode, `FkCheck` not `'ok'` | refused (`toolchain`) | a Cartesian pose is only as good as the tool chain (plan-772: 239.90 mm) |
 * | Cartesian mode, `FkCheck === null` | allowed | no producer claim at all — a hand-built program, e.g. a vendor test |
 *
 * `AnglesSource === 'baked'` is NOT a refusal: those are the angles the file
 * itself carries, the converter already warned about them per waypoint, and
 * refusing them would make a legacy model unexportable rather than cautious.
 *
 * ## Why `emit()` and not `generate()` is the public entry
 *
 * KUKA emits two files (`.src` + `.dat`, Phase 6), so the file list — not the
 * string — is the vendor's output. `generate()` stays the single-buffer default
 * that most vendors fill, exactly as in C#.
 */

import {
  ROBOT_PROGRAM_DISCLAIMER,
  type RobotMoveInstruction,
  type RobotInstruction,
  type RobotSignalRef,
  type RobotToolPose,
  isRobotMoveInstruction,
  type RobotProgram,
  type RobotProgramRefusal,
} from './rv-robot-program';
import { checkRobotProgram } from './rv-robot-program-gate';
import type { RobotIoMap } from './rv-robot-io-map';

// Phase 1b supersedes the historical mode-only rows in the module header:
// the common gate checks every Cartesian motion, including LIN in axis mode
// and subprograms. Fixtures without an FK claim pass with a program warning.

/**
 * One generated output artifact. Most vendors emit a single file; KUKA emits
 * two (`.src` + `.dat`). Port of the `RobotExportFile` struct.
 */
export interface RobotExportFile {
  /** File name including extension. */
  fileName: string;
  /** Full text content. */
  content: string;
}

/** What {@link RobotPostProcessor.emit} answers — files, or a reason. */
export type RobotExportResult =
  | {
    ok: true;
    /** The vendor's human-readable name, e.g. `ABB RAPID`. */
    vendor: string;
    /** True when joint moves were emitted, false for the Cartesian form. */
    axisBased: boolean;
    files: RobotExportFile[];
    /** The program's warnings plus anything the vendor added while formatting. */
    warnings: string[];
    /** {@link ROBOT_PROGRAM_DISCLAIMER}, verbatim — never reworded. */
    disclaimer: string;
  }
  | {
    ok: false;
    vendor: string;
    axisBased: boolean;
    refusal: RobotProgramRefusal;
    warnings: string[];
  };

/**
 * Invariant-culture float formatter, three decimals, trailing zeros stripped —
 * the web's `v.ToString("0.###", CultureInfo.InvariantCulture)`.
 *
 * The invariant part is not decoration: a German locale would write `1,5`, and
 * `MoveAbsJ [[1,5, …]]` is a syntax error in RAPID, not a rounding difference.
 * `toFixed` is already locale-independent, which is exactly why it is used here
 * rather than `toLocaleString`.
 *
 * `-0` is normalised to `0`: C# prints `0` for it, and a `-0` in a joint vector
 * reads like a sign that was meant.
 */
export function fmtInvariant(v: number): string {
  if (!Number.isFinite(v)) return '0';
  const s = v.toFixed(3).replace(/\.?0+$/, '');
  if (s === '' || s === '-' || /^-0$/.test(s)) return '0';
  return s;
}

/**
 * Abstract base of every vendor postprocessor — port of `RobotPostProcessor`.
 *
 * A vendor overrides only the hooks it needs. The naming follows the house
 * convention (camelCase members) rather than C#'s PascalCase: unlike
 * `RobotProgram`, this class is not a data shape whose field names have to
 * survive a mechanical comparison — it is behaviour, and the names are read by
 * TypeScript readers only.
 */
export abstract class RobotPostProcessor {
  /** `ABB RAPID`, `SEW MOVI-C (.srlprg)`, … */
  abstract readonly displayName: string;
  /** `.mod`, `.src`, `.ls`, `.srlprg` — including the dot. */
  abstract readonly fileExtension: string;

  /** Sanitize the program name to a vendor-legal identifier. */
  abstract getFileName(prog: RobotProgram): string;

  /**
   * true => joint moves (MoveAbsJ / PTP_J); false => Cartesian.
   *
   * Default true, and that default is plan-773 E9 rather than taste: joint
   * angles go into the file as they were solved, while a Cartesian pose carries
   * the whole tool chain with it.
   */
  axisBased = true;
  /** Optional CONNECT boundary resolver; absent retains legacy vendor formatting. */
  ioMap?: RobotIoMap;

  /** Output buffer vendors append to for the single-file default. */
  protected readonly lines: string[] = [];

  protected addLine(line = ''): void {
    this.lines.push(line);
  }

  /** Clear the buffer — `ResetOutput()`. */
  resetOutput(): void {
    this.lines.length = 0;
  }

  /** The buffer as text, one trailing newline per line (C# `AppendLine`). */
  protected buffer(): string {
    return this.lines.length === 0 ? '' : `${this.lines.join('\n')}\n`;
  }

  /** Shared invariant formatter — `Fmt`. */
  protected fmt(v: number): string {
    return fmtInvariant(v);
  }

  /** The program being generated; set by {@link generate}. */
  protected program: RobotProgram | null = null;

  /** Warnings the VENDOR added while formatting (the program is not mutated). */
  protected readonly vendorWarnings: string[] = [];

  /** Record a warning without touching the (shared, transient) program. */
  protected warn(message: string): void {
    this.vendorWarnings.push(message);
  }

  // ── Program structure hooks ──
  /** MODULE/PROC, DEF, /PROG … */
  protected header(_prog: RobotProgram): void { /* vendors override */ }
  /** ENDPROC ENDMODULE, END, /END … */
  protected footer(_prog: RobotProgram): void { /* vendors override */ }

  // ── RoboDK-mirrored motion / IO primitives ──
  /** Joint move (MoveAbsJ / PTP / J P[n]). */
  protected moveJ(_m: RobotMoveInstruction): void { /* vendors override */ }
  /** Linear move (MoveL / LIN / L P[n]). */
  protected moveL(_m: RobotMoveInstruction): void { /* vendors override */ }

  /**
   * Circular move. `ikPathToProgram` produces arc blends internally (LIN→LIN)
   * and does NOT expose MoveC waypoints, so the default converter never calls
   * this. Vendors may override.
   */
  protected moveC(_via: RobotMoveInstruction, _to: RobotMoveInstruction): void {
    this.warn(`${this.displayName}: MoveC not produced by converter.`);
  }

  /** `$TOOL` / tooldata / UTOOL. */
  protected setTool(_prog: RobotProgram): void { /* vendors override */ }
  /** `$BASE` / `\WObj` / UFRAME. */
  protected setFrame(_prog: RobotProgram): void { /* vendors override */ }
  /** Full checked flange->TCP pose; legacy ABB/SEW retain their calibrated tool. */
  protected setToolPose(_pose: RobotToolPose): void { /* vendors override */ }
  protected selectFrame(_move: RobotMoveInstruction): void { /* vendors override */ }
  protected callSubprogram(name: string): void {
    this.warn(`${this.displayName}: Call "${name}" is unsupported; no call was emitted.`);
  }
  protected beginSubprogram(name: string): boolean {
    this.warn(`${this.displayName}: subprogram "${name}" is unsupported; its body was not emitted.`);
    return false;
  }
  protected endSubprogram(_name: string): void { /* vendors override */ }
  /** Actual motion representation, also used by the common Cartesian gate. */
  protected emitsCartesian(move: RobotMoveInstruction): boolean {
    return move.MoveType === 'LIN' || !this.axisBased;
  }
  /** New vendors require a measured tool even for hand-built Cartesian fixtures. */
  protected requiresCheckedToolPose = false;
  /** SetDO / `$OUT[]=TRUE` / `DO[]=ON`. */
  protected setDigitalOutput(_signal: string, _value: boolean): void { /* vendors override */ }
  /** WaitDI / `WAIT FOR $IN[]` / `WAIT DI[]`. */
  protected waitDigitalInput(_signal: string, _value: boolean): void { /* vendors override */ }
  /** WaitTime / WAIT SEC / WAIT (sec). */
  protected waitTime(_seconds: number): void { /* vendors override */ }
  /** Optional operator comment / TPMSG. */
  protected runMessage(_msg: string): void { /* vendors override */ }

  /**
   * Emits the side effects attached to a move (gripper / set signal / dwell /
   * wait signal), in the order they execute at the target. Shared by all
   * vendors — the order is a behavioural contract, not a formatting choice.
   */
  protected emitSideEffects(m: RobotMoveInstruction): void {
    if (m.PickPlaceSignalName) this.emitSignalAddress(m.PickPlaceSignalName, m.PickPlaceSignalValue, 'output');
    if (m.SetSignalName) this.emitSignalAddress(m.SetSignalName, m.SetSignalValue, 'output');
    if (m.DwellSec > 0) this.waitTime(m.DwellSec);
    if (m.WaitSignalName) this.emitSignalAddress(m.WaitSignalName, m.WaitSignalValue, 'input');
  }

  private emitSignalAddress(address: string, value: boolean, direction: 'input' | 'output'): void {
    if (!this.ioMap) {
      if (direction === 'output') this.setDigitalOutput(address, value);
      else this.waitDigitalInput(address, value);
      return;
    }
    this.emitSignal(this.ioMap.resolveSignal(address, direction), value, direction);
  }

  protected emitSignal(signal: RobotSignalRef, value: boolean, direction: 'input' | 'output'): void {
    if (!signal.Resolved) this.warn(`${this.displayName}: ${direction} "${signal.Name}" has no CONNECT IO mapping; placeholder emitted.`);
    if (direction === 'output') this.setDigitalOutput(signal.Name, value);
    else this.waitDigitalInput(signal.Name, value);
  }

  /** Dispatch keeps side effects in order and accepts motions without Kind. */
  protected emitInstruction(m: RobotInstruction): void {
    if (isRobotMoveInstruction(m)) {
      this.selectFrame(m);
      if (m.MoveType === 'LIN') this.moveL(m);
      else this.moveJ(m); // PTP + PTPUnsynced
      this.emitSideEffects(m);
      return;
    }
    switch (m.Kind) {
      case 'SetOutput': this.emitSignal(m.Signal, m.Value, 'output'); break;
      case 'WaitInput': this.emitSignal(m.Signal, m.Value, 'input'); break;
      case 'Dwell': this.waitTime(m.Seconds); break;
      case 'Call': this.callSubprogram(m.Subprogram); break;
    }
  }

  protected emitSubprograms(prog: RobotProgram): void {
    for (const sub of prog.Subprograms ?? []) {
      if (!this.beginSubprogram(sub.Name)) continue;
      for (const instruction of sub.Instructions) this.emitInstruction(instruction);
      this.endSubprogram(sub.Name);
    }
  }

  /**
   * Default sequential generation into a single buffer. Vendors with a split
   * layout (ABB consts vs. proc, KUKA `.src` vs `.dat`) override this.
   */
  generate(prog: RobotProgram): string {
    this.program = prog;
    this.resetOutput();
    this.header(prog);
    this.setTool(prog);
    if (prog.ToolPose) this.setToolPose(prog.ToolPose);
    this.setFrame(prog);
    for (const m of prog.Instructions) {
      this.emitInstruction(m);
    }
    this.emitSubprograms(prog);
    this.footer(prog);
    return this.buffer();
  }

  /**
   * Produce the file(s) — the public entry, and the E9 gate (see the header).
   *
   * Vendors override {@link emitFiles}, never this: the refusals must not be
   * something a vendor can forget to call.
   */
  emit(prog: RobotProgram): RobotExportResult {
    this.vendorWarnings.length = 0;
    this.ioMap?.resetWarnings?.();
    const refusal = this.refuse(prog);
    if (refusal) {
      return {
        ok: false,
        vendor: this.displayName,
        axisBased: this.axisBased,
        refusal,
        warnings: [...new Set([...prog.Warnings, ...this.vendorWarnings, ...(this.ioMap?.warnings ?? [])])],
      };
    }
    const files = this.emitFiles(this.withStandstillBarriers(prog));
    return {
      ok: true,
      vendor: this.displayName,
      axisBased: this.axisBased,
      files,
      warnings: [...new Set([...prog.Warnings, ...this.vendorWarnings, ...(this.ioMap?.warnings ?? [])])],
      disclaimer: ROBOT_PROGRAM_DISCLAIMER,
    };
  }

  /**
   * All generated files. Default = one file from {@link generate}; KUKA
   * overrides to add the `.dat` (Phase 6). Port of `Emit`.
   */
  protected emitFiles(prog: RobotProgram): RobotExportFile[] {
    return [{ fileName: this.getFileName(prog) + this.fileExtension, content: this.generate(prog) }];
  }

  /** Stop at target-bound actions without changing the source or plain blends. */
  protected withStandstillBarriers(prog: RobotProgram): RobotProgram {
    const firstEffect = (instructions: RobotInstruction[], seen = new Set<string>()): 'action' | 'motion' | 'empty' => {
      for (const m of instructions) {
        if (isRobotMoveInstruction(m)) return 'motion';
        if (m.Kind !== 'Call') return 'action';
        if (seen.has(m.Subprogram)) return 'action';
        const sub = prog.Subprograms?.find(s => s.Name === m.Subprogram);
        const effect = firstEffect(sub?.Instructions ?? [], new Set([...seen, m.Subprogram]));
        if (effect !== 'empty') return effect;
      }
      return 'empty';
    };
    // An action after a Call also stops the called routine's final move.
    // Propagate through tail calls without expanding or executing any body.
    const stopOnReturn = new Set<string>();
    const scopes = [{ Name: 'main', Instructions: prog.Instructions, Root: true },
      ...(prog.Subprograms ?? []).map(s => ({ ...s, Root: false }))];
    let changed = true;
    while (changed) {
      changed = false;
      for (const scope of scopes) scope.Instructions.forEach((m, i) => {
        if (isRobotMoveInstruction(m) || m.Kind !== 'Call' || stopOnReturn.has(m.Subprogram)) return;
        const next = firstEffect(scope.Instructions.slice(i + 1));
        if (next === 'action' || next === 'empty' && !scope.Root && stopOnReturn.has(scope.Name)) {
          stopOnReturn.add(m.Subprogram); changed = true;
        }
      });
    }
    const prepare = (instructions: RobotInstruction[], scope: string, stopAtEnd = false): RobotInstruction[] => instructions.map((m, i) => {
      if (!isRobotMoveInstruction(m) || !m.EnableBlending || m.BlendRadiusMm <= 0) return m;
      const next = firstEffect(instructions.slice(i + 1));
      if (!(m.DwellSec > 0 || m.WaitSignalName || m.SetSignalName || m.PickPlaceSignalName
        || next === 'action' || next === 'empty' && stopAtEnd)) return m;
      this.warn(`${this.displayName}: stand-still barrier at ${scope}[${i}] ${m.Comment || '(unnamed)'}; blend radius forced to 0 before target-bound action.`);
      return { ...m, EnableBlending: false, BlendRadiusMm: 0 };
    });
    return { ...prog, Instructions: prepare(prog.Instructions, 'main'),
      Subprograms: prog.Subprograms?.map(s => ({ ...s, Instructions: prepare(s.Instructions, s.Name, stopOnReturn.has(s.Name)) })) };
  }

  /**
   * The E9 preconditions, in the order a reader cares about them. A vendor may
   * TIGHTEN this (call `super.refuse` first), never skip it.
   */
  protected refuse(prog: RobotProgram): RobotProgramRefusal | null {
    // The licence gate (E3) and the F21 FK check already spoke — pass their
    // sentence through rather than restating it in vendor words.
    return checkRobotProgram(prog, {
      axisBased: this.axisBased, vendor: this.displayName,
      emitsCartesian: move => this.emitsCartesian(move),
      requireCheckedToolPose: this.requiresCheckedToolPose,
    });
  }
}
