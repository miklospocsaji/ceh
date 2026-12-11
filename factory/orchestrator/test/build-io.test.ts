// add-contract-tasks task 1.1: which gates follow a build role, for the build container and the fake runner alike.
import { describe, expect, it } from "vitest";
import { buildGateMode, isContractTask } from "../src/build-io.ts";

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
