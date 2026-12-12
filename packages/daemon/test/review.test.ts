import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { request } from "node:http";
import { serve } from "../src/serve.ts";
import { FakePiRunner } from "../src/fake-pi-runner.ts";
import { applyGrade, frontmatterFor, parseReviewFrontmatter, NEW_CARD } from "../src/sm2.ts";
import type { StartedDaemon } from "../src/server.ts";

const daemons: StartedDaemon[] = [];
const tempRoots: string[] = [];
after(async () => {
  await Promise.all(daemons.map((d) => d.close()));
  tempRoots.forEach((r) => rmSync(r, { recursive: true, force: true }));
});

function freshTempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "capstan-t12-"));
  tempRoots.push(root);
  return root;
}

// ---- SM-2 pure functions ----

test("SM-2: remembered builds interval 1 → 6 → interval*ease; ease adjusts", () => {
  let state = NEW_CARD;
  state = applyGrade(state, "remembered");
  assert.equal(state.intervalDays, 1);
  state = applyGrade(state, "remembered");
  assert.equal(state.intervalDays, 6);
  state = applyGrade(state, "remembered");
  // interval 6 * ease (raised above 2.5) → grows
  assert.ok(state.intervalDays > 6, `interval grew to ${state.intervalDays}`);
  assert.ok(state.ease > 2.5);
});

test("SM-2: forgot resets streak and interval; fuzzy keeps interval, drops ease", () => {
  const mature = { intervalDays: 30, ease: 2.5, streak: 5 };
  const forgot = applyGrade(mature, "forgot");
  assert.equal(forgot.intervalDays, 1);
  assert.equal(forgot.streak, 0);
  assert.ok(forgot.ease < 2.5, "ease drops on lapse");
  const fuzzy = applyGrade(mature, "fuzzy");
  assert.equal(fuzzy.streak, 0);
  assert.equal(fuzzy.intervalDays, 30, "fuzzy keeps the interval; ease drops instead");
  assert.ok(fuzzy.ease < 2.5);
});

test("SM-2: ease floors at 1.3; frontmatter has due/intervalDays/ease", () => {
  let state: import("../src/sm2.ts").ReviewState = NEW_CARD;
  for (let i = 0; i < 10; i++) state = applyGrade(state, "forgot");
  assert.equal(state.ease, 1.3);
  const fm = frontmatterFor(state, new Date(2026, 11, 6));
  assert.equal(fm.due, "2026-12-07");
  assert.equal(fm.intervalDays, 1);
});

test("parseReviewFrontmatter: absent fields = new card", () => {
  assert.deepEqual(parseReviewFrontmatter({}), NEW_CARD);
  assert.deepEqual(parseReviewFrontmatter({ intervalDays: 12, ease: 2.1, streak: 4 }), {
    intervalDays: 12,
    ease: 2.1,
    streak: 4,
  });
});

// ---- HTTP review loop ----

const ENTRY = "wiki/capstan-entry.md";
const entryWithDue = `---
title: capstan 条目
source: inbox/a.md
source_hash: deadbeef
due: 2026-01-01
intervalDays: 6
ease: 2.50
streak: 2
---

capstan 的复习条目正文`;

function reviewQuestionsJsonl(): string {
  return [
    JSON.stringify({
      type: "artifact",
      path: "reviews/questions.json",
      content: JSON.stringify({ entries: [ENTRY], questions: ["capstan 的出处字段指什么?"] }),
    }),
    JSON.stringify({ type: "usage", inputTokens: 5, outputTokens: 5 }),
    JSON.stringify({ type: "session_end", reason: "completed" }),
  ].join("\n");
}

