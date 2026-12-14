/**
 * The deployer image (add-test-deploy task 3.5): the `deployer` stage of the worker Dockerfile,
 * built from a temp copy of this checkout with a dummy `.env.local` added, then inspected. Needs
 * Docker; runs only through `pnpm test:docker`.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const SECRET = `dummy-secret-${randomBytes(12).toString("hex")}`;
const IMAGE = `factory-deployer:test-${randomBytes(4).toString("hex")}`;

let context: string;

function docker(...args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
}

/** A shell command in a fresh container with no network. */
function sh(script: string): string {
  return docker("run", "--rm", "--network", "none", "--entrypoint", "sh", IMAGE, "-c", script);
}

beforeAll(() => {
  context = realpathSync(mkdtempSync(join(tmpdir(), "factory-deployer-image-")));
  cpSync(REPO_ROOT, context, { recursive: true, filter: (source) => basename(source) !== "node_modules" });
  writeFileSync(join(context, ".env.local"), `CLAUDE_CODE_OAUTH_TOKEN=${SECRET}\n`);
  docker("build", "--platform", "linux/amd64", "--file", join(context, "factory/worker/Dockerfile"), "--target", "deployer", "--tag", IMAGE, context);
});

afterAll(() => {
  spawnSync("docker", ["image", "rm", "--force", IMAGE], { stdio: "ignore" });
  rmSync(context, { recursive: true, force: true });
});

describe("deployer image", () => {
  it("Scenario: Deployer image has the pinned CDK CLI", () => {
    const infra = JSON.parse(readFileSync(join(REPO_ROOT, "infra/package.json"), "utf8")) as { devDependencies: Record<string, string> };
    const pinned = infra.devDependencies["aws-cdk"];
    expect(pinned).toBeDefined();
    expect(sh("cdk --version")).toMatch(new RegExp(`^${(pinned ?? "").replaceAll(".", "\\.")} `));

    // And it holds no secret: neither the file, nor its contents under another name.
    expect(sh("find / -xdev \\( -name .env.local -o -name .git \\) -print 2>/dev/null || true")).toBe("");
    expect(sh(`grep -rlsF -e '${SECRET}' / --exclude-dir=proc --exclude-dir=sys --exclude-dir=dev || true`)).toBe("");
    expect(docker("history", "--no-trunc", IMAGE)).not.toContain(SECRET);
    expect(sh("id -u")).not.toBe("0");
  });

  it("runs factory-deploy, which refuses a model credential with exit 2 before reading anything", () => {
    const run = spawnSync("docker", ["run", "--rm", "--network", "none", "--env", "ANTHROPIC_API_KEY=sk-dummy-value", IMAGE, "--change", "add-word-lists"], { encoding: "utf8" });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain("ANTHROPIC_API_KEY");
    expect(run.stderr).not.toContain("sk-dummy-value");
  });

  it("cannot change the CLI as the factory user", () => {
    expect(sh("test -w /opt/cdk/bin/cdk && echo writable || echo read-only")).toBe("read-only");
  });
});
