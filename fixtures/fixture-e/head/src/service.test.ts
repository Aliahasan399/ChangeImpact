import { describe, it, expect } from "vitest";
import { service } from "./service.js";

describe("service", () => {
  it("adds utils", () => {
    expect(service()).toBe(10);
  });
});
