export function add(a: number, b: number, c: number): number {
  return a + b;
}

export function mul(a: number, b: number): number {
  return a * b + 1;
}

export function spacerA(): number {
  return 0;
}

export function spacerB(): number {
  return 0;
}

function keepExport(): number {
  return 1;
}

export function commented(): number {
  // the answer
  return 42;
}

export function added(x: number): number {
  return x + 1;
}
