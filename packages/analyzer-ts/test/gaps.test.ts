import { describe, expect, it } from "vitest";
import { GapStore } from "../src/gaps.js";

describe("GapStore", () => {
  it("reports dropped gaps instead of silently truncating", () => {
    const store = new GapStore(2);
    store.add("parse-error", "one", "a.ts");
    store.add("parse-error", "two", "b.ts");
    store.add("parse-error", "three", "c.ts");

    const gaps = store.values();
    expect(gaps).toHaveLength(3);
    expect(gaps).toContainEqual(
      expect.objectContaining({ code: "gap-limit", count: 1 }),
    );
  });

  it("aggregates duplicate gaps deterministically", () => {
    const store = new GapStore();
    store.add("unsupported-file", "same", undefined, 2);
    store.add("unsupported-file", "same", undefined, 3);

    expect(store.values()).toEqual([
      { code: "unsupported-file", detail: "same", count: 5 },
    ]);
  });
});
