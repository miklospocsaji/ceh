import { afterEach, aroundEach, beforeEach, describe, expect, it } from "vitest";

// Every limit is short, so the report of these timeouts is quick to make.
const LIMIT = 100;
const never = () => new Promise<void>(() => undefined);

it("a test that times out", never, LIMIT);

describe("beforeEach", () => {
  beforeEach(never, LIMIT);
  it("a beforeEach that times out", () => undefined);
});

describe("aroundEach", () => {
  aroundEach(async (runTest) => {
    await never();
    await runTest();
  }, LIMIT);
  it("an aroundEach that times out", () => undefined);
});

describe("afterEach", () => {
  afterEach(never, LIMIT);
  it("an afterEach that times out after a failed assertion", () => {
    expect(1 + 1).toBe(3);
  });
});

it("an app's own timeout error", () => {
  throw new Error("Request timed out in 10ms");
});

it("an app's error in the words of a test's timeout", () => {
  throw new Error("Test timed out in 10ms.");
});

it("a synchronous wait before a thrown error", () => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3 * LIMIT);
  throw new Error("not implemented");
}, LIMIT);
