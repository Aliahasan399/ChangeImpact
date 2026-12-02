import type { AnalysisGap, GapCode } from "@changeimpact/core";

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export class GapStore {
  readonly #gaps = new Map<string, AnalysisGap>();
  readonly #max: number;
  #dropped = 0;

  constructor(max = 2_000) {
    this.#max = max;
  }

  add(
    code: GapCode,
    detail: string,
    filePath?: string,
    count = 1,
  ): void {
    const key = `${code}\u0000${filePath ?? ""}\u0000${detail}`;
    const existing = this.#gaps.get(key);
    if (existing !== undefined) {
      existing.count += count;
      return;
    }
    if (this.#gaps.size >= this.#max) {
      this.#dropped += count;
      return;
    }
    this.#gaps.set(
      key,
      filePath === undefined
        ? { code, detail, count }
        : { code, detail, count, filePath },
    );
  }

  values(): AnalysisGap[] {
    const gaps = [...this.#gaps.values()];
    if (this.#dropped > 0) {
      gaps.push({
        code: "gap-limit",
        detail: "Additional analyzer gaps were omitted after the gap limit was reached.",
        count: this.#dropped,
      });
    }
    return gaps.sort((a, b) => {
      const aPath = a.filePath ?? "";
      const bPath = b.filePath ?? "";
      return (
        compareCodeUnits(a.code, b.code) ||
        compareCodeUnits(aPath, bPath) ||
        compareCodeUnits(a.detail, b.detail)
      );
    });
  }
}
