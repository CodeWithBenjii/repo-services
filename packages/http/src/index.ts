import type { NextFunction, Request, Response } from "express";

import { messageOf, payloadTooLarge } from "@repo-services/core";

export type Handler = (req: Request, res: Response, next: NextFunction) => Promise<unknown> | unknown;

export function asyncHandler(handler: Handler) {
  return (req: Request, res: Response, next: NextFunction): void => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}

export function sendJson(res: Response, status: number, body: unknown): void {
  if (res.req.method.toUpperCase() === "HEAD") {
    res.status(status).type("application/json; charset=utf-8").end();
    return;
  }
  res.status(status).type("application/json; charset=utf-8").send(JSON.stringify(body));
}

export function sendText(res: Response, status: number, body: string): void {
  if (res.req.method.toUpperCase() === "HEAD") {
    res.status(status).type("text/plain; charset=utf-8").end();
    return;
  }
  res.status(status).type("text/plain; charset=utf-8").send(body);
}

export function sendEmpty(res: Response, status: number): void {
  res.status(status).end();
}

export function guessBaseUrl(req: Request, configured?: string): string {
  if (configured) return configured.replace(/\/+$/, "");
  return `${req.protocol}://${req.get("host")}`;
}

export function contentDisposition(filename: string): string {
  const fallback = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

export interface ServeFileOptions {
  contentType?: string;
  filename?: string;
  lastModified?: Date;
  headers?: Record<string, string>;
  etag?: boolean;
  cacheControl?: boolean;
}

export function serveFilePath(res: Response, filePath: string, options: ServeFileOptions = {}): void {
  const headers: Record<string, string> = { ...options.headers };
  if (options.contentType) headers["Content-Type"] = options.contentType;
  if (options.lastModified) headers["Last-Modified"] = options.lastModified.toUTCString();
  if (options.filename) headers["Content-Disposition"] = contentDisposition(options.filename);

  res.sendFile(
    filePath,
    {
      headers,
      dotfiles: "allow",
      etag: options.etag ?? true,
      lastModified: false,
      cacheControl: options.cacheControl ?? true,
    },
    (error) => {
    if (!error) return;
    if (res.headersSent) {
      res.destroy();
      return;
    }
      const status = (error as { statusCode?: number }).statusCode ?? 500;
      res.status(status).type("text/plain; charset=utf-8").send(messageOf(error));
    },
  );
}

export async function readRequestBody(req: Request, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of req) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) throw payloadTooLarge(`request body exceeds ${maxBytes} bytes`);
    chunks.push(buffer);
  }

  return Buffer.concat(chunks);
}

export async function readRequestBodyAsString(req: Request, maxBytes: number): Promise<string> {
  return (await readRequestBody(req, maxBytes)).toString("utf8");
}

export interface Credentials {
  username?: string;
  password?: string;
}

export function parseCredentials(req: Request): Credentials | null {
  const header = req.get("authorization");
  if (!header) return null;

  if (/^basic /i.test(header)) {
    const decoded = Buffer.from(header.slice(6).trim(), "base64").toString("utf8");
    const separator = decoded.indexOf(":");
    if (separator === -1) return { username: decoded };
    return { username: decoded.slice(0, separator), password: decoded.slice(separator + 1) };
  }

  if (/^bearer /i.test(header)) {
    return { password: header.slice(7).trim() };
  }

  return { password: header.trim() };
}
