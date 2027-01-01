/**
 * The work item's state machine (add-cloud-proposal-run task 3.2, add-build-loop task 4.3):
 * `definition()` is pure ASL, run here by the simulator in asl-simulator.ts with the real JSONata
 * library and scripted worker and build outcomes, shaped as the spike of task 3.1 measured them.
 * No AWS.
 */
import { describe, expect, it } from "vitest";
import { ENTRIES } from "../src/entries.ts";
import { WORKER_EXIT } from "../src/exit-codes.ts";
import {
  CHECK_QA_TIMEOUT_SECONDS,
  definition,
  DEPLOY_TIMEOUT_SECONDS,
  DEPLOY_WAIT_SECONDS,
  QA_TIMEOUT_SECONDS,
  MERGE_WAIT_SECONDS,
  REVIEW_TIMEOUT_SECONDS,
  SYNTH_TIMEOUT_SECONDS,
  TRIAGE_TIMEOUT_SECONDS,
  type WorkerTaskConfig,
} from "../src/state-machine.ts";
import { RUN_TASK_SYNC, RUN_TASK_WAIT_FOR_TOKEN, simulate, type Simulation, type TaskCall, type TaskOutcome } from "./asl-simulator.ts";

const CONFIG: WorkerTaskConfig = {
  cluster: "arn:aws:ecs:eu-central-1:123456789012:cluster/factory",
  taskDefinition: "FactoryWorker",
  subnets: ["subnet-0aaa", "subnet-0bbb"],
  securityGroup: "sg-0worker",
  container: "worker",
  build: { taskDefinition: "FactoryBuild", securityGroup: "sg-0build", container: "build" },
  synth: { taskDefinition: "FactorySynth", securityGroup: "sg-0build", container: "synth" },
  deployer: { taskDefinition: "FactoryDeployer", securityGroup: "sg-0build", container: "deployer" },
  qa: { taskDefinition: "FactoryQa", securityGroup: "sg-0build", container: "qa" },
};
const EXECUTION = "arn:aws:states:eu-central-1:123456789012:execution:factory-work-item:issue-12-5f0c";
const ISSUE = 12;
const INPUT = { issueNumber: ISSUE };
const CHANGE_ID = "add-import-kindle-vocab-db";
const PLANNED = { exitCode: 0, changeId: CHANGE_ID, tasks: ["1.1", "1.2"] };
/** Review's answer when it approves: exit 0, no tasks. */
const APPROVED_REVIEW = { exitCode: 0, tasks: [] };
/** CheckQA's answer on a clean report: exit 0, no tasks. */
const CLEAN_QA = { exitCode: 0, tasks: [] };
const REVIEW = ["review", "--issue", String(ISSUE)];
const OPEN_PR = ["open-pr", "--issue", String(ISSUE)];
/** After OpenPullRequest: the deploy to test, when every step passes (add-test-deploy). */
const TO_TEST = [
  ["acquire-test", "--issue", String(ISSUE)],
  ["prepare-test", "--issue", String(ISSUE)],
  ["--change", CHANGE_ID],
  ["--change", CHANGE_ID],
  ["check-test", "--issue", String(ISSUE)],
  // QA (add-qa-explorer): the QA task, then CheckQA.
  ["--change", CHANGE_ID],
  ["check-qa", "--issue", String(ISSUE)],
];
const TEST_KINDS = ["acquire-test", "prepare-test", "synth", "deploy", "check-test", "qa", "check-qa"];
const RELEASE_KINDS = ["await-acceptance", "archive", "merge", "prepare-prod", "synth", "deploy", "check-prod"];
/** After a clean QA report: acceptance, then the release, when every step passes (add-acceptance-release). */
const TO_RELEASE = [
  ["await-acceptance", "--issue", String(ISSUE)],
  ["archive", "--issue", String(ISSUE)],
  ["merge", "--issue", String(ISSUE)],
  ["prepare-prod", "--issue", String(ISSUE)],
  ["--change", CHANGE_ID],
  ["--change", CHANGE_ID],
  ["check-prod", "--issue", String(ISSUE)],
];

/**
 * The tasks the definition runs, as their command's first word; the design approval's
 * `await-approval --kind design` is `await-design-approval`.
 */
type TaskKind =
  | "adopt"
  | "intake"
  | "proposal"
  | "await-approval"
  | "approved"
  | "design"
  | "await-design-approval"
  | "plan"
  | "step"
  | "build"
  | "review"
  | "open-pr"
  | "acquire-test"
  | "prepare-test"
  | "synth"
  | "deploy"
  | "check-test"
  | "qa"
  | "check-qa"
  | "await-acceptance"
  | "triage"
  | "archive"
  | "merge"
  | "prepare-prod"
  | "check-prod"
  | "escalate";

function kindOf(call: TaskCall): string {
  // The synth and deployer tasks' commands are only `--change <id>`: their task definition names them.
  if (call.arguments["TaskDefinition"] === "FactorySynth") return "synth";
  if (call.arguments["TaskDefinition"] === "FactoryDeployer") return "deploy";
  if (call.arguments["TaskDefinition"] === "FactoryQa") return "qa";
  const [first] = call.command;
  if (first === "await-approval" && call.command.includes("design")) return "await-design-approval";
  if (first === "intake" && call.command.includes("--resume")) return "adopt";
  return first ?? "";
}

/**
 * Runs the definition with each task's outcomes, in order. A task with no outcome left exits 0
 * (`.sync`), is approved (`.waitForTaskToken`), for Plan returns PLANNED, and for Review approves.
 */
async function run(script: Partial<Record<TaskKind, TaskOutcome[]>> = {}, input: unknown = INPUT): Promise<Simulation> {
  const queues = Object.fromEntries(Object.entries(script).map(([kind, outcomes]) => [kind, [...outcomes]])) as Partial<Record<string, TaskOutcome[]>>;
  return simulate(definition(CONFIG), input, {
    executionArn: EXECUTION,
    onTask: (call: TaskCall) => {
      const kind = kindOf(call);
      const next = queues[kind]?.shift();
      if (next !== undefined) return next;
      if (kind === "plan") return { success: PLANNED };
      if (kind === "review") return { success: APPROVED_REVIEW };
      if (kind === "check-qa") return { success: CLEAN_QA };
      return call.resource === RUN_TASK_WAIT_FOR_TOKEN ? { success: {} } : { exit: 0 };
    },
  });
}

const issue = ["--issue", String(ISSUE)];
const commands = (simulation: Simulation) => simulation.tasks.map((task) => task.command);
const kinds = (simulation: Simulation) => simulation.tasks.map(kindOf);
const crashes: [string, TaskOutcome][] = [
  ["exits 1", { exit: 1 }],
  ["never starts", { notStarted: true }],
  ["cannot be run", { ecsError: "Rate exceeded (Service: AmazonECS; Status Code: 400; Error Code: ThrottlingException)" }],
];

const INTAKE = ["intake", ...issue, "--execution", EXECUTION];
const step = (task: string) => ["step", ...issue, "--task", task];
const build = (task: string) => ["build", "--change", CHANGE_ID, "--task", task];
const CHECK_DESIGN = ["build", ...issue, "--design"];
/** Up to Approved, as every route after Proposal starts. */
const UP_TO_APPROVED = [INTAKE, ["proposal", ...issue], ["await-approval", ...issue], ["approved", ...issue]];

type States = Record<string, Record<string, unknown>>;

/** Every state of the definition, the Map's item processor's included, by name. */
function allStates(): States {
  const asl = definition(CONFIG) as unknown as { States: States };
  const states: States = { ...asl.States };
  for (const state of Object.values(asl.States)) {
    const processor = state["ItemProcessor"] as { States?: States } | undefined;
    Object.assign(states, processor?.States ?? {});
  }
  return states;
}

