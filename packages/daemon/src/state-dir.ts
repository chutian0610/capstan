import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface StateDir {
  root: string;
  dbPath: string;
  tokenPath: string;
  ensure(): void;
  readSharedToken(): string;
}

/**
 * ~/.capstan/ — SQLite state.db (T2+) and the first-start shared token.
 * Injectable root for tests.
 */
export function stateDir(root = join(process.env.HOME ?? "~", ".capstan")): StateDir {
  return {
    root,
    dbPath: join(root, "state.db"),
    tokenPath: join(root, "shared-token"),
    ensure() {
      mkdirSync(root, { recursive: true });
    },
    readSharedToken() {
      this.ensure();
      try {
        return readFileSync(this.tokenPath, "utf8").trim();
      } catch {
        const token = randomBytes(24).toString("base64url");
        writeFileSync(this.tokenPath, `${token}\n`, { mode: 0o600 });
        return token;
      }
    },
  };
}
