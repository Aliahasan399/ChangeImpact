import { keep } from "./legacy.js";

export function legacyUser(): number {
  return keep() + 1;
}
