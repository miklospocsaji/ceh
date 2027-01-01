/**
 * A target: one repository the factory works on, as `targets/<name>/target.yaml` describes it
 * (ADR 0014). Everything the factory knows about the repository is here: where it is, who may
 * approve, which commands check it, and which paths its build roles may write. The writable
 * globs are a security boundary, so the loader refuses any that leave the target's own code.
 */
import { lstat, readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { minimatch } from "minimatch";
import { parse } from "yaml";
import { z } from "zod";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const TARGETS_DIR = "targets";
/** A target's folder of files for QA to upload (add-qa-files). */
const QA_FILES_DIR = "qa-files";
const CHANGE_ID = "{changeId}";

const NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
/** Words of these characters, separated by single spaces: nothing a shell would read as syntax. */
const COMMAND = /^[A-Za-z0-9@%+=:,./_{}-]+( [A-Za-z0-9@%+=:,./_{}-]+)*$/;
/** First path segments no role of a target may write: the change and specs, git, CI and the session's own settings. */
const RESERVED = ["openspec", ".git", ".github", ".claude"];

/** A command: plain words, with no placeholder unless `placeholder` allows `{changeId}`. */
const command = (placeholder = false) =>
  z
    .string()
    .regex(COMMAND, "must be plain words separated by single spaces, with no quoting or shell syntax")
    .refine((text) => !/[{}]/.test(placeholder ? text.replaceAll(CHANGE_ID, "") : text), placeholder ? `may hold only the placeholder ${CHANGE_ID}` : "may hold no placeholder");

/** Why a path or glob may not be in a target config; undefined if it may. A leading `!` marks an exclusion. */
function pathProblem(value: string): string | undefined {
  const path = value.startsWith("!") ? value.slice(1) : value;
  const segments = path.replace(/\/$/, "").split("/");
  const first = segments[0] ?? "";
  if (path === "" || path.startsWith("/") || path.startsWith("~")) return "must be relative to the repository";
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return "must not hold empty, `.` or `..` segments";
  if (/[*?[\]{}()!]/.test(first)) return "must start with a literal folder or file name";
  if (RESERVED.includes(first)) return `must not start with ${first}`;
  return undefined;
}

const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const OUT = "{out}";

/** The synth command: a plain command holding `{out}`, the assembly's folder, exactly once, and no other placeholder. */
const synthCommand = z
  .string()
  .regex(COMMAND, "must be plain words separated by single spaces, with no quoting or shell syntax")
  .refine((text) => text.split(OUT).length === 2, `must hold the placeholder ${OUT} exactly once, for the assembly's folder`)
  .refine((text) => !/[{}]/.test(text.replaceAll(OUT, "")), `may hold only the placeholder ${OUT}`);

/**
 * A literal https URL: no placeholder, so the worker never fills one in from a stack's outputs,
 * which an agent-written template sets, and no credentials in it.
 */
const httpsUrl = z.string().superRefine((value, ctx) => {
  let url: URL | undefined;
  try {
    url = /[{}]/.test(value) ? undefined : new URL(value);
  } catch {
    url = undefined;
  }
  if (url?.protocol !== "https:" || url.username !== "" || url.password !== "") {
    ctx.addIssue({ code: "custom", message: `${value} must be a literal https URL, with no placeholder or credentials` });
  }
});

/**
 * An origin the QA browser may load: a literal https origin, with no path, query, credentials or
 * placeholder, written exactly as the browser would name it.
 */
const origin = z.string().superRefine((value, ctx) => {
  let url: URL | undefined;
  try {
    url = /[{}*]/.test(value) ? undefined : new URL(value);
  } catch {
    url = undefined;
  }
  if (url?.protocol !== "https:" || url.origin !== value) {
    ctx.addIssue({ code: "custom", message: `${value} must be a literal https origin, with no path, query, credentials or placeholder` });
  }
});

/** A CloudFormation stack name. */
const stackName = z.string().regex(/^[A-Za-z][A-Za-z0-9-]{0,127}$/, "must be a CloudFormation stack name");

/** The only stacks the deployer may deploy to an environment; an assembly with any other is refused. */
const stacks = z
  .array(stackName)
  .min(1)
  .refine((names) => new Set(names).size === names.length, "must not list a stack twice");

/** A list of plain strings that each match `pattern`, not empty and with none twice; an error names the value. */
const literalList = (pattern: RegExp, what: string) =>
  z
    .array(
      z.string().superRefine((value, ctx) => {
        if (!pattern.test(value)) ctx.addIssue({ code: "custom", message: `${value} must be ${what}` });
      }),
    )
    .min(1)
    .refine((values) => new Set(values).size === values.length, "must not list a value twice");

/** The CloudFormation resource types a template may hold (add-release-checks): AWS or custom, with no wildcard. */
const resourceTypes = literalList(/^(AWS::[A-Za-z0-9]+::[A-Za-z0-9]+|Custom::[A-Za-z0-9_@-]+)$/, "an AWS::<service>::<type> or Custom::<name> resource type, with no wildcard");

/** The SSM parameters an environment's template may read (add-release-checks): literal absolute names. */
const parameters = literalList(/^(\/[A-Za-z0-9_.-]+)+$/, "a literal absolute SSM parameter name, such as /app/test/name");

const testEnvironment = z.strictObject({
  /** The branch deployed to `test`: the default branch plus one change, force-pushed at every deploy. */
  branch: z.string().regex(BRANCH, "must be a branch name"),
  /** Run by the synth task in the target's build image, with no credentials; `{out}` is the assembly's folder. */
  synth: synthCommand,
  /** The only stacks the deployer may deploy; an assembly with any other is refused. */
  stacks,
  /** The only SSM parameters its template may read. */
  parameters,
  /** Must answer 200 with the deployed commit. */
  smoke: httpsUrl,
  /** Where the owner tries the change. */
  web: httpsUrl,
  /** The only origins QA's browser may load (add-qa-explorer, decision 3); they hold the web URL's origin. */
  origins: z
    .array(origin)
    .min(1)
    .refine((origins) => new Set(origins).size === origins.length, "must not list an origin twice"),
});

/**
 * Production (add-acceptance-release): always deployed from the default branch by Release, after
 * the factory's merge, so it has no branch; QA never runs there, so it has no origins.
 */
const prodEnvironment = z.strictObject({
  /** Run by the synth task in the target's build image, with no credentials; `{out}` is the assembly's folder. */
  synth: synthCommand,
  /** The only stacks the deployer may deploy to production; none of them may be a test stack. */
  stacks,
  /** The only SSM parameters its template may read. */
  parameters,
  /** Must answer 200 with the deployed commit. */
  smoke: httpsUrl,
  /** Where the change is released to. */
  web: httpsUrl,
});

/** Where the target's app runs: one AWS account and region, its `test` environment (add-test-deploy) and `prod` (add-acceptance-release). */
const environments = z
  .strictObject({
    account: z.string().regex(/^\d{12}$/, "must be a 12-digit AWS account id, quoted"),
    region: z.string().regex(/^[a-z]{2}(-[a-z]+)+-\d+$/, "must be an AWS region"),
    /** The only resource types a template may hold, in both environments: one app stack is deployed twice. */
    resourceTypes,
    test: testEnvironment,
    prod: prodEnvironment,
  })
  .superRefine((environments, ctx) => {
    // A production deploy must never be able to touch a test stack, nor a test deploy production.
    const both = environments.prod.stacks.filter((stack) => environments.test.stacks.includes(stack));
    if (both.length > 0) {
      ctx.addIssue({ code: "custom", path: ["prod", "stacks"], message: `${both.join(", ")} is listed for both test and prod` });
    }
  });

/** The merge (add-acceptance-release, decision 12): the checks that must succeed on a pull request's head before the factory merges it. */
const merge = z.strictObject({
  /** Check run names or commit status contexts, matched exactly. */
  checks: z
    .array(z.string().min(1, "must be a check's name"))
    .min(1)
    .refine((checks) => new Set(checks).size === checks.length, "must not list a check twice"),
});

/** The only placeholders of a sign-in, filled from the QA login by the QA task, never by the model. */
const USERNAME = "{username}";
const PASSWORD = "{password}";

/** Text of a sign-in step that is not a fill value: `{username}` may stand in it (a wait for the signed-in name), `{password}` and any other placeholder never. */
const stepText = z
  .string()
  .min(1)
  .refine((text) => !/[{}]/.test(text.replaceAll(USERNAME, "")), `may hold only the placeholder ${USERNAME}; ${PASSWORD} is only a fill value`);
/** Text that names an element: no placeholder at all. */
const elementText = z
  .string()
  .min(1)
  .refine((text) => !/[{}]/.test(text), "may hold no placeholder; {username} and {password} are only fill values");

/** An element of the sign-in page: by its ARIA role and accessible name, or by its label. */
const elementFields = { role: elementText.optional(), name: elementText.optional(), label: elementText.optional() };
const namesOneElement = (element: { role?: string | undefined; name?: string | undefined; label?: string | undefined }): boolean =>
  element.label !== undefined ? element.role === undefined && element.name === undefined : element.role !== undefined && element.name !== undefined;
const NAMES_ONE_ELEMENT = "must name an element by role and name, or by label";

/** A fill value: literal text, or exactly one of the placeholders. */
const fillValue = z
  .string()
  .min(1)
  .refine((text) => text === USERNAME || text === PASSWORD || !/[{}]/.test(text), `must be ${USERNAME}, ${PASSWORD} or text with no placeholder`);

/**
 * One declared sign-in step (add-qa-explorer, decision 4): data the QA task follows, never code.
 * Exactly one of `click`, `fill` and `wait`, so an error names the step's own field.
 */
const loginStep = z
  .strictObject({
    click: z.strictObject(elementFields).refine(namesOneElement, NAMES_ONE_ELEMENT).optional(),
    fill: z.strictObject({ ...elementFields, value: fillValue }).refine(namesOneElement, NAMES_ONE_ELEMENT).optional(),
    wait: z
      .strictObject({ origin: origin.optional(), text: stepText.optional() })
      .refine((wait) => wait.origin !== undefined || wait.text !== undefined, "must wait for an origin, a text or both")
      .optional(),
  })
  .refine((step) => Object.keys(step).length === 1, "must be exactly one of click, fill and wait")
  .transform((step) => step as LoginStep);

/** An element named by its ARIA role and accessible name, or by its label. */
export type LoginElement = { role: string; name: string } | { label: string };
/** One sign-in step, of exactly one kind. */
export type LoginStep = { click: LoginElement } | { fill: LoginElement & { value: string } } | { wait: { origin?: string; text?: string } };

const path = z.string().superRefine((value, ctx) => {
  const problem = pathProblem(value);
  if (problem !== undefined) ctx.addIssue({ code: "custom", message: `${value} ${problem}` });
});

/** A path with no wildcard, space or line break. */
const PLAIN_PATH = /^[A-Za-z0-9@._/-]*$/;
/** One file of the repository. It goes into QA's prompt, so it is a plain path: no wildcard, space or line break. */
const literalPath = path.refine((value) => PLAIN_PATH.test(value), "must be the plain path of one file");

/** The role whose `writable` entry lists documents, not globs: see `revisionDocuments`. */
const PROPOSAL_AUTHOR = "proposal-author";
/** The target's decisions: a revision never rewrites one. */
const ADR_DIR = "docs/adr/";

/** Why a path may not be a document that a revision at acceptance corrects (fix-revise-updates-spec, decision 2); undefined if it may. */
function documentProblem(value: string): string | undefined {
  if (!PLAIN_PATH.test(value) || !value.endsWith(".md")) return "must be the literal path of one Markdown file, with no wildcard";
  if (value.startsWith(ADR_DIR)) return `must not be under ${ADR_DIR}`;
  return undefined;
}

/** A time zone's IANA name. `Intl` also takes an offset such as `+01:00`, which is no name. */
const timezone = z.string().superRefine((value, ctx) => {
  let known = /^[A-Za-z]/.test(value);
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
  } catch {
    known = false;
  }
  if (!known) ctx.addIssue({ code: "custom", message: `${value} must be the IANA name of a time zone, such as Europe/Budapest` });
});

