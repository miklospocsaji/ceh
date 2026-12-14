/**
 * What the deployer checks before it runs the CDK CLI (add-test-deploy design, "The deployer
 * task", steps 2 and 3; ADR 0018). `aws-cdk` runs an asset's `source.executable` as a shell
 * command and follows any path it is given, so deploying an assembly executes nothing from it
 * only once these checks have passed.
 *
 * - `unpackAssembly` lists the archive before it unpacks it: only regular files and folders, no
 *   absolute path and no `..`. After unpacking, it walks the folder again with `lstat`.
 * - `checkAssembly` is a pure read of the assembly's JSON files. The account, region and stacks
 *   it checks against come from the target in the image, never from the assembly. Each stack's
 *   template is then checked too (`template.ts`), against the same target's lists.
 *
 * A refusal names its rule and what broke it, such as the asset id or the path.
 */
import { execFile } from "node:child_process";
import { lstat, mkdir, readdir, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { checkTemplate, type TemplateEnvironment, type TemplateRule } from "./template.ts";

const run = promisify(execFile);
const MAX_BUFFER = 64 * 1024 * 1024;

/** The artifact types of vocab's assembly; any other, such as a nested assembly, is refused until allowed here. */
export const ALLOWED_ARTIFACT_TYPES: ReadonlySet<string> = new Set(["aws:cloudformation:stack", "cdk:asset-manifest", "cdk:tree", "cdk:feature-flag-report"]);

/** The rules an assembly can break. */
export type AssemblyRule =
  | "manifest"
  | "artifact-type"
  | "missing-context"
  | "stack"
  | "environment"
  | "asset-command"
  | "docker-image"
  | "path-outside"
  | "link"
  | "missing-file"
  | TemplateRule;

export type AssemblyCheck = { ok: true; stacks: string[] } | { ok: false; rule: AssemblyRule; detail: string };

/** Where the assembly may deploy, the target's account, region and stacks, and what its templates may hold. */
export interface AssemblyEnvironment extends TemplateEnvironment {
  stacks: readonly string[];
}

/** A refused assembly or archive. */
export class AssemblyRefused extends Error {
  override readonly name = "AssemblyRefused";
  readonly rule: AssemblyRule;
  readonly detail: string;

  constructor(rule: AssemblyRule, detail: string) {
    super(`the assembly is refused (${rule}): ${detail}`);
    this.rule = rule;
    this.detail = detail;
  }
}

/**
 * Unpacks a `.tar.gz` into `dir`, which must be empty or absent. Rejects with AssemblyRefused,
 * unpacking nothing, for an archive with a link, a special file, an absolute path or `..`.
 */
export async function unpackAssembly(archive: string, dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  if ((await readdir(dir)).length > 0) throw new Error(`${dir} is not empty`);

  // GNU tar: one line per member, and the same members in the same order with -v, whose first
  // character is the type: `-` a file, `d` a folder, `l` a symbolic and `h` a hard link.
  const env = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", LC_ALL: "C" };
  const names = (await run("tar", ["-tzf", archive], { env, maxBuffer: MAX_BUFFER })).stdout.split("\n").filter((line) => line !== "");
  const types = (await run("tar", ["-tvzf", archive], { env, maxBuffer: MAX_BUFFER })).stdout.split("\n").filter((line) => line !== "");
  if (names.length !== types.length) throw new AssemblyRefused("path-outside", "the archive's listing is ambiguous");
  for (const [index, name] of names.entries()) {
    const type = types[index]?.[0];
    if (type === "l" || type === "h") throw new AssemblyRefused("link", `${name} is a link`);
    if (type !== "-" && type !== "d") throw new AssemblyRefused("link", `${name} is not a regular file or folder`);
    if (isAbsolute(name) || name.split("/").includes("..")) throw new AssemblyRefused("path-outside", `${name} leaves the assembly`);
  }
  await run("tar", ["-xzf", archive, "-C", dir, "--no-same-owner", "--no-same-permissions"], { env, maxBuffer: MAX_BUFFER });
  await walkPlain(dir, dir);
}

/** Every entry under `dir` must be a regular file or a folder. */
async function walkPlain(root: string, dir: string): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await walkPlain(root, path);
    else if (!entry.isFile()) throw new AssemblyRefused("link", `${relative(root, path)} is not a regular file or folder`);
  }
}

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Checks the unpacked assembly in `dir` against the target's environment. */
export async function checkAssembly(dir: string, environment: AssemblyEnvironment): Promise<AssemblyCheck> {
  try {
    return { ok: true, stacks: await check(dir, environment) };
  } catch (error) {
    if (error instanceof AssemblyRefused) return { ok: false, rule: error.rule, detail: error.detail };
    throw error;
  }
}

