import { existsSync, readdirSync, statSync, watch, type FSWatcher } from "node:fs";
import { join } from "node:path";

export interface WatchOptions {
  /** Directory to watch for new files (workspace inbox). */
  dir: string;
  /** Debounce window; files landing within it aggregate into one Run (ms). */
  debounceMs?: number;
  /** Called once per aggregated batch of new files (workspace-relative). */
  onBatch(files: string[]): void;
  /** File extensions to pick up. Default: .md/.txt (spec 来源范围 v1). */
  extensions?: string[];
}

/**
 * Watch trigger (user stories 21-22): fs events on the inbox, debounced —
 * files landing within the window aggregate into ONE Run. Only *new* files
 * fire (addition events); edits to existing files and pre-existing files do
 * not trigger, and the daemon never sweeps the directory on startup.
 */
export class WatchTrigger {
  private watcher: FSWatcher | null = null;
  private readonly pending = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly debounceMs: number;
  private readonly extensions: Set<string>;
  private readonly options: WatchOptions;

  constructor(options: WatchOptions) {
    this.options = options;
    this.debounceMs = options.debounceMs ?? 30_000;
    this.extensions = new Set(options.extensions ?? [".md", ".txt"]);
  }

  start(): void {
    if (!existsSync(this.options.dir)) return;
    // Attachment-time snapshot: files already present are marked seen so the
    // trigger never sweeps the directory (user story 22: only new files fire,
    // no startup sweep).
    for (const entry of readdirSync(this.options.dir).sort()) {
      if (this.extensions.has(entry.slice(entry.lastIndexOf(".")).toLowerCase())) {
        this.seen.add(join(this.options.dir, entry));
      }
    }
    // Only regular files count; directories are ignored.
    this.watcher = watch(this.options.dir, { persistent: false }, (_event, filename) => {
      if (!filename) return;
      this.handleCandidate(String(filename));
    });
  }

  private handleCandidate(filename: string): void {
    if (!this.extensions.has(filename.slice(filename.lastIndexOf(".")).toLowerCase())) return;
    const fullPath = join(this.options.dir, filename);
    let stat;
    try {
      stat = statSync(fullPath);
    } catch {
      return; // Deleted between event and stat; not a candidate.
    }
    if (!stat.isFile()) return;
    // "New" means the file appeared as an addition. An edit to an existing
    // file fires change events too; guard by only accepting files we have not
    // seen before in this trigger's lifetime.
    if (this.seen.has(fullPath)) return;
    this.seen.add(fullPath);
    this.pending.add(filename);
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), this.debounceMs);
  }

  private readonly seen = new Set<string>();

  private flush(): void {
    this.timer = null;
    const files = [...this.pending].sort();
    this.pending.clear();
    if (files.length > 0) this.options.onBatch(files);
  }

  /** Test seam: flush the current window immediately. */
  flushNow(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.flush();
    }
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.watcher?.close();
    this.watcher = null;
  }
}
