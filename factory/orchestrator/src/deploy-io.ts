/**
 * Where the files of a test deploy live in the artifact store (add-test-deploy design, "Files of a
 * deploy"): under `deploys/<change-id>/`, apart from `work-items/*`, which a build task may write.
 * The worker writes `next.json` and `<n>/input.json`, the synth task `<n>/synth/*`, and the
 * deployer `<n>/deploy/*`. The schemas are `DeployNext`, `DeployInput` and `DeployOutcome` in
 * `@ceh/factory-artifacts`.
 */

/** `deploys/<changeId>`: every deploy of one change. */
export function deploysPrefix(changeId: string): string {
  return `deploys/${changeId}`;
}

/** `deploys/<changeId>/<n>`: one deploy. */
export function deployPrefix(changeId: string, deploy: number): string {
  return `${deploysPrefix(changeId)}/${String(deploy)}`;
}

/**
 * A deploy attempt's deploy number, from its store prefix `deploys/<change-id>/<n>`. The ledger
 * numbers attempts per state, so a production deploy's attempt `n` (state `releasing`) would meet
 * the test deploys' (state `deploying-test`); the deploy number follows every deploy of the change
 * (add-acceptance-release, decision 14). An attempt with no such prefix keeps its `n`.
 */
export function deployNumberOf(attempt: { n: number; storePrefix: string | null }): number {
  const match = /\/([1-9][0-9]*)$/.exec(attempt.storePrefix ?? "");
  return match?.[1] === undefined ? attempt.n : Number(match[1]);
}

/** The current deploy's number. */
export function deployNextKey(changeId: string): string {
  return `${deploysPrefix(changeId)}/next.json`;
}

export function deployInputKey(changeId: string, deploy: number): string {
  return `${deployPrefix(changeId, deploy)}/input.json`;
}

/** The synthesised cloud assembly, packed. */
export function assemblyKey(changeId: string, deploy: number): string {
  return `${deployPrefix(changeId, deploy)}/synth/assembly.tar.gz`;
}

export function synthOutcomeKey(changeId: string, deploy: number): string {
  return `${deployPrefix(changeId, deploy)}/synth/outcome.json`;
}

export function deployOutcomeKey(changeId: string, deploy: number): string {
  return `${deployPrefix(changeId, deploy)}/deploy/outcome.json`;
}
