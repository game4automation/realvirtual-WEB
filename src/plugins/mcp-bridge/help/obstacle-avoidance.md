# Robot avoids an obstacle (PLC-driven cell)

> Dotted names are registry commands: run them with `web_execute(command="<id>", args={…})`,
> read-only ones with `web_query`. You find the path; no planner does. Check, then measure.

Use this when a robot cell runs a PLCopen ST program (MotionGroup) and something blocks a move.
The program must offer optional shared points (writable `VAR_GLOBAL` arrays the program uses only
when set). In the UR10e packing demo these are `VIA_TO_SLOT_1`/`_2` (pick -> carton) and
`VIA_TO_PICK_1`/`_2` (carton -> pick) in the PLC library `GVL_Via`: all zero = direct move.

1. **Find the hit.** `collision.status` lists colliding pairs. Note which move was active
   (`motion.group.targets` names the moves) and the obstacle's size and place (`web_node_bounds`).
2. **Check the current cycle.** `motion.path.check {groupPath, moves:[…]}` with the program's
   moves reproduces the hit offline (`hits[]`, `collisionFree:false`).
3. **Propose a clearance point** above or beside the obstacle: at least 150 mm between the
   obstacle top and the lowest tool part, reachable, same tool orientation as the neighbours.
4. **Check BOTH legs.** An obstacle on the way to the carton usually blocks the way back too,
   because the direct return retraces the same joint path. Put the point on the outgoing AND the
   return leg (`VIA_TO_SLOT_1` and `VIA_TO_PICK_1`), unless the check shows the return is clear.
5. **Compare candidates cheaply first:** `sampleDeg:5, sampleMm:25` for many candidates, then the
   2-3 best (lowest `totalDurationSec`, only `comparable:true`) with the defaults.
6. **Bind the clearance points.** Use a separate plain point node in the project for each leg.
   Position each node at the checked pose and give it a `MotionTarget` binding with
   `ik.target.setPlcName {target:"<point address>", group:"<MotionGroup address>", variable:"VIA_TO_SLOT_1"}`.
   Use `VIA_TO_PICK_1` for the return point. Keep these nodes free of `IKTarget` components.
7. **Check what the PLC will get:** `motion.path.check` with `{type:"ptp", point:"VIA_TO_SLOT_1"}`
   in place of a pose checks the bound point itself (`pointFrame` says which frame was used).
8. **Measure for real.** Sampled checks miss short clips (2 degree steps are ~35 mm at a long arm)
   and do not see blended corners. `collision.reset`, run a full cycle, then `collision.status`
   must stay 0. Cycle time = time between two rises of the parts counter, averaged over 3 cycles
   (`rCycleTime` in the demo is written before the lift and is not the cycle).
9. **Keep the fastest clean variant.** Remove unused bindings with
   `ik.target.setPlcName {target:"<point address>", variable:""}`. The PLC keeps the last
   array values until its next cold start.

Not available: automatic path planning, self-collision, robot against robot, rail (external axis)
groups (`motion.path.check` refuses them). Report the residual risk honestly: sampled, not swept.
