/**
 * Writes vocab's QA files that are no copy of a fixture (add-qa-skip-check, decision 13):
 *
 *   node targets/vocab/qa-files/make.ts
 *
 * Both start from `kindle-older.db` beside this script, an anonymised fixture of vocab's, so they
 * have a Kindle's own tables. What is added is made up. The output is always the same, and
 * factory/target/test/target.test.ts compares it with the committed files.
 */
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const OLDER = join(import.meta.dirname, "kindle-older.db");

interface Lookup {
  id: string;
  /** The word's id, `en:<word>`. */
  word: string;
  book: string;
  /** The sentence; null for a lookup without one. */
  usage: string | null;
  at: string;
}

function addLookup(db: DatabaseSync, { id, word, book, usage, at }: Lookup): void {
  db.prepare("INSERT INTO LOOKUPS (id, word_key, book_key, dict_key, pos, usage, timestamp) VALUES (?, ?, ?, '', ?, ?, ?)").run(
    `${book}:${id}`,
    word,
    book,
    // A Kindle's lookup id is the book, the position and the word's length.
    id.slice(0, id.lastIndexOf(":")),
    usage,
    Date.parse(at),
  );
}

/** `kindle-older.db` and one lookup, newer than all of its own, of a word and a book it has. */
function oneMoreLookup(db: DatabaseSync): void {
  addLookup(db, {
    id: "AfFIXTUREAAA:900001:8",
    word: "en:stampede",
    book: "fixture-book-04",
    usage: "The sale began at nine, and by five past it was a stampede. ",
    at: "2022-06-01T08:00:00Z",
  });
}

/**
 * A lookup without a sentence, and two words last looked up five seconds apart, at the times the
 * specs name: late on 2 March in UTC, already 3 March in Budapest. No id is in another QA file,
 * so uploading those first changes nothing here.
 */
function rareLookups(db: DatabaseSync): void {
  db.exec("DELETE FROM LOOKUPS; DELETE FROM WORDS; DELETE FROM BOOK_INFO;");
  const book = "fixture-rare-book-01";
  db.prepare("INSERT INTO BOOK_INFO (id, asin, guid, lang, title, authors) VALUES (?, 'fixture-rare-asin-01', ?, 'en', 'The Clockmaker of Low Tide', 'Anonymous')").run(book, book);

  const lookups: Lookup[] = [
    { id: "AaFIXTUREAAA:1001:8", word: "en:gossamer", book, usage: null, at: "2021-02-20T10:15:00Z" },
    { id: "AaFIXTUREAAA:1102:7", word: "en:thimble", book, usage: "She kept the smallest key in a thimble. ", at: "2021-02-21T18:40:00Z" },
    { id: "AaFIXTUREAAA:1203:6", word: "en:pewter", book, usage: "The pewter dial had no hands. ", at: "2021-02-22T07:05:00Z" },
    { id: "AaFIXTUREAAA:1304:7", word: "en:thimble", book, usage: "The thimble rang twice against the glass. ", at: "2021-03-02T23:30:00Z" },
    { id: "AaFIXTUREAAA:1405:7", word: "en:lantern", book, usage: "Someone had left a lantern burning on the pier. ", at: "2021-03-02T23:30:05Z" },
  ];
  // Oldest first, so a word's row keeps its last lookup's time.
  const addWord = db.prepare(
    "INSERT INTO WORDS (id, word, stem, lang, category, timestamp, profileid) VALUES (?, ?, ?, 'en', 0, ?, '') ON CONFLICT (id) DO UPDATE SET timestamp = excluded.timestamp",
  );
  for (const lookup of lookups) {
    const word = lookup.word.slice("en:".length);
    addWord.run(lookup.word, word, word, Date.parse(lookup.at));
    addLookup(db, lookup);
  }
  // Without this the file keeps the deleted rows' pages.
  db.exec("VACUUM");
}

const FILES = { "kindle-one-more-lookup.db": oneMoreLookup, "kindle-rare-lookups.db": rareLookups };

/** Writes the files into `dir`, over any that are there, and returns their names. */
export function makeQaFiles(dir: string): string[] {
  for (const [name, fill] of Object.entries(FILES)) {
    const file = join(dir, name);
    copyFileSync(OLDER, file);
    const db = new DatabaseSync(file);
    try {
      fill(db);
    } finally {
      db.close();
    }
  }
  return Object.keys(FILES);
}

if (import.meta.main) process.stdout.write(`${makeQaFiles(import.meta.dirname).join("\n")}\n`);
