/** Running a program for a handler, with stdin closed, and quoting the end of its output. */
import { spawn } from "node:child_process";

/** How much of a program's output an escalation or evidence quotes: its end. */
const OUTPUT_LIMIT = 4 * 1024;

export interface Exec {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs a program with stdin closed; rejects on a non-zero exit unless `check` is false. */
export function exec(program: string, args: string[], cwd: string, env: Record<string, string> = {}, check = true): Promise<Exec> {
  return new Promise((done, failed) => {
    const child = spawn(program, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", failed);
    child.on("close", (code) => {
      const result = { code: code ?? 1, stdout, stderr };
      if (check && result.code !== 0) failed(new Error(`${program} ${args.join(" ")} exited ${String(result.code)}: ${stderr.trim()}`));
      else done(result);
    });
  });
}

/** The end of a program's error output, or of its output if it has none. */
export function outputEnd(result: Exec): string {
  const output = result.stderr.trim() === "" ? result.stdout : result.stderr;
  return output.length <= OUTPUT_LIMIT ? output : output.slice(-OUTPUT_LIMIT);
}
