import { describe, expect, it } from "vitest";

import {
  clampContextWindowTokens,
  formatContextWindowAsKDraft,
  parseContextWindowInputK,
} from "../src/chat-input-toolbar/ContextWindowOverrideControl.js";

describe("parseContextWindowInputK", () => {
  it("accepts integer thousands in range", () => {
    expect(parseContextWindowInputK("128")).toEqual({ kind: "value", tokens: 128_000 });
    expect(parseContextWindowInputK("1")).toEqual({ kind: "value", tokens: 1_000 });
    expect(parseContextWindowInputK("10000")).toEqual({ kind: "value", tokens: 10_000_000 });
  });

  it("trims surrounding whitespace", () => {
    expect(parseContextWindowInputK(" 200 ")).toEqual({ kind: "value", tokens: 200_000 });
  });

  it("rejects decimals, out-of-range and non-numeric input", () => {
    expect(parseContextWindowInputK("")).toEqual({ kind: "invalid" });
    expect(parseContextWindowInputK("0")).toEqual({ kind: "invalid" });
    expect(parseContextWindowInputK("0.5")).toEqual({ kind: "invalid" });
    expect(parseContextWindowInputK("1.5")).toEqual({ kind: "invalid" });
    expect(parseContextWindowInputK("10001")).toEqual({ kind: "invalid" });
    expect(parseContextWindowInputK("abc")).toEqual({ kind: "invalid" });
    expect(parseContextWindowInputK("-10")).toEqual({ kind: "invalid" });
  });
});

describe("clampContextWindowTokens", () => {
  it("keeps in-range values", () => {
    expect(clampContextWindowTokens(210_000)).toBe(210_000);
  });

  it("clamps to the supported bounds", () => {
    expect(clampContextWindowTokens(0)).toBe(1_000);
    expect(clampContextWindowTokens(999)).toBe(1_000);
    expect(clampContextWindowTokens(10_000_001)).toBe(10_000_000);
    expect(clampContextWindowTokens(Number.NaN)).toBe(1_000);
  });

  it("floors fractional values", () => {
    expect(clampContextWindowTokens(199_999.9)).toBe(199_999);
  });
});

describe("formatContextWindowAsKDraft", () => {
  it("renders thousands of tokens rounded", () => {
    expect(formatContextWindowAsKDraft(200_000)).toBe("200");
    expect(formatContextWindowAsKDraft(199_600)).toBe("200");
  });

  it("renders an empty draft for unknown or invalid windows", () => {
    expect(formatContextWindowAsKDraft(null)).toBe("");
    expect(formatContextWindowAsKDraft(0)).toBe("");
    expect(formatContextWindowAsKDraft(Number.NaN)).toBe("");
  });
});
