import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { join } from "node:path";
import { finished } from "node:stream/promises";

import { MultiHasher, type Digests } from "./hash";
import { payloadTooLarge } from "./errors";

export class HashedFile {
  constructor(
    readonly path: string,
    readonly size: number,
    readonly digests: Digests,
  ) {}

  get sha256(): string {
    return this.digests.sha256;
  }

  async dispose(): Promise<void> {
    await rm(this.path, { force: true });
  }
}

export interface CollectOptions {
  maxBytes?: number;
}

export async function collectToHashedFile(
  source: AsyncIterable<Uint8Array | string> | Iterable<Uint8Array | string>,
  directory: string,
  options: CollectOptions = {},
): Promise<HashedFile> {  await mkdir(directory, { recursive: true });

  const path = join(directory, `${randomUUID()}.part`);
  const output = createWriteStream(path);
  const hasher = new MultiHasher();
  let size = 0;

  try {
    for await (const value of source) {
      const chunk = typeof value === "string" ? Buffer.from(value) : Buffer.from(value);
      size += chunk.length;
      if (options.maxBytes !== undefined && size > options.maxBytes) {
        throw payloadTooLarge(`upload exceeds the ${options.maxBytes} byte limit`);
      }
      hasher.update(chunk);
      if (!output.write(chunk)) {
        await new Promise<void>((resolve, reject) => {
          output.once("drain", resolve);
          output.once("error", reject);
        });
      }
    }
    output.end();
    await finished(output);
  } catch (error) {
    output.destroy();
    await rm(path, { force: true });
    throw error;
  }

  return new HashedFile(path, size, hasher.digest());
}

export async function hashExistingFile(path: string): Promise<HashedFile> {
  const hasher = new MultiHasher();
  let size = 0;

  for await (const chunk of createReadStream(path)) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    hasher.update(buffer);
  }

  return new HashedFile(path, size, hasher.digest());
}
