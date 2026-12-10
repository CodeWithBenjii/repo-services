import { badRequest } from "@repo-services/core";

export class RubyUserMarshal {
  constructor(
    readonly name: string,
    readonly value: MarshalValue,
  ) {}
}

export class RubyUserDef {
  constructor(
    readonly name: string,
    readonly value: MarshalValue,
  ) {}
}

export type MarshalValue =
  | null
  | undefined
  | boolean
  | number
  | string
  | MarshalValue[]
  | RubyUserMarshal
  | RubyUserDef;

const MAJOR_VERSION = 4;
const MINOR_VERSION = 8;

class MarshalEncoder {
  private readonly chunks: Buffer[] = [];
  private readonly symbols = new Map<string, number>();

  encode(value: MarshalValue): Buffer {
    this.writeByte(MAJOR_VERSION);
    this.writeByte(MINOR_VERSION);
    this.marshal(value);
    return Buffer.concat(this.chunks);
  }

  private writeByte(value: number): void {
    this.chunks.push(Buffer.from([value & 0xff]));
  }

  private writeBytes(value: Buffer): void {
    this.chunks.push(value);
  }

  private writeIntInternal(value: number): void {
    if (value === 0) {
      this.writeByte(0);
      return;
    }
    if (value > 0 && value < 123) {
      this.writeByte(value + 5);
      return;
    }
    if (value > -124 && value <= -1) {
      this.writeByte(value - 5);
      return;
    }

    let length: number;
    if (value > 122 && value <= 0xff) length = 1;
    else if (value > 0xff && value <= 0xffff) length = 2;
    else if (value > 0xffff && value <= 0xffffff) length = 3;
    else if (value > 0xffffff && value <= 0x3fffffff) length = 4;
    else if (value >= -0x100 && value < -123) length = -1;
    else if (value >= -0x10000 && value < -0x100) length = -2;
    else if (value >= -0x1000000 && value < -0x100000) length = -3;
    else if (value >= -0x40000000 && value < -0x1000000) length = -4;
    else throw badRequest("number is not in valid range");

    this.writeByte(length);
    for (let index = 0; index < Math.abs(length); index++) {
      this.writeByte(value >>> (8 * index));
    }
  }

  private writeRawString(value: string): void {
    const bytes = Buffer.from(value, "utf8");
    this.writeByte(0x22);
    this.writeIntInternal(bytes.length);
    this.writeBytes(bytes);
  }

  private writeSymbol(value: string): void {
    const existing = this.symbols.get(value);
    if (existing !== undefined) {
      this.writeByte(0x3b);
      this.writeIntInternal(existing);
      return;
    }

    this.symbols.set(value, this.symbols.size);
    this.writeByte(0x3a);
    const bytes = Buffer.from(value, "utf8");
    this.writeIntInternal(bytes.length);
    this.writeBytes(bytes);
  }

  private marshal(value: MarshalValue): void {
    if (value === null || value === undefined) {
      this.writeByte(0x30);
      return;
    }
    if (typeof value === "boolean") {
      this.writeByte(value ? 0x54 : 0x46);
      return;
    }
    if (typeof value === "number") {
      this.writeByte(0x69);
      this.writeIntInternal(value);
      return;
    }
    if (typeof value === "string") {
      this.writeByte(0x49);
      this.writeRawString(value);
      this.writeIntInternal(1);
      this.writeSymbol("E");
      this.writeByte(0x54);
      return;
    }
    if (Array.isArray(value)) {
      this.writeByte(0x5b);
      this.writeIntInternal(value.length);
      for (const item of value) this.marshal(item);
      return;
    }
    if (value instanceof RubyUserMarshal) {
      this.writeByte(0x55);
      this.writeSymbol(value.name);
      this.marshal(value.value);
      return;
    }
    if (value instanceof RubyUserDef) {
      const inner = new MarshalEncoder().encode(value.value);
      this.writeByte(0x75);
      this.writeSymbol(value.name);
      this.writeIntInternal(inner.length);
      this.writeBytes(inner);
      return;
    }

    throw badRequest("type is unsupported");
  }
}

export function marshal(value: MarshalValue): Buffer {
  return new MarshalEncoder().encode(value);
}
