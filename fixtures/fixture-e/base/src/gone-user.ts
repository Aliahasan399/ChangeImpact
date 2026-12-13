import { gone, keep } from "./legacy.js";

export function goneUser(): number {
  return gone() + keep();
}
