import { describe, expect, it } from "vitest";
import { systemColorHex } from "../src/main/systemColor";

describe("systemColorHex", () => {
  it("reads getAccentColor's rrggbbaa", () => {
    expect(systemColorHex("6E90F7FF", "#007aff")).toBe("#6e90f7");
  });

  it("reads getColor's #rrggbbaa and #rrggbb", () => {
    expect(systemColorHex("#5f7bdfff", "#0064e1")).toBe("#5f7bdf");
    expect(systemColorHex("#5f7bdf", "#0064e1")).toBe("#5f7bdf");
  });

  it("falls back when the colour can't be read", () => {
    expect(systemColorHex(undefined, "#0064e1")).toBe("#0064e1");
    expect(systemColorHex("", "#0064e1")).toBe("#0064e1");
    expect(systemColorHex("#12345", "#0064e1")).toBe("#0064e1");
    expect(systemColorHex("not a colour", "#0064e1")).toBe("#0064e1");
  });
});