describe("state machine definition", () => {
  it("uses JSONata for the whole definition", () => {
    const asl = definition(CONFIG) as { QueryLanguage?: unknown; States: Record<string, Record<string, unknown>> };

    expect(asl.QueryLanguage).toBe("JSONata");
    for (const [name, state] of Object.entries(allStates())) {
      expect(state["QueryLanguage"] ?? "JSONata", name).toBe("JSONata");
      for (const field of ["Parameters", "InputPath", "OutputPath", "ResultPath", "ResultSelector", "ItemsPath"]) expect(state, name).not.toHaveProperty(field);
    }
    // The definition is plain JSON: CDK serialises it with its tokens.
    expect(JSON.parse(JSON.stringify(asl))).toEqual(asl);
  });

  it("runs a medium change from Intake through Design, Plan and the build loop to the pull request", async () => {
    const simulation = await run();

    expect(simulation.status).toBe("SUCCEEDED");
    expect(commands(simulation)).toEqual([...UP_TO_APPROVED, ["design", ...issue], ["plan", ...issue], step("1.1"), step("1.2"), REVIEW, OPEN_PR, ...TO_TEST, ...TO_RELEASE]);
    expect(kinds(simulation).filter((_, i) => simulation.tasks[i]?.resource === RUN_TASK_WAIT_FOR_TOKEN)).toEqual(["await-approval", "plan", "review", "acquire-test", "check-qa", "await-acceptance"]);
    expect(simulation.waits).toEqual([]);
  });

  it("routes a small change from Approved straight to Plan", async () => {
    const simulation = await run({ approved: [{ exit: 10 }] });

    expect(simulation.status).toBe("SUCCEEDED");
    expect(kinds(simulation)).toEqual(["intake", "proposal", "await-approval", "approved", "plan", "step", "step", "review", "open-pr", ...TEST_KINDS, ...RELEASE_KINDS]);
  });

  it("routes a large change's design to the owner's approval, then to Plan", async () => {
    const simulation = await run({ design: [{ exit: 11 }] });

    expect(simulation.status).toBe("SUCCEEDED");
    expect(kinds(simulation).slice(4, 7)).toEqual(["design", "await-design-approval", "plan"]);
    const approval = simulation.tasks[5];
    expect(approval?.resource).toBe(RUN_TASK_WAIT_FOR_TOKEN);
    expect(approval?.command).toEqual(["await-approval", ...issue, "--kind", "design"]);
    expect(approval?.environment).toEqual({ FACTORY_TASK_TOKEN: approval?.taskToken });
  });

  it("escalates when the design approval fails, without retrying it", async () => {
    const simulation = await run({ design: [{ exit: 11 }], "await-design-approval": [{ failure: { error: "factory.AwaitApprovalFailed", cause: "failed" } }] });

    expect(simulation.status).toBe("FAILED");
    expect(commands(simulation).slice(-2)).toEqual([
      ["await-approval", ...issue, "--kind", "design"],
      ["escalate", ...issue, "--reason", "worker-failed"],
    ]);
  });

  it("ends failed with no Escalate task when Design escalates", async () => {
    const simulation = await run({ design: [{ exit: 3 }] });

    expect(simulation.status).toBe("FAILED");
    expect(simulation.error).toBe("WorkItemEscalated");
    expect(kinds(simulation).at(-1)).toBe("design");
    expect(kinds(simulation)).not.toContain("escalate");
  });

  it("waits for Plan's task token, with a two-hour timeout, and takes the change id and task ids from its output", async () => {
    const states = allStates();
    expect(states["Plan"]).toMatchObject({ Resource: RUN_TASK_WAIT_FOR_TOKEN, TimeoutSeconds: 7200 });
    expect(states["Plan"]).not.toHaveProperty("HeartbeatSeconds");

    const simulation = await run({ plan: [{ success: { exitCode: 0, changeId: CHANGE_ID, tasks: ["2.1", "2.3", "2.2"] } }] });

    expect(simulation.status).toBe("SUCCEEDED");
    const plan = simulation.tasks.find((task) => kindOf(task) === "plan");
    expect(plan?.environment).toEqual({ FACTORY_TASK_TOKEN: plan?.taskToken });
    // The build loop steps the tasks in the order Plan gave them.
    expect(commands(simulation).filter((command) => command[0] === "step")).toEqual([step("2.1"), step("2.3"), step("2.2")]);
  });

  it("goes straight to Review when Plan leaves no task unfinished", async () => {
    const simulation = await run({ plan: [{ success: { exitCode: 0, changeId: CHANGE_ID, tasks: [] } }] });

    expect(simulation.status).toBe("SUCCEEDED");
    expect(kinds(simulation).slice(-17)).toEqual(["plan", "review", "open-pr", ...TEST_KINDS, ...RELEASE_KINDS]);
  });

  it("ends failed with no Escalate task when Plan reports an escalation, and escalates when Plan fails", async () => {
    const escalated = await run({ plan: [{ success: { exitCode: 3, changeId: CHANGE_ID, tasks: [] } }] });

    expect(escalated.status).toBe("FAILED");
    expect(escalated.error).toBe("WorkItemEscalated");
    expect(kinds(escalated).at(-1)).toBe("plan");

    for (const outcome of [{ failure: { error: "factory.PlanFailed", cause: "failed" } }, { ecsError: "Rate exceeded" }, { success: { exitCode: 1 } }] as TaskOutcome[]) {
      const failed = await run({ plan: [outcome] });

      expect(failed.status, JSON.stringify(outcome)).toBe("FAILED");
      expect(commands(failed).slice(-2), JSON.stringify(outcome)).toEqual([
        ["plan", ...issue],
        ["escalate", ...issue, "--reason", "worker-failed"],
      ]);
    }
  });

  it("runs the build loop as an inline Map over $tasks, one task at a time, catching DesignFlaw into Design and WorkItemEscalated into Escalated", () => {
    const asl = definition(CONFIG) as unknown as { States: States };
    const maps = Object.entries(asl.States).filter(([, state]) => state["Type"] === "Map");
    expect(maps).toHaveLength(1);
    const [name, map] = maps[0] ?? ["", {}];
    expect(name).toBe("BuildTasks");
    expect(map["MaxConcurrency"]).toBe(1);
    expect(map["Items"]).toBe("{% $tasks %}");
    expect(map["ItemProcessor"]).toMatchObject({ ProcessorConfig: { Mode: "INLINE" } });
    expect(map["Next"]).toBe("Review");

    const catches = (map["Catch"] as { ErrorEquals: string[]; Next: string }[] | undefined) ?? [];
    const route = (error: string) => catches.find((c) => c.ErrorEquals.includes(error))?.Next;
    expect(route("DesignFlaw")).toBe("Design");
    expect(route("WorkItemEscalated")).toBe("Escalated");
    // Anything else (a crashed step out of retries) still goes to Escalate.
    expect(catches.at(-1)).toMatchObject({ ErrorEquals: ["States.ALL"], Next: "Escalate" });

    const processor = (map["ItemProcessor"] as { States: States }).States;
    const fails = Object.values(processor).filter((state) => state["Type"] === "Fail").map((state) => state["Error"]);
    expect(fails).toEqual(expect.arrayContaining(["DesignFlaw", "WorkItemEscalated"]));
  });

  it("runs Build between steps until a step reports the task done", async () => {
    const simulation = await run({ step: [{ exit: 20 }, { exit: 20 }, { exit: 0 }, { exit: 0 }] });

    expect(simulation.status).toBe("SUCCEEDED");
    expect(commands(simulation).slice(6, -16)).toEqual([step("1.1"), build("1.1"), step("1.1"), build("1.1"), step("1.1"), step("1.2")]);
  });

  it("runs Build as the build task definition, in the build security group, with no environment override", async () => {
    const simulation = await run({ step: [{ exit: 20 }] });

    const builds = simulation.tasks.filter((task) => kindOf(task) === "build");
    expect(builds).toHaveLength(1);
    const [buildTask] = builds;
    expect(buildTask?.resource).toBe(RUN_TASK_SYNC);
    expect(buildTask?.arguments).toMatchObject({
      Cluster: CONFIG.cluster,
      TaskDefinition: "FactoryBuild",
      LaunchType: "FARGATE",
      NetworkConfiguration: { AwsvpcConfiguration: { Subnets: CONFIG.subnets, SecurityGroups: ["sg-0build"], AssignPublicIp: "ENABLED" } },
    });
    const overrides = (buildTask?.arguments["Overrides"] as { ContainerOverrides: Record<string, unknown>[] }).ContainerOverrides;
    expect(overrides).toEqual([{ Name: "build", Command: build("1.1") }]);
  });

  it("waits 60 seconds before a build that follows an infrastructure failure", async () => {
    const simulation = await run({ step: [{ exit: 21 }, { exit: 0 }] });

    expect(simulation.status).toBe("SUCCEEDED");
    expect(commands(simulation).slice(6, 9)).toEqual([step("1.1"), build("1.1"), step("1.1")]);
    expect(simulation.waits).toEqual([60]);
  });

  it("retries a crashed build twice, then steps again, which records the missing outcome", async () => {
    for (const [label, crash] of crashes) {
      const simulation = await run({ step: [{ exit: 20 }, { exit: 0 }], build: [crash, crash, crash] });

      expect(simulation.status, label).toBe("SUCCEEDED");
      expect(commands(simulation).slice(6, 11), label).toEqual([step("1.1"), build("1.1"), build("1.1"), build("1.1"), step("1.1")]);
      expect(simulation.waits, label).toEqual([30, 90]);
    }

    // A build that refused its input is not retried.
    const refused = await run({ step: [{ exit: 20 }, { exit: 0 }], build: [{ exit: 2 }] });
    expect(commands(refused).slice(6, 9)).toEqual([step("1.1"), build("1.1"), step("1.1")]);
    expect(refused.waits).toEqual([]);
  });

  it("counts build retries per build, and step retries per step", async () => {
    const simulation = await run({ step: [{ exit: 20 }, { exit: 1 }, { exit: 20 }, { exit: 0 }], build: [{ exit: 1 }, { exit: 0 }, { exit: 1 }, { exit: 1 }, { exit: 0 }] });

    expect(simulation.status).toBe("SUCCEEDED");
    expect(kinds(simulation).slice(6, -17)).toEqual(["step", "build", "build", "step", "step", "build", "build", "build", "step"]);
    expect(simulation.waits).toEqual([30, 30, 30, 90]);
  });

  it("goes back to Design on a design flaw, then re-plans and builds the new plan's tasks", async () => {
    const simulation = await run({
      step: [{ exit: 0 }, { exit: 13 }],
      plan: [{ success: PLANNED }, { success: { exitCode: 0, changeId: CHANGE_ID, tasks: ["1.2", "1.3"] } }],
    });

    expect(simulation.status).toBe("SUCCEEDED");
    expect(commands(simulation).slice(4)).toEqual([
      ["design", ...issue],
      ["plan", ...issue],
      step("1.1"),
      step("1.2"),
      ["design", ...issue],
      ["plan", ...issue],
      step("1.2"),
      step("1.3"),
      REVIEW,
      OPEN_PR,
      ...TO_TEST,
      ...TO_RELEASE,
    ]);
  });

  it("ends failed with no Escalate task when a step reports an escalation", async () => {
    const simulation = await run({ step: [{ exit: 20 }, { exit: 3 }] });

    expect(simulation.status).toBe("FAILED");
    expect(simulation.error).toBe("WorkItemEscalated");
    expect(kinds(simulation).slice(-3)).toEqual(["step", "build", "step"]);
  });

  it("Scenario: Approval decision routes the execution", async () => {
    // The worker sends only the decision; a stray field must not reach the history either.
    const comment = "Use SQLite, not CSV, for the export";
    const simulation = await run({ "await-approval": [{ success: { decision: "revise", comment } }, { success: { decision: "approve" } }] });

    expect(simulation.status).toBe("SUCCEEDED");
    expect(kinds(simulation).slice(0, 6)).toEqual(["intake", "proposal", "await-approval", "proposal", "await-approval", "approved"]);
    const path = simulation.path.slice(0, simulation.path.indexOf("Approved") + 1);
    expect(path.filter((state) => ["AwaitApproval", "ApprovalDecision", "Proposal", "Approved"].includes(state))).toEqual([
      "Proposal",
      "AwaitApproval",
      "ApprovalDecision",
      "Proposal",
      "AwaitApproval",
      "ApprovalDecision",
      "Approved",
    ]);
    expect(JSON.stringify(simulation.records)).not.toContain(comment);
    // The decision is a fixed word in the history.
    const decisions = simulation.records.filter((record) => record.state === "AwaitApproval").map((record) => record.output);
    expect(decisions).toEqual([{ decision: "revise" }, { decision: "approve" }]);

    // The design approval routes the same way: revise to Design, approve to Plan.
    const designed = await run({ design: [{ exit: 11 }, { exit: 11 }], "await-design-approval": [{ success: { decision: "revise", comment } }, { success: { decision: "approve" } }] });

    expect(designed.status).toBe("SUCCEEDED");
    expect(kinds(designed).slice(4, 9)).toEqual(["design", "await-design-approval", "design", "await-design-approval", "plan"]);
    expect(designed.path).toContain("DesignApprovalDecision");
    expect(JSON.stringify(designed.records)).not.toContain(comment);
  });

  it("Scenario: Revised proposal routes on its new complexity", async () => {
    // Small at first; the revision makes it medium, so Approved exits 0 and the work item goes to Design.
    const simulation = await run({ "await-approval": [{ success: { decision: "revise" } }, { success: { decision: "approve" } }], approved: [{ exit: 0 }] });

    expect(simulation.status).toBe("SUCCEEDED");
    expect(kinds(simulation).slice(0, 8)).toEqual(["intake", "proposal", "await-approval", "proposal", "await-approval", "approved", "design", "plan"]);
  });

  it("starts a revised Proposal with its retries unused", async () => {
    const simulation = await run({
      proposal: [{ exit: 1 }, { exit: 0 }, { exit: 1 }, { exit: 1 }, { exit: 0 }],
      "await-approval": [{ success: { decision: "revise" } }, { success: { decision: "approve" } }],
    });

    expect(simulation.status).toBe("SUCCEEDED");
    expect(kinds(simulation).slice(0, 9)).toEqual(["intake", "proposal", "proposal", "await-approval", "proposal", "proposal", "proposal", "await-approval", "approved"]);
    expect(simulation.waits).toEqual([30, 30, 90]);
  });

  it("Scenario: Large design waits for the owner", async () => {
    const simulation = await run({ design: [{ exit: 11 }], "await-design-approval": [{ success: { decision: "approve" } }] });

    expect(simulation.status).toBe("SUCCEEDED");
    // No design reviewer task: the execution waits for the owner's decision on the design, then plans.
    expect(kinds(simulation).slice(4, 7)).toEqual(["design", "await-design-approval", "plan"]);
    const path = simulation.path;
    expect(path.slice(path.indexOf("AwaitDesignApproval"), path.indexOf("Plan") + 1)).toEqual(["AwaitDesignApproval", "DesignApprovalDecision", "Plan"]);
  });

  it("Scenario: Design check starts in a new execution", async () => {
    // Plan has not run, so the execution knows the issue only.
    const simulation = await run({ design: [{ exit: 25 }, { exit: 0 }] });

    expect(simulation.status).toBe("SUCCEEDED");
    expect(commands(simulation).slice(4, 8)).toEqual([["design", ...issue], CHECK_DESIGN, ["design", ...issue], ["plan", ...issue]]);
    const check = simulation.tasks[5];
    expect(check).toMatchObject({ state: "CheckDesign", resource: RUN_TASK_SYNC });
    expect(check?.arguments["TaskDefinition"]).toBe("FactoryBuild");
    expect(check?.arguments["Overrides"]).toEqual({ ContainerOverrides: [{ Name: "build", Command: CHECK_DESIGN }] });
    expect(simulation.records.find((record) => record.state === "CheckDesign")?.variables).not.toHaveProperty("changeId");
  });

  it("checks each design again, before the owner is asked", async () => {
    const simulation = await run({ design: [{ exit: 25 }, { exit: 25 }, { exit: 11 }] });

    expect(kinds(simulation).slice(4, 10)).toEqual(["design", "build", "design", "build", "design", "await-design-approval"]);
  });

  it("retries a crashed design check twice, then goes back to Design, which records the missing outcome", async () => {
    for (const [label, crash] of crashes) {
      const simulation = await run({ design: [{ exit: 25 }, { exit: 1 }, { exit: 0 }], build: [crash, crash, crash] });

      expect(simulation.status, label).toBe("SUCCEEDED");
      expect(kinds(simulation).slice(4, 11), label).toEqual(["design", "build", "build", "build", "design", "design", "plan"]);
      // Design's own retry starts from zero.
      expect(simulation.waits, label).toEqual([30, 90, 30]);
    }
    const refused = await run({ design: [{ exit: 25 }, { exit: 3 }], build: [{ exit: 2 }] });
    expect(kinds(refused).slice(4)).toEqual(["design", "build", "design"]);
    expect(refused.waits).toEqual([]);
    expect(refused.path.at(-1)).toBe("Escalated");
  });

  it("Scenario: Escalated proposal ends the execution", async () => {
    const simulation = await run({ proposal: [{ exit: 3 }] });

    expect(simulation.status).toBe("FAILED");
    // No retry, and no Escalate task: the worker has escalated the work item already.
    expect(commands(simulation)).toEqual([INTAKE, ["proposal", ...issue]]);
    expect(simulation.waits).toEqual([]);
  });

  it("Scenario: Worker crash escalates the work item", async () => {
    const states: { kind: TaskKind; before: string[][]; own: string[] }[] = [
      { kind: "intake", before: [], own: INTAKE },
      { kind: "proposal", before: [INTAKE], own: ["proposal", ...issue] },
      { kind: "approved", before: UP_TO_APPROVED.slice(0, 3), own: ["approved", ...issue] },
      { kind: "design", before: UP_TO_APPROVED, own: ["design", ...issue] },
      { kind: "step", before: [...UP_TO_APPROVED, ["design", ...issue], ["plan", ...issue]], own: step("1.1") },
      { kind: "open-pr", before: [...UP_TO_APPROVED, ["design", ...issue], ["plan", ...issue], step("1.1"), step("1.2"), REVIEW], own: ["open-pr", ...issue] },
    ];
    for (const { kind, before, own } of states) {
      // Exit 1, or a task that never ran: two retries after 30 s and 90 s, then Escalate, then Fail.
      for (const [label, crash] of crashes) {
        const simulation = await run({ [kind]: [crash, crash, crash] });

        expect(simulation.status, `${kind} ${label}`).toBe("FAILED");
        expect(commands(simulation), `${kind} ${label}`).toEqual([...before, own, own, own, ["escalate", ...issue, "--reason", "worker-failed"]]);
        expect(simulation.waits, `${kind} ${label}`).toEqual([30, 90]);
      }

      // Exit 2: the worker refused its input; a retry cannot help, so Escalate at once.
      const refused = await run({ [kind]: [{ exit: 2 }] });

      expect(refused.status, `${kind} exit 2`).toBe("FAILED");
      expect(commands(refused), `${kind} exit 2`).toEqual([...before, own, ["escalate", ...issue, "--reason", "worker-refused"]]);
      expect(refused.waits, `${kind} exit 2`).toEqual([]);
    }
  });

  it("runs every worker task as the worker on Fargate, in the public subnets with a public IP", async () => {
    const simulation = await run({ proposal: [{ exit: 1 }, { exit: 1 }, { exit: 1 }] });
    const all = [...simulation.tasks, ...(await run({ step: [{ exit: 20 }] })).tasks].filter((task) => !["build", "synth", "deploy", "qa"].includes(kindOf(task)));

    expect(all.length).toBeGreaterThan(4);
    for (const task of all) {
      expect(task.arguments).toMatchObject({
        Cluster: CONFIG.cluster,
        TaskDefinition: CONFIG.taskDefinition,
        LaunchType: "FARGATE",
        NetworkConfiguration: { AwsvpcConfiguration: { Subnets: CONFIG.subnets, SecurityGroups: [CONFIG.securityGroup], AssignPublicIp: "ENABLED" } },
      });
      const overrides = (task.arguments["Overrides"] as { ContainerOverrides: Record<string, unknown>[] }).ContainerOverrides;
      expect(overrides).toHaveLength(1);
      expect(overrides[0]?.["Name"]).toBe(CONFIG.container);
    }
  });

  it("passes each waitForTaskToken task its own token as FACTORY_TASK_TOKEN, and only there", async () => {
    const simulation = await run({ design: [{ exit: 11 }], step: [{ exit: 20 }] });

    const waiting = simulation.tasks.filter((task) => task.resource === RUN_TASK_WAIT_FOR_TOKEN);
    expect(waiting.map(kindOf)).toEqual(["await-approval", "await-design-approval", "plan", "review", "acquire-test", "check-qa", "await-acceptance"]);
    for (const task of waiting) {
      expect(task.taskToken).toBeTruthy();
      expect(task.environment).toEqual({ FACTORY_TASK_TOKEN: task.taskToken });
    }
    expect(new Set(waiting.map((task) => task.taskToken)).size).toBe(7);
    for (const task of simulation.tasks.filter((t) => t.resource === RUN_TASK_SYNC)) expect(task.environment).toEqual({});
  });

  it("ends successfully when Intake exits 4", async () => {
    const simulation = await run({ intake: [{ exit: 4 }] });

    expect(simulation.status).toBe("SUCCEEDED");
    expect(commands(simulation)).toEqual([INTAKE]);
  });

  it("goes on after a retry that succeeds, and counts retries per state", async () => {
    const simulation = await run({ intake: [{ exit: 1 }], proposal: [{ notStarted: true }, { exit: 1 }], approved: [{ exit: 1 }, { exit: 1 }] });

    expect(simulation.status).toBe("SUCCEEDED");
    expect(kinds(simulation)).toEqual(["intake", "intake", "proposal", "proposal", "proposal", "await-approval", "approved", "approved", "approved", "design", "plan", "step", "step", "review", "open-pr", ...TEST_KINDS, ...RELEASE_KINDS]);
    expect(simulation.waits).toEqual([30, 30, 90, 30, 90]);
  });

  it("fails after Escalate even when the Escalate task fails", async () => {
    for (const [label, crash] of crashes) {
      const simulation = await run({ proposal: [{ exit: 1 }, { exit: 1 }, { exit: 1 }], escalate: [crash] });

      expect(simulation.status, label).toBe("FAILED");
      expect(commands(simulation).filter((command) => command[0] === "escalate"), label).toHaveLength(1);
    }
  });

  it("escalates when AwaitApproval fails, without retrying it", async () => {
    // Step Functions does not watch a waitForTaskToken task: only SendTaskFailure, or RunTask
    // itself failing, ends the state. A worker that dies silently leaves it paused (design, "Risks").
    const outcomes: TaskOutcome[] = [
      { failure: { error: "factory.AwaitApprovalFailed", cause: "await-approval failed" } },
      { ecsError: "Rate exceeded (Service: AmazonECS; Status Code: 400; Error Code: ThrottlingException)" },
    ];
    for (const outcome of outcomes) {
      const simulation = await run({ "await-approval": [outcome] });

      expect(simulation.status).toBe("FAILED");
      expect(commands(simulation).slice(2)).toEqual([
        ["await-approval", ...issue],
        ["escalate", ...issue, "--reason", "worker-failed"],
      ]);
    }
  });

  it("Scenario: Execution history holds no artifacts or secrets", async () => {
    const asl = definition(CONFIG) as { States: Record<string, Record<string, unknown>> };
    const states = allStates();

    // Static half: every expression reads only the issue number, the change id, task ids, the
    // execution ARN, task tokens, exit codes, and the factory's own variables (the issue number,
    // the change id, the task ids, retry counts and an escalation reason).
    const allowedPaths = new Set([
      "$states.input.issueNumber",
      "$states.input",
      "$states.context.Execution.Id",
      "$states.context.Execution.Input.resume",
      "$states.context.Task.Token",
      "$states.result.Containers[0].ExitCode",
      "$states.result.exitCode",
      "$states.result.changeId",
      "$states.result.tasks",
      "$states.result.decision",
      "$states.result.entry",
      "$states.input.entry",
      "$states.input.decision",
      "$states.errorOutput.Cause",
      "$states.input.exitCode",
    ]);
    const allowedVariables = new Set(["$issueNumber", "$changeId", "$tasks", "$taskId", "$tries", "$itemTries", "$reason"]);
    const expressions = templates(asl);
    expect(expressions.length).toBeGreaterThan(0);
    for (const expression of expressions) {
      for (const path of expression.match(/\$states(?:\.[A-Za-z]+|\[\d+\])*/g) ?? []) expect(allowedPaths, expression).toContain(path);
      for (const variable of expression.match(/\$(?!states\b)[A-Za-z]\w*\b(?!\s*\()/g) ?? []) expect(allowedVariables, expression).toContain(variable);
    }

    // Every task and the Map pass on a small output of their own, never a task description or result list.
    for (const [name, state] of Object.entries(states)) {
      if (state["Type"] !== "Task" && state["Type"] !== "Map") continue;
      expect(state["Output"], name).toBeDefined();
      for (const catcher of (state["Catch"] as Record<string, unknown>[] | undefined) ?? []) expect(catcher["Output"], name).toBeDefined();
    }

    // Overrides carry state names, the issue number, the change id, task ids, the execution ARN, a
    // fixed reason code and, for waitForTaskToken tasks, the task token: nothing else.
    const leaky = {
      approvedBy: "miklospocsaji",
      proposal: "## Why …",
      patch: "diff --git a/x b/x",
      apiKey: "sk-ant-api-stand-in",
      subscriptionToken: "sk-ant-oat-stand-in",
    };
    const simulations = [
      await run(),
      await run({ intake: [{ exit: 4 }] }),
      await run({ proposal: [{ exit: 3 }] }),
      await run({ proposal: [{ exit: 1 }, { notStarted: true }, { exit: 1 }] }),
      await run({ approved: [{ exit: 2 }] }),
      await run({ "await-approval": [{ success: leaky }] }),
      await run({ "await-approval": [{ success: { ...leaky, decision: "revise" } }, { success: { ...leaky, decision: "## Why …" } }] }),
      await run({ design: [{ exit: 11 }], "await-design-approval": [{ success: leaky }] }),
      await run({ plan: [{ success: { ...PLANNED, ...leaky } }] }),
      await run({ step: [{ exit: 20 }, { exit: 21 }, { exit: 13 }], build: [{ exit: 1 }, { exit: 0 }] }),
      await run({ step: [{ exit: 20 }, { exit: 3 }] }),
      await run({ step: [{ exit: 1 }, { exit: 1 }, { exit: 1 }] }),
      await run({ adopt: [{ success: { ...adopted("build", ["1.2"]), ...leaky } }] }, RESUMED),
      await run({ adopt: [{ success: { ...adopted("plan"), entry: "## Why …" } }] }, RESUMED),
      await run({ adopt: [{ success: { exitCode: 4, entry: null, changeId: null, tasks: [] } }] }, RESUMED),
      await run({ review: [{ success: { exitCode: 14, tasks: ["1.2"], ...leaky } }, { success: { exitCode: 13, tasks: [] } }, { success: { exitCode: 3, tasks: [] } }] }),
      await run({ adopt: [{ success: { ...adopted("review"), ...leaky } }] }, RESUMED),
      await run({ adopt: [{ success: { ...adopted("revise"), ...leaky } }], triage: [{ success: { exitCode: 14, tasks: ["1.2"], ...leaky } }] }, RESUMED),
    ];
    const words = new Set([
      ...["intake", "proposal", "await-approval", "approved", "design", "plan", "step", "build", "review", "open-pr", "acquire-test", "prepare-test", "check-test", "check-qa", "escalate"],
      ...["await-acceptance", "triage", "archive", "merge", "prepare-prod", "check-prod"],
      ...["--issue", "--execution", "--reason", "--kind", "--change", "--task", "--resume"],
      ...[String(ISSUE), EXECUTION, CHANGE_ID, "1.1", "1.2", "1.3", "worker-failed", "worker-refused"],
    ]);
    for (const simulation of simulations) {
      for (const task of simulation.tasks) {
        const [override] = (task.arguments["Overrides"] as { ContainerOverrides: Record<string, unknown>[] }).ContainerOverrides;
        expect(Object.keys(override ?? {}).sort()).toEqual(task.taskToken === undefined ? ["Command", "Name"] : ["Command", "Environment", "Name"]);
        for (const word of task.command) expect(words).toContain(word);
      }

      // State inputs and outputs, and variables, are pointers and exit codes only.
      for (const record of simulation.records) {
        for (const value of [record.input, record.output]) {
          if (value === undefined) continue;
          // A Map item's input is its task id.
          if (typeof value === "string") {
            expect(value, record.state).toMatch(/^\d+(\.\d+)*$/);
            continue;
          }
          expect(typeof value, record.state).toBe("object");
          for (const key of Object.keys(value as object)) expect(["issueNumber", "resume", "exitCode", "decision", "entry"], `${record.state}: ${key}`).toContain(key);
          const resume = (value as { resume?: unknown }).resume;
          if (resume !== undefined) expect(typeof resume, record.state).toBe("boolean");
          const decision = (value as { decision?: unknown }).decision;
          if (decision !== undefined) expect(["approve", "revise"], record.state).toContain(decision);
          const entry = (value as { entry?: unknown }).entry;
          if (entry !== undefined && entry !== null) expect(ENTRIES, record.state).toContain(entry);
        }
        for (const [key, value] of Object.entries(record.variables)) {
          expect(["issueNumber", "changeId", "tasks", "taskId", "tries", "itemTries", "reason"], key).toContain(key);
          if (key === "tasks") {
            expect(Array.isArray(value), key).toBe(true);
            for (const id of value as unknown[]) expect(id).toMatch(/^\d+(\.\d+)*$/);
          } else expect(["number", "string"], key).toContain(typeof value);
          expect(JSON.stringify(value)).not.toMatch(/task-token|Containers|approvedBy|## Why|diff --git|sk-ant-/);
        }
      }
      // A state's error output (with the task description) never becomes a later state's input.
      for (const record of simulation.records.slice(1)) {
        expect(JSON.stringify(record.input ?? null), record.state).not.toMatch(/Containers|task-token|approvedBy|## Why|diff --git|sk-ant-/);
      }
    }
  });
});

/** A resumed execution's input, as `/resume` starts it. */
const RESUMED = { issueNumber: ISSUE, resume: true };
const ADOPT = ["intake", ...issue, "--resume", "--execution", EXECUTION];
/** Adopt's answer: the entry, the change id, and for `build` the unfinished tasks. */
const adopted = (entry: string, tasks: string[] = []) => ({ exitCode: 0, entry, changeId: CHANGE_ID, tasks });

describe("state machine definition: resuming (add-work-item-resume)", () => {
  it("starts with Intake when the input does not ask to resume", async () => {
    for (const input of [INPUT, { issueNumber: ISSUE, resume: false }]) {
      const simulation = await run({}, input);
      expect(simulation.status).toBe("SUCCEEDED");
      expect(kinds(simulation)[0]).toBe("intake");
      expect(commands(simulation)[0]).toEqual(INTAKE);
    }
  });

  it("starts with Adopt, a waitForTaskToken task with its token, when the input asks to resume", async () => {
    const simulation = await run({ adopt: [{ success: adopted("plan") }] }, RESUMED);

    const [first] = simulation.tasks;
    expect(first?.command).toEqual(ADOPT);
    expect(first?.resource).toBe(RUN_TASK_WAIT_FOR_TOKEN);
    expect(first?.environment).toEqual({ FACTORY_TASK_TOKEN: first?.taskToken });
    expect(kinds(simulation)).not.toContain("intake");
  });

  it.each([
    ["proposal", "proposal"],
    ["await-approval", "await-approval"],
    ["approved", "approved"],
    ["design", "design"],
    ["await-design", "await-design-approval"],
    ["plan", "plan"],
    ["build", "step"],
    ["review", "review"],
  ] as const)("enters %s from Adopt's answer", async (entry, firstTask) => {
    const simulation = await run({ adopt: [{ success: adopted(entry, ["1.2"]) }] }, RESUMED);

    expect(simulation.status).toBe("SUCCEEDED");
    expect(kinds(simulation).slice(0, 2)).toEqual(["adopt", firstTask]);
    expect(ENTRIES).toContain(entry);
  });

  it("Scenario: Resume during the build skips finished tasks", async () => {
    const simulation = await run({ adopt: [{ success: adopted("build", ["1.3"]) }] }, RESUMED);

    // BuildTasks takes Adopt's change id and tasks: 1.1 and 1.2 were done, so only 1.3 is built.
    expect(simulation.status).toBe("SUCCEEDED");
    expect(commands(simulation)).toEqual([ADOPT, step("1.3"), REVIEW, OPEN_PR, ...TO_TEST, ...TO_RELEASE]);
    expect(simulation.path).toContain("BuildTasks");
    expect(simulation.path).not.toContain("Plan");
  });

  it("builds with Adopt's change id", async () => {
    const simulation = await run({ adopt: [{ success: adopted("build", ["1.3"]) }], step: [{ exit: 20 }] }, RESUMED);

    expect(commands(simulation)).toContainEqual(build("1.3"));
  });

  it("Scenario: Resume after an execution failed outside the factory", async () => {
    const simulation = await run({ adopt: [{ success: adopted("plan") }] }, RESUMED);

    expect(simulation.status).toBe("SUCCEEDED");
    expect(commands(simulation)).toEqual([ADOPT, ["plan", ...issue], step("1.1"), step("1.2"), REVIEW, OPEN_PR, ...TO_TEST, ...TO_RELEASE]);
  });

  it("ends successfully when Adopt answers exit 4", async () => {
    const simulation = await run({ adopt: [{ success: { exitCode: 4, entry: null, changeId: null, tasks: [] } }] }, RESUMED);

    expect(simulation.status).toBe("SUCCEEDED");
    expect(simulation.path.at(-1)).toBe("Ended");
    expect(kinds(simulation)).toEqual(["adopt"]);
  });

  it("Scenario: Revision from before the specs could change is finished", async () => {
    const simulation = await run({ adopt: [{ success: adopted("revise") }], triage: [{ success: { exitCode: 14, tasks: ["1.2", "1.3"] } }], step: [{ exit: 20 }] }, RESUMED);

    // Triage is the first state after Adopt: BuildTasks takes its tasks, and Adopt's change id.
    expect(simulation.status).toBe("SUCCEEDED");
    expect(commands(simulation)).toEqual([ADOPT, ["triage", ...issue], step("1.2"), build("1.2"), step("1.2"), step("1.3"), REVIEW, OPEN_PR, ...TO_TEST, ...TO_RELEASE]);
  });

  it("Scenario: Escalated revision is tried again", async () => {
    const simulation = await run({ adopt: [{ success: adopted("revise") }], triage: [{ success: { exitCode: 3, tasks: [] } }] }, RESUMED);

    expect(simulation.status).toBe("FAILED");
    expect(simulation.error).toBe("WorkItemEscalated");
    expect(kinds(simulation)).toEqual(["adopt", "triage"]);
  });

  it("escalates when Adopt fails, or answers an entry it does not know, without retrying", async () => {
    for (const outcome of [{ failure: { error: "factory.AdoptFailed", cause: "failed" } }, { success: { ...adopted("plan"), entry: "deploy" } }]) {
      const simulation = await run({ adopt: [outcome] }, RESUMED);

      expect(simulation.status).toBe("FAILED");
      expect(commands(simulation)).toEqual([ADOPT, ["escalate", ...issue, "--reason", "worker-failed"]]);
    }
  });
});

/** Every JSONata expression in the definition, without its `{% %}`. */
function templates(value: unknown): string[] {
  if (typeof value === "string") {
    const match = /^\{%([\s\S]*)%\}$/.exec(value);
    return match === null ? [] : [match[1] ?? ""];
  }
  if (Array.isArray(value)) return value.flatMap(templates);
  if (typeof value === "object" && value !== null) return Object.values(value).flatMap(templates);
  return [];
}

describe("state machine definition: Review (add-reviewer)", () => {
  it("runs Review after BuildTasks as a token task with a one-hour timeout, and opens the pull request on exit 0", async () => {
    const states = allStates();
    expect(states["BuildTasks"]?.["Next"]).toBe("Review");
    expect(states["Review"]).toMatchObject({ Resource: RUN_TASK_WAIT_FOR_TOKEN, TimeoutSeconds: REVIEW_TIMEOUT_SECONDS });
    expect(REVIEW_TIMEOUT_SECONDS).toBe(3600);

    const simulation = await run();

    expect(simulation.status).toBe("SUCCEEDED");
    const reviewTask = simulation.tasks.find((task) => kindOf(task) === "review");
    expect(reviewTask?.command).toEqual(REVIEW);
    expect(reviewTask?.environment).toEqual({ FACTORY_TASK_TOKEN: reviewTask?.taskToken });
    expect(kinds(simulation).slice(-16)).toEqual(["review", "open-pr", ...TEST_KINDS, ...RELEASE_KINDS]);
    expect(simulation.path).toContain("ReviewExit");
  });

  it("builds the reopened tasks on exit 14, then reviews again", async () => {
    expect(WORKER_EXIT.fixRound).toBe(14);
    const simulation = await run({ review: [{ success: { exitCode: 14, tasks: ["1.2", "2.1"] } }, { success: APPROVED_REVIEW }] });

    expect(simulation.status).toBe("SUCCEEDED");
    expect(commands(simulation).slice(6)).toEqual([step("1.1"), step("1.2"), REVIEW, step("1.2"), step("2.1"), REVIEW, OPEN_PR, ...TO_TEST, ...TO_RELEASE]);
  });

  it("goes back to Design on exit 13, with its retries unused, then re-plans, builds and reviews", async () => {
    const simulation = await run({
      review: [{ success: { exitCode: 13, tasks: [] } }, { success: APPROVED_REVIEW }],
      plan: [{ success: PLANNED }, { success: { exitCode: 0, changeId: CHANGE_ID, tasks: ["1.2"] } }],
      design: [{ exit: 0 }, { exit: 1 }, { exit: 0 }],
    });

    expect(simulation.status).toBe("SUCCEEDED");
    expect(commands(simulation).slice(4)).toEqual([
      ["design", ...issue],
      ["plan", ...issue],
      step("1.1"),
      step("1.2"),
      REVIEW,
      ["design", ...issue],
      ["design", ...issue],
      ["plan", ...issue],
      step("1.2"),
      REVIEW,
      OPEN_PR,
      ...TO_TEST,
      ...TO_RELEASE,
    ]);
    // Design's retry after the review started from zero: one wait of 30 s.
    expect(simulation.waits).toEqual([30]);
  });

  it("ends failed with no Escalate task on exit 3, and escalates on any other answer or a failure, without retrying", async () => {
    const escalated = await run({ review: [{ success: { exitCode: 3, tasks: [] } }] });
    expect(escalated.status).toBe("FAILED");
    expect(escalated.error).toBe("WorkItemEscalated");
    expect(kinds(escalated).at(-1)).toBe("review");

    for (const outcome of [{ failure: { error: "factory.ReviewFailed", cause: "failed" } }, { ecsError: "Rate exceeded" }, { success: { exitCode: 1, tasks: [] } }, { success: { exitCode: 20, tasks: [] } }] as TaskOutcome[]) {
      const failed = await run({ review: [outcome] });
      expect(failed.status, JSON.stringify(outcome)).toBe("FAILED");
      expect(commands(failed).slice(-2), JSON.stringify(outcome)).toEqual([REVIEW, ["escalate", ...issue, "--reason", "worker-failed"]]);
    }
  });

  it("takes the tasks from Review's answer only on exit 14", async () => {
    // An approving review that wrongly names tasks does not change what was built.
    const simulation = await run({ review: [{ success: { exitCode: 0, tasks: ["9.9"] } }] });
    expect(simulation.status).toBe("SUCCEEDED");
    expect(commands(simulation).filter((command) => command[0] === "step")).toEqual([step("1.1"), step("1.2")]);
    expect(JSON.stringify(simulation.records)).not.toContain("9.9");
  });

  it("enters Review from Adopt's answer review", async () => {
    const simulation = await run({ adopt: [{ success: adopted("review") }] }, RESUMED);
    expect(simulation.status).toBe("SUCCEEDED");
    expect(commands(simulation)).toEqual([ADOPT, REVIEW, OPEN_PR, ...TO_TEST, ...TO_RELEASE]);
  });
});

describe("state machine definition: the test deploy (add-test-deploy)", () => {
  const ACQUIRE = ["acquire-test", ...issue];
  const PREPARE = ["prepare-test", ...issue];
  const CHECK = ["check-test", ...issue];
  const CHECK_QA = ["check-qa", ...issue];
  const SYNTH = ["--change", CHANGE_ID];
  /** Everything up to OpenPullRequest, which every deploy route starts with. */
  const UP_TO_PR = [...UP_TO_APPROVED, ["design", ...issue], ["plan", ...issue], step("1.1"), step("1.2"), REVIEW, OPEN_PR];

  it("goes from OpenPullRequest to AcquireTest, a token task with no timeout, then PrepareTest, SynthTest, DeployTest and CheckTest", async () => {
    const states = allStates();
    expect(states["AcquireTest"]).toMatchObject({ Resource: RUN_TASK_WAIT_FOR_TOKEN, Next: "PrepareTest" });
    expect(states["AcquireTest"]).not.toHaveProperty("TimeoutSeconds");
    expect(states["AcquireTest"]).not.toHaveProperty("HeartbeatSeconds");

    const simulation = await run();

    expect(simulation.status).toBe("SUCCEEDED");
    expect(commands(simulation)).toEqual([...UP_TO_PR, ...TO_TEST, ...TO_RELEASE]);
    const acquire = simulation.tasks.find((task) => kindOf(task) === "acquire-test");
    expect(acquire?.environment).toEqual({ FACTORY_TASK_TOKEN: acquire?.taskToken });
    expect(simulation.path.at(-1)).toBe("Released");
  });

  it("runs SynthTest as the synth task and DeployTest as the deployer, in the build security group, with the change id only", async () => {
    const simulation = await run();

    for (const [kind, definitionName, container] of [
      ["synth", "FactorySynth", "synth"],
      ["deploy", "FactoryDeployer", "deployer"],
    ] as const) {
      const [task] = simulation.tasks.filter((t) => kindOf(t) === kind);
      expect(task?.resource, kind).toBe(RUN_TASK_SYNC);
      expect(task?.arguments, kind).toMatchObject({
        Cluster: CONFIG.cluster,
        TaskDefinition: definitionName,
        LaunchType: "FARGATE",
        NetworkConfiguration: { AwsvpcConfiguration: { Subnets: CONFIG.subnets, SecurityGroups: ["sg-0build"], AssignPublicIp: "ENABLED" } },
      });
      const overrides = (task?.arguments["Overrides"] as { ContainerOverrides: Record<string, unknown>[] }).ContainerOverrides;
      expect(overrides, kind).toEqual([{ Name: container, Command: SYNTH }]);
    }
  });

  it("times SynthTest out after 30 minutes and DeployTest after 90", () => {
    const states = allStates();
    expect(states["SynthTest"]?.["TimeoutSeconds"]).toBe(SYNTH_TIMEOUT_SECONDS);
    expect(states["DeployTest"]?.["TimeoutSeconds"]).toBe(DEPLOY_TIMEOUT_SECONDS);
    expect([SYNTH_TIMEOUT_SECONDS, DEPLOY_TIMEOUT_SECONDS]).toEqual([1800, 5400]);
  });

  it("retries a crashed or timed-out synth or deployer task twice, then checks, which records the missing outcome", async () => {
    for (const kind of ["synth", "deploy"] as const) {
      for (const [label, crash] of [...crashes, ["times out", { timedOut: true }] as [string, TaskOutcome]]) {
        const simulation = await run({ [kind]: [crash, crash, crash] });

        expect(simulation.status, `${kind} ${label}`).toBe("SUCCEEDED");
        // Synth, its two retries and the deploy; or synth, the deploy and its two retries: four tasks with the same command.
        expect(commands(simulation).slice(UP_TO_PR.length + 1), `${kind} ${label}`).toEqual([PREPARE, SYNTH, SYNTH, SYNTH, SYNTH, CHECK, SYNTH, CHECK_QA, ...TO_RELEASE]);
        // Three for test, and one for production.
        expect(kinds(simulation).filter((k) => k === kind), `${kind} ${label}`).toHaveLength(4);
        expect(simulation.waits, `${kind} ${label}`).toEqual([30, 90]);
      }
      // A task that refused its input is not retried.
      const refused = await run({ [kind]: [{ exit: 2 }] });
      expect(commands(refused).slice(UP_TO_PR.length + 1), kind).toEqual([PREPARE, SYNTH, SYNTH, CHECK, SYNTH, CHECK_QA, ...TO_RELEASE]);
      expect(refused.waits, kind).toEqual([]);
    }
  });

  it("deploys again from PrepareTest after 60 s on exit 22, with the retries unused", async () => {
    expect(WORKER_EXIT.deployAfterWait).toBe(22);
    expect(DEPLOY_WAIT_SECONDS).toBe(60);

    const simulation = await run({ "check-test": [{ exit: 22 }, { exit: 0 }], synth: [{ exit: 0 }, { exit: 1 }, { exit: 0 }] });

    expect(simulation.status).toBe("SUCCEEDED");
    expect(commands(simulation).slice(UP_TO_PR.length)).toEqual([ACQUIRE, PREPARE, SYNTH, SYNTH, CHECK, PREPARE, SYNTH, SYNTH, SYNTH, CHECK, SYNTH, CHECK_QA, ...TO_RELEASE]);
    // The wait before the second deploy, then one retry from zero.
    expect(simulation.waits).toEqual([60, 30]);
    // AcquireTest runs once: the work item keeps test.
    expect(kinds(simulation).filter((kind) => kind === "acquire-test")).toHaveLength(1);
  });

  it("ends failed with no Escalate task when PrepareTest or CheckTest escalates", async () => {
    for (const kind of ["prepare-test", "check-test"] as const) {
      const simulation = await run({ [kind]: [{ exit: 3 }] });
      expect(simulation.status, kind).toBe("FAILED");
      expect(simulation.error, kind).toBe("WorkItemEscalated");
      expect(kinds(simulation).at(-1), kind).toBe(kind);
    }
  });

  it("escalates a crashed PrepareTest or CheckTest after two retries, and a refused one at once, through the escalate task", async () => {
    for (const [kind, own, before] of [
      ["prepare-test", PREPARE, [...UP_TO_PR, ACQUIRE]],
      ["check-test", CHECK, [...UP_TO_PR, ACQUIRE, PREPARE, SYNTH, SYNTH]],
    ] as const) {
      const crashed = await run({ [kind]: [{ exit: 1 }, { exit: 1 }, { exit: 1 }] });
      expect(crashed.status, kind).toBe("FAILED");
      expect(commands(crashed), kind).toEqual([...before, own, own, own, ["escalate", ...issue, "--reason", "worker-failed"]]);
      expect(crashed.waits, kind).toEqual([30, 90]);

      const refused = await run({ [kind]: [{ exit: 2 }] });
      expect(commands(refused), kind).toEqual([...before, own, ["escalate", ...issue, "--reason", "worker-refused"]]);
    }
  });

  it("escalates when AcquireTest fails, without retrying it", async () => {
    const simulation = await run({ "acquire-test": [{ failure: { error: "factory.AcquireTestFailed", cause: "failed" } }] });
    expect(simulation.status).toBe("FAILED");
    expect(commands(simulation).slice(-2)).toEqual([ACQUIRE, ["escalate", ...issue, "--reason", "worker-failed"]]);
  });

  it("passes only pointers through the deploy states, whatever the token's answer holds", async () => {
    const leaky = { approvedBy: "miklospocsaji", log: "diff --git a/x b/x", apiKey: "sk-ant-api-stand-in" };
    const simulation = await run({ "acquire-test": [{ success: { exitCode: 0, ...leaky } }], "check-test": [{ exit: 22 }, { exit: 0 }], deploy: [{ exit: 1 }, { exit: 0 }, { exit: 0 }] });

    expect(simulation.status).toBe("SUCCEEDED");
    for (const record of simulation.records) {
      for (const value of [record.input, record.output]) {
        if (value === undefined || typeof value === "string") continue;
        for (const key of Object.keys(value as object)) expect(["issueNumber", "resume", "exitCode", "decision", "entry"], `${record.state}: ${key}`).toContain(key);
      }
      expect(JSON.stringify(record), record.state).not.toMatch(/approvedBy|diff --git|sk-ant-/);
    }
  });
});

describe("state machine definition: QA (add-qa-explorer)", () => {
  const ACQUIRE = ["acquire-test", ...issue];
  const PREPARE = ["prepare-test", ...issue];
  const CHECK = ["check-test", ...issue];
  const CHECK_QA = ["check-qa", ...issue];
  const CHANGE = ["--change", CHANGE_ID];
  const UP_TO_PR = [...UP_TO_APPROVED, ["design", ...issue], ["plan", ...issue], step("1.1"), step("1.2"), REVIEW, OPEN_PR];
  /** One deploy, from PrepareTest to CheckTest: the synth and the deployer task both run `--change <id>`. */
  const DEPLOY = [PREPARE, CHANGE, CHANGE, CHECK];
  const answer = (exitCode: number, tasks: string[] = []): TaskOutcome => ({ success: { exitCode, tasks } });

  it("runs the QA task after CheckTest's exit 0, then CheckQA as a token task, and goes to AwaitAcceptance on exit 0", async () => {
    expect(WORKER_EXIT.qaRetry).toBe(23);
    const states = allStates();
    expect(states["CheckTestExit"]?.["Choices"]).toContainEqual(expect.objectContaining({ Next: "QA" }));
    expect(states["CheckQA"]).toMatchObject({ Resource: RUN_TASK_WAIT_FOR_TOKEN, TimeoutSeconds: CHECK_QA_TIMEOUT_SECONDS, Next: "CheckQAExit" });

    const simulation = await run();

    expect(simulation.status).toBe("SUCCEEDED");
    expect(commands(simulation).slice(UP_TO_PR.length)).toEqual([ACQUIRE, ...DEPLOY, CHANGE, CHECK_QA, ...TO_RELEASE]);
    const [qa] = simulation.tasks.filter((task) => kindOf(task) === "qa");
    expect(qa?.resource).toBe(RUN_TASK_SYNC);
    expect(qa?.arguments).toMatchObject({
      Cluster: CONFIG.cluster,
      TaskDefinition: "FactoryQa",
      LaunchType: "FARGATE",
      NetworkConfiguration: { AwsvpcConfiguration: { Subnets: CONFIG.subnets, SecurityGroups: ["sg-0build"], AssignPublicIp: "ENABLED" } },
    });
    expect((qa?.arguments["Overrides"] as { ContainerOverrides: Record<string, unknown>[] }).ContainerOverrides).toEqual([{ Name: "qa", Command: CHANGE }]);
    expect(qa?.environment).toEqual({});
    const check = simulation.tasks.find((task) => kindOf(task) === "check-qa");
    expect(check?.environment).toEqual({ FACTORY_TASK_TOKEN: check?.taskToken });
    expect(simulation.path.slice(simulation.path.indexOf("CheckQA"), simulation.path.indexOf("CheckQA") + 3)).toEqual(["CheckQA", "CheckQAExit", "AwaitAcceptance"]);
  });

  it("times the QA task out after 60 minutes, and retries a crashed or timed-out one twice, then checks", async () => {
    expect(allStates()["QA"]?.["TimeoutSeconds"]).toBe(QA_TIMEOUT_SECONDS);
    expect(QA_TIMEOUT_SECONDS).toBe(3600);
    for (const [label, crash] of [...crashes, ["times out", { timedOut: true }] as [string, TaskOutcome]]) {
      const simulation = await run({ qa: [crash, crash, crash] });
      expect(simulation.status, label).toBe("SUCCEEDED");
      expect(commands(simulation).slice(UP_TO_PR.length + 1 + DEPLOY.length), label).toEqual([CHANGE, CHANGE, CHANGE, CHECK_QA, ...TO_RELEASE]);
      expect(simulation.waits, label).toEqual([30, 90]);
    }
    const refused = await run({ qa: [{ exit: 2 }] });
    expect(commands(refused).slice(UP_TO_PR.length + 1 + DEPLOY.length)).toEqual([CHANGE, CHECK_QA, ...TO_RELEASE]);
    expect(refused.waits).toEqual([]);
  });

  it("runs the QA task again on exit 23, with its retries unused", async () => {
    const simulation = await run({ "check-qa": [answer(23), answer(23), answer(0)], qa: [{ exit: 1 }, { exit: 0 }, { exit: 0 }, { exit: 1 }, { exit: 0 }] });

    expect(simulation.status).toBe("SUCCEEDED");
    expect(commands(simulation).slice(UP_TO_PR.length + 1 + DEPLOY.length)).toEqual([CHANGE, CHANGE, CHECK_QA, CHANGE, CHECK_QA, CHANGE, CHANGE, CHECK_QA, ...TO_RELEASE]);
    // One retry before the first check, one before the third, each from zero.
    expect(simulation.waits).toEqual([30, 30]);
    expect(kinds(simulation).filter((kind) => kind === "prepare-test")).toHaveLength(1);
  });

  it("Scenario: QA fix round is reviewed and deployed again", async () => {
    const simulation = await run({ "check-qa": [answer(14, ["1.2"]), answer(0)] });

    expect(simulation.status).toBe("SUCCEEDED");
    // The reopened task is built, then Review on the new head, OpenPullRequest, AcquireTest (which the holder passes at once), the deploy and QA.
    expect(commands(simulation).slice(UP_TO_PR.length)).toEqual([ACQUIRE, ...DEPLOY, CHANGE, CHECK_QA, step("1.2"), REVIEW, OPEN_PR, ACQUIRE, ...DEPLOY, CHANGE, CHECK_QA, ...TO_RELEASE]);
    expect(simulation.path.at(-1)).toBe("Released");
  });

  it("deploys again from PrepareTest after 60 s on exit 22, then runs QA again", async () => {
    const simulation = await run({ "check-qa": [answer(22), answer(0)] });

    expect(simulation.status).toBe("SUCCEEDED");
    expect(commands(simulation).slice(UP_TO_PR.length)).toEqual([ACQUIRE, ...DEPLOY, CHANGE, CHECK_QA, ...DEPLOY, CHANGE, CHECK_QA, ...TO_RELEASE]);
    expect(simulation.waits).toEqual([DEPLOY_WAIT_SECONDS]);
    expect(kinds(simulation).filter((kind) => kind === "acquire-test")).toHaveLength(1);
  });

  it("ends failed with no Escalate task on exit 3, and escalates on any other answer or a failure, without retrying", async () => {
    const escalated = await run({ "check-qa": [answer(3)] });
    expect(escalated.status).toBe("FAILED");
    expect(escalated.error).toBe("WorkItemEscalated");
    expect(kinds(escalated).at(-1)).toBe("check-qa");

    for (const outcome of [answer(7), { success: {} }, { failure: { error: "factory.CheckQaFailed", cause: "boom" } }] as TaskOutcome[]) {
      const simulation = await run({ "check-qa": [outcome] });
      expect(simulation.status).toBe("FAILED");
      expect(commands(simulation).slice(-2)).toEqual([CHECK_QA, ["escalate", ...issue, "--reason", "worker-failed"]]);
    }
  });

  it("takes the tasks from CheckQA's answer only on exit 14", async () => {
    const simulation = await run({ "check-qa": [answer(23, ["9.9"]), answer(14, ["1.1", "1.2"]), answer(0)] });
    expect(commands(simulation).filter((command) => command[0] === "step").slice(2)).toEqual([step("1.1"), step("1.2")]);
  });

  it("passes only pointers through QA and CheckQA, whatever the token's answer holds", async () => {
    const leaky = { report: { verdict: "issues" }, findings: ["the token is sk-ant-api-stand-in"], screenshot: "https://d1234abcd.cloudfront.net/x/desktop-1.png" };
    const simulation = await run({ "check-qa": [{ success: { exitCode: 23, tasks: [], ...leaky } }, { success: { exitCode: 14, tasks: ["1.2"], ...leaky } }, { success: { exitCode: 0, tasks: [], ...leaky } }] });

    expect(simulation.status).toBe("SUCCEEDED");
    for (const record of simulation.records) {
      for (const value of [record.input, record.output]) {
        if (value === undefined || typeof value === "string") continue;
        for (const key of Object.keys(value as object)) expect(["issueNumber", "resume", "exitCode", "decision", "entry"], `${record.state}: ${key}`).toContain(key);
      }
      expect(JSON.stringify(record), record.state).not.toMatch(/verdict|sk-ant-|cloudfront/);
    }
  });
});

describe("state machine definition: acceptance and release (add-acceptance-release)", () => {
  const ACQUIRE = ["acquire-test", ...issue];
  const CHECK_QA = ["check-qa", ...issue];
  const AWAIT = ["await-acceptance", ...issue];
  const TRIAGE = ["triage", ...issue];
  const ARCHIVE = ["archive", ...issue];
  const MERGE = ["merge", ...issue];
  const PREPARE_PROD = ["prepare-prod", ...issue];
  const CHECK_PROD = ["check-prod", ...issue];
  const CHANGE = ["--change", CHANGE_ID];
  const DEPLOY_TEST = [["prepare-test", ...issue], CHANGE, CHANGE, ["check-test", ...issue]];
  const UP_TO_PR = [...UP_TO_APPROVED, ["design", ...issue], ["plan", ...issue], step("1.1"), step("1.2"), REVIEW, OPEN_PR];
  /** Up to and including CheckQA's clean report. */
  const UP_TO_QA = [...UP_TO_PR, ACQUIRE, ...DEPLOY_TEST, CHANGE, CHECK_QA];
  const RELEASE = [ARCHIVE, MERGE, PREPARE_PROD, CHANGE, CHANGE, CHECK_PROD];
  const answer = (exitCode: number, tasks: string[] = []): TaskOutcome => ({ success: { exitCode, tasks } });
  const decision = (word: string): TaskOutcome => ({ success: { decision: word } });

  it("waits for the owner's acceptance after a clean QA report, then archives, merges, deploys production and ends released", async () => {
    const states = allStates();
    expect(states["CheckQAExit"]?.["Choices"]).toContainEqual(expect.objectContaining({ Next: "AwaitAcceptance" }));
    expect(states["AwaitAcceptance"]).toMatchObject({ Resource: RUN_TASK_WAIT_FOR_TOKEN, Next: "AcceptanceDecision" });
    expect(states["AwaitAcceptance"]).not.toHaveProperty("TimeoutSeconds");
    expect(states["AwaitAcceptance"]).not.toHaveProperty("HeartbeatSeconds");
    expect(states).not.toHaveProperty("Done");

    const simulation = await run();

    expect(simulation.status).toBe("SUCCEEDED");
    expect(commands(simulation)).toEqual([...UP_TO_QA, AWAIT, ...RELEASE]);
    const awaiting = simulation.tasks.find((task) => kindOf(task) === "await-acceptance");
    expect(awaiting?.environment).toEqual({ FACTORY_TASK_TOKEN: awaiting?.taskToken });
    for (const kind of ["archive", "merge", "prepare-prod", "check-prod"]) {
      const task = simulation.tasks.find((t) => kindOf(t) === kind);
      expect(task?.resource, kind).toBe(RUN_TASK_SYNC);
      expect(task?.arguments, kind).toMatchObject({ TaskDefinition: "FactoryWorker", NetworkConfiguration: { AwsvpcConfiguration: { SecurityGroups: ["sg-0worker"] } } });
      expect(task?.environment, kind).toEqual({});
    }
    expect(simulation.path.slice(-3)).toEqual(["CheckProd", "CheckProdExit", "Released"]);
  });

  it("runs SynthProd as the synth task and DeployProd as the deployer, with the change id only and the test deploy's timeouts", async () => {
    const states = allStates();
    expect(states["SynthProd"]).toMatchObject({ TimeoutSeconds: SYNTH_TIMEOUT_SECONDS, Next: "SynthProdExit" });
    expect(states["DeployProd"]).toMatchObject({ TimeoutSeconds: DEPLOY_TIMEOUT_SECONDS, Next: "DeployProdExit" });

    const simulation = await run();

    const prod = simulation.tasks.slice(simulation.tasks.findIndex((task) => kindOf(task) === "prepare-prod") + 1, -1);
    expect(prod.map(kindOf)).toEqual(["synth", "deploy"]);
    for (const [task, definitionName, container] of [
      [prod[0], "FactorySynth", "synth"],
      [prod[1], "FactoryDeployer", "deployer"],
    ] as const) {
      expect(task?.arguments, container).toMatchObject({ TaskDefinition: definitionName, NetworkConfiguration: { AwsvpcConfiguration: { SecurityGroups: ["sg-0build"] } } });
      expect((task?.arguments["Overrides"] as { ContainerOverrides: Record<string, unknown>[] }).ContainerOverrides, container).toEqual([{ Name: container, Command: CHANGE }]);
      expect(task?.environment, container).toEqual({});
    }
  });

  it("retries a crashed or timed-out production synth or deployer task twice, then checks production, which records the missing outcome", async () => {
    for (const kind of ["synth", "deploy"] as const) {
      for (const [label, crash] of [...crashes, ["times out", { timedOut: true }] as [string, TaskOutcome]]) {
        // The test deploy's task succeeds; the production one crashes three times.
        const simulation = await run({ [kind]: [{ exit: 0 }, crash, crash, crash] });

        expect(simulation.status, `${kind} ${label}`).toBe("SUCCEEDED");
        expect(commands(simulation).slice(UP_TO_QA.length + 1), `${kind} ${label}`).toEqual([ARCHIVE, MERGE, PREPARE_PROD, CHANGE, CHANGE, CHANGE, CHANGE, CHECK_PROD]);
        expect(simulation.waits, `${kind} ${label}`).toEqual([30, 90]);
      }
      const refused = await run({ [kind]: [{ exit: 0 }, { exit: 2 }] });
      expect(commands(refused).slice(UP_TO_QA.length + 1), kind).toEqual(RELEASE);
      expect(refused.waits, kind).toEqual([]);
    }
  });

  it("Scenario: Acceptance decision routes the execution", async () => {
    const comment = "/revise The list's delete button should ask first";
    const simulation = await run({
      "await-acceptance": [{ success: { decision: "revise", comment } }, { success: { decision: "approve", comment } }],
      triage: [answer(14, ["1.2"])],
    });

    expect(simulation.status).toBe("SUCCEEDED");
    // The first round enters the reviewer's mapping of the revision; the second, Release.
    expect(commands(simulation).slice(UP_TO_QA.length)).toEqual([AWAIT, TRIAGE, step("1.2"), REVIEW, OPEN_PR, ACQUIRE, ...DEPLOY_TEST, CHANGE, CHECK_QA, AWAIT, ...RELEASE]);
    const decisions = simulation.records.filter((record) => record.state === "AwaitAcceptance").map((record) => record.output);
    expect(decisions).toEqual([{ decision: "revise" }, { decision: "approve" }]);
    for (const record of simulation.records) expect(JSON.stringify(record), record.state).not.toContain("delete button");
    // Anything but `revise` is an approval.
    const odd = await run({ "await-acceptance": [decision("## Why …")] });
    expect(commands(odd).slice(UP_TO_QA.length)).toEqual([AWAIT, ...RELEASE]);
  });

  it("Scenario: Revised change is accepted again", async () => {
    const simulation = await run({ "await-acceptance": [decision("revise"), decision("approve")], triage: [answer(14, ["1.3"])], step: [{ exit: 0 }, { exit: 0 }, { exit: 20 }, { exit: 0 }] });

    expect(simulation.status).toBe("SUCCEEDED");
    // Task 1.3 is built again, Review runs on the new head, AcquireTest passes at once for the
    // holder, the change is deployed to test, QA runs, and acceptance is asked again.
    expect(commands(simulation).slice(UP_TO_QA.length)).toEqual([
      AWAIT,
      TRIAGE,
      step("1.3"),
      build("1.3"),
      step("1.3"),
      REVIEW,
      OPEN_PR,
      ACQUIRE,
      ...DEPLOY_TEST,
      CHANGE,
      CHECK_QA,
      AWAIT,
      ...RELEASE,
    ]);
    expect(simulation.waits).toEqual([]);
  });

  it("runs Triage as a token task with a one-hour timeout, ends failed on exit 3, and escalates on any other answer or a failure, without retrying", async () => {
    expect(allStates()["Triage"]).toMatchObject({ Resource: RUN_TASK_WAIT_FOR_TOKEN, TimeoutSeconds: TRIAGE_TIMEOUT_SECONDS, Next: "TriageExit" });
    expect(TRIAGE_TIMEOUT_SECONDS).toBe(3600);

    const escalated = await run({ "await-acceptance": [decision("revise")], triage: [answer(3)] });
    expect(escalated.status).toBe("FAILED");
    expect(escalated.error).toBe("WorkItemEscalated");
    expect(kinds(escalated).at(-1)).toBe("triage");
    const triage = escalated.tasks.find((task) => kindOf(task) === "triage");
    expect(triage?.environment).toEqual({ FACTORY_TASK_TOKEN: triage?.taskToken });

    for (const outcome of [answer(0), answer(7), { success: {} }, { failure: { error: "factory.TriageFailed", cause: "boom" } }] as TaskOutcome[]) {
      const simulation = await run({ "await-acceptance": [decision("revise")], triage: [outcome] });
      expect(simulation.status).toBe("FAILED");
      expect(commands(simulation).slice(-2)).toEqual([TRIAGE, ["escalate", ...issue, "--reason", "worker-failed"]]);
    }
  });

  it("takes the tasks from Triage's answer only on exit 14", async () => {
    const simulation = await run({ "await-acceptance": [decision("revise"), decision("approve")], triage: [answer(14, ["1.1", "1.2"])] });
    expect(commands(simulation).filter((command) => command[0] === "step").slice(2)).toEqual([step("1.1"), step("1.2")]);
  });

  it("escalates when AwaitAcceptance fails, without retrying it", async () => {
    const simulation = await run({ "await-acceptance": [{ failure: { error: "factory.AwaitAcceptanceFailed", cause: "failed" } }] });
    expect(simulation.status).toBe("FAILED");
    expect(commands(simulation).slice(-2)).toEqual([AWAIT, ["escalate", ...issue, "--reason", "worker-failed"]]);
  });

  it("merges again after 60 s on exit 24, with the retries unused", async () => {
    expect(WORKER_EXIT.mergeAfterWait).toBe(24);
    expect(MERGE_WAIT_SECONDS).toBe(60);

    const simulation = await run({ merge: [{ exit: 1 }, { exit: 24 }, { exit: 24 }, { exit: 1 }, { exit: 0 }] });

    expect(simulation.status).toBe("SUCCEEDED");
    expect(commands(simulation).slice(UP_TO_QA.length + 1)).toEqual([ARCHIVE, MERGE, MERGE, MERGE, MERGE, MERGE, PREPARE_PROD, CHANGE, CHANGE, CHECK_PROD]);
    // A retry, two waits for the checks, then a retry from zero.
    expect(simulation.waits).toEqual([30, 60, 60, 30]);
  });

  it("ends failed with no Escalate task when Archive, Merge, PrepareProd or CheckProd escalates", async () => {
    for (const kind of ["archive", "merge", "prepare-prod", "check-prod"] as const) {
      const simulation = await run({ [kind]: [{ exit: 3 }] });
      expect(simulation.status, kind).toBe("FAILED");
      expect(simulation.error, kind).toBe("WorkItemEscalated");
      expect(kinds(simulation).at(-1), kind).toBe(kind);
    }
  });

  it("escalates a crashed Release worker state after two retries, and a refused one at once, through the escalate task", async () => {
    for (const [kind, own] of [
      ["archive", ARCHIVE],
      ["merge", MERGE],
      ["prepare-prod", PREPARE_PROD],
      ["check-prod", CHECK_PROD],
    ] as const) {
      const crashed = await run({ [kind]: [{ exit: 1 }, { notStarted: true }, { exit: 1 }] });
      expect(crashed.status, kind).toBe("FAILED");
      expect(commands(crashed).slice(-4), kind).toEqual([own, own, own, ["escalate", ...issue, "--reason", "worker-failed"]]);
      expect(crashed.waits, kind).toEqual([30, 90]);

      const refused = await run({ [kind]: [{ exit: 2 }] });
      expect(commands(refused).slice(-2), kind).toEqual([own, ["escalate", ...issue, "--reason", "worker-refused"]]);
    }
  });

  it("never deploys production again after a failure: CheckProd has no infrastructure route", async () => {
    const routes = (allStates()["CheckProdExit"]?.["Choices"] as { Next: string }[]).map((choice) => choice.Next);
    expect(routes).not.toContain("WaitDeploy");
    expect(routes).not.toContain("PrepareProd");
    // An exit 22 from CheckProd is no route of its own: a crash, retried, then escalated.
    const simulation = await run({ "check-prod": [{ exit: 22 }, { exit: 22 }, { exit: 22 }] });
    expect(simulation.status).toBe("FAILED");
    expect(kinds(simulation).filter((kind) => kind === "prepare-prod")).toHaveLength(1);
  });

  it("enters AcquireRelease from Adopt's answer release, a token task with no timeout, then archives", async () => {
    const states = allStates();
    expect(states["AcquireRelease"]).toMatchObject({ Resource: RUN_TASK_WAIT_FOR_TOKEN, Next: "Archive" });
    expect(states["AcquireRelease"]).not.toHaveProperty("TimeoutSeconds");

    const simulation = await run({ adopt: [{ success: adopted("release") }] }, RESUMED);

    expect(simulation.status).toBe("SUCCEEDED");
    expect(commands(simulation)).toEqual([ADOPT, ACQUIRE, ...RELEASE]);
    const acquire = simulation.tasks.find((task) => kindOf(task) === "acquire-test");
    expect(acquire?.environment).toEqual({ FACTORY_TASK_TOKEN: acquire?.taskToken });
    expect(simulation.path.slice(0, 6)).toEqual(["Start", "StartChoice", "Adopt", "AdoptExit", "AcquireRelease", "Archive"]);
    // The production deploy runs on Adopt's change id.
    expect(commands(simulation).filter((command) => command[0] === "--change")).toEqual([CHANGE, CHANGE]);
  });

  it("escalates when AcquireRelease fails, without retrying it", async () => {
    const simulation = await run({ adopt: [{ success: adopted("release") }], "acquire-test": [{ failure: { error: "factory.AcquireTestFailed", cause: "failed" } }] }, RESUMED);
    expect(simulation.status).toBe("FAILED");
    expect(commands(simulation)).toEqual([ADOPT, ACQUIRE, ["escalate", ...issue, "--reason", "worker-failed"]]);
  });

  it("enters Review from Adopt's answer acceptance, then deploys to test, runs QA and asks for acceptance again", async () => {
    const simulation = await run({ adopt: [{ success: adopted("acceptance") }] }, RESUMED);

    expect(simulation.status).toBe("SUCCEEDED");
    expect(commands(simulation)).toEqual([ADOPT, REVIEW, OPEN_PR, ACQUIRE, ...DEPLOY_TEST, CHANGE, CHECK_QA, AWAIT, ...RELEASE]);
  });

  it("passes only pointers through acceptance, Triage and Release, whatever the tokens' answers hold", async () => {
    const leaky = { approvedBy: "miklospocsaji", comment: "/revise make it blue", findings: ["the token is sk-ant-api-stand-in"], mergeCommit: "0123abcd" };
    const simulations = [
      await run({
        "await-acceptance": [{ success: { decision: "revise", ...leaky } }, { success: { decision: "approve", ...leaky } }],
        triage: [{ success: { exitCode: 14, tasks: ["1.2"], ...leaky } }],
        merge: [{ exit: 24 }, { exit: 0 }],
      }),
      await run({ adopt: [{ success: { ...adopted("release"), ...leaky } }], "acquire-test": [{ success: { exitCode: 0, ...leaky } }] }, RESUMED),
    ];
    for (const simulation of simulations) {
      expect(simulation.status).toBe("SUCCEEDED");
      for (const record of simulation.records) {
        for (const value of [record.input, record.output]) {
          if (value === undefined || typeof value === "string") continue;
          for (const key of Object.keys(value as object)) expect(["issueNumber", "resume", "exitCode", "decision", "entry"], `${record.state}: ${key}`).toContain(key);
        }
        for (const key of Object.keys(record.variables)) expect(["issueNumber", "changeId", "tasks", "taskId", "tries", "itemTries", "reason"], key).toContain(key);
        expect(JSON.stringify(record), record.state).not.toMatch(/approvedBy|make it blue|sk-ant-|0123abcd/);
      }
    }
  });
});
