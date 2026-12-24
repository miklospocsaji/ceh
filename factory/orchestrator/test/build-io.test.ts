// add-contract-tasks task 1.1: which gates follow a build role, for the build container and the fake runner alike.
import { describe, expect, it } from "vitest";
import { buildGateMode, designCheckPrefix, isContractTask, nextDesignCheckKey, parseNextDesignCheck } from "../src/build-io.ts";

describe("buildGateMode", () => {
  it("runs red after the test author and green after the implementer, and green after the test author of a task with no source files", () => {
    const task = { files: ["app/domain/src/count.ts"] };
    const contract = { files: [] };
    expect(isContractTask(task)).toBe(false);
    expect(isContractTask(contract)).toBe(true);
    expect(buildGateMode("test-author", task)).toBe("red");
    expect(buildGateMode("implementer", task)).toBe("green");
    expect(buildGateMode("test-author", contract)).toBe("green");
    expect(buildGateMode("implementer", contract)).toBe("green");
    expect(buildGateMode("reviewer", task)).toBeUndefined();
  });
});

// add-interim-contracts, decision 6: the pointer to a design check's input.
describe("parseNextDesignCheck", () => {
  const input = `${designCheckPrefix("add-sample", 2)}/input.json`;

  it("reads a check's input key", () => {
    expect(nextDesignCheckKey(60)).toBe("work-items/design-checks/60/next.json");
    expect(parseNextDesignCheck(JSON.stringify({ input }))).toEqual({ input: "work-items/add-sample/design/check/2/input.json" });
  });

  it.each([
    ["no JSON", "{"],
    ["a list", "[]"],
    ["no input", "{}"],
    ["another key", JSON.stringify({ input, role: "implementer" })],
    ["a build's input", JSON.stringify({ input: "work-items/add-sample/tasks/1.1/implementer/1/input.json" })],
    ["a path that leaves the check", JSON.stringify({ input: "work-items/add-sample/design/check/../../input.json" })],
  ])("refuses %s", (_label, raw) => {
    expect(() => parseNextDesignCheck(raw)).toThrow(/next\.json/);
  });
});
