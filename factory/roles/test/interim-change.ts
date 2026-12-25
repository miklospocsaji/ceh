/**
 * The fixture change of the interim-form live tests (add-interim-contracts task 6.2):
 * `require-lookup-counts` makes a new field required on a contract that existing code builds and an
 * existing test holds data of. The architect's test starts from the code as it is
 * (`architect-interim-forms.live.test.ts` in factory/orchestrator), the build's from a design that
 * left the field optional as `I1` (`build-interim.live.test.ts` in factory/worker).
 *
 * The code is here and not under `fixtures/`, where Vitest would collect its test.
 */
import type { InterimForm } from "@ceh/factory-artifacts";
import { join } from "node:path";

export const CHANGE_ID = "require-lookup-counts";
export const CHANGE = `openspec/changes/${CHANGE_ID}`;
export const FIXTURE = join(import.meta.dirname, "fixtures", CHANGE_ID);
export const SCENARIOS = ["Summary holds its number of lookups", "Summary without its number of lookups is refused"];

export const CONTRACT_FILE = "app/contracts/src/word-summary.ts";
export const SOURCE_FILE = "app/domain/src/word-summary.ts";
/** The existing test whose data lacks the field. */
export const DATA_TEST = "app/domain/test/word-line.test.ts";
/** The line that contracts/src/index.ts needs. */
export const CONTRACT_EXPORT = 'export { WordSummary } from "./word-summary.ts";\n';

const contractWith = (fields: string): string => `import { z } from "zod";

/** One word of a book, as the word list shows it. */
export const WordSummary = z.strictObject({
  word: z.string().min(1),
  bookId: z.string().min(1),
${fields}});
export type WordSummary = z.infer<typeof WordSummary>;
`;
export const CONTRACT = contractWith("");
export const INTERIM_CONTRACT = contractWith("  lookups: z.number().int().positive().optional(),\n");
export const FINAL_CONTRACT = contractWith("  lookups: z.number().int().positive(),\n");

/** `I1`, as `design-build.md` lists it. */
export const FORM: InterimForm = {
  id: "I1",
  file: CONTRACT_FILE,
  interim: "`WordSummary.lookups` is `z.number().int().positive().optional()`",
  final: "`WordSummary.lookups` is `z.number().int().positive()`",
  waitsFor: "`summarizeWords` returns it, and the `WordSummary` data in `app/domain/test/word-line.test.ts` holds it",
};

/** The code that uses the contract before the change, by path. */
export const EXISTING_CODE: Readonly<Record<string, string>> = {
  [SOURCE_FILE]: `import type { WordSummary } from "../../contracts/src/index.ts";

/** A summary of each distinct word among a book's lookups, in the order the words first occur. */
export function summarizeWords(bookId: string, words: readonly string[]): WordSummary[] {
  return [...new Set(words)].map((word) => ({ word, bookId }));
}
`,
  "app/domain/src/word-line.ts": `import type { WordSummary } from "../../contracts/src/index.ts";

/** The line of the word list for one word. */
export function wordLine(summary: WordSummary): string {
  return \`\${summary.word} (\${summary.bookId})\`;
}
`,
  [DATA_TEST]: `import { expect, it } from "vitest";
import type { WordSummary } from "../../contracts/src/index.ts";
import { wordLine } from "../src/word-line.ts";

const SUMMARY: WordSummary = { word: "serendipity", bookId: "book-1" };

it("shows a word with its book", () => {
  expect(wordLine(SUMMARY)).toBe("serendipity (book-1)");
});
`,
};
