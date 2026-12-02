import { helper, libValue, type LibShape } from "@fixture/lib";

export function main(): LibShape {
  return { id: `${libValue()}-${helper()}` };
}
