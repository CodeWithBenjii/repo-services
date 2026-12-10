import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, type ReadStream } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { finished } from "node:stream/promises";

import { badRequest } from "@repo-services/core";

const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const UPLOAD_ID_PATTERN = /^[a-zA-Z0-9-]{8,64}$/;

export class ContentStore {
  constructor(readonly root: string) {}

  async init(): Promise<void> {
    await mkdir(join(this.root, "blobs", "sha256"), { recursive: true });
    await mkdir(join(this.root, "uploads"), { recursive: true });
    await mkdir(join(this.root, "tmp"), { recursive: true });
  }

  blobPath(sha256: string): string {
    if (!SHA256_PATTERN.test(sha256)) throw badRequest("invalid blob hash");
    return join(this.root, "blobs", "sha256", sha256.slice(0, 2), sha256.slice(2));
  }

  async has(sha256: string): Promise<boolean> {
    return (await this.size(sha256)) !== null;
  }

  async size(sha256: string): Promise<number | null> {
    try {
      return (await stat(this.blobPath(sha256))).size;
    } catch {
      return null;
    }
  }

  async putFileFrom(tempPath: string, sha256: string): Promise<string> {
    const destination = this.blobPath(sha256);
    await mkdir(dirname(destination), { recursive: true });
    try {
      await rename(tempPath, destination);
    } catch (error) {
      if (await this.has(sha256)) {
        await rm(tempPath, { force: true });
        return destination;
      }
      throw error;
    }
    return destination;
  }

  createReadStream(sha256: string): ReadStream {
    return createReadStream(this.blobPath(sha256));
  }

  async delete(sha256: string): Promise<void> {
    await rm(this.blobPath(sha256), { force: true });
  }

  tempPath(prefix = "upload"): string {
    return join(this.root, "tmp", `${prefix}-${randomUUID()}.part`);
  }

  newUploadId(): string {
    return randomUUID();
  }

  uploadPath(id: string): string {
    if (!UPLOAD_ID_PATTERN.test(id)) throw badRequest("invalid upload id");
    return join(this.root, "uploads", `${id}.part`);
  }

  async uploadSize(id: string): Promise<number | null> {
    try {
      return (await stat(this.uploadPath(id))).size;
    } catch {
      return null;
    }
  }

  async appendUpload(
    id: string,
    source: AsyncIterable<Uint8Array | string> | Iterable<Uint8Array | string>,
  ): Promise<number> {
    const path = this.uploadPath(id);
    await mkdir(dirname(path), { recursive: true });
    const output = createWriteStream(path, { flags: "a" });
    try {
      for await (const value of source) {
        const chunk = typeof value === "string" ? Buffer.from(value) : Buffer.from(value);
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
      throw error;
    }
    return (await this.uploadSize(id)) ?? 0;
  }

  async removeUpload(id: string): Promise<void> {
    await rm(this.uploadPath(id), { force: true });
  }

  async cleanupUploads(maxAgeMs: number): Promise<void> {
    const { readdir } = await import("node:fs/promises");
    const directory = join(this.root, "uploads");
    const entries = await readdir(directory).catch(() => []);
    const now = Date.now();
    await Promise.all(
      entries.map(async (entry) => {
        const path = join(directory, entry);
        const info = await stat(path).catch(() => null);
        if (info && now - info.mtimeMs > maxAgeMs) await rm(path, { force: true });
      }),
    );
  }
}
