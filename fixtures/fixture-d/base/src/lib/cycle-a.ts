import { util } from "./util.js";
import { cycleB } from "./cycle-b.js";

export function cycleA(): number {
  return util() + cycleB();
}