/**
 * A file QA may upload (add-qa-files): its name under the target's `qa-files/`, a line for the
 * prompt on what it holds and, for a copy of one of the repository's fixtures, that fixture's
 * path, since the specs use the fixtures' names (add-qa-skip-check).
 */
const qaFile = z.strictObject({
  name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "must be a plain file name, with no path"),
  about: z.string().regex(/^\S(.*\S)?$/, "must be one line that says what the file holds"),
  fixture: literalPath.optional(),
});

/**
 * QA's settings (add-qa-explorer): the viewports, the browsers' time zone, the paths of the
 * browser tests, the sign-in if QA signs in (without one QA runs signed out), and the files it
 * may upload, if any.
 */
const qa = z.strictObject({
  viewports: z
    .array(z.enum(["desktop", "mobile"]))
    .min(1)
    .refine((viewports) => new Set(viewports).size === viewports.length, "must not list a viewport twice"),
  /** The time zone both viewports' browsers run in. */
  timezone,
  /** The globs of the tests that render the app: a scenario one of them names is checked in the browser (add-qa-skip-check). */
  browserTests: z
    .array(path)
    .min(1)
    .refine((globs) => new Set(globs).size === globs.length, "must not list a path twice"),
  login: z
    .strictObject({
      /** Where the sign-in starts: a literal https URL on one of the test environment's origins. */
      start: httpsUrl,
      steps: z.array(loginStep).min(1),
    })
    .optional(),
  files: z
    .array(qaFile)
    .min(1)
    .refine((files) => new Set(files.map((file) => file.name)).size === files.length, "must not list a file twice")
    .optional(),
});

