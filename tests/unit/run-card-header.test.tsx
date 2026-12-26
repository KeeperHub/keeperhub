import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  RunCardHeader,
  runCardStepCount,
} from "@/components/workflow/run-card-header";

const STARTED_AT = new Date(Date.now() - 52 * 60 * 1000).toISOString();

function render(
  overrides: Partial<Parameters<typeof RunCardHeader>[0]> = {}
): string {
  return renderToStaticMarkup(
    <RunCardHeader
      durationMs={40_000}
      isExpanded={false}
      onOpenVersion={() => undefined}
      onSelect={() => undefined}
      onToggle={() => undefined}
      ranVersion={null}
      runNumber={2}
      startedAt={STARTED_AT}
      status="error"
      statusDotClass="bg-red-600"
      statusIcon={null}
      stepCount={3}
      {...overrides}
    />
  );
}

// The opening tag of the first element carrying `marker`.
function tagWith(html: string, marker: string): string {
  const at = html.indexOf(marker);
  return html.slice(html.lastIndexOf("<", at), html.indexOf(">", at) + 1);
}

describe("RunCardHeader", () => {
  it("shows the step count on a closed run", () => {
    expect(render({ isExpanded: false })).toContain(
      'data-testid="run-step-count">3 steps<'
    );
  });

  it("hides the step part when the run has none", () => {
    const html = render({ stepCount: 0 });
    expect(html).not.toContain("run-step-count");
    expect(html).not.toContain("0 steps");
  });

  it("names the status button with the run and its status", () => {
    const button = tagWith(render(), 'aria-label="Steps of run #2, failed"');
    expect(button).toContain('aria-expanded="false"');
  });

  it("keeps one name while aria-expanded says whether it is open", () => {
    const button = tagWith(
      render({ isExpanded: true, status: "success" }),
      'aria-label="Steps of run #2, success"'
    );
    expect(button).toContain('aria-expanded="true"');
  });

  it("names the chevron toggle and says whether it is open", () => {
    const chevron = tagWith(
      render({ isExpanded: true }),
      'aria-label="Steps of run #2"'
    );
    expect(chevron).toContain('aria-expanded="true"');
    expect(chevron).toContain("pointer-coarse:size-11");
  });

  it("says on the card body whether the run is open, since it opens it too", () => {
    for (const isExpanded of [false, true]) {
      const body = tagWith(render({ isExpanded }), "w-full min-w-0 text-left");
      expect(body).toContain(`aria-expanded="${isExpanded}"`);
    }
  });

  it("gives screen readers the line in words", () => {
    expect(render()).toContain(
      '<span class="sr-only">52 minutes ago, ran 40 seconds, 3 steps</span>'
    );
  });

  it("puts the version pill outside the run line", () => {
    const html = render({ ranVersion: 7 });
    const line = html.slice(
      html.indexOf('data-testid="run-line"'),
      html.indexOf("</button>", html.indexOf('data-testid="run-line"'))
    );
    expect(html).toContain('title="Ran version 7: open in History"');
    expect(line).not.toContain("Ran version");
  });
});

describe("version pill", () => {
  it("is named starting with the text it shows, then what it does", () => {
    const html = render({ ranVersion: 7 });
    const pill = tagWith(
      html,
      'aria-label="v7: ran version 7, open in History"'
    );
    expect(pill).toContain('title="Ran version 7: open in History"');
    // Voice control matches the visible text, so the name starts with it.
    const at = html.indexOf(pill) + pill.length;
    const shown = html
      .slice(at, html.indexOf("</button>", at))
      .split(/<[^>]*>/)
      .join("");
    expect(shown).toBe("v7");
    const name = /aria-label="([^"]*)"/.exec(pill)?.[1] ?? "";
    expect(name.startsWith(shown)).toBe(true);
  });

  it("grows on touch only upward, so the info line below stays the run's", () => {
    const pill = tagWith(
      render({ ranVersion: 7 }),
      'aria-label="v7: ran version 7, open in History"'
    );
    expect(pill).toContain("pointer-coarse:after:-top-2.75");
    expect(pill).toContain("pointer-coarse:after:bottom-0");
    expect(pill).not.toContain("after:-inset-y-");
    expect(pill).not.toContain("after:-bottom-");
    // Not past its right edge, where the chevron's touch target starts.
    expect(pill).toContain("pointer-coarse:after:right-0");
    expect(pill).not.toContain("after:-inset-x-");
  });
});

describe("time ago on the info line", () => {
  it("keeps 11mo whole and lets only ago wrap out of sight", () => {
    const html = render({
      startedAt: new Date(Date.now() - 330 * 24 * 60 * 60 * 1000).toISOString(),
    });
    const ago = tagWith(html, 'data-testid="run-time-ago"');
    expect(ago).toContain("h-4");
    expect(ago).toContain("min-w-min");
    // It gives way before the step count does.
    expect(ago).toContain("shrink-100");
    expect(ago).toContain("flex-wrap");
    expect(ago).toContain("overflow-hidden");
    expect(html).toContain(
      'data-testid="run-time-ago"><span>11mo</span><span>ago</span></span>'
    );
  });

  it("lets the step count truncate, not the time ago or the duration", () => {
    const html = render({ stepCount: 120, durationMs: 100 * 60 * 60 * 1000 });
    expect(tagWith(html, 'data-testid="run-step-count"')).toContain(
      'class="min-w-0 truncate"'
    );
    expect(html).toContain(">100h 00m<");
    expect(html).toContain(">120 steps<");
  });

  it("shows just now alone", () => {
    const html = render({ startedAt: new Date().toISOString() });
    expect(html).toContain(
      'data-testid="run-time-ago"><span>just now</span></span>'
    );
  });
});

describe("status button name", () => {
  it.each([
    ["success", "success"],
    ["error", "failed"],
    ["system_error", "system error"],
    ["running", "running"],
    ["cancelled", "cancelled"],
    ["skipped", "skipped"],
    ["pending", "pending"],
    ["something-new", "pending"],
  ])("says %s as %s", (status, spoken) => {
    expect(render({ status })).toContain(
      `aria-label="Steps of run #2, ${spoken}"`
    );
  });
});

describe("status word", () => {
  it("stands once, on the title row beside the number, in one grey", () => {
    const html = render({ status: "system_error" });
    const words = [...html.matchAll(/<span class="([^"]*)">System error</g)];
    expect(words.map((match) => match[1])).toEqual([
      "whitespace-nowrap text-foreground/70 text-xs",
    ]);
    expect(html.indexOf("System error")).toBeLessThan(
      html.indexOf('data-testid="run-line"')
    );
  });

  it("may go under the number, and keeps clear of the version", () => {
    expect(render({ ranVersion: 12 })).toContain(
      "flex-wrap items-center gap-x-2 pr-16"
    );
    expect(render({ ranVersion: null })).not.toContain("pr-16");
  });
});

describe("runCardStepCount", () => {
  const logs = [{ nodeId: "a" }, { nodeId: "b" }, { nodeId: "b" }];

  it("uses the list's count for a closed run", () => {
    expect(runCardStepCount(1, false, logs)).toBe(1);
  });

  it("counts an open run's loaded steps once each when they are ahead", () => {
    expect(runCardStepCount(1, true, logs)).toBe(2);
    expect(runCardStepCount(4, true, logs)).toBe(4);
  });
});
