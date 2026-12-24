import { expect, it } from "vitest";
import { parseEntry } from "../../contracts/src/entry.ts";
import { listEntries } from "../src/entries.ts";

it("lists entries that fit the contract", () => {
  expect(listEntries().map(parseEntry)).toMatchObject([{ word: "Hund" }]);
});
