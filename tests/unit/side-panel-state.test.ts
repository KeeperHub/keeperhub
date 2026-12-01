import { describe, expect, it } from "vitest";
import {
  panelSeparatorValues,
  panToClearSidePanel,
  pxAsWindowPercent,
  readSidePanelCollapsed,
  sidePanelCookieName,
} from "@/lib/workflow/editor/side-panel-state";

describe("side panel open state per layout", () => {
  it("starts closed from md to lg and open from lg", () => {
    expect(readSidePanelCollapsed("", true)).toBe(true);
    expect(readSidePanelCollapsed("", false)).toBe(false);
  });

  it("keeps each layout's choice apart", () => {
    const cookie = "theme=dark; sidebar-collapsed=false; other=1";
    // Open on the desktop leaves the tablet layout at its own default.
    expect(readSidePanelCollapsed(cookie, false)).toBe(false);
    expect(readSidePanelCollapsed(cookie, true)).toBe(true);

    const opened = "sidebar-collapsed-tablet=false; sidebar-collapsed=true";
    expect(readSidePanelCollapsed(opened, true)).toBe(false);
    expect(readSidePanelCollapsed(opened, false)).toBe(true);
  });

  it("names one cookie per layout", () => {
    expect(sidePanelCookieName(false)).toBe("sidebar-collapsed");
    expect(sidePanelCookieName(true)).toBe("sidebar-collapsed-tablet");
  });
});

describe("panning a step out from under the tablet panel", () => {
  // 768px canvas, 360px panel: 408px stay visible.
  const base = { stepWidth: 192, canvasWidth: 768, coverPx: 360 };

  it("centres a covered step in the part the panel leaves", () => {
    const x = panToClearSidePanel({
      ...base,
      stepLeft: 300,
      viewport: { x: 0, zoom: 1 },
    });
    expect(x).toBe(408 / 2 - (300 + 96));
    // At half zoom the step is half as wide on screen.
    expect(
      panToClearSidePanel({
        ...base,
        stepLeft: 700,
        viewport: { x: 0, zoom: 0.5 },
      })
    ).toBe(204 - 796 * 0.5);
  });

  it("leaves a step the panel does not cover where it is", () => {
    expect(
      panToClearSidePanel({
        ...base,
        stepLeft: 216,
        viewport: { x: 0, zoom: 1 },
      })
    ).toBeNull();
    expect(
      panToClearSidePanel({
        ...base,
        stepLeft: 600,
        viewport: { x: -400, zoom: 1 },
      })
    ).toBeNull();
  });

  it("does nothing without a panel over the canvas", () => {
    expect(
      panToClearSidePanel({
        ...base,
        coverPx: 0,
        stepLeft: 700,
        viewport: { x: 0, zoom: 1 },
      })
    ).toBeNull();
  });
});

describe("pxAsWindowPercent", () => {
  it("gives the 320px floor's share of the window, as a whole percentage", () => {
    expect(pxAsWindowPercent(320, 1024)).toBe(31);
    expect(pxAsWindowPercent(320, 1280)).toBe(25);
  });

  it("stays the same across small window resizes, so the editor does not re-render each frame", () => {
    const shares = new Set(
      Array.from({ length: 20 }, (_, i) => pxAsWindowPercent(320, 1270 + i))
    );
    expect(shares).toEqual(new Set([25]));
  });

  it("is 0 before the window is measured", () => {
    expect(pxAsWindowPercent(320, 0)).toBe(0);
  });
});

describe("panelSeparatorValues", () => {
  it("reports the rendered width and the range the drag allows", () => {
    // 1024px: a stored 25% renders at the 320px floor, 31% of the window.
    expect(panelSeparatorValues(25, 31)).toEqual({ now: 31, min: 31, max: 50 });
    // 1920px: the floor (17%) is below the drag's 20% minimum.
    expect(panelSeparatorValues(25, 17)).toEqual({ now: 25, min: 20, max: 50 });
    expect(panelSeparatorValues(40, 17)).toEqual({ now: 40, min: 20, max: 50 });
  });
});
