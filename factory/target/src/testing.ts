/** A target for tests that need one but not a real repository's: `vocab`'s shape, with any field replaced. */
import { TargetSchema, type Target } from "./target.ts";

export const TEST_TARGET_CONFIG = {
  name: "vocab",
  repository: "miklospocsaji/vocab",
  defaultBranch: "master",
  owner: "miklospocsaji",
  commands: {
    install: "pnpm install --frozen-lockfile",
    typecheck: "pnpm typecheck",
    lint: "pnpm lint",
    unit: "pnpm exec vitest run",
    specValidate: "pnpm exec openspec validate {changeId} --strict --no-interactive",
  },
  unitTestPath: ["app/", "infra/"],
  coverageTestsDir: ["app", "infra"],
  contracts: "app/contracts/src",
  writable: {
    "test-author": ["app/*/test/**", "infra/test/**"],
    implementer: ["app/*/src/**", "!app/contracts/**", "infra/src/app-stack.ts", "infra/src/app/**"],
  },
  budgetUsd: { "api-key": 5, subscription: 20 },
  environments: {
    account: "100159507559",
    region: "eu-central-1",
    test: {
      branch: "test",
      synth: "pnpm infra:synth --env test --out {out}",
      stacks: ["VocabApp-test"],
      smoke: "https://api.test.vocab.logtion.app/health",
      web: "https://test.vocab.logtion.app",
    },
  },
} as const satisfies Target;

/** The test target with `overrides` applied, checked by the schema like a loaded one. */
export function testTarget(overrides: Partial<Target> = {}): Target {
  return TargetSchema.parse({ ...structuredClone(TEST_TARGET_CONFIG), ...overrides });
}
