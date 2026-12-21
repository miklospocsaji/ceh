/**
 * The QA image's fixture network for the docker and live tests (add-qa-explorer tasks 4.3 and
 * 4.4): an internal Docker network with the fixture site (`site.ts`) under `app.test`,
 * `login.test` and `other.test`, a store holding one QA attempt's input, and `probe.ts` run in
 * the QA image. Nothing here leaves the network but the fixture's log, read with `docker exec`.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { QaInput, QaReport } from "@ceh/factory-artifacts";
import { advance, planQa, qaInputKey, qaNextKey, qaReportKey, qaScreenshotKey, type QaAdvance } from "@ceh/factory-orchestrator";
import { FIXTURE_SCENARIO, REFUSAL_SCENARIO, REFUSAL_TEXT, REFUSED_PATH } from "./probe.ts";

const PROBE = "/app/factory/worker/test/qa-fixture/probe.ts";
const SITE = "/app/factory/worker/test/qa-fixture/site.ts";

export interface FixtureLogEntry {
  host: string;
  path: string;
  method: string;
}

function docker(...args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
}

export class FixtureNetwork {
  readonly network: string;
  readonly fixture: string;
  readonly image: string;
  ip = "";

  constructor(image: string, suffix: string) {
    this.image = image;
    this.network = `factory-qa-${suffix}`;
    this.fixture = `factory-qa-fixture-${suffix}`;
  }

  /** Creates the network and starts the site, which signs in `login` only. */
  start(login: { username: string; password: string }): void {
    docker("network", "create", "--internal", this.network);
    const aliases = ["app.test", "login.test", "other.test"].flatMap((alias) => ["--network-alias", alias]);
    docker("run", "--detach", "--name", this.fixture, "--network", this.network, ...aliases, "--entrypoint", "node", this.image, SITE, login.username, login.password);
    this.ip = docker("inspect", "--format", `{{(index .NetworkSettings.Networks "${this.network}").IPAddress}}`, this.fixture);
    for (let tries = 0; !docker("logs", this.fixture).includes("fixture on"); tries++) {
      if (tries > 50) throw new Error("the fixture site did not start");
      execFileSync("sleep", ["0.2"]);
    }
  }

  /** The site's log since its last reset, with the code and token it handed out. */
  log(): { log: FixtureLogEntry[]; code: string; token: string } {
    const script = "fetch('http://app.test:8080/__log').then((r) => r.text()).then((t) => process.stdout.write(t))";
    return JSON.parse(docker("exec", this.fixture, "node", "-e", script)) as { log: FixtureLogEntry[]; code: string; token: string };
  }

  /**
   * Runs the probe in the QA image on the network, as the QA task runs: no capabilities, the
   * store at `/store` and `out` at `/out`, the QA login and `env`'s variables by name. With
   * `egress`, the container is on Docker's default bridge too, as the QA task has egress in the
   * cloud: the session reaches the model's API, and only Chromium's own resolver rules keep the
   * browser on the fixture's hosts.
   */
  probe(
    mode: "drive" | "live",
    options: { store: string; out: string; changeId: string; login: { username: string; password: string }; passEnv?: string[]; egress?: boolean },
  ): { status: number | null; output: string } {
    const name = `${this.fixture}-probe-${String(Math.random()).slice(2, 10)}`;
    const env = { ...process.env, FACTORY_QA_LOGIN: JSON.stringify(options.login) };
    const created = spawnSync(
      "docker",
      [
        "create",
        "--name",
        name,
        "--network",
        this.network,
        "--cap-drop",
        "ALL",
        "--volume",
        `${options.store}:/store`,
        "--volume",
        `${options.out}:/out`,
        "--env",
        "FACTORY_STORE_DIR=/store",
        "--env",
        "FACTORY_QA_LOGIN",
        "--env",
        `FIXTURE_IP=${this.ip}`,
        ...(options.passEnv ?? []).flatMap((name) => ["--env", name]),
        "--entrypoint",
        "node",
        this.image,
        PROBE,
        mode,
        "--change",
        options.changeId,
      ],
      // The login and the credentials go by name, so neither is on a command line.
      { encoding: "utf8", env },
    );
    if (created.status !== 0) return { status: created.status, output: `${created.stdout}${created.stderr}` };
    try {
      if (options.egress === true) docker("network", "connect", "bridge", name);
      const run = spawnSync("docker", ["start", "--attach", name], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
      return { status: run.status, output: `${run.stdout}${run.stderr}` };
    } finally {
      spawnSync("docker", ["rm", "--force", name], { stdio: "ignore" });
    }
  }

  stop(): void {
    spawnSync("docker", ["rm", "--force", this.fixture], { stdio: "ignore" });
    spawnSync("docker", ["network", "rm", this.network], { stdio: "ignore" });
  }

  /** Removes a folder the container's user wrote into, as root in the image, which the host's user may not. */
  removeAsRoot(dir: string): void {
    spawnSync("docker", ["run", "--rm", "--network", "none", "--user", "0", "--volume", `${dir}:/remove`, "--entrypoint", "sh", this.image, "-c", "rm -rf /remove/* /remove/.[!.]*"], { stdio: "ignore" });
  }
}

