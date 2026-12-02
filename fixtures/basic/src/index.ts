import { add } from "./math.js";
import { format } from "@/format.js";
import Calculator from "./math.js";

const calculator = new Calculator();
const sum = add(2, 3);

export function run(): string {
  return format(calculator.multiply(sum, 2));
}
