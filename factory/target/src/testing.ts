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
      origins: [
        "https://test.vocab.logtion.app",
        "https://api.test.vocab.logtion.app",
        "https://vocab-test.auth.eu-central-1.amazoncognito.com",
        "https://cognito-idp.eu-central-1.amazonaws.com",
        "https://d2tpstq7myhvzo.cloudfront.net",
      ],
    },
    prod: {
      synth: "pnpm infra:synth --env prod --out {out}",
      stacks: ["VocabApp-prod"],
      smoke: "https://api.vocab.logtion.app/health",
      web: "https://vocab.logtion.app",
    },
  },
  merge: { checks: ["check"] },
  qa: {
    viewports: ["desktop", "mobile"],
    login: {
      start: "https://test.vocab.logtion.app",
      steps: [
        { click: { role: "button", name: "Sign in" } },
        { fill: { label: "Email address", value: "{username}" } },
        { fill: { label: "Password", value: "{password}" } },
        { click: { role: "button", name: "Sign in" } },
        { wait: { origin: "https://test.vocab.logtion.app", text: "{username}" } },
      ],
    },
    files: [
      { name: "kindle-older.db", about: "an older Kindle vocab.db: 4 English books, 492 words and 550 lookups" },
      { name: "kindle.db", about: "the same Kindle's newer vocab.db: 4 English books, 640 words and 733 lookups, which are the older file's and 183 more" },
      { name: "not-a-database.db", about: "a line of text, not a SQLite database: an invalid file" },
    ],
  },
} as const satisfies Target;

/** The test target with `overrides` applied, checked by the schema like a loaded one. */
export function testTarget(overrides: Partial<Target> = {}): Target {
  return TargetSchema.parse({ ...structuredClone(TEST_TARGET_CONFIG), ...overrides });
}
