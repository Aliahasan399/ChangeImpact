export const VERSION = "1.0.0";

export interface Point {
  x: number;
  y: number;
}

export type Pair = [number, number];

export enum Mode {
  Fast = "fast",
  Safe = "safe",
}

export function add(a: number, b: number): number {
  return a + b;
}

export default class Calculator {
  multiply(a: number, b: number): number {
    return a * b;
  }
}
