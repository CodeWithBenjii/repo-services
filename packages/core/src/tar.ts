import { gunzipSync } from "node:zlib";

import { badRequest } from "./errors";

export type TarEntryType = "file" | "directory" | "symlink" | "other";

export interface TarEntry {
  name: string;
  type: TarEntryType;
  size: number;
  content: Buffer;
}

export interface TarOptions {
  maxEntries?: number;
}

const BLOCK = 512;
const DEFAULT_MAX_ENTRIES = 200_000;

function readString(block: Buffer, offset: number, length: number): string {
  const slice = block.subarray(offset, offset + length);
  const end = slice.indexOf(0);
  return slice.subarray(0, end === -1 ? slice.length : end).toString("utf8");
}

function readSize(block: Buffer, offset: number): number {
  const field = block.subarray(offset, offset + 12);
  if (field[0] & 0x80) {
    // GNU base-256 encoding for sizes above 8 GiB.
    let value = 0;
    for (let i = 1; i < field.length; i++) value = value * 256 + field[i];
    return value;
  }
  const text = readString(block, offset, 12).trim();
  if (text === "") return 0;
  const value = Number.parseInt(text, 8);
  return Number.isFinite(value) ? value : 0;
}

function parsePax(body: Buffer): Record<string, string> {
  const result: Record<string, string> = {};
  let offset = 0;
  while (offset < body.length) {
    const space = body.indexOf(0x20, offset);
    if (space === -1) break;
    const length = Number.parseInt(body.subarray(offset, space).toString("ascii"), 10);
    if (!Number.isFinite(length) || length <= 0) break;
    const record = body.subarray(space + 1, offset + length - 1);
    const equals = record.indexOf("=");
    if (equals !== -1) {
      result[record.subarray(0, equals).toString("utf8")] = record
        .subarray(equals + 1)
        .toString("utf8");
    }
    offset += length;
  }
  return result;
}

function entryType(flag: string): TarEntryType {
  switch (flag) {
    case "0":
    case "\0":
    case "7":
      return "file";
    case "5":
      return "directory";
    case "2":
      return "symlink";
    default:
      return "other";
  }
}

export function readTar(data: Buffer, options: TarOptions = {}): TarEntry[] {
  const entries: TarEntry[] = [];
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;

  let offset = 0;
  let longName: string | null = null;
  let paxPath: string | null = null;

  while (offset + BLOCK <= data.length) {
    const block = data.subarray(offset, offset + BLOCK);
    if (block.every((byte) => byte === 0)) break;

    const headerName = readString(block, 0, 100);
    const prefix = readString(block, 345, 155);
    const size = readSize(block, 124);
    const flag = String.fromCharCode(block[156] || 0x30);
    const bodyStart = offset + BLOCK;
    const bodyEnd = bodyStart + size;

    if (bodyEnd > data.length) throw badRequest("truncated tar archive");

    const body = data.subarray(bodyStart, bodyEnd);
    const nextOffset = bodyStart + Math.ceil(size / BLOCK) * BLOCK;

    if (flag === "L") {
      longName = body.toString("utf8").replace(/\0+$/, "");
      offset = nextOffset;
      continue;
    }
    if (flag === "x") {
      const pax = parsePax(body);
      if (pax.path) paxPath = pax.path;
      offset = nextOffset;
      continue;
    }
    if (flag === "g" || flag === "K") {
      offset = nextOffset;
      continue;
    }

    if (entries.length >= maxEntries) throw badRequest("tar archive has too many entries");

    const name = longName ?? paxPath ?? (prefix ? `${prefix}/${headerName}` : headerName);
    entries.push({
      name,
      type: entryType(flag),
      size,
      content: body,
    });

    longName = null;
    paxPath = null;
    offset = nextOffset;
  }

  return entries;
}

export function readTarGz(data: Buffer, options: TarOptions = {}): TarEntry[] {
  let decompressed: Buffer;
  try {
    decompressed = gunzipSync(data);
  } catch {
    throw badRequest("invalid gzip archive");
  }
  return readTar(decompressed, options);
}

export function findEntry(entries: TarEntry[], name: string): TarEntry | undefined {
  return entries.find((entry) => entry.name === name);
}

export function findByBasename(entries: TarEntry[], basename: string): TarEntry | undefined {
  return entries.find((entry) => entry.type === "file" && entry.name.split("/").pop() === basename);
}