async function startReviewDaemon() {
  const stateRoot = freshTempRoot();
  const packsRoot = freshTempRoot();
  const packDir = join(packsRoot, "learning");
  mkdirSync(join(packDir, "workflows"), { recursive: true });
  writeFileSync(join(packDir, "pack.yml"), "name: learning\ntitle: L\nversion: 0.1.0\nassetDirs:\n  - wiki\n  - reviews\n");
  writeFileSync(
    join(packDir, "workflows", "review.flow.yml"),
    [
      "name: review",
      "title: 复习",
      "triggers:",
      "  manual:",
      "    inputs:",
      "stages:",
      "  - name: generate",
      "    skill: generate questions",
      "    tools: []",
      "    gate:",
      "      artifacts:",
      "        expectedDirs:",
      "          - reviews",
      "      review: {}",
    ].join("\n"),
  );
  const runner = new FakePiRunner([{ jsonl: reviewQuestionsJsonl() }]);
  const daemon = await serve({ stateRoot, packsRoot, runner });
  daemons.push(daemon);
  await httpJson(daemon, "POST", "/packs/learning/install");
  const packs = await httpJson(daemon, "GET", "/packs");
  const ws = packs.json.packs.find((p: { name: string }) => p.name === "learning").workspace;
  writeFileSync(join(ws.root, ENTRY), entryWithDue);
  const started = await httpJson(daemon, "POST", "/packs/learning/flows/review/runs", { workspaceId: ws.id, inputs: {} });
  const parked = await waitForRunStatus(daemon, started.json.runId, ["parked"]);
  assert.match(parked.parkedReason, /awaiting review/);
  return { daemon, workspaceId: ws.id as number, workspaceRoot: ws.root as string };
}

