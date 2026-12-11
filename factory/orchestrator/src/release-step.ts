/**
 * The release step a `releasing` work item is at, for `/status` (add-acceptance-release, "Commands
 * and resuming"). Each Release state records it as an event when it starts or decides, since a
 * wait for checks (exit 24) leaves nothing else in the ledger, and `/status` reads only the ledger.
 */
import { latestEvent, recordEvent, type Db, type WorkItemRow } from "@ceh/factory-ledger";

const KIND = "release-step";

export type ReleaseStep =
  | { step: "archive" }
  | { step: "waiting-for-checks"; checks: string[] }
  | { step: "merged"; commit: string }
  | { step: "deploying-production"; deploy: number; commit: string };

export async function recordReleaseStep(db: Db, item: WorkItemRow, step: ReleaseStep): Promise<void> {
  await recordEvent(db, item.id, KIND, step);
}

/** The latest release step recorded; undefined before Release. */
export async function latestReleaseStep(db: Db, item: WorkItemRow): Promise<ReleaseStep | undefined> {
  const event = await latestEvent(db, item.id, KIND);
  return event?.data as ReleaseStep | undefined;
}

/** The step as `/status` names it. */
export function describeReleaseStep(step: ReleaseStep): string {
  switch (step.step) {
    case "archive":
      return "archiving the change";
    case "waiting-for-checks":
      return `waiting for ${step.checks.map((check) => `\`${check}\``).join(", ")} on the archive commit, then merging`;
    case "merged":
      return `merged at ${step.commit.slice(0, 7)}; production is deployed next`;
    case "deploying-production":
      return `deploying production (deploy ${String(step.deploy)}, of ${step.commit.slice(0, 7)})`;
  }
}
