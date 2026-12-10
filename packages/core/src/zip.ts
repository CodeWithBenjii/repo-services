import { inflateRawSync } from "node:zlib";

import { badRequest } from "./errors";

export interface ZipEntry {
  name: string;
  size: number;
  content: Buffer;
}

export interface ZipOptions {
  maxEntries?: number;
  maxTotalBytes?: number;
}

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;

function findEndOfCentralDirectory(data: Buffer): number {
  const start = Math.max(0, data.length - 65_557);
  for (let offset = data.length - 22; offset >= start; offset--) {
    if (data.readUInt32LE(offset) === EOCD_SIGNATURE) return offset;
  }
  throw badRequest("invalid zip archive: end of central directory not found");
}

export function readZip(data: Buffer, options: ZipOptions = {}): ZipEntry[] {
  const maxEntries = options.maxEntries ?? 100_000;
  const maxTotalBytes = options.maxTotalBytes ?? 512 * 1024 * 1024;

  const eocd = findEndOfCentralDirectory(data);
  const entryCount = data.readUInt16LE(eocd + 10);
  let cursor = data.readUInt32LE(eocd + 16);

  if (entryCount > maxEntries) throw badRequest("zip archive has too many entries");

  const entries: ZipEntry[] = [];
  let total = 0;

  for (let index = 0; index < entryCount; index++) {
    if (cursor + 46 > data.length || data.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) {
      throw badRequest("invalid zip archive: bad central directory");
    }

    const method = data.readUInt16LE(cursor + 10);
    const compressedSize = data.readUInt32LE(cursor + 20);
    const uncompressedSize = data.readUInt32LE(cursor + 24);
    const nameLength = data.readUInt16LE(cursor + 28);
    const extraLength = data.readUInt16LE(cursor + 30);
    const commentLength = data.readUInt16LE(cursor + 32);
    const localOffset = data.readUInt32LE(cursor + 42);

    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff) {
      throw badRequest("zip64 archives are not supported");
    }

    const name = data.subarray(cursor + 46, cursor + 46 + nameLength).toString("utf8");
    cursor += 46 + nameLength + extraLength + commentLength;

    if (name.endsWith("/")) continue;

    if (localOffset + 30 > data.length || data.readUInt32LE(localOffset) !== LOCAL_SIGNATURE) {
      throw badRequest("invalid zip archive: bad local header");
    }

    const localNameLength = data.readUInt16LE(localOffset + 26);
    const localExtraLength = data.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > data.length) throw badRequest("invalid zip archive: truncated entry");

    const raw = data.subarray(dataStart, dataEnd);
    let content: Buffer;
    if (method === 0) {
      content = raw;
    } else if (method === 8) {
      try {
        content = inflateRawSync(raw);
      } catch {
        throw badRequest(`invalid zip archive: cannot inflate ${name}`);
      }
    } else {
      throw badRequest(`unsupported zip compression method ${method}`);
    }

    total += content.length;
    if (total > maxTotalBytes) throw badRequest("zip archive is too large");

    entries.push({ name, size: content.length, content });
  }

  return entries;
}

export function zipEntry(entries: ZipEntry[], name: string): ZipEntry | undefined {
  return entries.find((entry) => entry.name === name);
}
