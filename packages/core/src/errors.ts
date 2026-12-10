export class RegistryError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status = 500, code?: string) {
    super(message);
    this.name = "RegistryError";
    this.status = status;
    this.code = code;
  }
}

export const badRequest = (message: string, code?: string) => new RegistryError(message, 400, code);
export const unauthorized = (message: string, code?: string) => new RegistryError(message, 401, code);
export const forbidden = (message: string, code?: string) => new RegistryError(message, 403, code);
export const notFound = (message = "not found", code?: string) => new RegistryError(message, 404, code);
export const conflict = (message: string, code?: string) => new RegistryError(message, 409, code);
export const payloadTooLarge = (message = "request entity too large", code?: string) =>
  new RegistryError(message, 413, code);
export const notImplemented = (message = "not implemented", code?: string) =>
  new RegistryError(message, 501, code);
export const internal = (message: string, code?: string) => new RegistryError(message, 500, code);

export function statusOf(error: unknown): number {
  return error instanceof RegistryError ? error.status : 500;
}

export function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "internal server error";
}

export class DuplicateError extends RegistryError {
  constructor(message: string) {
    super(message, 409, "DUPLICATE");
    this.name = "DuplicateError";
  }
}

export class QuotaError extends RegistryError {
  constructor(message: string) {
    super(message, 403, "QUOTA_EXCEEDED");
    this.name = "QuotaError";
  }
}
