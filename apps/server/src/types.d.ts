import type { AuthState } from "@repo-services/core";

declare global {
  namespace Express {
    interface Request {
      auth: AuthState;
    }
  }
}

export {};