function httpJson(daemon: StartedDaemon, method: string, path: string, body?: unknown) {
  return new Promise<{ status: number; json: any }>((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request(
      {
        host: "127.0.0.1",
        port: daemon.port,
        path,
        method,
        headers: {
          ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}),
          authorization: `Bearer ${daemon.authToken}`,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null") }),
        );
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function waitForRunStatus(daemon: StartedDaemon, runId: number, statuses: string[], timeoutMs = 5000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await httpJson(daemon, "GET", `/runs/${runId}`);
    if (statuses.includes(res.json.status)) return res.json;
    if (Date.now() > deadline) throw new Error(`run ${runId} did not reach ${statuses}; last=${res.json.status}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

test("review loop: produce questions → park → answer with SM-2 → frontmatter updated → finish", async () => {
  const { daemon, workspaceRoot } = await startReviewDaemon();
  // Grade remembered: interval 6 → streak 3 path gives 6*ease ≈ 15-16.
  const answered = await httpJson(daemon, "POST", "/runs/1/review-answer", { entry: ENTRY, grade: "remembered" });
  assert.equal(answered.status, 200);
  assert.equal(answered.json.recorded, true);
  assert.equal(answered.json.intervalDays, 16); // round(6 * 2.6)
  // Frontmatter updated on disk (goes to git via commit gate later).
  const updated = readFileSync(join(workspaceRoot, ENTRY), "utf8");
  assert.match(updated, /due: 202[0-9]-\d\d-\d\d/);
  assert.match(updated, /intervalDays: 16/);
  assert.match(updated, /streak: 3/);
  // Record persisted in DB (Run detail).
  const detail = await httpJson(daemon, "GET", "/runs/1");
  assert.equal(detail.json.reviewRecords?.length ?? 0, 1, "review record stored");
  // Finish → completed (skipped: none).
  const finished = await httpJson(daemon, "POST", "/runs/1/review-finish", { skipRemaining: [] });
  assert.equal(finished.status, 200);
  const run = await waitForRunStatus(daemon, 1, ["completed"]);
  assert.equal(run.status, "completed");
});

test("review loop: forgot grades reset; run detail exposes records; wrong grade 400s", async () => {
  const { daemon } = await startReviewDaemon();
  const bad = await httpJson(daemon, "POST", "/runs/1/review-answer", { entry: "wiki/capstan-entry.md", grade: "kinda" });
  assert.equal(bad.status, 400);
  const forgot = await httpJson(daemon, "POST", "/runs/1/review-answer", { entry: "wiki/capstan-entry.md", grade: "forgot" });
  assert.equal(forgot.status, 200);
  assert.equal(forgot.json.intervalDays, 1);
  // Mid-run leaving is fine: run stays parked, more answers can arrive.
  const still = await httpJson(daemon, "GET", "/runs/1");
  assert.equal(still.json.status, "parked");
  const more = await httpJson(daemon, "POST", "/runs/1/review-answer", { entry: "wiki/capstan-entry.md", grade: "fuzzy" });
  assert.equal(more.status, 200);
  const detail = await httpJson(daemon, "GET", "/runs/1");
  assert.equal(detail.json.reviewRecords.length, 2);
  await httpJson(daemon, "POST", "/runs/1/review-finish", { skipRemaining: [] });
  await waitForRunStatus(daemon, 1, ["completed"]);
});

test("review-finish on a non-awaiting run 409s", async () => {
  const { daemon } = await startReviewDaemon();
  await httpJson(daemon, "POST", "/runs/1/review-finish", {});
  // Now terminal → second finish 409s.
  const again = await httpJson(daemon, "POST", "/runs/1/review-finish", {});
  assert.equal(again.status, 409);
  void existsSync;
});

const repoRoot = join(new URL("../../..", import.meta.url).pathname);
const vendoredPacksRoot = join(repoRoot, "packages", "packs");
test("出厂 review flow:产题 → Parked 等人 → 作答 → completed(#20 闭环)", async () => {
  // Ticket #20: the shipped pack's review flow had NO review gate, so the
  // run completed without waiting for a human. The closed loop must hold on
  // the VENDORED pack, not a hand-built test flow.
  const repoRoot = join(new URL("../../..", import.meta.url).pathname);
  const questionsJson = JSON.stringify([
    { entry: "wiki/due-entry.md", question: "间隔复习为什么比重读有效?" },
  ]);
  const generateJsonl = [
    JSON.stringify({ type: "artifact", path: "reviews/questions.json", content: questionsJson }),
    JSON.stringify({ type: "usage", inputTokens: 3, outputTokens: 3 }),
    JSON.stringify({ type: "session_end", reason: "completed" }),
  ].join("\n");
  const stateRoot = freshTempRoot();
  tempRoots.push(stateRoot);
  const daemon = await serve({ stateRoot, packsRoot: vendoredPacksRoot, runner: new FakePiRunner([{ jsonl: generateJsonl }]) });
  daemons.push(daemon);
  daemons.push(daemon);
  await httpJson(daemon, "POST", "/packs/learning/install");
  const packs = await httpJson(daemon, "GET", "/packs");
  const ws = packs.json.packs.find((p: { name: string }) => p.name === "learning").workspace;

  // One entry at due date (frontmatter the review flow scans for).
  mkdirSync(join(ws.root, "wiki"), { recursive: true });
  writeFileSync(
    join(ws.root, "wiki", "due-entry.md"),
    "---\ntitle: 到期条目\nsource: inbox/a.md\nsource_hash: abc\ndue: 2026-01-01\n---\n\n正文",
  );

  const started = await httpJson(daemon, "POST", "/packs/learning/flows/review/runs", { workspaceId: ws.id, inputs: {} });
  assert.equal(started.status, 202);
  const parked = await waitForRunStatus(daemon, started.json.runId, ["parked"]);
  assert.match(parked.parkedReason ?? "", /review/, "产题后必然 Parked 等人");

  // The questions live in the DB (ADR-0003), not just the file.
  const pending = await httpJson(daemon, "GET", "/pending");
  const reviewCard = (pending.json.pending ?? []).find((x: { kind?: string }) => x.kind === "review");
  assert.ok(reviewCard, "the pending inbox carries a review card");
  assert.match(reviewCard.question, /间隔复习/);

  // Answer it → SM-2 writes the schedule; then finish → completed.
  const answered = await httpJson(daemon, "POST", `/runs/${started.json.runId}/review-answer`, {
    entry: "wiki/due-entry.md",
    grade: "remembered",
  });
  assert.equal(answered.status, 200);
  const entryText = readFileSync(join(ws.root, "wiki", "due-entry.md"), "utf8");
  assert.match(entryText, /^due: /m);
  assert.equal(entryText.match(/^due:/gm)?.length, 1, "exactly one due key (the #20 regex bug is dead)");

  const finished = await httpJson(daemon, "POST", `/runs/${started.json.runId}/review-finish`, { skipRemaining: [] });
  assert.equal(finished.status, 200);
  const done = await waitForRunStatus(daemon, started.json.runId, ["completed"]);
  assert.equal(done.status, "completed");
});
