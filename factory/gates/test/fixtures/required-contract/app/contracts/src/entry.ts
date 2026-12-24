export interface Entry {
  word: string;
  translated: boolean;
}

export function parseEntry(value: object): Entry {
  if (!("word" in value) || typeof value.word !== "string") throw new Error("word is required");
  if (!("translated" in value) || typeof value.translated !== "boolean") throw new Error("translated is required");
  return { word: value.word, translated: value.translated };
}
