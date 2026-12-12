import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { applyReviewAnswerToFile } from "../src/sm2.ts";

const dirs: string[] = [];
afterEach(() => {
  dirs.forEach((d) => rmSync(d, { recursive: true, force: true }));
  dirs.length = 0;
});

function entryFile(): { path: string; read: () => string | null; write: (c: string) => void } {
  const dir = mkdtempSync(join(tmpdir(), "capstan-sm2-"));
  dirs.push(dir);
  mkdirSync(join(dir, "wiki"), { recursive: true });
  const path = join(dir, "wiki", "entry.md");
  writeFileSync(
    path,
    "---\ntitle: 条目\nsource: inbox/a.md\nsource_hash: abc\n---\n\n正文",
  );
  return {
    path,
    read: () => readFileSync(path, "utf8"),
    write: (c: string) => writeFileSync(path, c),
  };
}

test("the first answer writes the schedule fields into the frontmatter", () => {
  const f = entryFile();
  const fields = applyReviewAnswerToFile(f.path, "remembered", new Date("2026-12-12"), f);
  const text = f.read()!;
  assert.match(text, /^due: /m);
  assert.match(text, /^intervalDays: /m);
  assert.equal(fields.streak, 1);
});

/**
 * Ticket #20's regex bug: the old pattern was built from a template string
 * with a stray `', 'm` inside — re.test() never matched, so EVERY answer
 * appended a fresh set of keys instead of updating them. Two answers must
 // leave exactly ONE due/intervalDays/ease/streak/streak block.
 */
test("a SECOND answer updates the fields in place — no duplicate keys (#20)", () => {
  const f = entryFile();
  applyReviewAnswerToFile(f.path, "remembered", new Date("2026-12-12"), f);
  applyReviewAnswerToFile(f.path, "remembered", new Date("2026-12-19"), f);
  const text = f.read()!;
  const count = (key: string): number => (text.match(new RegExp(`^${key}:`, "gm")) ?? []).length;
  assert.equal(count("due"), 1, `due appears ${count("due")} times`);
  assert.equal(count("intervalDays"), 1);
  assert.equal(count("ease"), 1);
  assert.equal(count("streak"), 1);
  // And the second answer actually advanced the schedule.
  assert.match(text, /^intervalDays: [1-9]/m);
});

test("entry without frontmatter is left alone (nothing to schedule)", () => {
  const dir = mkdtempSync(join(tmpdir(), "capstan-sm2-"));
  dirs.push(dir);
  const path = join(dir, "plain.txt");
  writeFileSync(path, "no frontmatter here");
  const fields = applyReviewAnswerToFile(path, "fuzzy", new Date(), {
    read: () => readFileSync(path, "utf8"),
    write: (c: string) => writeFileSync(path, c),
  });
  assert.equal(fields.streak, 0, "a NEW card graded fuzzy keeps streak 0 (Anki-hard semantics)");
  assert.equal(readFileSync(path, "utf8"), "no frontmatter here", "no frontmatter → file untouched");
});
