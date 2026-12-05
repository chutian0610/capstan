import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { sendJson } from "./router.ts";

/**
 * Shared-token auth, per spec user story 49: daemon binds 0.0.0.0 (LAN-reachable),
 * generates a shared token on first start, embeds it in the console URL, and rejects
 * tokenless requests.
 */
export class TokenAuth {
  readonly token: string;

  constructor(token?: string) {
    this.token = token ?? randomBytes(24).toString("base64url");
  }

  private constantTimeMatch(candidate: string): boolean {
    const a = Buffer.from(candidate);
    const b = Buffer.from(this.token);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /** Extract the token a request presented, if any. */
  presentedToken(req: IncomingMessage): string | null {
    const header = req.headers.authorization;
    if (header?.startsWith("Bearer ")) return header.slice("Bearer ".length);
    const url = new URL(req.url ?? "/", "http://localhost");
    return url.searchParams.get("token");
  }

  /** Returns false and writes a 401 when the request lacks a valid token. */
  check(req: IncomingMessage, res: ServerResponse): boolean {
    const presented = this.presentedToken(req);
    if (presented !== null && this.constantTimeMatch(presented)) return true;
    sendJson(res, 401, { error: "missing or invalid token" });
    return false;
  }
}
