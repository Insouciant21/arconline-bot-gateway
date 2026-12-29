import * as React from "react";
import { M3eButton } from "@m3e/react/button";
import { M3eIcon } from "@m3e/react/icon";
import { M3eIconButton } from "@m3e/react/icon-button";
import { M3eTooltip } from "@m3e/react/tooltip";
import {
  MODE_LABELS,
  PLATFORM_LABELS,
  SCENE_LABELS,
  type BotItem,
  type GrantItem,
  type InboundMode,
  type WorkerItem,
} from "@/lib/api";

interface GrantsMeshProps {
  bots: BotItem[];
  workers: WorkerItem[];
  grants: GrantItem[];
  compact?: boolean;
  onEditGrant: (grant: GrantItem) => void;
  onConnectPair: (botId: string, workerId: string) => void;
  onToggleGrant?: (grant: GrantItem, enabled: boolean) => void;
  onDeleteGrant?: (grant: GrantItem) => void;
}

interface Point {
  x: number;
  y: number;
}

function pointerPoint(inverse: DOMMatrix, clientX: number, clientY: number): Point {
  const { x, y } = new DOMPoint(clientX, clientY).matrixTransform(inverse);
  return { x, y };
}

interface DragNodeState {
  inverse: DOMMatrix;
  viewHeight: number;
  key: string;
  startWorld: Point;
  originPos: Point;
  moved: boolean;
}

interface ConnectDragState {
  fromKind: "bot" | "worker";
  fromId: string;
  fromPort: Point;
  startClient: Point;
  cursor: Point;
  moved: boolean;
}

const NODE_W = 228;
const NODE_H = 68;
const BOT_COL_X = 52;
const WORKER_COL_X = 640;
const ROW_GAP = 92;
const TOP_PAD = 56;
const PILL_W = 108;
const PILL_H = 26;
const PILL_CLEAR_X = PILL_W + 8;
const PILL_CLEAR_Y = PILL_H + 6;

interface EdgeLayout {
  grant: GrantItem;
  edgeKey: string;
  start: Point;
  end: Point;
  d: string;
  anchor: Point;
  mid: Point;
  nudged: boolean;
}

function modeColor(mode: InboundMode, enabled: boolean): string {
  if (!enabled) return "var(--md-sys-color-outline-variant)";
  switch (mode) {
    case "commands":
      return "var(--md-sys-color-primary)";
    case "default":
      return "var(--md-sys-color-tertiary)";
    case "exclusive":
      return "var(--md-sys-color-secondary)";
    case "disabled":
      return "var(--md-sys-color-outline)";
  }
}

function buildAutoLayout(bots: BotItem[], workers: WorkerItem[]): Record<string, Point> {
  const maxRows = Math.max(bots.length, workers.length, 1);
  const totalHeight = maxRows * ROW_GAP;
  const positions: Record<string, Point> = {};

  const botStartY = TOP_PAD + (totalHeight - bots.length * ROW_GAP) / 2;
  bots.forEach((b, idx) => {
    positions[`bot:${b.id}`] = { x: BOT_COL_X, y: botStartY + idx * ROW_GAP };
  });

  const workerStartY = TOP_PAD + (totalHeight - workers.length * ROW_GAP) / 2;
  workers.forEach((w, idx) => {
    positions[`worker:${w.id}`] = { x: WORKER_COL_X, y: workerStartY + idx * ROW_GAP };
  });

  return positions;
}

function cubicPoint(a: Point, c1: Point, c2: Point, b: Point, t: number): Point {
  const u = 1 - t;
  return {
    x: u * u * u * a.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * b.x,
    y: u * u * u * a.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * b.y,
  };
}

function cubicPath(a: Point, b: Point, yOffset = 0, labelT = 0.5): { d: string; mid: Point } {
  const dx = Math.max(96, Math.abs(b.x - a.x) * 0.48);
  const c1 = { x: a.x + dx, y: a.y + yOffset };
  const c2 = { x: b.x - dx, y: b.y + yOffset };
  const d = `M ${a.x} ${a.y} C ${c1.x} ${c1.y}, ${c2.x} ${c2.y}, ${b.x} ${b.y}`;
  const mid = cubicPoint(a, c1, c2, b, labelT);
  return { d, mid };
}

