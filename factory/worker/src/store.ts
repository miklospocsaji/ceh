/**
 * The artifact store between the worker and the build container (add-build-roles design.md):
 * `get`, `put` and `exists` on text bodies under keys such as
 * `work-items/<changeId>/tasks/<taskId>/<role>/<attempt>/<file>`. `FsStore` maps keys under a
 * directory, for local runs and tests; `S3Store` is the cloud's bucket (add-build-loop), and
 * `storeFromEnv` picks one from the environment for the worker and the build container. Both
 * refuse a key that could leave its root: empty, absolute, with an empty, `.` or `..` segment, or
 * with a backslash.
 *
 * Both are also `FileStore`s (add-test-deploy): `putFile` and `getFile` move a file, such as a
 * deploy's assembly archive, byte for byte between a local path and a key.
 */
import { copyFile, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join, posix, resolve } from "node:path";
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

export interface ArtifactStore {
  /** Rejects when the key does not exist. */
  get(key: string): Promise<string>;
  put(key: string, body: string): Promise<void>;
  exists(key: string): Promise<boolean>;
}

/** A store that also moves files, as bytes. */
export interface FileStore extends ArtifactStore {
  /** Stores the file at `path` under the key. */
  putFile(key: string, path: string): Promise<void>;
  /** Writes the key's bytes to `path`, creating its folder; rejects, writing nothing, when the key does not exist. */
  getFile(key: string, path: string): Promise<void>;
}

export class InvalidStoreKey extends Error {
  override readonly name = "InvalidStoreKey";

  constructor(key: string) {
    super(`invalid artifact store key ${JSON.stringify(key)}`);
  }
}

/** The key, if it is a relative path of plain segments; throws InvalidStoreKey otherwise. */
export function checkKey(key: string): string {
  const segments = key.split("/");
  if (key === "" || key.includes("\\") || key.includes("\0") || segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new InvalidStoreKey(key);
  }
  return key;
}

export class FsStore implements FileStore {
  readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  async get(key: string): Promise<string> {
    const path = this.#path(key);
    try {
      return await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`no artifact at ${key}`, { cause: error });
      throw error;
    }
  }

  async put(key: string, body: string): Promise<void> {
    const path = this.#path(key);
    await mkdir(dirname(path), { recursive: true });
    // Written aside, then renamed: a reader never sees half a file.
    const partial = `${path}.partial`;
    await writeFile(partial, body);
    await rename(partial, path);
  }

  async putFile(key: string, path: string): Promise<void> {
    const target = this.#path(key);
    await mkdir(dirname(target), { recursive: true });
    const partial = `${target}.partial`;
    await copyFile(path, partial);
    await rename(partial, target);
  }

  async getFile(key: string, path: string): Promise<void> {
    const source = this.#path(key);
    if (!(await this.exists(key))) throw new Error(`no artifact at ${key}`);
    await mkdir(dirname(path), { recursive: true });
    await copyFile(source, path);
  }

  async exists(key: string): Promise<boolean> {
    const path = this.#path(key);
    try {
      return (await stat(path)).isFile();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  #path(key: string): string {
    return join(this.root, checkKey(key));
  }
}

/** The directory store of local runs and the bucket of the cloud, by their environment variables. */
export const STORE_ENV = { dir: "FACTORY_STORE_DIR", bucket: "FACTORY_STORE_BUCKET" } as const;

/**
 * The store the environment names: the directory `FACTORY_STORE_DIR` (local runs mount it at
 * `/store`), otherwise the bucket `FACTORY_STORE_BUCKET` through `makeClient`'s S3 client;
 * undefined when neither is set.
 */
export function storeFromEnv(env: Record<string, string | undefined>, makeClient: () => S3Sender = () => new S3Client({ region: env["AWS_REGION"] ?? DEFAULT_REGION })): FileStore | undefined {
  const dir = env[STORE_ENV.dir]?.trim();
  if (dir !== undefined && dir !== "") return new FsStore(dir);
  const bucket = env[STORE_ENV.bucket]?.trim();
  if (bucket !== undefined && bucket !== "") return new S3Store({ bucket, client: makeClient() });
  return undefined;
}

/** The factory's region (brief, section 5), if the task's environment does not name one. */
const DEFAULT_REGION = "eu-central-1";

/**
 * The content type for a key, by its extension; none for any other, which S3 stores as
 * `application/octet-stream`. A screenshot under `qa-evidence/` must be `image/png`, or GitHub's
 * image proxy will not show it on the pull request.
 */
const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".json": "application/json",
  ".jsonl": "application/x-ndjson",
  ".diff": "text/x-diff",
  ".gz": "application/gzip",
};

function contentType(key: string): { ContentType?: string } {
  const type = CONTENT_TYPES[posix.extname(key)];
  return type === undefined ? {} : { ContentType: type };
}

/** The part of `S3Client` the store uses, so tests can pass a fake. */
export interface S3Sender {
  send(command: GetObjectCommand | PutObjectCommand | HeadObjectCommand): Promise<unknown>;
}

export class S3Store implements FileStore {
  readonly bucket: string;
  readonly #client: S3Sender;

  constructor(options: { bucket: string; client: S3Sender }) {
    this.bucket = options.bucket;
    this.#client = options.client;
  }

  async get(key: string): Promise<string> {
    const body = await this.#body(key);
    if (typeof body.transformToString !== "function") throw new Error(`the artifact at ${key} has no body`);
    return body.transformToString();
  }

  async put(key: string, body: string): Promise<void> {
    await this.#client.send(new PutObjectCommand({ Bucket: this.bucket, Key: checkKey(key), Body: body, ...contentType(key) }));
  }

  /** Read whole: an assembly is tens of MB, well within a task's memory. */
  async putFile(key: string, path: string): Promise<void> {
    checkKey(key);
    const bytes = await readFile(path);
    await this.#client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: bytes, ContentLength: bytes.length, ...contentType(key) }));
  }

  async getFile(key: string, path: string): Promise<void> {
    const body = await this.#body(key);
    if (typeof body.transformToByteArray !== "function") throw new Error(`the artifact at ${key} has no body`);
    const bytes = await body.transformToByteArray();
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes);
  }

  async #body(key: string): Promise<{ transformToString?: () => Promise<string>; transformToByteArray?: () => Promise<Uint8Array> }> {
    const command = new GetObjectCommand({ Bucket: this.bucket, Key: checkKey(key) });
    let output: unknown;
    try {
      output = await this.#client.send(command);
    } catch (error) {
      if (isNotFound(error)) throw new Error(`no artifact at ${key}`, { cause: error });
      throw error;
    }
    const body = (output as { Body?: { transformToString?: () => Promise<string>; transformToByteArray?: () => Promise<Uint8Array> } }).Body;
    if (body === undefined) throw new Error(`the artifact at ${key} has no body`);
    return body;
  }

  async exists(key: string): Promise<boolean> {
    const command = new HeadObjectCommand({ Bucket: this.bucket, Key: checkKey(key) });
    try {
      await this.#client.send(command);
      return true;
    } catch (error) {
      if (isNotFound(error)) return false;
      throw error;
    }
  }
}

/** S3's missing-key errors: `NoSuchKey` from GetObject, `NotFound` from HeadObject, or a 404. */
function isNotFound(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { name, $metadata } = error as { name?: unknown; $metadata?: { httpStatusCode?: unknown } };
  return name === "NoSuchKey" || name === "NotFound" || $metadata?.httpStatusCode === 404;
}
