import { expect, it } from "vitest";
import type { RequestRecord } from "../src/lib/request-types.js";
import { buildSpanTree, formatDuration, groupCollapsibleStages } from "../src/lib/trace-tree.js";

const rec = (id: string, parentId: string | undefined, startedAt: number, durationMs = 10): RequestRecord => ({
  id, requestId: id, traceId: "t1", parentId, kind: "incoming", operation: id,
  startedAt, durationMs, httpStatus: 200, outcome: "ok",
});

it("builds a nested span tree sorted by start time and exposes cross-process orphan roots", () => {
  const records = [
    rec("child", "root", 20),
    rec("root", undefined, 10),
    rec("grandchild", "child", 25),
    rec("linked-reply", "external-parent-not-in-set", 40),
    rec("orphan-stage", undefined, 50),
  ];
  const { roots, orphans, byId } = buildSpanTree(records);
  expect(roots.map((r) => r.record.id)).toEqual(["root", "linked-reply", "orphan-stage"]);
  expect(roots[0].children.map((r) => r.record.id)).toEqual(["child"]);
  expect(roots[0].children[0].children.map((r) => r.record.id)).toEqual(["grandchild"]);
  expect(roots[0].children[0].depth).toBe(1);
  expect(roots[0].children[0].children[0].depth).toBe(2);
  expect(orphans).toBe(1);
  expect(byId.get("grandchild")?.startedAt).toBe(25);
});

it("never recurses infinitely on self-parenting or cyclic parent references", () => {
  const records = [rec("a", "b", 1), rec("b", "a", 2), rec("self", "self", 3)];
  const { roots } = buildSpanTree(records);
  const seen = new Set<string>();
  const walk = (nodes: typeof roots) => {
    for (const node of nodes) {
      expect(seen.has(node.record.id)).toBe(false);
      seen.add(node.record.id);
      walk(node.children);
    }
  };
  walk(roots);
});

it("groups only completed successful stages whose entire branch can be folded", () => {
  const stage = (id: string, parentId: string): RequestRecord => ({ ...rec(id, parentId, 2), kind: "stage" });
  const { roots } = buildSpanTree([
    rec("delivery", undefined, 1),
    stage("prepare", "delivery"),
    stage("prepare-child", "prepare"),
    stage("upload", "delivery"),
    { ...stage("failed-part", "upload"), outcome: "error" },
    stage("successful-part", "upload"),
    { ...stage("pending", "delivery"), outcome: "running", durationMs: null },
    { ...stage("interrupted", "delivery"), outcome: "interrupted" },
    stage("dispatch", "delivery"),
    { ...rec("worker", "dispatch", 3), kind: "worker" },
    stage("orphan-stage", "missing-parent"),
  ]);
  expect(groupCollapsibleStages(roots)).toEqual(new Map([
    ["prepare", new Set(["prepare-child"])],
    ["upload", new Set(["successful-part"])],
    ["delivery", new Set(["prepare"])],
  ]));
});

it("formats durations without stripping meaningful integer trailing zeros", () => {
  expect(formatDuration(20190)).toBe("20 s");
  expect(formatDuration(20000)).toBe("20 s");
  expect(formatDuration(10000)).toBe("10 s");
  expect(formatDuration(10190)).toBe("10 s");
  expect(formatDuration(2000)).toBe("2 s");
  expect(formatDuration(2500)).toBe("2.5 s");
  expect(formatDuration(2345)).toBe("2.35 s");
  expect(formatDuration(99)).toBe("99 ms");
});