function truncateText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(1, maxChars - 1))}…`;
}

function truncateMiddle(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  if (maxChars <= 5) return truncateText(value, maxChars);
  const keepTail = Math.min(7, Math.ceil((maxChars - 1) * 0.55));
  const keepHead = Math.max(2, maxChars - 1 - keepTail);
  return `${value.slice(0, keepHead)}…${value.slice(-keepTail)}`;
}

export const GrantsMesh = React.memo(function GrantsMesh({
  bots,
  workers,
  grants,
  compact = false,
  onEditGrant,
  onConnectPair,
  onToggleGrant,
  onDeleteGrant,
}: GrantsMeshProps) {
  const svgRef = React.useRef<SVGSVGElement | null>(null);
  const worldGroupRef = React.useRef<SVGGElement | null>(null);
  const userMovedRef = React.useRef<Set<string>>(new Set());
  const moveRafRef = React.useRef<number | null>(null);
  const pendingMoveRef = React.useRef<{ clientX: number; clientY: number } | null>(null);

  const [positions, setPositions] = React.useState<Record<string, Point>>(() =>
    buildAutoLayout(bots, workers),
  );
  const [zoom, setZoom] = React.useState(1);
  const [pan, setPan] = React.useState<Point>({ x: 0, y: 0 });
  const [panning, setPanning] = React.useState<{ inverse: DOMMatrix; startSvg: Point; origin: Point } | null>(null);
  const [dragNode, setDragNode] = React.useState<DragNodeState | null>(null);
  const [connectDrag, setConnectDrag] = React.useState<ConnectDragState | null>(null);
  const [armedSource, setArmedSource] = React.useState<{ kind: "bot" | "worker"; id: string } | null>(null);
  const [hoverNodeKey, setHoverNodeKey] = React.useState<string | null>(null);
  const [selectedEdgeKey, setSelectedEdgeKey] = React.useState<string | null>(null);

  // Keep user-dragged nodes where placed; place all other/new nodes in collision-free auto slots.
  React.useEffect(() => {
    setPositions((prev) => {
      const fresh = buildAutoLayout(bots, workers);
      const validKeys = new Set(Object.keys(fresh));
      for (const movedKey of [...userMovedRef.current]) {
        if (!validKeys.has(movedKey)) userMovedRef.current.delete(movedKey);
      }

      const next: Record<string, Point> = {};
      const occupied: Point[] = [];
      for (const k of Object.keys(fresh)) {
        if (userMovedRef.current.has(k) && prev[k]) {
          next[k] = prev[k];
          occupied.push(prev[k]);
        }
      }

      const collides = (candidate: Point) =>
        occupied.some(
          (o) => Math.abs(o.x - candidate.x) < NODE_W - 16 && Math.abs(o.y - candidate.y) < NODE_H + 12,
        );

      for (const [k, pt] of Object.entries(fresh)) {
        if (next[k]) continue;
        const placed = { ...pt };
        while (collides(placed)) {
          placed.y += ROW_GAP;
        }
        next[k] = placed;
        occupied.push(placed);
      }
      return next;
    });
  }, [bots, workers]);

  const cancelPendingMove = React.useCallback(() => {
    if (moveRafRef.current !== null) {
      window.cancelAnimationFrame(moveRafRef.current);
      moveRafRef.current = null;
    }
    pendingMoveRef.current = null;
  }, []);

  React.useEffect(() => cancelPendingMove, [cancelPendingMove]);

  const resetView = () => {
    cancelPendingMove();
    userMovedRef.current.clear();
    setPositions(buildAutoLayout(bots, workers));
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setArmedSource(null);
    setSelectedEdgeKey(null);
  };

  const botPort = (botId: string): Point => {
    const p = positions[`bot:${botId}`] ?? { x: BOT_COL_X, y: TOP_PAD };
    return { x: p.x + NODE_W, y: p.y + NODE_H / 2 };
  };

  const workerPort = (workerId: string): Point => {
    const p = positions[`worker:${workerId}`] ?? { x: WORKER_COL_X, y: TOP_PAD };
    return { x: p.x, y: p.y + NODE_H / 2 };
  };

  const handleBackgroundPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if (e.target !== svgRef.current) return;
    setSelectedEdgeKey(null);
    setArmedSource(null);
    const inverse = e.currentTarget.getScreenCTM()?.inverse();
    if (!inverse) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    setPanning({ inverse, startSvg: pointerPoint(inverse, e.clientX, e.clientY), origin: pan });
  };

  const startNodeDrag = (e: React.PointerEvent, key: string, pos: Point) => {
    e.stopPropagation();
    // Freeze the coordinate system during a gesture, even if a label moves below the viewBox.
    const inverse = worldGroupRef.current?.getScreenCTM()?.inverse();
    if (!inverse) return;
    svgRef.current?.setPointerCapture(e.pointerId);
    setDragNode({
      key,
      inverse,
      viewHeight: vbHeight,
      startWorld: pointerPoint(inverse, e.clientX, e.clientY),
      originPos: pos,
      moved: false,
    });
  };

  // Scrolling while dragging a connection changes the screen position of every port.
  const connectionPoint = (clientX: number, clientY: number) => {
    const inverse = worldGroupRef.current?.getScreenCTM()?.inverse();
    return inverse ? pointerPoint(inverse, clientX, clientY) : null;
  };

  const applyPointerCoords = (clientX: number, clientY: number) => {
    if (connectDrag) {
      const world = connectionPoint(clientX, clientY);
      if (!world) return cancelPointerInteractions();
      const moved =
        connectDrag.moved ||
        Math.hypot(clientX - connectDrag.startClient.x, clientY - connectDrag.startClient.y) > 5;
      setConnectDrag((curr) => (curr ? { ...curr, cursor: world, moved } : null));
      return;
    }
    if (dragNode) {
      const worldNow = pointerPoint(dragNode.inverse, clientX, clientY);
      const dx = worldNow.x - dragNode.startWorld.x;
      const dy = worldNow.y - dragNode.startWorld.y;
      const moved = dragNode.moved || Math.hypot(dx, dy) > 4;
      if (moved) {
        userMovedRef.current.add(dragNode.key);
        if (!dragNode.moved) {
          setDragNode((curr) => (curr ? { ...curr, moved: true } : null));
        }
      }
      setPositions((prev) => ({
        ...prev,
        [dragNode.key]: {
          x: dragNode.originPos.x + dx,
          y: dragNode.originPos.y + dy,
        },
      }));
      return;
    }
    if (panning) {
      const svgNow = pointerPoint(panning.inverse, clientX, clientY);
      setPan({
        x: panning.origin.x + (svgNow.x - panning.startSvg.x),
        y: panning.origin.y + (svgNow.y - panning.startSvg.y),
      });
    }
  };

  const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!connectDrag && !dragNode && !panning) return;
    pendingMoveRef.current = { clientX: e.clientX, clientY: e.clientY };
    if (moveRafRef.current !== null) return;
    moveRafRef.current = window.requestAnimationFrame(() => {
      moveRafRef.current = null;
      const pt = pendingMoveRef.current;
      pendingMoveRef.current = null;
      if (pt) applyPointerCoords(pt.clientX, pt.clientY);
    });
  };

  const handlePortTap = (kind: "bot" | "worker", id: string) => {
    if (!armedSource) {
      setArmedSource({ kind, id });
      return;
    }
    if (armedSource.kind === kind && armedSource.id === id) {
      setArmedSource(null);
      return;
    }
    if (armedSource.kind !== kind) {
      const botId = armedSource.kind === "bot" ? armedSource.id : id;
      const workerId = armedSource.kind === "worker" ? armedSource.id : id;
      setArmedSource(null);
      onConnectPair(botId, workerId);
    } else {
      setArmedSource({ kind, id });
    }
  };

  const handlePointerUp = (e: React.PointerEvent<SVGSVGElement>) => {
    if (pendingMoveRef.current && (dragNode || panning)) {
      applyPointerCoords(e.clientX, e.clientY);
    }
    if (connectDrag) {
      const didMove =
        connectDrag.moved ||
        Math.hypot(e.clientX - connectDrag.startClient.x, e.clientY - connectDrag.startClient.y) > 5;
      if (!didMove) {
        handlePortTap(connectDrag.fromKind, connectDrag.fromId);
      } else {
        const pt = connectionPoint(e.clientX, e.clientY);
        if (!pt) return cancelPointerInteractions();
        if (connectDrag.fromKind === "bot") {
          const hitWorker = workers.find((w) => {
            const p = positions[`worker:${w.id}`];
            return (
              p &&
              pt.x >= p.x - 18 &&
              pt.x <= p.x + NODE_W + 12 &&
              pt.y >= p.y - 12 &&
              pt.y <= p.y + NODE_H + 12
            );
          });
          if (hitWorker) {
            setArmedSource(null);
            onConnectPair(connectDrag.fromId, hitWorker.id);
          }
        } else {
          const hitBot = bots.find((b) => {
            const p = positions[`bot:${b.id}`];
            return (
              p &&
              pt.x >= p.x - 12 &&
              pt.x <= p.x + NODE_W + 18 &&
              pt.y >= p.y - 12 &&
              pt.y <= p.y + NODE_H + 12
            );
          });
          if (hitBot) {
            setArmedSource(null);
            onConnectPair(hitBot.id, connectDrag.fromId);
          }
        }
      }
      setConnectDrag(null);
    }
    cancelPendingMove();
    setDragNode(null);
    setPanning(null);
  };

  const cancelPointerInteractions = () => {
    cancelPendingMove();
    setConnectDrag(null);
    setDragNode(null);
    setPanning(null);
  };

  const startPortConnect = (kind: "bot" | "worker", id: string, e: React.PointerEvent) => {
    e.stopPropagation();
    svgRef.current?.setPointerCapture(e.pointerId);
    const port = kind === "bot" ? botPort(id) : workerPort(id);
    setConnectDrag({
      fromKind: kind,
      fromId: id,
      fromPort: port,
      startClient: { x: e.clientX, y: e.clientY },
      cursor: port,
      moved: false,
    });
  };

  const selectedGrant = React.useMemo(
    () => grants.find((g) => `${g.botId}:${g.workerId}` === selectedEdgeKey) ?? null,
    [grants, selectedEdgeKey],
  );

  // Determine which nodes/edges are highlighted when hovering a node
  const connectedEdgeSet = React.useMemo(() => {
    if (!hoverNodeKey) return null;
    const set = new Set<string>();
    for (const g of grants) {
      if (`bot:${g.botId}` === hoverNodeKey || `worker:${g.workerId}` === hoverNodeKey) {
        set.add(`${g.botId}:${g.workerId}`);
      }
    }
    return set;
  }, [grants, hoverNodeKey]);

  const connectedNodeSet = React.useMemo(() => {
    if (!hoverNodeKey) return null;
    const set = new Set<string>([hoverNodeKey]);
    for (const g of grants) {
      if (`bot:${g.botId}` === hoverNodeKey) set.add(`worker:${g.workerId}`);
      if (`worker:${g.workerId}` === hoverNodeKey) set.add(`bot:${g.botId}`);
    }
    return set;
  }, [grants, hoverNodeKey]);

  const edgeLayouts = React.useMemo<EdgeLayout[]>(() => {
    const nodeBoxes: Array<{ minX: number; maxX: number; minY: number; maxY: number }> = [];
    for (const b of bots) {
      const p = positions[`bot:${b.id}`] ?? { x: BOT_COL_X, y: TOP_PAD };
      nodeBoxes.push({ minX: p.x - 10, maxX: p.x + NODE_W + 10, minY: p.y - 6, maxY: p.y + NODE_H + 6 });
    }
    for (const w of workers) {
      const p = positions[`worker:${w.id}`] ?? { x: WORKER_COL_X, y: TOP_PAD };
      nodeBoxes.push({ minX: p.x - 10, maxX: p.x + NODE_W + 10, minY: p.y - 6, maxY: p.y + NODE_H + 6 });
    }

    const halfW = PILL_W / 2 + 4;
    const halfH = PILL_H / 2 + 4;
    const hitsNode = (x: number, y: number) =>
      nodeBoxes.some(
        (box) =>
          x + halfW > box.minX &&
          x - halfW < box.maxX &&
          y + halfH > box.minY &&
          y - halfH < box.maxY,
      );

    const prepared = grants.map((grant) => {
      const edgeKey = `${grant.botId}:${grant.workerId}`;
      const bp = positions[`bot:${grant.botId}`] ?? { x: BOT_COL_X, y: TOP_PAD };
      const wp = positions[`worker:${grant.workerId}`] ?? { x: WORKER_COL_X, y: TOP_PAD };
      const start = { x: bp.x + NODE_W, y: bp.y + NODE_H / 2 };
      const end = { x: wp.x, y: wp.y + NODE_H / 2 };
      const dx = Math.max(96, Math.abs(end.x - start.x) * 0.48);
      const c1 = { x: start.x + dx, y: start.y };
      const c2 = { x: end.x - dx, y: end.y };
      const d = `M ${start.x} ${start.y} C ${c1.x} ${c1.y}, ${c2.x} ${c2.y}, ${end.x} ${end.y}`;
      return { grant, edgeKey, start, end, c1, c2, d, slopeDy: end.y - start.y };
    });

    // Place horizontal and gentler slopes first so straight corridors stay balanced.
    const sorted = [...prepared].sort((a, b) => {
      const spanDiff = Math.abs(a.slopeDy) - Math.abs(b.slopeDy);
      if (spanDiff !== 0) return spanDiff;
      if (a.start.y !== b.start.y) return a.start.y - b.start.y;
      if (a.end.y !== b.end.y) return a.end.y - b.end.y;
      return a.edgeKey.localeCompare(b.edgeKey);
    });

    const placed: Point[] = [];
    const hitsPlaced = (x: number, y: number) =>
      placed.some((p) => Math.abs(x - p.x) < PILL_CLEAR_X && Math.abs(y - p.y) < PILL_CLEAR_Y);

    const layouts: EdgeLayout[] = [];
    for (const item of sorted) {
      const candidates =
        item.slopeDy > 30
          ? [0.66, 0.34, 0.5, 0.74, 0.26, 0.58, 0.42, 0.8, 0.2]
          : item.slopeDy < -30
            ? [0.34, 0.66, 0.5, 0.26, 0.74, 0.42, 0.58, 0.2, 0.8]
            : [0.5, 0.36, 0.64, 0.26, 0.74, 0.43, 0.57, 0.2, 0.8];

      let chosenAnchor = cubicPoint(item.start, item.c1, item.c2, item.end, candidates[0]);
      let chosenMid = chosenAnchor;
      let found = false;

      // Pass 1: find a collision-free slot directly on this edge's Bezier curve.
      for (const t of candidates) {
        const pt = cubicPoint(item.start, item.c1, item.c2, item.end, t);
        if (pt.y >= 24 && !hitsNode(pt.x, pt.y) && !hitsPlaced(pt.x, pt.y)) {
          chosenAnchor = pt;
          chosenMid = pt;
          found = true;
          break;
        }
      }

      // Pass 2: small perpendicular vertical nudge in dense crossing corridors.
      if (!found) {
        const nudgeTs = [candidates[0], 0.5, 0.35, 0.65, 0.25, 0.75];
        const offsets = [-28, 28, -56, 56, -84, 84, -112, 112, -140, 140];
        outer: for (const dy of offsets) {
          for (const t of nudgeTs) {
            const anchor = cubicPoint(item.start, item.c1, item.c2, item.end, t);
            const pt = { x: anchor.x, y: Math.max(24, anchor.y + dy) };
            if (!hitsNode(pt.x, pt.y) && !hitsPlaced(pt.x, pt.y)) {
              chosenAnchor = anchor;
              chosenMid = pt;
              found = true;
              break outer;
            }
          }
        }
      }

      // Pass 3: guaranteed non-overlapping fallback even for extreme edge counts.
      if (!found) {
        const anchor = cubicPoint(item.start, item.c1, item.c2, item.end, candidates[0]);
        for (let step = 1; step <= 24; step++) {
          const yDown = anchor.y + step * PILL_CLEAR_Y;
          if (!hitsPlaced(anchor.x, yDown)) {
            chosenAnchor = anchor;
            chosenMid = { x: anchor.x, y: yDown };
            break;
          }
          const yUp = anchor.y - step * PILL_CLEAR_Y;
          if (yUp >= 24 && !hitsPlaced(anchor.x, yUp)) {
            chosenAnchor = anchor;
            chosenMid = { x: anchor.x, y: yUp };
            break;
          }
        }
      }

      placed.push(chosenMid);
      layouts.push({
        grant: item.grant,
        edgeKey: item.edgeKey,
        start: item.start,
        end: item.end,
        d: item.d,
        anchor: chosenAnchor,
        mid: chosenMid,
        nudged: Math.hypot(chosenMid.x - chosenAnchor.x, chosenMid.y - chosenAnchor.y) > 16,
      });
    }

    return layouts;
  }, [bots, grants, positions, workers]);

  const orderedEdgeLayouts = React.useMemo(() => {
    if (!selectedEdgeKey) return edgeLayouts;
    return [
      ...edgeLayouts.filter((e) => e.edgeKey !== selectedEdgeKey),
      ...edgeLayouts.filter((e) => e.edgeKey === selectedEdgeKey),
    ];
  }, [edgeLayouts, selectedEdgeKey]);

  const rowsCount = Math.max(bots.length, workers.length, 1);
  const maxPillY = edgeLayouts.reduce((max, e) => Math.max(max, e.mid.y + PILL_H), 0);
  const computedVbHeight = Math.max(compact ? 310 : 400, TOP_PAD + rowsCount * ROW_GAP + 18, maxPillY + 14);
  const vbHeight = dragNode?.viewHeight ?? computedVbHeight;

  return (
    <div className={`gw-mesh-stage${compact ? " compact" : ""}`}>
      {/* Docked Top Header Bar (never overlaps SVG nodes or labels) */}
      <div className="gw-mesh-header">
        <div className="gw-mesh-legend">
          <span className="gw-mesh-legend-item">
            <span className="gw-mesh-swatch" style={{ background: "var(--md-sys-color-primary)" }} />
            指令路由
          </span>
          <span className="gw-mesh-legend-item">
            <span className="gw-mesh-swatch" style={{ background: "var(--md-sys-color-tertiary)" }} />
            默认兜底
          </span>
          <span className="gw-mesh-legend-item">
            <span className="gw-mesh-swatch" style={{ background: "var(--md-sys-color-secondary)" }} />
            独占路由
          </span>
          <span className="gw-mesh-legend-item">
            <span
              className="gw-mesh-swatch"
              style={{
                background: "repeating-linear-gradient(90deg, var(--md-sys-color-tertiary) 0 4px, transparent 4px 8px)",
              }}
            />
            反向主动推送
          </span>
        </div>

        <div className="gw-mesh-zoom-controls">
          <M3eIconButton
            id={compact ? "gw-mesh-zi-c" : "gw-mesh-zi"}
            aria-label="放大画布"
            onClick={() => setZoom((z) => Math.min(1.6, Number((z + 0.15).toFixed(2))))}
          >
            <M3eIcon variant="rounded" name="zoom_in" />
          </M3eIconButton>
          <M3eTooltip htmlFor={compact ? "gw-mesh-zi-c" : "gw-mesh-zi"}>放大</M3eTooltip>

          <M3eIconButton
            id={compact ? "gw-mesh-zo-c" : "gw-mesh-zo"}
            aria-label="缩小画布"
            onClick={() => setZoom((z) => Math.max(0.6, Number((z - 0.15).toFixed(2))))}
          >
            <M3eIcon variant="rounded" name="zoom_out" />
          </M3eIconButton>
          <M3eTooltip htmlFor={compact ? "gw-mesh-zo-c" : "gw-mesh-zo"}>缩小</M3eTooltip>

          <M3eIconButton
            id={compact ? "gw-mesh-fit-c" : "gw-mesh-fit"}
            aria-label="重置节点布局"
            onClick={resetView}
          >
            <M3eIcon variant="rounded" name="fit_screen" />
          </M3eIconButton>
          <M3eTooltip htmlFor={compact ? "gw-mesh-fit-c" : "gw-mesh-fit"}>重置布局与缩放</M3eTooltip>
        </div>
      </div>

      {/* Interactive SVG Topology (100% unobstructed canvas) */}
      <div className="gw-mesh-canvas-wrap">
        <svg
          ref={svgRef}
          className={`gw-mesh-svg${panning ? " panning" : ""}`}
          viewBox={`0 0 920 ${vbHeight}`}
          preserveAspectRatio="xMidYMid meet"
          onPointerDown={handleBackgroundPointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={cancelPointerInteractions}
          onLostPointerCapture={cancelPointerInteractions}
        >
          <g ref={worldGroupRef} transform={`translate(${pan.x} ${pan.y}) scale(${zoom})`}>
            {/* Column headers */}
            <text
              x={BOT_COL_X + 6}
              y={32}
              fill="var(--md-sys-color-on-surface-variant)"
              fontSize="11.5"
              fontWeight="700"
              letterSpacing="0.08em"
            >
              BOTS ({bots.length})
            </text>
            <text
              x={WORKER_COL_X + 6}
              y={32}
              fill="var(--md-sys-color-on-surface-variant)"
              fontSize="11.5"
              fontWeight="700"
              letterSpacing="0.08em"
            >
              WORKERS ({workers.length})
            </text>

            {/* Grant Edge Curves & Hit Targets (rendered beneath all pills so crossing curves never obscure or intercept pills) */}
            {orderedEdgeLayouts.map(({ grant, edgeKey, start, end, d, anchor, mid, nudged }) => {
              const stroke = modeColor(grant.inboundMode, grant.enabled);
              const dimmed = Boolean(connectedEdgeSet && !connectedEdgeSet.has(edgeKey));
              const isSelected = selectedEdgeKey === edgeKey;
              const isHighlighted = isSelected || Boolean(connectedEdgeSet?.has(edgeKey));
              const hasInbound = grant.enabled && grant.inboundMode !== "disabled";
              const hasProactive = grant.enabled && grant.allowProactive;

              return (
                <g key={`edge-${edgeKey}`} style={{ opacity: dimmed ? 0.16 : 1 }}>
                  {/* Wide invisible hit target */}
                  <path
                    className="gw-mesh-edge-hit"
                    d={d}
                    onClick={(e) => {
                      e.stopPropagation();
                      setSelectedEdgeKey(edgeKey);
                    }}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      onEditGrant(grant);
                    }}
                  />

                  {/* Soft glowing halo when selected */}
                  {isSelected ? (
                    <path
                      d={d}
                      fill="none"
                      stroke={stroke}
                      strokeOpacity={0.28}
                      strokeWidth={11}
                      strokeLinecap="round"
                      pointerEvents="none"
                    />
                  ) : null}

                  {/* Base curve */}
                  <path
                    className="gw-mesh-edge-base"
                    d={d}
                    stroke={stroke}
                    strokeWidth={isSelected ? 3.5 : grant.enabled ? 2.5 : 1.75}
                    strokeOpacity={grant.enabled ? (isHighlighted ? 0.55 : 0.72) : 0.55}
                    strokeDasharray={grant.enabled ? undefined : "5 6"}
                    pointerEvents="none"
                  />

                  {/* Animated Inbound Flow (only animated when hovered or selected to avoid idle 60fps SVG repaints) */}
                  {hasInbound && isHighlighted ? (
                    <path
                      className="gw-mesh-edge-flow animated"
                      d={d}
                      stroke={stroke}
                      strokeWidth={isSelected ? 3.4 : 2.6}
                    />
                  ) : null}

                  {/* Secondary Outbound Proactive Push Flow (static dashed when idle, animated when hovered/selected) */}
                  {hasProactive ? (
                    <path
                      className={`gw-mesh-edge-flow reverse${isHighlighted ? " animated" : ""}`}
                      d={cubicPath({ x: start.x, y: start.y + 6 }, { x: end.x, y: end.y + 6 }, 10).d}
                      stroke="var(--md-sys-color-tertiary)"
                      strokeWidth={2}
                      strokeOpacity={isHighlighted ? 0.9 : 0.65}
                    />
                  ) : null}

                  {/* Subtle tether when a dense corridor nudges a pill off its curve */}
                  {nudged ? (
                    <line
                      x1={anchor.x}
                      y1={anchor.y}
                      x2={mid.x}
                      y2={mid.y}
                      stroke={stroke}
                      strokeOpacity={0.45}
                      strokeWidth={1.2}
                      strokeDasharray="2 3"
                      pointerEvents="none"
                    />
                  ) : null}
                </g>
              );
            })}

            {/* Interactive Midpoint Pills Layer (always above all edge curves & hit targets) */}
            {orderedEdgeLayouts.map(({ grant, edgeKey, mid }) => {
              const stroke = modeColor(grant.inboundMode, grant.enabled);
              const dimmed = Boolean(connectedEdgeSet && !connectedEdgeSet.has(edgeKey));
              const isSelected = selectedEdgeKey === edgeKey;

              return (
                <g
                  key={`pill-${edgeKey}`}
                  transform={`translate(${mid.x}, ${mid.y})`}
                  style={{ cursor: "pointer", opacity: dimmed ? 0.16 : 1 }}
                  onClick={(e) => {
                    e.stopPropagation();
                    setSelectedEdgeKey(edgeKey);
                  }}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    onEditGrant(grant);
                  }}
                >
                  <rect
                    x={-PILL_W / 2}
                    y={-PILL_H / 2}
                    width={PILL_W}
                    height={PILL_H}
                    rx={13}
                    fill={
                      isSelected
                        ? "var(--md-sys-color-primary)"
                        : "var(--md-sys-color-surface-container-highest)"
                    }
                    stroke={stroke}
                    strokeWidth={isSelected ? 1.8 : 1.2}
                  />
                  <text
                    x={0}
                    y={4}
                    textAnchor="middle"
                    fontSize="10.5"
                    fontWeight="700"
                    fill={
                      isSelected
                        ? "var(--md-sys-color-on-primary)"
                        : "var(--md-sys-color-on-surface)"
                    }
                  >
                    {MODE_LABELS[grant.inboundMode]}
                    {grant.allowProactive ? " ⇄" : ""} · P{grant.priority}
                  </text>
                </g>
              );
            })}

          {/* Live Drag-to-Connect Ghost Wire */}
          {connectDrag && connectDrag.moved ? (
            <path
              d={
                connectDrag.fromKind === "bot"
                  ? cubicPath(connectDrag.fromPort, connectDrag.cursor).d
                  : cubicPath(connectDrag.cursor, connectDrag.fromPort).d
              }
              fill="none"
              stroke="var(--md-sys-color-primary)"
              strokeWidth={3}
              strokeDasharray="6 6"
              strokeLinecap="round"
              pointerEvents="none"
            />
          ) : null}

          {/* Bot Nodes */}
          {bots.map((bot) => {
            const key = `bot:${bot.id}`;
            const pos = positions[key] ?? { x: BOT_COL_X, y: TOP_PAD };
            const dimmed = Boolean(connectedNodeSet && !connectedNodeSet.has(key));
            const isArmed = armedSource?.kind === "bot" && armedSource.id === bot.id;
            const linkCount = grants.filter((g) => g.botId === bot.id && g.enabled).length;

            return (
              <g
                key={key}
                className="gw-mesh-node"
                transform={`translate(${pos.x}, ${pos.y})`}
                style={{ opacity: dimmed ? 0.24 : 1 }}
                onPointerEnter={() => setHoverNodeKey(key)}
                onPointerLeave={() => setHoverNodeKey((curr) => (curr === key ? null : curr))}
                onPointerDown={(e) => startNodeDrag(e, key, pos)}
              >
                <title>
                  {`${bot.label ? `${bot.label} (${bot.id})` : bot.id} · ${PLATFORM_LABELS[bot.platform]} · ${linkCount} 路`}
                </title>
                <rect
                  className="gw-mesh-node-card"
                  width={NODE_W}
                  height={NODE_H}
                  rx={20}
                  fill="var(--md-sys-color-surface-container-lowest)"
                  stroke={
                    isArmed
                      ? "var(--md-sys-color-primary)"
                      : bot.enabled
                        ? "var(--md-sys-color-outline-variant)"
                        : "var(--md-sys-color-outline-variant)"
                  }
                  strokeWidth={isArmed ? 2.4 : 1.4}
                  strokeDasharray={bot.enabled ? undefined : "4 4"}
                />
                {/* Accent Icon Pill */}
                <rect
                  x={12}
                  y={14}
                  width={40}
                  height={40}
                  rx={14}
                  fill={
                    bot.platform === "qq"
                      ? "var(--md-sys-color-primary-container)"
                      : "var(--md-sys-color-tertiary-container)"
                  }
                />
                <text
                  x={32}
                  y={39}
                  textAnchor="middle"
                  fontSize="12"
                  fontWeight="800"
                  fill={
                    bot.platform === "qq"
                      ? "var(--md-sys-color-on-primary-container)"
                      : "var(--md-sys-color-on-tertiary-container)"
                  }
                >
                  {bot.platform === "qq" ? "QQ" : "TG"}
                </text>

                <text
                  x={62}
                  y={30}
                  fontSize="13.5"
                  fontWeight="700"
                  fill="var(--md-sys-color-on-surface)"
                >
                  {bot.label ? truncateText(bot.label, 13) : truncateMiddle(bot.id, 18)}
                </text>
                <text
                  x={62}
                  y={48}
                  fontSize="11"
                  fill="var(--md-sys-color-on-surface-variant)"
                >
                  {truncateText(`${PLATFORM_LABELS[bot.platform]} · ${linkCount} 路`, 18)}
                </text>

                {/* Status dot */}
                <circle
                  cx={NODE_W - 20}
                  cy={16}
                  r={4.5}
                  fill={bot.enabled ? "#1b8a4b" : "var(--md-sys-color-outline)"}
                />

                {/* Draggable Connection Port (Right) */}
                <circle
                  className="gw-mesh-port"
                  cx={NODE_W}
                  cy={NODE_H / 2}
                  r={isArmed ? 9 : 7.5}
                  fill={isArmed ? "var(--md-sys-color-primary)" : "var(--md-sys-color-surface)"}
                  stroke="var(--md-sys-color-primary)"
                  strokeWidth={2.4}
                  onPointerDown={(e) => startPortConnect("bot", bot.id, e)}
                />
              </g>
            );
          })}

          {/* Worker Nodes */}
          {workers.map((worker) => {
            const key = `worker:${worker.id}`;
            const pos = positions[key] ?? { x: WORKER_COL_X, y: TOP_PAD };
            const dimmed = Boolean(connectedNodeSet && !connectedNodeSet.has(key));
            const isArmed = armedSource?.kind === "worker" && armedSource.id === worker.id;
            const cmdCount = worker.manifest?.commands.length ?? 0;

            return (
              <g
                key={key}
                className="gw-mesh-node"
                transform={`translate(${pos.x}, ${pos.y})`}
                style={{ opacity: dimmed ? 0.24 : 1 }}
                onPointerEnter={() => setHoverNodeKey(key)}
                onPointerLeave={() => setHoverNodeKey((curr) => (curr === key ? null : curr))}
                onPointerDown={(e) => startNodeDrag(e, key, pos)}
              >
                <rect
                  className="gw-mesh-node-card"
                  width={NODE_W}
                  height={NODE_H}
                  rx={20}
                  fill="var(--md-sys-color-surface-container-lowest)"
                  stroke={
                    isArmed
                      ? "var(--md-sys-color-tertiary)"
                      : "var(--md-sys-color-outline-variant)"
                  }
                  strokeWidth={isArmed ? 2.4 : 1.4}
                  strokeDasharray={worker.enabled ? undefined : "4 4"}
                />
                <rect
                  x={16}
                  y={14}
                  width={40}
                  height={40}
                  rx={14}
                  fill="var(--md-sys-color-secondary-container)"
                />
                <text
                  x={36}
                  y={39}
                  textAnchor="middle"
                  fontSize="11.5"
                  fontWeight="800"
                  fill="var(--md-sys-color-on-secondary-container)"
                >
                  {worker.endpointUrl ? "WK" : "PSH"}
                </text>

                <text
                  x={66}
                  y={30}
                  fontSize="13.5"
                  fontWeight="700"
                  fill="var(--md-sys-color-on-surface)"
                >
                  {truncateText(worker.name, 14)}
                </text>
                <text
                  x={66}
                  y={48}
                  fontSize="11"
                  fill="var(--md-sys-color-on-surface-variant)"
                >
                  {worker.endpointUrl
                    ? `${cmdCount} 指令 · ${truncateMiddle(worker.id, 14)}`
                    : `仅推送 · ${truncateMiddle(worker.id, 15)}`}
                </text>
                <title>
                  {`${worker.name} (${worker.id}) · ${worker.endpointUrl ? `${cmdCount} 指令` : "仅推送"}`}
                </title>

                <circle
                  cx={NODE_W - 18}
                  cy={16}
                  r={4.5}
                  fill={worker.enabled ? "#1b8a4b" : "var(--md-sys-color-outline)"}
                />

                {/* Draggable Connection Port (Left) */}
                <circle
                  className="gw-mesh-port"
                  cx={0}
                  cy={NODE_H / 2}
                  r={isArmed ? 9 : 7.5}
                  fill={isArmed ? "var(--md-sys-color-tertiary)" : "var(--md-sys-color-surface)"}
                  stroke="var(--md-sys-color-tertiary)"
                  strokeWidth={2.4}
                  onPointerDown={(e) => startPortConnect("worker", worker.id, e)}
                />
              </g>
            );
          })}
          </g>
        </svg>
      </div>

      {/* Docked Bottom Inspector / Interactive Hint Bar */}
      <div className="gw-mesh-inspector">
        {selectedGrant ? (
          <>
            <div className="gw-meta-chips">
              <span className="gw-status-pill primary gw-mono">
                {selectedGrant.botId}
                <span className="gw-arrow">↔</span>
                {selectedGrant.workerId}
              </span>
              <span className="gw-status-pill secondary">{MODE_LABELS[selectedGrant.inboundMode]}</span>
              {selectedGrant.inboundMode !== "disabled" && selectedGrant.commandPrefix ? (
                <span className="gw-status-pill off gw-mono">前缀 {selectedGrant.commandPrefix}</span>
              ) : null}
              {selectedGrant.inboundMode !== "disabled" ? (
                <span className="gw-status-pill off">
                  入站：{selectedGrant.allowedScenes.map((s) => SCENE_LABELS[s]).join(" / ")}
                </span>
              ) : null}
              {selectedGrant.allowProactive ? (
                <span className="gw-status-pill tertiary">
                  推送：{selectedGrant.proactiveScenes.map((s) => SCENE_LABELS[s]).join(" / ")}
                </span>
              ) : null}
              <span className={`gw-status-pill ${selectedGrant.enabled ? "on" : "off"}`}>
                {selectedGrant.enabled ? "已启用" : "已停用"}
              </span>
            </div>
            <div className="gw-action-row">
              {onToggleGrant ? (
                <M3eButton
                  variant="outlined"
                  size="extra-small"
                  onClick={() => onToggleGrant(selectedGrant, !selectedGrant.enabled)}
                >
                  {selectedGrant.enabled ? "停用" : "启用"}
                </M3eButton>
              ) : null}
              <M3eButton
                variant="tonal"
                size="extra-small"
                onClick={() => onEditGrant(selectedGrant)}
              >
                <M3eIcon slot="icon" variant="rounded" name="edit" />
                编辑规则
              </M3eButton>
              {onDeleteGrant ? (
                <M3eIconButton
                  aria-label="移除连线"
                  onClick={() => {
                    onDeleteGrant(selectedGrant);
                    setSelectedEdgeKey(null);
                  }}
                >
                  <M3eIcon variant="rounded" name="link_off" />
                </M3eIconButton>
              ) : null}
            </div>
          </>
        ) : armedSource ? (
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", width: "100%", gap: 12 }}>
            <span style={{ fontSize: 13, fontWeight: 600, color: "var(--md-sys-color-primary)" }}>
              已选中 {armedSource.kind === "bot" ? `Bot「${armedSource.id}」` : `Worker「${armedSource.id}」`} — 点击另一侧端点连线
            </span>
            <M3eButton variant="text" size="extra-small" onClick={() => setArmedSource(null)}>
              取消
            </M3eButton>
          </div>
        ) : (
          <span style={{ fontSize: 12.5, color: "var(--md-sys-color-on-surface-variant)", display: "inline-flex", alignItems: "center", gap: 8 }}>
            <M3eIcon variant="rounded" name="touch_app" />
            拖拽节点排布 · 拖拽或点击端点连线 · 点击连线编辑
          </span>
        )}
      </div>
    </div>
  );
});
