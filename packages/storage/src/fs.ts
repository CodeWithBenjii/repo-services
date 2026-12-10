import { createReadStream } from "node:fs";
import { mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  type BlobBackend,
  type BlobRange,
  type OpenBlobResult,
  assertSha256,
} from "./backend";

export class FsBlobBackend implements BlobBackend {
  constructor(private readonly root: string) {}

  private path(sha256: string): string {
    assertSha256(sha256);
    return join(this.root, "blobs", "sha256", sha256.slice(0, 2), sha256.slice(2));
  }

  async init(): Promise<void> {
    await mkdir(join(this.root, "blobs", "sha256"), { recursive: true });
  }

  async has(sha256: string): Promise<boolean> {
    return (await this.size(sha256)) !== null;
  }

  async size(sha256: string): Promise<number | null> {
    try {
      return (await stat(this.path(sha256))).size;
    } catch {
      return null;
    }
  }

  async putFile(tempPath: string, sha256: string): Promise<void> {
    const destination = this.path(sha256);
    await mkdir(dirname(destination), { recursive: true });
    try {
      await rename(tempPath, destination);
    } catch (error) {
      if (await this.has(sha256)) {
        await rm(tempPath, { force: true });
        return;
      }
      throw error;
    }
  }

  async readFile(sha256: string): Promise<Buffer> {
    return readFile(this.path(sha256));
  }

  async open(sha256: string, range?: BlobRange): Promise<OpenBlobResult> {
    const path = this.path(sha256);
    const size = (await stat(path)).size;
    if (size === 0) {
      return { stream: createReadStream(path), contentLength: 0 };
    }

    const start = range?.start ?? 0;
    const end = range?.end ?? size - 1;
    return {
      stream: createReadStream(path, { start, end }),
      contentLength: end - start + 1,
    };
  }

  async delete(sha256: string): Promise<void> {
    await rm(this.path(sha256), { force: true });
  }

  localPath(sha256: string): string | null {
    return this.path(sha256);
  }
}