export const TargetSchema = z
  .strictObject({
    /** The target's name, which is also its folder under `targets/`. */
    name: z.string().regex(NAME, "must be kebab-case"),
    /** `<owner>/<repo>` on GitHub. */
    repository: z.string().regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/, "must be <owner>/<repo>"),
    /** The branch pull requests merge into. */
    defaultBranch: z.string().regex(BRANCH, "must be a branch name"),
    /** The only login whose `/approve` counts (ADR 0009). */
    owner: z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/, "must be a GitHub login"),
    commands: z.strictObject({
      /** Run in the build container's clone before each session, online, with no credential. */
      install: command(),
      typecheck: command(),
      lint: command(),
      /** A Vitest run: the gates append their reporters and every `unitTestPath`. */
      unit: command(),
      /** `{changeId}` is replaced by the change id. */
      specValidate: command(true),
    }),
    /** What the unit command runs: its last arguments, in this order. */
    unitTestPath: z.array(path).min(1),
    /** Where scenario coverage looks for tests when there is no Vitest report: every one of them. */
    coverageTestsDir: z.array(path).min(1),
    /** The architect's path, which no build role's globs may match; the implementer of a task that finishes an interim form may write that form's file (add-interim-contracts). */
    contracts: path,
    /**
     * The writable globs per role name; a `!` glob excludes what it matches. Under `proposal-author`
     * they are literal Markdown documents, which it may write only for a revision at acceptance.
     */
    writable: z.record(z.string().regex(NAME, "must be a role name"), z.array(path).min(1)),
    /** The estimated model cost a work item may reach, in USD, per auth mode (ADR 0006): real money only in `api-key` mode. */
    budgetUsd: z.strictObject({ "api-key": z.number().positive(), subscription: z.number().positive() }),
    environments,
    merge,
    qa,
  })
  .superRefine((target, ctx) => {
    const { test } = target.environments;
    // QA's browser opens the web URL, so its origin must be one it may load.
    const webOrigin = originOf(test.web);
    if (webOrigin !== undefined && !test.origins.includes(webOrigin)) {
      ctx.addIssue({
        code: "custom",
        path: ["environments", "test", "origins"],
        message: `the origins ${test.origins.join(", ")} do not hold the web URL's origin ${webOrigin}`,
      });
    }
    const login = target.qa.login;
    if (login !== undefined) {
      const start = originOf(login.start);
      if (start !== undefined && !test.origins.includes(start)) {
        ctx.addIssue({ code: "custom", path: ["qa", "login", "start"], message: `the sign-in's start ${login.start} is on none of the test environment's origins` });
      }
      login.steps.forEach((step, index) => {
        if ("wait" in step && step.wait.origin !== undefined && !test.origins.includes(step.wait.origin)) {
          ctx.addIssue({ code: "custom", path: ["qa", "login", "steps", index, "wait", "origin"], message: `${step.wait.origin} is none of the test environment's origins` });
        }
      });
    }
    // Scenarios are looked for in the coverage test directories only, so a glob outside them, or a `!` glob, would match nothing.
    const testDirs = target.coverageTestsDir.map((dir) => `${dir.replace(/\/$/, "")}/`);
    target.qa.browserTests.forEach((glob, index) => {
      if (!testDirs.some((dir) => glob.startsWith(dir))) {
        ctx.addIssue({ code: "custom", path: ["qa", "browserTests", index], message: `${glob} is under none of the coverage test directories ${target.coverageTestsDir.join(", ")}` });
      }
    });
    // The worker force-pushes the test branch, so it can never be the branch pull requests merge into.
    if (target.environments.test.branch === target.defaultBranch) {
      ctx.addIssue({
        code: "custom",
        path: ["environments", "test", "branch"],
        message: `the test environment's branch ${target.environments.test.branch} is the default branch, which is never force-pushed`,
      });
    }
    (target.writable[PROPOSAL_AUTHOR] ?? []).forEach((document, index) => {
      const problem = documentProblem(document);
      if (problem !== undefined) ctx.addIssue({ code: "custom", path: ["writable", PROPOSAL_AUTHOR, index], message: `${document} ${problem}` });
    });
    // A probe file under the contracts path: no role's globs may match it.
    const probe = `${target.contracts.replace(/\/$/, "")}/contract.ts`;
    for (const [role, globs] of Object.entries(target.writable)) {
      if (matchesGlobs(probe, globs) || matchesGlobs(target.contracts, globs)) {
        ctx.addIssue({ code: "custom", path: ["writable", role], message: `the ${role} could write the contracts path ${target.contracts}; exclude it with a ! glob` });
      }
    }
  });

