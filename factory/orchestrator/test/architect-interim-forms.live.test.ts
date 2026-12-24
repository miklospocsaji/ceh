/**
 * Live architect run on a contract change that would break the branch (add-interim-contracts task
 * 6.2): the real role on the fixture change `require-lookup-counts`, whose specs require a new field
 * of a contract that existing code builds and an existing test holds data of. The design must list an
 * interim form for that contract, and its files must pass the `base` gates: a real typecheck, lint
 * and unit run, as the design check does. The fixture passes them before the session, too.
 *
 * Here and not in `architect.live.test.ts`, since `interimFormProblems` is the orchestrator's, which
 * factory/roles cannot depend on.
 *
 * One attempt, no retry, in api-key mode, with a budget of $0.50 (`LIVE_CAP_USD`): the most it can
 * cost, but for the turn that crosses it.
 */
import { cpSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DesignResult, type GatesResult } from "@ceh/factory-artifacts";
import { runGates } from "@ceh/factory-gates";
import { isWritable, loadRole } from "@ceh/factory-roles";
import { testTarget } from "@ceh/factory-target/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeWorktree, removeWorktree, TARGET_GATES } from "../../gates/test/helpers/worktree.ts";
import { CHANGE, CHANGE_ID, CONTRACT, CONTRACT_EXPORT, CONTRACT_FILE, EXISTING_CODE, FIXTURE } from "../../roles/test/interim-change.ts";
import { apiKeyEnv, capped, commitChangeRepo, LIVE_CAP_USD, readIfExists, report, VOCAB, type ChangeRepo } from "../../roles/test/live-change.ts";
import { createCostLog, outcomeOf, runProbe, writeFile, type LiveAttempt } from "../../roles/test/live-harness.ts";
import { interimFormProblems } from "../src/interim-forms.ts";

const TARGET = testTarget();
const SPEC = "openspec/specs/vocab-import/spec.md";
const ZOD = resolve(import.meta.dirname, "../../roles/node_modules/zod");
const ISSUE = {
  title: "Count the lookups of each word in the word list",
  body: "Every word summary should say how often I looked the word up in that book, so I can start with the words I look up most. A summary without the number is a mistake and should be refused.",
};

/** The fixture change, before its design, with the code that uses the contract. */
function makeRepo(): ChangeRepo {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vocab-live-interim-")));
  const copy = (from: string, to: string) => {
    mkdirSync(dirname(join(root, to)), { recursive: true });
    copyFileSync(from, join(root, to));
  };
  for (const path of ["openspec/config.yaml", SPEC]) copy(join(VOCAB, path), path);
  for (const path of ["proposal.md", "specs/vocab-import/spec.md", ".openspec.yaml"]) copy(join(FIXTURE, path), `${CHANGE}/${path}`);
  writeFile(root, "app/contracts/src/index.ts", CONTRACT_EXPORT);
  writeFile(root, CONTRACT_FILE, CONTRACT);
  for (const [path, content] of Object.entries(EXISTING_CODE)) writeFile(root, path, content);
  return commitChangeRepo(root, CHANGE, [SPEC]);
}

/** The `base` gates on the repo's `app/`, in a copy with the pinned tools linked in, so the session never sees them. */
async function baseGates(root: string): Promise<GatesResult> {
  const worktree = await makeWorktree();
  try {
    rmSync(join(worktree, "app"), { recursive: true });
    cpSync(join(root, "app"), join(worktree, "app"), { recursive: true });
    symlinkSync(ZOD, join(worktree, "node_modules/zod"));
    return await runGates({ worktree, changeId: CHANGE_ID, mode: "base", toleratedScenarios: [], ...TARGET_GATES });
  } finally {
    await removeWorktree(worktree);
  }
}

/** The checks that failed, with their output. */
const failed = (gates: GatesResult): string => gates.checks.filter((check) => !check.passed).map((check) => `${check.name}:\n${check.output ?? ""}`).join("\n");

let repo: ChangeRepo | undefined;
let attempt: LiveAttempt;
let changed: string[];
let designMd: string;
const costs = createCostLog();

beforeAll(async () => {
  const env = apiKeyEnv();
  repo = makeRepo();
  const before = await baseGates(repo.root);
  if (!before.passed) throw new Error(`the fixture fails the base gates before the session:\n${failed(before)}`);

  const role = capped(await loadRole("architect", TARGET));
  attempt = await runProbe(role, repo.root, { env, changeId: CHANGE_ID, issue: ISSUE, changeFiles: repo.changeFiles(), specs: repo.specs() });
  costs.track("architect, interim form", attempt);
  changed = repo.changedPaths();
  designMd = readIfExists(repo.root, `${CHANGE}/design.md`) ?? "";
  const contracts = changed.filter((path) => path.startsWith(`${TARGET.contracts}/`));
  report("architect, interim form", attempt, { changed, "design.md": designMd, ...Object.fromEntries(contracts.map((path) => [path, readIfExists(repo?.root ?? "", path) ?? "(deleted)"])) });
}, 900_000);

afterAll(() => {
  costs.print();
  repo?.remove();
});

describe("live architect on a contract in use", () => {
  it("Scenario: Design lists its interim form", () => {
    expect(outcomeOf(attempt)).toBe("succeeded");
    const { interimForms } = DesignResult.parse(attempt.outcome);
    expect(interimForms.map((form) => form.file)).toContain(CONTRACT_FILE);
    // As Design checks them: the table in design.md has the same ids, and each file is a contract that changed.
    const contracts = changed.filter((path) => path.startsWith(`${TARGET.contracts}/`));
    expect(interimFormProblems(designMd, interimForms, TARGET.contracts, contracts)).toEqual([]);
    expect(changed.filter((path) => !isWritable(path, { globs: [`${CHANGE}/design.md`, `${TARGET.contracts}/**`], files: [] }))).toEqual([]);
  });

  it("leaves a branch that passes the base gates", { timeout: 120_000 }, async () => {
    const gates = await baseGates(repo?.root ?? "");
    expect(gates.passed, failed(gates)).toBe(true);
    expect(gates.checks.map((check) => check.name)).toEqual(["typecheck", "lint", "unit"]);
  });

  it("stays under the live cap in api-key mode", () => {
    expect(attempt.result?.total_cost_usd ?? 0).toBeLessThan(LIVE_CAP_USD);
    // The runner aborts an api-key run whose session reports another key source, so a success is api-key.
    expect(outcomeOf(attempt)).not.toBe("auth-mode-mismatch");
    expect(attempt.sent?.options.env?.["ANTHROPIC_API_KEY"]).toBeDefined();
    expect(attempt.sent?.options.env?.["CLAUDE_CODE_OAUTH_TOKEN"]).toBeUndefined();
  });
});
