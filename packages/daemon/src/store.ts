import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

export interface PackRow {
  id: number;
  name: string;
  title: string;
  /** Version of the pack definition discovered at install/scan time. */
  version: string;
}

export interface WorkspaceRow {
  id: number;
  packId: number;
  /** User-facing root of this workspace instance (assets live under it). */
  root: string;
  /** ISO timestamp of creation. */
  createdAt: string;
}

const MIGRATIONS: string[] = [
  // 0001 — packs and workspaces (ADR-0002: workspace = pack instantiation).
  `
  CREATE TABLE packs (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    version TEXT NOT NULL
  );
  CREATE TABLE workspaces (
    id INTEGER PRIMARY KEY,
    pack_id INTEGER NOT NULL REFERENCES packs(id),
    root TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL
  );
  `,
];

export class Store {
  private readonly db: Database.Database;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec("CREATE TABLE IF NOT EXISTS migrations (id INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
    const applied = new Set(
      this.db.prepare("SELECT id FROM migrations").all().map((r) => (r as { id: number }).id),
    );
    const apply = this.db.transaction((id: number, sql: string) => {
      this.db.exec(sql);
      this.db.prepare("INSERT INTO migrations (id, applied_at) VALUES (?, ?)").run(id, new Date().toISOString());
    });
    MIGRATIONS.forEach((sql, index) => {
      const id = index + 1;
      if (!applied.has(id)) apply(id, sql);
    });
  }

  // ---- packs ----

  upsertPack(name: string, title: string, version: string): PackRow {
    this.db
      .prepare(
        `INSERT INTO packs (name, title, version) VALUES (?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET title = excluded.title, version = excluded.version`,
      )
      .run(name, title, version);
    return this.getPack(name)!;
  }

  getPack(name: string): PackRow | undefined {
    return this.db.prepare("SELECT id, name, title, version FROM packs WHERE name = ?").get(name) as
      | PackRow
      | undefined;
  }

  listPacks(): PackRow[] {
    return this.db.prepare("SELECT id, name, title, version FROM packs ORDER BY id").all() as PackRow[];
  }

  // ---- workspaces ----

  createWorkspace(packId: number, root: string): WorkspaceRow {
    const createdAt = new Date().toISOString();
    const info = this.db
      .prepare("INSERT INTO workspaces (pack_id, root, created_at) VALUES (?, ?, ?)")
      .run(packId, root, createdAt);
    return this.getWorkspace(Number(info.lastInsertRowid))!;
  }

  getWorkspace(id: number): WorkspaceRow | undefined {
    return this.db.prepare("SELECT id, pack_id AS packId, root, created_at AS createdAt FROM workspaces WHERE id = ?").get(id) as
      | WorkspaceRow
      | undefined;
  }

  getWorkspaceByPack(packId: number): WorkspaceRow | undefined {
    return this.db.prepare("SELECT id, pack_id AS packId, root, created_at AS createdAt FROM workspaces WHERE pack_id = ?").get(packId) as
      | WorkspaceRow
      | undefined;
  }

  listWorkspaces(): WorkspaceRow[] {
    return this.db
      .prepare("SELECT id, pack_id AS packId, root, created_at AS createdAt FROM workspaces ORDER BY id")
      .all() as WorkspaceRow[];
  }

  close(): void {
    this.db.close();
  }
}
