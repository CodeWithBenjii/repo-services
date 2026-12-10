import { createHash, timingSafeEqual } from "node:crypto";

export interface Digests {
  sha256: string;
  sha512: string;
  sha1: string;
  md5: string;
}

export class MultiHasher {
  private readonly hashes = {
    sha256: createHash("sha256"),
    sha512: createHash("sha512"),
    sha1: createHash("sha1"),
    md5: createHash("md5"),
  };

  update(chunk: Uint8Array): void {
    for (const hash of Object.values(this.hashes)) hash.update(chunk);
  }

  digest(): Digests {
    return {
      sha256: this.hashes.sha256.digest("hex"),
      sha512: this.hashes.sha512.digest("hex"),
      sha1: this.hashes.sha1.digest("hex"),
      md5: this.hashes.md5.digest("hex"),
    };
  }
}

export function hashBuffer(data: Uint8Array): Digests {
  const hasher = new MultiHasher();
  hasher.update(data);
  return hasher.digest();
}

export function sha256Hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export function sha1Hex(data: Uint8Array): string {
  return createHash("sha1").update(data).digest("hex");
}

export function sha512Hex(data: Uint8Array): string {
  return createHash("sha512").update(data).digest("hex");
}

export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}
