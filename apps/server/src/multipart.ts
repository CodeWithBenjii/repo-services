import Busboy from "busboy";
import type { Request } from "express";

import { badRequest, payloadTooLarge } from "@repo-services/core";

export interface MultipartResult {
  files: Map<string, Buffer>;
  fields: Map<string, string>;
}

export interface MultipartOptions {
  maxFileBytes: number;
  maxTotalBytes?: number;
}

export function readMultipart(req: Request, options: MultipartOptions): Promise<MultipartResult> {
  const maxTotalBytes = options.maxTotalBytes ?? options.maxFileBytes * 2;

  return new Promise<MultipartResult>((resolve, reject) => {
    let parser: Busboy.Busboy;
    try {
      parser = Busboy({
        headers: req.headers,
        limits: {
          files: 8,
          fields: 32,
          fileSize: options.maxFileBytes,
          parts: 40,
        },
      });
    } catch {
      reject(badRequest("invalid multipart request"));
      return;
    }

    const files = new Map<string, Buffer>();
    const fields = new Map<string, string>();
    let total = 0;
    let failed = false;

    const fail = (error: unknown) => {
      if (failed) return;
      failed = true;
      reject(error);
    };

    parser.on("file", (name: string, stream: NodeJS.ReadableStream) => {
      const chunks: Buffer[] = [];
      let fileSize = 0;

      stream.on("data", (chunk: Buffer) => {
        fileSize += chunk.length;
        total += chunk.length;
        if (total > maxTotalBytes) {
          fail(payloadTooLarge("multipart body exceeds size limit"));
          stream.resume();
          return;
        }
        chunks.push(chunk);
      });
      stream.on("limit", () => fail(payloadTooLarge(`file ${name} exceeds size limit`)));
      stream.on("error", (error) => fail(error));
      stream.on("end", () => {
        if (!failed) files.set(name, Buffer.concat(chunks));
      });
    });

    parser.on("field", (name: string, value: string) => {
      fields.set(name, value);
    });
    parser.on("error", (error) => fail(error));
    parser.on("close", () => {
      if (!failed) resolve({ files, fields });
    });

    req.pipe(parser);
  });
}
