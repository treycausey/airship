// Build-number policy (plan R2): dotted-integer tuples; anything else is refused.
import { expect, test } from "bun:test";
import { compareBuilds, maxBuild, parseBuild } from "../src/version.ts";

test("build numbers compare as dotted-integer tuples", () => {
  expect(compareBuilds("0.1.0", "0.1.1")).toBe(-1);
  expect(compareBuilds("0.1.1", "2")).toBe(-1);
  expect(compareBuilds("10", "9")).toBe(1); // not string order
  expect(compareBuilds("178", "178")).toBe(0);
  expect(compareBuilds("1", "1.0")).toBe(0);
  expect(maxBuild(["9", "771", "abc", "10"])).toBe("771");
});

test("non-numeric build numbers do not parse", () => {
  for (const bad of ["abc", "1.0b2", "", "1..2", "v3", "1.2.", " "]) expect(parseBuild(bad)).toBeNull();
  expect(() => compareBuilds("abc", "1")).toThrow();
});