async function check(dir: string, environment: AssemblyEnvironment): Promise<string[]> {
  const root = await realpath(dir);
  const manifest = await readJsonIn(root, "manifest.json", "manifest");
  const artifacts = manifest["artifacts"];
  if (!isObject(artifacts)) throw new AssemblyRefused("manifest", "manifest.json lists no artifacts");

  const missing = manifest["missing"];
  if (Array.isArray(missing) && missing.length > 0) {
    const keys = missing.map((entry) => (isObject(entry) && typeof entry["key"] === "string" ? entry["key"] : JSON.stringify(entry)));
    throw new AssemblyRefused("missing-context", `the assembly is missing context: ${keys.join(", ")}`);
  }

  const stacks: string[] = [];
  const templates = new Map<string, Json>();
  for (const [id, artifact] of Object.entries(artifacts)) {
    if (!isObject(artifact) || typeof artifact["type"] !== "string") throw new AssemblyRefused("manifest", `artifact ${id} has no type`);
    const { type } = artifact;
    if (!ALLOWED_ARTIFACT_TYPES.has(type)) throw new AssemblyRefused("artifact-type", `artifact ${id} has the type ${type}, which the deployer does not allow`);
    const properties = isObject(artifact["properties"]) ? artifact["properties"] : {};
    switch (type) {
      case "aws:cloudformation:stack": {
        const { name, template } = await checkStack(root, id, artifact, properties, environment);
        stacks.push(name);
        templates.set(name, template);
        break;
      }
      case "cdk:asset-manifest":
        await checkAssets(root, requiredString(properties, "file", id), environment);
        break;
      case "cdk:tree":
        if (typeof properties["file"] === "string") await fileInside(root, properties["file"]);
        break;
      default:
        break;
    }
  }

  const listed = new Set(environment.stacks);
  const extra = stacks.filter((name) => !listed.has(name));
  if (extra.length > 0) throw new AssemblyRefused("stack", `the assembly holds ${extra.join(", ")}, which the target does not list (${environment.stacks.join(", ")})`);
  const absent = environment.stacks.filter((name) => !stacks.includes(name));
  if (absent.length > 0) throw new AssemblyRefused("stack", `the assembly lacks ${absent.join(", ")}`);
  if (new Set(stacks).size !== stacks.length) throw new AssemblyRefused("stack", "the assembly holds a stack twice");
  for (const [name, template] of templates) {
    const refusal = checkTemplate(template, environment);
    if (refusal !== undefined) throw new AssemblyRefused(refusal.rule, `${name}: ${refusal.detail}`);
  }
  return stacks;
}

async function checkStack(root: string, id: string, artifact: Json, properties: Json, environment: AssemblyEnvironment): Promise<{ name: string; template: Json }> {
  const name = typeof properties["stackName"] === "string" ? properties["stackName"] : id;
  const expected = `aws://${environment.account}/${environment.region}`;
  if (artifact["environment"] !== expected) {
    throw new AssemblyRefused("environment", `stack ${name} is for ${JSON.stringify(artifact["environment"])}, not ${expected}`);
  }
  for (const key of ["assumeRoleArn", "cloudFormationExecutionRoleArn"]) {
    const arn = properties[key];
    if (arn !== undefined) checkRoleAccount(arn, environment, `stack ${name}'s ${key}`);
  }
  const templateFile = requiredString(properties, "templateFile", id);
  await fileInside(root, templateFile);
  const template = await readJsonIn(root, templateFile, "manifest");
  if (typeof artifact["additionalMetadataFile"] === "string") await fileInside(root, artifact["additionalMetadataFile"]);
  return { name, template };
}

