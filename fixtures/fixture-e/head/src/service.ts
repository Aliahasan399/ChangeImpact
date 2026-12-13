import { util } from "./lib/util.js";

export function service(): number {
  return util(1, 2) + util(3, 4);
}
