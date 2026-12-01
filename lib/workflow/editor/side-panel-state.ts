// The editor side panel's open state is kept per layout: from md to lg it opens
// over the canvas and starts closed, from lg it sits beside it and starts open.
const DESKTOP_COOKIE = "sidebar-collapsed";
const TABLET_COOKIE = "sidebar-collapsed-tablet";

export function sidePanelCookieName(belowLg: boolean): string {
  return belowLg ? TABLET_COOKIE : DESKTOP_COOKIE;
}

/** Whether the panel starts closed in this layout, from a `document.cookie` string. */
export function readSidePanelCollapsed(
  cookie: string,
  belowLg: boolean
): boolean {
  const prefix = `${sidePanelCookieName(belowLg)}=`;
  const row = cookie.split("; ").find((entry) => entry.startsWith(prefix));
  return row === undefined ? belowLg : row.slice(prefix.length) === "true";
}

/**
 * The viewport x that centres a step in the canvas part the panel leaves, or
 * null when the step is not under the panel. Flow units in, screen px out.
 */
export function panToClearSidePanel(input: {
  stepLeft: number;
  stepWidth: number;
  viewport: { x: number; zoom: number };
  canvasWidth: number;
  coverPx: number;
}): number | null {
  const { stepLeft, stepWidth, viewport, canvasWidth, coverPx } = input;
  const visibleRight = canvasWidth - coverPx;
  const stepRight = (stepLeft + stepWidth) * viewport.zoom + viewport.x;
  if (coverPx <= 0 || visibleRight <= 0 || stepRight <= visibleRight) {
    return null;
  }
  return visibleRight / 2 - (stepLeft + stepWidth / 2) * viewport.zoom;
}

/** A root CSS length token in px, such as the tablet panel width; 0 when unset. */
export function rootTokenPx(name: string): number {
  const value = getComputedStyle(document.documentElement).getPropertyValue(
    name
  );
  return Number.parseFloat(value) || 0;
}

/** A width in px as a share of the window, in %; 0 before the window is known. */
export function pxAsWindowPercent(px: number, windowWidth: number): number {
  return windowWidth > 0 ? (px / windowWidth) * 100 : 0;
}
