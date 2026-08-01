/**
 * Session-only zoom state — not persisted to the doc or localStorage. The
 * one place the pt->px ratio lives: main.ts's page hit-testing and canvas
 * sizing, and overlay.ts's caret/selection div positioning, both used to
 * hardcode their own frozen `96/72` copy of this ratio, which would
 * visibly desync from the canvas (or from click targets) the moment zoom
 * changed if left frozen.
 */

const BASE_PX_PER_PT = 96 / 72;

let zoomFactor = 1;

export function getZoom(): number {
  return zoomFactor;
}

export function setZoom(factor: number): void {
  zoomFactor = factor;
}

/** CSS pixel size on screen per document point, at the current zoom. */
export function getCssPxPerPt(): number {
  return BASE_PX_PER_PT * zoomFactor;
}

/** Canvas backing-store pixels per document point — also factors in devicePixelRatio for crisp HiDPI painting, independent of zoom. */
export function getOnScreenPxPerPt(): number {
  return (window.devicePixelRatio || 1) * BASE_PX_PER_PT * zoomFactor;
}
