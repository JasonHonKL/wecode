import type { ResizeHandleProps } from "../hooks/useResizablePanel";

interface PanelResizeHandleProps extends ResizeHandleProps {
  edge: "left" | "right";
  dragging?: boolean;
}

/** Thin draggable splitter rendered on a panel's inner edge. */
export function PanelResizeHandle({ edge, dragging = false, ...rest }: PanelResizeHandleProps) {
  return (
    <div
      className={`panel-resizer panel-resizer--${edge}${dragging ? " is-dragging" : ""}`}
      {...rest}
    />
  );
}
