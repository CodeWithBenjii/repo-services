import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { finished } from "node:stream/promises";

import { badRequest, type StorageSettings } from "@repo-services/core";

import { type BlobBackend, type BlobRange, type OpenBlobResult } from "./backend";
import { FsBlobBackend } from "./fs";
import { S3BlobBackend } from "./s3";

export * from "./backend";
export { FsBlobBackend, S3BlobBackend };

const UPLOAD_ID_PATTERN = /^[a-zA-Z0-9-]{8,64}$/;

export class ContentStore {
  private readonly backend: BlobBackend;

  constructor(
    readonly root: string,
    storage: StorageSettings = { driver: "fs" },
  ) {
    if (storage.driver === "s3") {
      if (!storage.s3) throw new Error("S3 storage settings are missing");
      this.backend = new S3BlobBackend(storage.s3);
    } else {
      this.backend = new FsBlobBackend(root);
    }
  }

  async init(): Promise<void> {
    await mkdir(join(this.root, "uploads"), { recursive: true });
    await mkdir(join(this.root, "tmp"), { recursive: true });
    await this.backend.init();
  }

  localBlobPath(sha256: string): string | null {
    return this.backend.localPath(sha256);
  }

  async has(sha256: string): Promise<boolean> {
    return this.backend.has(sha256);
  }

  async size(sha256: string): Promise<number | null> {
    return this.backend.size(sha256);
  }

  async putFileFrom(tempPath: string, sha256: string): Promise<void> {
    if (await this.backend.has(sha256)) {
      await rm(tempPath, { force: true });
      return;
    }

    await this.backend.putFile(tempPath, sha256);

    if (this.backend.localPath(sha256) === null) {
      await rm(tempPath, { force: true });
    }
  }

  async readBlob(sha256: string): Promise<Buffer> {
    return this.backend.readFile(sha256);
  }

  async openBlob(sha256: string, range?: BlobRange): Promise<OpenBlobResult> {
    return this.backend.open(sha256, range);
  }

  async delete(sha256: string): Promise<void> {
    await this.backend.delete(sha256);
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
