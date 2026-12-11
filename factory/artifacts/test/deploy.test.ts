// The files of a test deploy (add-test-deploy task 3.1; design.md, "Files of a deploy").
import { describe, expect, it } from "vitest";
import { DEPLOY_LOG_LIMIT, DeployInput, DeployNext, DeployOutcome } from "../src/index.ts";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";

describe("DeployNext", () => {
  it("names the current deploy by its number", () => {
    expect(DeployNext.parse({ deploy: 2 })).toEqual({ deploy: 2 });
  });

  it.each([{}, { deploy: 0 }, { deploy: 1.5 }, { deploy: "1" }, { deploy: 1, input: "deploys/x/1/input.json" }])("refuses %j", (value) => {
    expect(DeployNext.safeParse(value).success).toBe(false);
  });
});

describe("DeployInput", () => {
  const input = { target: "vocab", changeId: "add-word-lists", deploy: 1, environment: "test", branch: "test", commit: COMMIT, cloneUrl: "https://github.com/owner/vocab.git" };

  it("holds the target, the change, the deploy, its environment, the pushed commit and the clone URL", () => {
    expect(DeployInput.parse(input)).toEqual(input);
    const prod = { ...input, environment: "prod", branch: "master" };
    expect(DeployInput.parse(prod)).toEqual(prod);
  });

  it.each([
    ["a short commit", { ...input, commit: "0123456" }],
    ["a target that is not a name", { ...input, target: "../vocab" }],
    ["an unknown key, such as an account", { ...input, account: "100159507559" }],
    ["no clone URL", { ...input, cloneUrl: "" }],
    ["no environment", { ...input, environment: undefined }],
    ["an environment that is neither test nor prod", { ...input, environment: "staging" }],
  ])("refuses %s", (_name, value) => {
    expect(DeployInput.safeParse(value).success).toBe(false);
  });
});

describe("DeployOutcome", () => {
  it("is passed with a log and no reason", () => {
    expect(DeployOutcome.parse({ passed: true, log: "done" })).toEqual({ passed: true, log: "done" });
  });

  it("is failed with a reason, a detail and the log", () => {
    const outcome = { passed: false, reason: "assembly-refused", detail: "asset abc runs a command", log: "" };
    expect(DeployOutcome.parse(outcome)).toEqual(outcome);
  });

  it.each([
    ["a failed outcome without a reason", { passed: false, log: "" }],
    ["a passed outcome with a reason", { passed: true, reason: "deploy-failed", log: "" }],
    ["an unknown reason", { passed: false, reason: "smoke-failed", log: "" }],
    ["a log over the limit", { passed: true, log: "x".repeat(DEPLOY_LOG_LIMIT + 1) }],
  ])("refuses %s", (_name, value) => {
    expect(DeployOutcome.safeParse(value).success).toBe(false);
  });
});
