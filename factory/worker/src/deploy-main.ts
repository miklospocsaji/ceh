/**
 * `factory-deploy --change <id>`: the deployer task's entry point, the `deployer` stage of the
 * worker image, with its real dependencies (add-test-deploy design, "The deployer task").
 * - The credential check comes first, before the store is configured.
 * - The store is the bucket `FACTORY_STORE_BUCKET` (or the directory `FACTORY_STORE_DIR`),
 *   reached with the task role's credentials, which may read deploys and write deploy outcomes,
 *   and assume the target's two CDK roles.
 * - The target comes from the image; STS and CloudFormation are reached in the target's region.
 * - `cdk` is the image's pinned CLI.
 * Exit codes are `DEPLOY_EXIT` in deploy.ts.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { CloudFormationClient } from "@aws-sdk/client-cloudformation";
import { STSClient } from "@aws-sdk/client-sts";
import { loadTarget } from "@ceh/factory-target";
import { DEPLOY_EXIT, deployRoleStacks, runCdk, runDeploy } from "./deploy.ts";
import { STORE_ENV, storeFromEnv } from "./store.ts";
import { synthCredentialRefusal } from "./synth.ts";

const out = (text: string) => process.stdout.write(text);
const err = (text: string) => process.stderr.write(text);

async function main(argv: string[]): Promise<number> {
  const refusal = synthCredentialRefusal(process.env);
  if (refusal !== undefined) {
    err(`factory-deploy: ${refusal.replace("the synth task", "the deployer")}\n`);
    return DEPLOY_EXIT.invalid;
  }
  const store = storeFromEnv(process.env);
  if (store === undefined) {
    err(`factory-deploy: neither ${STORE_ENV.dir} nor ${STORE_ENV.bucket} is set\n`);
    return DEPLOY_EXIT.invalid;
  }
  const home = await mkdtemp(join(tmpdir(), "factory-deploy-"));
  try {
    return await runDeploy(argv, {
      env: process.env,
      store,
      home,
      loadTarget: (name) => loadTarget(name),
      connectStacks: ({ account, region }) =>
        deployRoleStacks({ account, region, sts: new STSClient({ region }), cloudFormation: (credentials) => new CloudFormationClient({ region, credentials }) }),
      runCdk,
      now: () => Date.now(),
      sleep: (ms) => sleep(ms),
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
  err(`factory-deploy: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = DEPLOY_EXIT.error;
}