/** A store holding attempt 1's input, one batch of the fixture's two scenarios, and an `out` folder, both writable by the container's user. */
export function writeFixtureInput(root: string, changeId: string): { store: string; out: string } {
  const store = join(root, "store");
  const out = join(root, "out");
  const specs: QaInput["specs"] = [
    {
      capability: "fixture",
      content: `## ADDED Requirements\n\n### Requirement: The home page names the user\nThe home page SHALL show "Signed in as" and the user's email address, and a "Sign out" button.\n\n#### Scenario: ${FIXTURE_SCENARIO}\n- **WHEN** a signed-in user opens the home page\n- **THEN** it shows "Signed in as" with their email address, and a "Sign out" button\n\n### Requirement: The word list says why it refuses\nThe word list SHALL show the reason when it cannot show what its address asks for.\n\n#### Scenario: ${REFUSAL_SCENARIO}\n- **WHEN** a signed-in user opens the address \`${REFUSED_PATH}\`\n- **THEN** the page shows "${REFUSAL_TEXT}"\n`,
    },
  ];
  const input: QaInput = {
    target: "vocab",
    changeId,
    attempt: 1,
    commit: "0".repeat(40),
    // factory-qa takes the web URL from the target, as the origins: this one is only on record.
    web: "https://test.vocab.logtion.app/",
    issue: { number: 1, title: "Show who is signed in, and why a list is refused", body: "The app's home page should say who is signed in, and the word list why it shows no words." },
    proposal: "# Proposal\n\nThe home page names the signed-in user, and offers to sign out. The word list says why it refuses.\n",
    specs,
    // No test names the scenarios, so the browser checks both.
    ...planQa({ specs, tests: new Map(), isBrowserTest: () => false, viewports: ["desktop", "mobile"], batchSize: 10 }),
  };
  const inputKey = qaInputKey(changeId, 1);
  mkdirSync(join(store, inputKey, ".."), { recursive: true });
  writeFileSync(join(store, qaNextKey(changeId)), JSON.stringify({ attempt: 1 }));
  writeFileSync(join(store, inputKey), JSON.stringify(input));
  mkdirSync(out);
  for (const dir of [store, join(store, "qa"), join(store, "qa", changeId), join(store, inputKey, ".."), out]) chmodSync(dir, 0o777);
  return { store, out };
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** The QA run after attempt 1, as CheckQA works it out from the attempt's input, report and uploaded screenshots. */
export function advanceFixture(store: string, changeId: string): QaAdvance {
  const input = QaInput.parse(JSON.parse(readFileSync(join(store, qaInputKey(changeId, 1)), "utf8")));
  const report = QaReport.parse(JSON.parse(readFileSync(join(store, qaReportKey(changeId, 1)), "utf8")));
  const screenshotProblems = report.scenarios.flatMap(({ viewport, screenshots }) =>
    screenshots.flatMap((name) => {
      const path = join(store, qaScreenshotKey(changeId, 1, viewport, name));
      if (!existsSync(path)) return [{ viewport, name, problem: "was not uploaded" }];
      return readFileSync(path).subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE) ? [] : [{ viewport, name, problem: "is not a PNG image" }];
    }),
  );
  return advance(input.progress, input.batch, { attempt: 1, report, screenshotProblems });
}
