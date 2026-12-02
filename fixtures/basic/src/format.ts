import { VERSION } from "./math.js";

export function format(value: number): string {
  return `${VERSION}:${value}`;
}
