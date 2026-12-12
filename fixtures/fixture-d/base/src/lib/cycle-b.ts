import { cycleA } from "./cycle-a.js";

export function cycleB(): number {
  return cycleA();
}
