/**
 * The proposal author's mode at acceptance (fix-revise-updates-spec, decisions 1 to 4): before the
 * reviewer maps an owner's `/revise` onto the tasks, it changes what the comment contradicts in the
 * change's documents and in those the target names. It has the proposal author's model and effort,
 * `overlays/revise-specs.md` after its prompt, the turn cap and budget of `overlays/revise-specs.yaml`
 * (decision 14), no WebFetch, and writable paths and a result of its own. The paths are the security boundary, which the runner's path guard and diff check enforce.
 */
import { SpecRevisionResult } from "@ceh/factory-artifacts";
import { revisionDocuments, type Target } from "@ceh/factory-target";
import { RoleConfigSchema, type Role } from "./config.ts";
import { ModeLimits, readModeLimits, type ModeOptions } from "./limits.ts";
import { fence, overlay, ownerText, RESUMED, untrusted, type PromptArtifact, type PromptIssue, type RetryEvidence } from "./prompt.ts";

const TOOLS = ["Read", "Grep", "Glob", "Edit", "Write"];
const CHANGE_FILES = ["proposal.md", "specs/*/spec.md", "design.md", "tasks.md"];

/** The only file that sets the limits of a revision at acceptance. */
const SPEC_REVISION_LIMITS_FILE = "factory/roles/overlays/revise-specs.yaml";

/** `maxTurns` and `maxBudgetUsd` of `factory/roles/overlays/revise-specs.yaml`, validated; a RoleConfigError names the file. */
export function specRevisionLimits(options: ModeOptions = {}): ModeLimits {
  return readModeLimits("proposal-author", SPEC_REVISION_LIMITS_FILE, ModeLimits, options);
}

/** The proposal author in the mode for a revision at acceptance; `{changeId}` in its paths is filled in per work item. */
export function proposalRevisionRole(proposalAuthor: Role, target: Target, options: ModeOptions = {}): Role {
  const { maxTurns, maxBudgetUsd } = specRevisionLimits(options);
  const config = RoleConfigSchema.parse({
    name: proposalAuthor.name,
    model: proposalAuthor.model,
    effort: proposalAuthor.effort,
    runsIn: proposalAuthor.runsIn,
    tools: TOOLS,
    allow: TOOLS,
    writable: [...CHANGE_FILES.map((file) => `openspec/changes/{changeId}/${file}`), ...revisionDocuments(target)],
    skills: [],
    maxTurns,
    maxBudgetUsd,
    resultSchema: "spec-revision-result",
    authMode: proposalAuthor.authMode,
  });
  return {
    ...config,
    prompt: `${proposalAuthor.prompt}\n\n${overlay("revise-specs")}`,
    schema: SpecRevisionResult,
    configFile: SPEC_REVISION_LIMITS_FILE,
  };
}

export interface SpecRevisionPromptInput {
  changeId: string;
  /** The branch head the worktree is at. */
  commit: string;
  /** The `/revise` comment's text. */
  revision: string;
  /** The texts of the `/resume`s given for this revision, oldest first. */
  guidance?: readonly string[];
  issue: PromptIssue;
  /** The files in `openspec/changes/<changeId>/`. */
  changeFiles: PromptArtifact[];
  /** The target's documents a revision may correct (`revisionDocuments`), with their content. */
  documents: PromptArtifact[];
  /** Present only on retries. */
  evidence?: RetryEvidence;
}

/** The mode's prompt: the owner's words, what may be written, the issue, the change folder and the target's documents. */
export function renderSpecRevisionPrompt(input: SpecRevisionPromptInput): string {
  const { changeId, commit, revision, guidance = [], issue, changeFiles, documents, evidence } = input;
  const folder = `openspec/changes/${changeId}`;
  const writable = [`${folder}/proposal.md`, `${folder}/specs/<capability>/spec.md`, `${folder}/design.md`, `${folder}/tasks.md`, ...documents.map(({ path }) => path)];
  const artifacts = (files: readonly PromptArtifact[]) => files.map((file) => `### ${file.path}\n${fence(file.content)}`);
  const sections = [
    `# Owner revision of the specs: ${changeId}`,
    `The change \`${changeId}\` is built, and the owner sent it back from acceptance with \`/revise\`. Revise its specs for that, as your instructions for a revision at acceptance say. Your working directory is a checkout of the change's branch at commit \`${commit}\`, with the code as built so far.`,
    `You may write only these files, and only those of them that exist already:\n${writable.map((path) => `- \`${path}\``).join("\n")}`,
    "## The owner's revision",
    ownerText(revision),
    ...(guidance.length === 0 ? [] : [RESUMED, ...guidance.map(ownerText)]),
    "If these texts name no value where the specs need one, the change may have been built for this revision before its specs were revised. Read the code and the tests in the checkout for it: a value there that differs from the specs', in the direction the owner asks for, is the one it was already built with. The tests may still hold the old one.",
    "## Issue",
    "The issue is what the change started from. Where the owner's revision says otherwise, the revision wins.",
    untrusted("issue title", issue.title),
    untrusted("issue body", issue.body),
    "## Change folder",
    ...(changeFiles.length === 0 ? ["The change folder has no files."] : artifacts(changeFiles)),
    ...(documents.length === 0 ? [] : ["## The repository's documents you may correct", ...artifacts(documents)]),
  ];
  if (evidence !== undefined) {
    sections.push(
      "## Retry evidence",
      `The previous attempt failed with reason \`${evidence.reason}\`. Fix the cause before returning a result.`,
      untrusted("evidence from the previous attempt", evidence.evidence, "retry-evidence", "evidence about the failure"),
    );
  }
  return `${sections.join("\n\n")}\n`;
}
