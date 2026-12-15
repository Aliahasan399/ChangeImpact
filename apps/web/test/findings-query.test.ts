import { describe, expect, it } from "vitest";
import {
  findingsQueryString,
  formatPercent,
  nextPageParams,
  parseFindingsParams,
  parseGraphParams,
} from "../src/lib/findings-query.js";

describe("parseFindingsParams", () => {
  it("accepts allowlisted values", () => {
    const parsed = parseFindingsParams({
      band: "high",
      classification: "direct",
      certainty: "confirmed",
      minConfidence: "0.5",
      limit: "100",
    });
    expect(parsed.band).toBe("high");
    expect(parsed.classification).toBe("direct");
    expect(parsed.certainty).toBe("confirmed");
    expect(parsed.minConfidence).toBe(0.5);
    expect(parsed.limit).toBe(100);
  });

  it("drops unknown/invalid values instead of forwarding them", () => {
    const parsed = parseFindingsParams({
      band: "severe",
      classification: "bogus",
      certainty: "maybe",
      minConfidence: "2",
      cursor: "x".repeat(5000),
      limit: "999",
    });
    expect(parsed.band).toBeUndefined();
    expect(parsed.classification).toBeUndefined();
    expect(parsed.certainty).toBeUndefined();
    expect(parsed.minConfidence).toBeUndefined();
    expect(parsed.cursor).toBeUndefined();
    expect(parsed.limit).toBe(50);
  });

  it("reports dropped invalid params and handles minConfidence edges", () => {
    expect(parseFindingsParams({ minConfidence: "0" }).minConfidence).toBe(0);
    expect(parseFindingsParams({ minConfidence: "1" }).minConfidence).toBe(1);
    const bad = parseFindingsParams({ minConfidence: "abc", band: "critcal" });
    expect(bad.minConfidence).toBeUndefined();
    expect(bad.dropped).toEqual(["band", "minConfidence"]);
    expect(
      parseFindingsParams({ cursor: "x".repeat(5000) }).dropped,
    ).toContain("cursor");
  });

  it("treats empty filter values (Any selects) as absent, not dropped", () => {
    const parsed = parseFindingsParams({
      band: "",
      classification: "",
      certainty: "",
      limit: "",
      minConfidence: "",
    });
    expect(parsed.dropped).toEqual([]);
    expect(parsed.band).toBeUndefined();
    expect(parsed.limit).toBe(50);
    expect(parseGraphParams({ depth: "" }).depth).toBe(2);
    expect(parseGraphParams({ depth: "" }).dropped).toEqual([]);
  });

  it("formats percents at rounding boundaries", () => {
    expect(formatPercent(0)).toBe("0%");
    expect(formatPercent(1)).toBe("100%");
    expect(formatPercent(0.994)).toBe("99%");
    expect(formatPercent(0.996)).toBe("100%");
  });

  it("builds a query string and preserves filters for the next page", () => {
    const params = parseFindingsParams({ band: "critical", limit: "25" });
    expect(findingsQueryString(params)).toBe("?band=critical&limit=25");
    const next = nextPageParams(params, "cursor-1");
    expect(findingsQueryString(next)).toContain("cursor=cursor-1");
    expect(findingsQueryString(next)).toContain("band=critical");
  });
});

describe("parseGraphParams", () => {
  it("defaults depth to 2 and clamps invalid input", () => {
    expect(parseGraphParams({ rootId: "f1" }).depth).toBe(2);
    expect(parseGraphParams({ rootId: "f1", depth: "9" }).depth).toBe(2);
    expect(parseGraphParams({ rootId: "f1", depth: "4" }).depth).toBe(4);
    expect(parseGraphParams({ rootId: "" }).rootId).toBeUndefined();
    expect(parseGraphParams({ rootId: "x".repeat(2000) }).rootId).toBeUndefined();
  });
});
