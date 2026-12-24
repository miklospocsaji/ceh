import type { Entry } from "../../contracts/src/entry.ts";

export function listEntries(): Entry[] {
  return [{ word: "Hund" }];
}
