import { describe, expect, it } from "vitest";
import { run } from "./index.js";

describe("run", () => {
  it("formats the result", () => {
    expect(run()).toBe("1.0.0:10");
  });
});
