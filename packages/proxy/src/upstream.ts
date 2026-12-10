import {
  RegistryError,
  collectToHashedFile,
  messageOf,
  type HashedFile,
} from "@repo-services/core";

export interface UpstreamRequestOptions {
  headers?: Record<string, string>;
  timeoutMs: number;
  maxBytes: number;
  redirect?: "follow" | "manual" | "error";
}

export interface UpstreamBufferResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
  finalUrl: string;
}

export interface UpstreamFileResponse {
  status: number;
  headers: Record<string, string>;
  hashed?: HashedFile;
  body?: Buffer;
  finalUrl: string;
}

export interface UpstreamHeadResponse {
  status: number;
  headers: Record<string, string>;
  finalUrl: string;
}

const FORWARDED_HEADERS = new Set([
  "cache-control",
  "content-length",
  "content-type",
  "docker-content-digest",
  "docker-distribution-api-version",
  "etag",
  "expires",
  "last-modified",
  "link",
  "location",
]);

const ERROR_BODY_BYTES = 1024 * 1024;

function filterHeaders(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of headers) {
    if (FORWARDED_HEADERS.has(name.toLowerCase())) result[name.toLowerCase()] = value;
  }
  return result;
}

async function* streamChunks(body: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      if (value) yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

async function readToBuffer(body: ReadableStream<Uint8Array>, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of streamChunks(body)) {
    size += chunk.length;
    if (size > maxBytes) throw new RegistryError("upstream response is too large", 502);
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function withResponse<T>(
  url: string,
  options: UpstreamRequestOptions,
  read: (response: Response) => Promise<T>,
  init: RequestInit = {},
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);

  try {
    const response = await fetch(url, {
      ...init,
      headers: options.headers,
      redirect: options.redirect ?? "follow",
      signal: controller.signal,
    });
    return await read(response);
  } catch (error) {
    if (error instanceof RegistryError) throw error;
    throw new RegistryError(`upstream request failed: ${messageOf(error)}`, 502);
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchUpstreamBuffer(
  url: string,
  options: UpstreamRequestOptions,
): Promise<UpstreamBufferResponse> {
  return withResponse(url, options, async (response) => {
    const headers = filterHeaders(response.headers);
    const limit = response.ok ? options.maxBytes : Math.min(options.maxBytes, ERROR_BODY_BYTES);
    const body =
      response.body === null ? Buffer.alloc(0) : await readToBuffer(response.body, limit);
    return { status: response.status, headers, body, finalUrl: response.url };
  });
}

export async function fetchUpstreamFile(
  url: string,
  options: UpstreamRequestOptions & { tempDir: string },
): Promise<UpstreamFileResponse> {
  return withResponse(url, options, async (response) => {
    const headers = filterHeaders(response.headers);

    if (!response.ok) {
      const limit = Math.min(options.maxBytes, ERROR_BODY_BYTES);
      const body =
        response.body === null ? Buffer.alloc(0) : await readToBuffer(response.body, limit);
      return { status: response.status, headers, body, finalUrl: response.url };
    }

    if (response.body === null) {
      throw new RegistryError("upstream returned an empty body", 502);
    }

    const hashed = await collectToHashedFile(streamChunks(response.body), options.tempDir, {
      maxBytes: options.maxBytes,
    });

    return { status: response.status, headers, hashed, finalUrl: response.url };
  });
}

export async function fetchUpstreamHead(
  url: string,
  options: Omit<UpstreamRequestOptions, "maxBytes">,
): Promise<UpstreamHeadResponse> {
  return withResponse(
    url,
    { ...options, maxBytes: 0 },
    async (response) => ({
      status: response.status,
      headers: filterHeaders(response.headers),
      finalUrl: response.url,
    }),
    { method: "HEAD" },
  );
}
