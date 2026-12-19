import type { CSSProperties, KeyboardEvent } from "react";
import type { DemoNode } from "../../lib/learnDemos";

export type EdgeTone = "idle" | "dim" | "active" | "reach" | "done" | "other";

export function keyActivate(fn?: () => void) {
  return (event: KeyboardEvent<SVGGElement>) => {
    if (!fn) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      fn();
    }
  };
}

/** Shared arrowhead markers. `prefix` keeps SVG marker ids unique per demo. */
export function DemoMarkers({ prefix }: { prefix: string }) {
  return (
    <defs>
      {(["idle", "active", "reach", "done"] as const).map((kind) => (
        <marker
          key={kind}
          id={`${prefix}-arr-${kind}`}
          className={`learn-marker learn-marker--${kind}`}
          viewBox="0 0 8 8"
          refX="6.4"
          refY="4"
          markerWidth="7"
          markerHeight="7"
          markerUnits="userSpaceOnUse"
          orient="auto"
        >
          <path className="learn-arr-head" d="M0 0.8 L7.4 4 L0 7.2 Z" />
        </marker>
      ))}
    </defs>
  );
}

export interface DemoNodeBoxProps {
  node: DemoNode;
  label?: string;
  /** Extra state classes appended after `learn-gnode`. */
  state?: string;
  /** Stagger index for mount/highlight animation. */
  index?: number;
  /** Delay step (e.g. hop depth) for highlight animations. */
  delay?: number;
  ariaLabel: string;
  ariaPressed?: boolean;
  tag?: string;
  title?: string;
  onActivate?: () => void;
}

/** Keyboard-accessible SVG node box (button semantics when `onActivate` is given). */
export function DemoNodeBox({
  node,
  label,
  state = "",
  index = 0,
  delay,
  ariaLabel,
  ariaPressed,
  tag,
  title,
  onActivate,
}: DemoNodeBoxProps) {
  const style = {
    "--i": index,
    "--delay": delay ?? index,
  } as CSSProperties;
  const text = label ?? node.label;
  let units = 0;
  for (const ch of text) {
    units += /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(ch) ? 1.85 : 1;
  }
  const estWidth = units * 7.5;
  const fitWidth = estWidth > node.w - 8 ? node.w - 8 : undefined;
  return (
    <g transform={`translate(${node.x}, ${node.y})`}>
      <g
        className={`learn-gnode ${state}`.trim()}
        style={style}
        role={onActivate ? "button" : undefined}
        tabIndex={onActivate ? 0 : undefined}
        aria-label={ariaLabel}
        aria-pressed={ariaPressed}
        onClick={onActivate}
        onKeyDown={keyActivate(onActivate)}
      >
        {title ? <title>{title}</title> : null}
        <rect x={-node.w / 2} y={-node.h / 2} width={node.w} height={node.h} rx={5} />
        {tag ? (
          <text className="learn-gnode-tag" x={0} y={-node.h / 2 - 6}>
            {tag}
          </text>
        ) : null}
        <text
          x={0}
          y={0.5}
          textLength={fitWidth}
          lengthAdjust={fitWidth ? "spacingAndGlyphs" : undefined}
        >
          {text}
        </text>
      </g>
    </g>
  );
}

export interface DemoEdgeProps {
  d: string;
  tone: EdgeTone;
  prefix: string;
  /** Adds the animated dotted flow overlay on top of the edge. */
  flow?: boolean;
  /** Draws the edge on mount (stroke-dashoffset). Skip for dashed "other" edges. */
  draw?: boolean;
  index?: number;
}

/** SVG edge with tone-aware colour + arrow and optional flowing-dots overlay. */
export function DemoEdge({ d, tone, prefix, flow = false, draw = false, index = 0 }: DemoEdgeProps) {
  if (tone === "other") {
    return <path d={d} className="learn-gedge is-other" />;
  }
  const markerKind =
    tone === "active" ? "active" : tone === "reach" ? "reach" : tone === "done" ? "done" : "idle";
  return (
    <>
      <path
        d={d}
        className={`learn-gedge is-${tone}${draw ? " is-draw" : ""}`}
        pathLength={draw ? 1 : undefined}
        markerEnd={tone === "dim" ? undefined : `url(#${prefix}-arr-${markerKind})`}
        style={draw ? ({ "--i": index } as CSSProperties) : undefined}
      />
      {flow ? <path d={d} className={`learn-gedge-flow is-${tone}`} /> : null}
    </>
  );
}
