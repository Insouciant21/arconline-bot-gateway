import type { RequestRecord } from "./request-types.js";

export interface SpanNode {
  record: RequestRecord;
  children: SpanNode[];
  depth: number;
}

export function buildSpanTree(records: RequestRecord[]): { roots: SpanNode[]; orphans: number; byId: Map<string, RequestRecord>; totalNodes: number } {
  const byId = new Map<string, RequestRecord>(records.map((r) => [r.id, r]));
  const childMap = new Map<string, RequestRecord[]>();
  const roots: RequestRecord[] = [];
  let orphans = 0;
  for (const record of records) {
    const pid = record.parentId;
    if (pid && pid !== record.id && byId.has(pid)) {
      const list = childMap.get(pid) ?? [];
      list.push(record);
      childMap.set(pid, list);
    } else {
      if (pid && !byId.has(pid)) orphans++;
      roots.push(record);
    }
  }
  const sortNodes = (list: RequestRecord[]) => [...list].sort((a, b) => a.startedAt - b.startedAt || (a.durationMs ?? 0) - (b.durationMs ?? 0));
  const visited = new Set<string>();
  const build = (r: RequestRecord, depth: number): SpanNode => {
    visited.add(r.id);
    const children = sortNodes(childMap.get(r.id) ?? [])
      .filter((child) => !visited.has(child.id))
      .map((child) => build(child, depth + 1));
    return { record: r, children, depth };
  };
  const rootNodes = sortNodes(roots).filter((r) => !visited.has(r.id)).map((r) => build(r, 0));
  // Any nodes trapped purely in a parent cycle (with no root ancestor) are surfaced as flat roots.
  const extraRoots = sortNodes(records.filter((r) => !visited.has(r.id))).map((r) => {
    if (visited.has(r.id)) return null;
    return build(r, 0);
  }).filter((n): n is SpanNode => n !== null);
  rootNodes.push(...extraRoots);
  let totalNodes = 0;
  const count = (nodes: SpanNode[]) => {
    for (const n of nodes) {
      totalNodes++;
      count(n.children);
    }
  };
  count(rootNodes);
  return { roots: rootNodes, orphans, byId, totalNodes };
}

export function groupCollapsibleStages(roots: SpanNode[]): Map<string, Set<string>> {
  const groups = new Map<string, Set<string>>();
  const visit = (node: SpanNode): boolean => {
    const collapsible = node.children.filter(visit);
    if (collapsible.length) {
      groups.set(node.record.id, new Set(collapsible.map((child) => child.record.id)));
    }
    const { kind, outcome, durationMs } = node.record;
    return kind === "stage" && outcome === "ok" && durationMs !== null && collapsible.length === node.children.length;
  };
  roots.forEach(visit);
  return groups;
}

export function formatDuration(value: number): string {
  if (!Number.isFinite(value) || value < 0) return "0 ms";
  if (value >= 1000) {
    // Number(...) drops trailing zeros without touching integer trailing zeros (e.g. 20s stays "20 s").
    return `${Number((value / 1000).toFixed(value >= 10_000 ? 0 : 2))} s`;
  }
  return `${Math.round(value)} ms`;
}
