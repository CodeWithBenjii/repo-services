import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type { Readable } from "node:stream";

import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import type { S3StorageSettings } from "@repo-services/core";

import {
  type BlobBackend,
  type BlobRange,
  type OpenBlobResult,
  assertSha256,
  isNotFoundError,
} from "./backend";

export class S3BlobBackend implements BlobBackend {
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly prefix: string;

  constructor(settings: S3StorageSettings) {
    this.bucket = settings.bucket;
    this.prefix = settings.prefix;
    this.client = new S3Client({
      region: settings.region,
      endpoint: settings.endpoint,
      forcePathStyle: settings.forcePathStyle,
      credentials:
        settings.accessKeyId && settings.secretAccessKey
          ? {
              accessKeyId: settings.accessKeyId,
              secretAccessKey: settings.secretAccessKey,
              sessionToken: settings.sessionToken,
            }
          : undefined,
    });
  }

  private key(sha256: string): string {
    assertSha256(sha256);
    return `${this.prefix}blobs/sha256/${sha256.slice(0, 2)}/${sha256.slice(2)}`;
  }

  async init(): Promise<void> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[storage] S3 bucket '${this.bucket}' check failed: ${message}`);
    }
  }

  async has(sha256: string): Promise<boolean> {
    return (await this.size(sha256)) !== null;
  }

  async size(sha256: string): Promise<number | null> {
    try {
      const result = await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: this.key(sha256) }),
      );
      return result.ContentLength ?? 0;
    } catch (error) {
      if (isNotFoundError(error)) return null;
      throw error;
    }
  }

  async putFile(tempPath: string, sha256: string): Promise<void> {
    const info = await stat(tempPath);
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: this.key(sha256),
        Body: createReadStream(tempPath),
        ContentLength: info.size,
        ContentType: "application/octet-stream",
      }),
    );
  }

  async readFile(sha256: string): Promise<Buffer> {
    const result = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: this.key(sha256) }),
    );
    if (!result.Body) throw new Error("S3 object has no body");
    return Buffer.from(await result.Body.transformToByteArray());
  }

  async open(sha256: string, range?: BlobRange): Promise<OpenBlobResult> {
    const result = await this.client.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: this.key(sha256),
        Range: range ? `bytes=${range.start}-${range.end}` : undefined,
      }),
    );

    if (!result.Body) throw new Error("S3 object has no body");

    const stream = result.Body as unknown as Readable;
    return {
      stream,
      contentLength: result.ContentLength ?? 0,
    };
  }

  async delete(sha256: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: this.key(sha256) }),
    );
  }

  localPath(): string | null {
    return null;
  }
}
