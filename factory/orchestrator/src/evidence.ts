/**
 * Evidence in escalation comments: an `openspec validate --json` report as a list of its issues,
 * reviewer findings as a list, and anything else fenced so it cannot close its fence.
 */

export interface Finding {
  severity: string;
  location: string;
  summary: string;
}

/** An `openspec validate --json` report as a list of its issues; any other evidence as it is, fenced. */
export function renderEvidence(evidence: string): string {
  const issues = validationIssues(evidence);
  if (issues === undefined || issues.length === 0) return fence(evidence);
  return issues.map((issue) => `- ${issue.level} \`${issue.path}\`: ${issue.message}`).join("\n");
}

/** A design reviewer's findings, one line each: severity, location, summary. */
export function renderFindings(findings: readonly Finding[]): string {
  return findings.map((finding) => `- **${finding.severity}** \`${finding.location}\`: ${finding.summary}`).join("\n");
}

interface ValidationIssue {
  level: string;
  path: string;
  message: string;
}

function validationIssues(evidence: string): ValidationIssue[] | undefined {
  let report: unknown;
  try {
    report = JSON.parse(evidence);
  } catch {
    return undefined;
  }
  const items = (report as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) return undefined;
  const issues: ValidationIssue[] = [];
  for (const item of items as { issues?: unknown }[]) {
    if (!Array.isArray(item.issues)) return undefined;
    for (const issue of item.issues as Partial<Record<keyof ValidationIssue, unknown>>[]) {
      if (typeof issue.message !== "string") return undefined;
      issues.push({
        level: typeof issue.level === "string" ? issue.level : "ERROR",
        path: typeof issue.path === "string" ? issue.path : "",
        message: issue.message,
      });
    }
  }
  return issues;
}

/** The most of a role's notes that another role's input or a comment holds, in UTF-8 bytes (add-test-defect-route, decision 13). */
export const NOTES_LIMIT = 4 * 1024;
/** The most of an implementer's patch that a prompt holds. */
export const PATCH_LIMIT = 64 * 1024;

/**
 * The start of `text`, at most `limit` UTF-8 bytes, cut at a line end where that keeps at least half
 * of them, with a last line that says it was cut. A text within the limit comes back as it is.
 */
export function cutStart(text: string, limit: number): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= limit) return text;
  let end = limit;
  const newline = bytes.lastIndexOf(0x0a, limit - 1);
  if (newline + 1 >= limit / 2) end = newline + 1;
  // Never end inside a multi-byte character.
  else while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  const start = bytes.subarray(0, end).toString("utf8");
  return `${start}${start.endsWith("\n") ? "" : "\n"}[cut: the first ${String(end)} of ${String(bytes.length)} bytes]`;
}

/** A backtick fence longer than any backtick run in the content, so the content cannot close it. */
export function fence(content: string): string {
  const longest = Math.max(0, ...Array.from(content.matchAll(/`+/g), (match) => match[0].length));
  const ticks = "`".repeat(Math.max(3, longest + 1));
  return `${ticks}\n${content.replace(/\n+$/, "")}\n${ticks}`;
}
