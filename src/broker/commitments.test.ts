import { describe, expect, test } from "bun:test";

import {
  applyCommitmentUpdates,
  COMMITMENT_INJECTION_CHAR_BUDGET,
  COMMITMENT_INJECTION_MAX,
  commitmentLedgerEnabled,
  formatCommitmentInjection,
  getCommitment,
  openCommitmentsFor,
  parseCommitmentUpdates,
} from "./commitments";
import { openInbox } from "./inbox";

describe("parseCommitmentUpdates", () => {
  test("absent / non-array input is the old-lane path: no updates, no throw", () => {
    expect(parseCommitmentUpdates(undefined)).toEqual([]);
    expect(parseCommitmentUpdates(null)).toEqual([]);
    expect(parseCommitmentUpdates("nope")).toEqual([]);
    expect(parseCommitmentUpdates({ title: "x" })).toEqual([]);
  });

  test("invalid entries are dropped, valid ones kept and trimmed", () => {
    const out = parseCommitmentUpdates([
      { title: "  ship it  ", status: "open" },
      { title: "", status: "open" },
      { title: "bad status", status: "whatever" },
      "junk",
      null,
      { id: "a1", title: "with id", status: "blocked", note: "waiting on API" },
    ]);
    expect(out).toHaveLength(2);
    expect(out[0]?.title).toBe("ship it");
    expect(out[1]?.id).toBe("a1");
  });

  test("caps the number of updates per reply", () => {
    const many = Array.from({ length: 50 }, (_, i) => ({ title: `t${i}`, status: "open" }));
    expect(parseCommitmentUpdates(many).length).toBeLessThanOrEqual(20);
  });
});

describe("applyCommitmentUpdates + openCommitmentsFor", () => {
  test("create → visible in open list; done with evidence closes it", () => {
    const db = openInbox(":memory:");
    applyCommitmentUpdates(db, "workspace:a", [{ id: "c1", title: "write report", status: "open" }], {
      now: 1000,
    });
    expect(openCommitmentsFor(db, "workspace:a").map((c) => c.id)).toEqual(["c1"]);

    applyCommitmentUpdates(
      db,
      "workspace:a",
      [{ id: "c1", title: "write report", status: "done", evidence: "~/workspace/report.md" }],
      { now: 2000 }
    );
    expect(openCommitmentsFor(db, "workspace:a")).toEqual([]);
    const row = getCommitment(db, "c1");
    expect(row?.status).toBe("done");
    expect(row?.evidence).toBe("~/workspace/report.md");
    expect(row?.createdAt).toBe(1000);
    expect(row?.updatedAt).toBe(2000);
  });

  test("done without evidence downgrades to waiting_user and stays open", () => {
    const db = openInbox(":memory:");
    const [stored] = applyCommitmentUpdates(db, "workspace:a", [
      { id: "c2", title: "deploy", status: "done" },
    ]);
    expect(stored?.status).toBe("waiting_user");
    expect(stored?.lastUpdate).toContain("without evidence");
    expect(openCommitmentsFor(db, "workspace:a").map((c) => c.id)).toEqual(["c2"]);
  });

  test("status transitions: open → blocked → dropped leaves the open set", () => {
    const db = openInbox(":memory:");
    applyCommitmentUpdates(db, "workspace:a", [{ id: "c3", title: "x", status: "open" }]);
    applyCommitmentUpdates(db, "workspace:a", [
      { id: "c3", title: "x", status: "blocked", note: "no quota" },
    ]);
    expect(getCommitment(db, "c3")?.status).toBe("blocked");
    expect(openCommitmentsFor(db, "workspace:a")).toHaveLength(1);
    applyCommitmentUpdates(db, "workspace:a", [{ id: "c3", title: "x", status: "dropped" }]);
    expect(openCommitmentsFor(db, "workspace:a")).toEqual([]);
  });

  test("a lane cannot transition another lane's commitment", () => {
    const db = openInbox(":memory:");
    applyCommitmentUpdates(db, "workspace:a", [{ id: "c4", title: "mine", status: "open" }]);
    const stored = applyCommitmentUpdates(db, "workspace:b", [
      { id: "c4", title: "hijacked", status: "done", evidence: "trust me" },
    ]);
    expect(stored).toEqual([]);
    expect(getCommitment(db, "c4")?.status).toBe("open");
    expect(getCommitment(db, "c4")?.ownerLane).toBe("workspace:a");
  });

  test("omitted id mints one; lanes only see their own open commitments", () => {
    const db = openInbox(":memory:");
    const [a] = applyCommitmentUpdates(db, "workspace:a", [{ title: "a-task", status: "open" }]);
    applyCommitmentUpdates(db, "workspace:b", [{ title: "b-task", status: "open" }]);
    expect(a?.id).toBeTruthy();
    expect(openCommitmentsFor(db, "workspace:a").map((c) => c.title)).toEqual(["a-task"]);
    expect(openCommitmentsFor(db, "workspace:b").map((c) => c.title)).toEqual(["b-task"]);
  });

  test("ledger survives reopening the same DB file (broker restart)", () => {
    const path = `/tmp/commitments-test-${Date.now()}.db`;
    const db1 = openInbox(path);
    applyCommitmentUpdates(db1, "workspace:a", [{ id: "c5", title: "persist me", status: "open" }]);
    db1.close();
    const db2 = openInbox(path);
    expect(openCommitmentsFor(db2, "workspace:a").map((c) => c.id)).toEqual(["c5"]);
    db2.close();
  });
});

describe("formatCommitmentInjection", () => {
  test("empty ledger injects nothing", () => {
    expect(formatCommitmentInjection([])).toBe("");
  });

  test("renders ids/status and respects count + char budget", () => {
    const db = openInbox(":memory:");
    const updates = Array.from({ length: 30 }, (_, i) => ({
      id: `c${i}`,
      title: `task ${i} ${"x".repeat(300)}`,
      status: "open" as const,
    }));
    applyCommitmentUpdates(db, "workspace:a", updates);
    const block = formatCommitmentInjection(openCommitmentsFor(db, "workspace:a", 30));
    expect(block).toContain("[c0]");
    expect(block).not.toContain(`[c${COMMITMENT_INJECTION_MAX}]`);
    expect(block.length).toBeLessThanOrEqual(COMMITMENT_INJECTION_CHAR_BUDGET);
  });

  test("marks overdue next-check", () => {
    const db = openInbox(":memory:");
    applyCommitmentUpdates(db, "workspace:a", [
      { id: "c9", title: "check quota", status: "open", nextCheckAt: 1000 },
    ]);
    const block = formatCommitmentInjection(openCommitmentsFor(db, "workspace:a"), 2000);
    expect(block).toContain("OVERDUE-CHECK");
  });
});

describe("commitmentLedgerEnabled flag", () => {
  test("on by default, off only on explicit 0", () => {
    expect(commitmentLedgerEnabled({})).toBe(true);
    expect(commitmentLedgerEnabled({ HERMES_COMMITMENT_LEDGER: "1" })).toBe(true);
    expect(commitmentLedgerEnabled({ HERMES_COMMITMENT_LEDGER: "0" })).toBe(false);
  });
});
