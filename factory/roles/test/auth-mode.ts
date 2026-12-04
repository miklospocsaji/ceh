/**
 * The model credential a container test or a cloud test expects in an auth mode, and the other
 * mode's, which no session may see (ADR 0006). The test files that run in the deployment's mode
 * read it from FACTORY_AUTH_MODE, in their own environment or in the deployed task definition.
 */
const CREDENTIALS = { subscription: "CLAUDE_CODE_OAUTH_TOKEN", "api-key": "ANTHROPIC_API_KEY" } as const;

export interface ModeCredentials {
  /** The mode's own: the only model credential a task holds, and the one its sessions log in with. */
  held: string;
  /**
   * The model credentials in the environment of a session's Bash commands. The Claude Code CLI
   * withholds CLAUDE_CODE_OAUTH_TOKEN from the processes it starts, but not ANTHROPIC_API_KEY
   * (seen with Agent SDK 0.3.310, add-cloud-subscription-auth task 5.3).
   */
  inBash: readonly string[];
  /** The other mode's: the decoy. */
  other: string;
}

/** The credentials of `mode`, a FACTORY_AUTH_MODE value; it throws on any other value, without echoing it. */
export function modeCredentials(mode: string | undefined): ModeCredentials {
  if (mode === "subscription") return { held: CREDENTIALS.subscription, inBash: [], other: CREDENTIALS["api-key"] };
  if (mode === "api-key") return { held: CREDENTIALS["api-key"], inBash: [CREDENTIALS["api-key"]], other: CREDENTIALS.subscription };
  throw new Error("FACTORY_AUTH_MODE must be api-key or subscription");
}