export type Target = z.infer<typeof TargetSchema>;

/** A URL's origin, or undefined if it is no URL: another check names that problem. */
function originOf(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

/** As the role guard matches writable paths: a glob matches the path and no `!` glob does. */
function matchesGlobs(file: string, globs: readonly string[]): boolean {
  const matches = (glob: string): boolean => minimatch(file, glob, { dot: true });
  return !globs.some((glob) => glob.startsWith("!") && matches(glob.slice(1))) && globs.some((glob) => !glob.startsWith("!") && matches(glob));
}

/** Whether a repository-relative path is one of the target's browser tests (`qa.browserTests`). */
export function isBrowserTest(target: Pick<Target, "qa">, file: string): boolean {
  return matchesGlobs(file, target.qa.browserTests);
}

/**
 * The documents outside a change's folder that a revision at acceptance may correct
 * (`writable.proposal-author`): literal paths, none if the target lists none. The proposal author
 * may write them only in that mode, never for a proposal.
 */
export function revisionDocuments(target: Pick<Target, "writable">): readonly string[] {
  return target.writable[PROPOSAL_AUTHOR] ?? [];
}

export class TargetConfigError extends Error {
  readonly target: string;
  readonly field: string;

  constructor(target: string, field: string, detail: string) {
    super(`target ${target}: invalid ${field}: ${detail}`);
    this.name = "TargetConfigError";
    this.target = target;
    this.field = field;
  }
}

export interface TargetOptions {
  /** The folder that holds `targets/`; defaults to this repository. */
  root?: string;
}

/** Loads and validates `targets/<name>/target.yaml`; any problem is a TargetConfigError naming the target and the field. */
export async function loadTarget(name: string, options: TargetOptions = {}): Promise<Target> {
  if (!NAME.test(name)) throw new TargetConfigError(name, "name", "a target's name is kebab-case");
  const file = join(TARGETS_DIR, name, "target.yaml");
  let raw: string;
  try {
    raw = await readFile(join(options.root ?? REPO_ROOT, file), "utf8");
  } catch (error) {
    const reason = (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : String(error);
    throw new TargetConfigError(name, "config", `${file} is ${reason}`);
  }
  let data: unknown;
  try {
    data = parse(raw);
  } catch (error) {
    throw new TargetConfigError(name, "config", `${file} is not valid YAML: ${String(error)}`);
  }
  const parsed = TargetSchema.safeParse(data);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new TargetConfigError(name, issue?.path.join(".") || "config", issue?.message ?? "invalid");
  }
  if (parsed.data.name !== name) throw new TargetConfigError(name, "name", `${file} names the target ${parsed.data.name}`);
  for (const [index, { name: qaFileName }] of (parsed.data.qa.files ?? []).entries()) {
    // lstat: a symbolic link, which could lead out of the target's folder, is refused too.
    const found = await lstat(qaFilePath(name, qaFileName, options)).catch(() => undefined);
    if (found?.isFile() !== true) {
      throw new TargetConfigError(name, `qa.files.${String(index)}.name`, `${join(TARGETS_DIR, name, QA_FILES_DIR, qaFileName)} is missing or is not a regular file`);
    }
  }
  return parsed.data;
}

/** Where a target's QA file is, in this repository or the image. */
export function qaFilePath(target: string, file: string, options: TargetOptions = {}): string {
  return join(options.root ?? REPO_ROOT, TARGETS_DIR, target, QA_FILES_DIR, file);
}

/** The names of the folders under `targets/`, sorted; none if there is no such folder. */
export async function listTargets(options: TargetOptions = {}): Promise<string[]> {
  try {
    const entries = await readdir(join(options.root ?? REPO_ROOT, TARGETS_DIR), { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/** No target was named, and `targets/` does not hold exactly one. */
export class NoSingleTarget extends Error {
  readonly targets: readonly string[];

  constructor(targets: readonly string[]) {
    super(targets.length === 0 ? "there is no target under targets/" : `name a target: targets/ holds ${targets.join(", ")}`);
    this.name = "NoSingleTarget";
    this.targets = targets;
  }
}

/** The only target, loaded; a NoSingleTarget if there are none or several. */
export async function onlyTarget(options: TargetOptions = {}): Promise<Target> {
  const names = await listTargets(options);
  const [name, ...rest] = names;
  if (name === undefined || rest.length > 0) throw new NoSingleTarget(names);
  return loadTarget(name, options);
}

/** A command's words, for running it without a shell; `{changeId}` is filled in when given. */
export function commandArgs(command: string, changeId?: string): [string, ...string[]] {
  const [file = "", ...args] = (changeId === undefined ? command : command.replaceAll(CHANGE_ID, changeId)).split(" ");
  return [file, ...args];
}

/** The clone URL of the target's repository, with no credential in it. */
export function cloneUrl(target: Pick<Target, "repository">): string {
  return `https://github.com/${target.repository}.git`;
}

/** The owner and name of the target's repository. */
export function repositoryParts(target: Pick<Target, "repository">): { owner: string; repo: string } {
  const [owner = "", repo = ""] = target.repository.split("/");
  return { owner, repo };
}
