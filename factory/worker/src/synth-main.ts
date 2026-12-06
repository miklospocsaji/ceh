/**
 * `factory-synth --change <id>`: the synth task's entry point in a target's build image, with its
 * real dependencies (add-test-deploy design, "The synth task"). The task definition overrides the
 * image's entry point with this file.
 * - The credential check comes first, before the store is configured.
 * - The store is the directory `FACTORY_STORE_DIR`, otherwise the bucket `FACTORY_STORE_BUCKET`,
 *   reached with the task role's credentials, which may only read deploy inputs and write synth
 *   outputs.
 * - The target comes from the image.
 * - The clone lives in a temp home, removed at the end.
 * Exit codes are `SYNTH_EXIT` in synth.ts.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTarget } from "@ceh/factory-target";
import { STORE_ENV, storeFromEnv } from "./store.ts";
import { runSynth, SYNTH_EXIT, synthCredentialRefusal } from "./synth.ts";

const out = (text: string) => process.stdout.write(text);
const err = (text: string) => process.stderr.write(text);

async function main(argv: string[]): Promise<number> {
  const refusal = synthCredentialRefusal(process.env);
  if (refusal !== undefined) {
    err(`factory-synth: ${refusal}\n`);
    return SYNTH_EXIT.invalid;
  }
  const store = storeFromEnv(process.env);
  if (store === undefined) {
    err(`factory-synth: neither ${STORE_ENV.dir} nor ${STORE_ENV.bucket} is set\n`);
    return SYNTH_EXIT.invalid;
  }
  const home = await mkdtemp(join(tmpdir(), "factory-synth-"));
  try {
    return await runSynth(argv, { env: process.env, store, home, loadTarget: (name) => loadTarget(name), out, err });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  err(`factory-synth: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = SYNTH_EXIT.error;
}