async function checkAssets(root: string, file: string, environment: AssemblyEnvironment): Promise<void> {
  const manifest = await readJsonIn(root, file, "manifest");
  const docker = manifest["dockerImages"];
  if (isObject(docker) && Object.keys(docker).length > 0) {
    throw new AssemblyRefused("docker-image", `the assembly has Docker image assets: ${Object.keys(docker).join(", ")}`);
  }
  const files = isObject(manifest["files"]) ? manifest["files"] : {};
  for (const [id, asset] of Object.entries(files)) {
    if (!isObject(asset) || !isObject(asset["source"])) throw new AssemblyRefused("manifest", `asset ${id} has no source`);
    const { source } = asset;
    if (source["executable"] !== undefined) throw new AssemblyRefused("asset-command", `asset ${id} is made by a command`);
    if (typeof source["path"] !== "string") throw new AssemblyRefused("manifest", `asset ${id} has no source path`);
    await pathInside(root, source["path"]);
    const destinations = isObject(asset["destinations"]) ? asset["destinations"] : {};
    for (const destination of Object.values(destinations)) {
      if (!isObject(destination)) continue;
      if (destination["region"] !== undefined && destination["region"] !== environment.region) {
        throw new AssemblyRefused("environment", `asset ${id} is published to ${JSON.stringify(destination["region"])}, not ${environment.region}`);
      }
      if (destination["assumeRoleArn"] !== undefined) checkRoleAccount(destination["assumeRoleArn"], environment, `asset ${id}'s role`);
    }
  }
}

/** A role ARN, as the CDK writes it with `${AWS::Partition}`, must be in the target's account. */
function checkRoleAccount(arn: unknown, environment: AssemblyEnvironment, what: string): void {
  const account = typeof arn === "string" ? /^arn:(?:\$\{AWS::Partition\}|aws[a-z-]*):iam::(\d{12}):role\//.exec(arn)?.[1] : undefined;
  if (account !== environment.account) throw new AssemblyRefused("environment", `${what} ${JSON.stringify(arn)} is not in the account ${environment.account}`);
}

function requiredString(properties: Json, key: string, id: string): string {
  const value = properties[key];
  if (typeof value !== "string") throw new AssemblyRefused("manifest", `artifact ${id} has no ${key}`);
  return value;
}

async function readJsonIn(root: string, path: string, rule: AssemblyRule): Promise<Json> {
  const full = await fileInside(root, path, rule);
  let data: unknown;
  try {
    data = JSON.parse(await readFile(full, "utf8"));
  } catch {
    throw new AssemblyRefused(rule, `${path} is not JSON`);
  }
  if (!isObject(data)) throw new AssemblyRefused(rule, `${path} is not a JSON object`);
  return data;
}

/** A regular file inside the assembly. */
async function fileInside(root: string, path: string, missingRule: AssemblyRule = "missing-file"): Promise<string> {
  const full = await pathInside(root, path, missingRule);
  if (!(await lstat(full)).isFile()) throw new AssemblyRefused(missingRule, `${path} is not a file`);
  return full;
}

/** A file or folder inside the assembly, reached through no link. */
async function pathInside(root: string, path: string, missingRule: AssemblyRule = "missing-file"): Promise<string> {
  const full = resolve(root, path);
  if (isAbsolute(path) || (full !== root && !full.startsWith(root + sep))) throw new AssemblyRefused("path-outside", `${path} leaves the assembly`);
  // Every segment, so a linked folder on the way is refused too.
  let current = root;
  for (const segment of relative(root, full).split(sep)) {
    current = join(current, segment);
    let stats;
    try {
      stats = await lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new AssemblyRefused(missingRule, `${path} is not in the assembly`);
      throw error;
    }
    if (stats.isSymbolicLink()) throw new AssemblyRefused("link", `${path} is a link`);
  }
  return full;
}
