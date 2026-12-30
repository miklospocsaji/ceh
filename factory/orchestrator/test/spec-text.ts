/** Test helper: OpenSpec specs and deltas with requirements of an exact length (fix-spec-length-at-release). */

/** A requirement's text of exactly `length` characters, on one line. */
export function requirementText(length: number): string {
  const start = "The app SHALL do it";
  return `${start}${" and so on".repeat(Math.ceil(length / 10))}`.slice(0, length - 1).trimEnd().padEnd(length - 1, "x") + ".";
}

/** A requirement block with one scenario. */
export function requirement(name: string, text = "The app SHALL do it."): string {
  return `### Requirement: ${name}\n${text}\n\n#### Scenario: ${name} works\n- **WHEN** the owner opens the app\n- **THEN** it does it\n`;
}

/** A main spec that passes the strict check if its requirements do. */
export function mainSpec(capability: string, requirements: string[]): string {
  return `# ${capability} Specification\n\n## Purpose\nWhat the app does for its owner about ${capability}, as they see it.\n\n## Requirements\n\n${requirements.join("\n")}`;
}

export function delta(kind: "ADDED" | "MODIFIED", requirements: string[]): string {
  return `## ${kind} Requirements\n\n${requirements.join("\n")}`;
}
