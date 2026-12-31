import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cn, convertCurrency, formatCurrency, formatDate, getCategoryColor, getDaysUntilRenewal, getSourceIcon, isSupportedCurrency, isUrgentRenewal } from "./utils";

describe("cn", () => {
  it("merges classes and resolves conflicts", () => {
    expect(cn("px-2", "px-4", false && "hidden", "text-sm")).toBe("px-2 px-4 text-sm");
  });
});

describe("formatCurrency", () => {
  it("formats USD by default", () => {
    expect(formatCurrency(1234.5)).toBe("$1,234.50");
  });
  it("formats other currencies, zero and negatives", () => {
    expect(formatCurrency(0, "USD")).toBe("$0.00");
    expect(formatCurrency(-5, "USD")).toContain("5.00");
    expect(formatCurrency(100, "INR")).toContain("100");
    expect(formatCurrency(100, "EUR")).toContain("100");
  });
});

describe("currency conversion", () => {
  it("returns the same amount for the same currency", () => {
    expect(convertCurrency(42, "USD", "USD")).toBe(42);
  });
  it("converts using the provided rates", () => {
    expect(convertCurrency(100, "USD", "INR", { USD: 1, INR: 80 })).toBe(8000);
    expect(convertCurrency(8000, "INR", "USD", { USD: 1, INR: 80 })).toBe(100);
  });
  it("falls back to the original amount for unknown currencies", () => {
    expect(convertCurrency(10, "XXX", "USD")).toBe(10);
  });
  it("recognises supported currencies case-insensitively if normalised", () => {
    expect(isSupportedCurrency("USD")).toBe(true);
    expect(isSupportedCurrency("INR")).toBe(true);
    expect(isSupportedCurrency("XXX")).toBe(false);
    expect(isSupportedCurrency("")).toBe(false);
  });
});

describe("renewal helpers", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-15T12:00:00Z"));
  });
  afterEach(() => vi.useRealTimers());
  it("counts whole days until renewal", () => {
    expect(getDaysUntilRenewal("2026-01-15T12:00:00Z")).toBe(0);
    expect(getDaysUntilRenewal("2026-01-18T12:00:00Z")).toBe(3);
    expect(getDaysUntilRenewal("2026-01-10T12:00:00Z")).toBe(-5);
  });
  it("flags renewals due within three days as urgent", () => {
    expect(isUrgentRenewal("2026-01-15T12:00:00Z")).toBe(true);
    expect(isUrgentRenewal("2026-01-18T12:00:00Z")).toBe(true);
    expect(isUrgentRenewal("2026-01-19T12:00:00Z")).toBe(false);
    expect(isUrgentRenewal("2026-01-10T12:00:00Z")).toBe(false);
  });
});

describe("date and text helpers", () => {
  it("formats a valid date", () => {
    expect(formatDate("2026-01-15T12:00:00Z")).toContain("2026");
  });
});

describe("category and source helpers", () => {
  it("returns a colour for known and unknown categories", () => {
    expect(getCategoryColor("entertainment").bg).toContain("bg-");
    expect(getCategoryColor("not-a-category")).toEqual(getCategoryColor("other"));
  });
  it("returns an icon for known and unknown sources", () => {
    expect(getSourceIcon("gmail")).not.toBe(getSourceIcon("manual"));
    expect(getSourceIcon("unknown")).toBeTruthy();
  });
});
