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
