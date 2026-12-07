/**
 * Where the files of a QA run live in the artifact store (add-qa-explorer design, "Files of a QA
 * run"): under `qa/<change-id>/`, apart from `work-items/*` and `deploys/*`, so no build, synth
 * or deployer task can forge them. The worker writes `next.json` and `<n>/input.json`; the QA
 * task writes everything under `<n>/output/`, `outcome.json` last. The worker copies the
 * screenshots an accepted report names to `qa-evidence/<random>/`, which a CloudFront
 * distribution serves. The schemas are `QaNext`, `QaInput`, `QaReport` and `QaOutcome` in
 * `@ceh/factory-artifacts`.
 */

/** `qa/<changeId>`: every QA attempt of one change. */
export function qaPrefix(changeId: string): string {
  return `qa/${changeId}`;
}

/** `qa/<changeId>/<n>`: one QA attempt; the ledger keeps it as the attempt's store prefix. */
export function qaAttemptPrefix(changeId: string, attempt: number): string {
  return `${qaPrefix(changeId)}/${String(attempt)}`;
}

/** The current QA attempt's number. */
export function qaNextKey(changeId: string): string {
  return `${qaPrefix(changeId)}/next.json`;
}

export function qaInputKey(changeId: string, attempt: number): string {
  return `${qaAttemptPrefix(changeId, attempt)}/input.json`;
}

/** `qa/<changeId>/<n>/output`: everything the QA task writes. */
export function qaOutputPrefix(changeId: string, attempt: number): string {
  return `${qaAttemptPrefix(changeId, attempt)}/output`;
}

export function qaOutcomeKey(changeId: string, attempt: number): string {
  return `${qaOutputPrefix(changeId, attempt)}/outcome.json`;
}

export function qaReportKey(changeId: string, attempt: number): string {
  return `${qaOutputPrefix(changeId, attempt)}/report.json`;
}

export function qaMessagesKey(changeId: string, attempt: number): string {
  return `${qaOutputPrefix(changeId, attempt)}/messages.jsonl`;
}

/** CheckQA's record of why an attempt failed, `{ reason, evidence }`: the next attempt's evidence, and an escalation's. */
export function qaCheckKey(changeId: string, attempt: number): string {
  return `${qaAttemptPrefix(changeId, attempt)}/check.json`;
}

/** The screenshots CheckQA published for an accepted report, `{ folder, files }`: a repeated CheckQA reuses them. */
export function qaPublishedKey(changeId: string, attempt: number): string {
  return `${qaAttemptPrefix(changeId, attempt)}/published.json`;
}

/** A screenshot the browser of one viewport saved, by the file name it gave it. */
export function qaScreenshotKey(changeId: string, attempt: number, viewport: string, name: string): string {
  return `${qaOutputPrefix(changeId, attempt)}/screenshots/${viewport}/${name}`;
}

/** The page a failed sign-in stopped on: kept in the store, never published. */
export function qaLoginScreenshotKey(changeId: string, attempt: number): string {
  return `${qaOutputPrefix(changeId, attempt)}/login/failed.png`;
}

/** `qa-evidence/<folder>/<name>`: a published screenshot; the folder is 128 random bits, never derived from the change. */
export function qaEvidenceKey(folder: string, name: string): string {
  return `qa-evidence/${folder}/${name}`;
}
