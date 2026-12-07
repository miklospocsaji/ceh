/**
 * `factory-qa --change <id>`: the QA task's entry point in the QA image (add-qa-explorer design,
 * "The QA task"; ADR 0019), with its real dependencies.
 * - The credential check comes first, before the store is configured.
 * - The store is the directory `FACTORY_STORE_DIR`, otherwise the bucket `FACTORY_STORE_BUCKET`,
 *   reached with the task role's credentials, which may only read QA inputs and write QA outputs.
 * - The runner runs in the QA container, with the process environment, from which it passes the
 *   session only its allowlist and the model credential; never the QA login.
 * - The sign-in browser is the image's Playwright; the target and the role come from the image.
 * - Everything lives in a temp home, removed at the end.
 * Exit codes are `QA_EXIT` in qa.ts.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRunner, loadRole } from "@ceh/factory-roles";
import { loadTarget } from "@ceh/factory-target";
import { playwrightSignIn } from "./qa-browser.ts";
import { QA_EXIT, qaCredentialRefusal, runQa } from "./qa.ts";
import { STORE_ENV, storeFromEnv } from "./store.ts";

const out = (text: string) => process.stdout.write(text);
const err = (text: string) => process.stderr.write(text);

async function main(argv: string[]): Promise<number> {
  const refusal = qaCredentialRefusal(process.env);
  if (refusal !== undefined) {
    err(`factory-qa: ${refusal}\n`);
    return QA_EXIT.invalid;
  }
  const store = storeFromEnv(process.env);
  if (store === undefined) {
    err(`factory-qa: neither ${STORE_ENV.dir} nor ${STORE_ENV.bucket} is set\n`);
    return QA_EXIT.invalid;
  }
  const home = await mkdtemp(join(tmpdir(), "factory-qa-"));
  try {
    return await runQa(argv, {
      env: process.env,
      store,
      home,
      loadTarget: (name) => loadTarget(name),
      loadRole: (name, target) => loadRole(name, target),
      createRunRole: ({ recorder, mcpServers }) => createRunner({ recorder, container: "qa", mcpServers, env: process.env }),
      launchSignIn: playwrightSignIn(),
      out,
      err,
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  err(`factory-qa: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = QA_EXIT.error;
}
