import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  RunCardHeader,
  runCardStepCount,
} from "@/components/workflow/run-card-header";
import type { RunLine } from "@/lib/workflow/run-line";

const STARTED_AT = new Date(Date.now() - 52 * 60 * 1000).toISOString();

type Overrides = Partial<Parameters<typeof RunCardHeader>[0]>;

function lineOf(overrides: Partial<Overrides["line"]> = {}): RunLine {
  return {
    startedAt: STARTED_AT,
    causedAt: STARTED_AT,
    state: "started",
    startupMs: 33_000,
    executionMs: 900,
    stepCount: 3,
    ...overrides,
  };
}

function render(overrides: Overrides = {}): string {
  return renderToStaticMarkup(
    <RunCardHeader
      isExpanded={false}
      latency={null}
      latencySentence={null}
      line={lineOf()}
      onOpenStartup={() => undefined}
      onOpenVersion={() => undefined}
      onSelect={() => undefined}
      onToggle={() => undefined}
      ranVersion={null}
      runNumber={2}
      status="error"
      statusDotClass="bg-red-600"
      statusIcon={null}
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
    const html = render({ line: lineOf({ stepCount: 0 }) });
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
      '<span class="sr-only">52 minutes ago, startup 33 seconds, execution 900 milliseconds, 3 steps</span>'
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

describe("latency pill", () => {
  it("shows no times on the card, only in its hover text", () => {
    const html = render();
    expect(html).not.toContain(">33s<");
    expect(html).not.toContain(">900ms<");
    expect(html).toContain("Startup 33s · Execution 900ms · 3 steps");
  });

  it("stands left of the version pill and names the run", () => {
    const html = render({ latency: "standard", ranVersion: 7 });
    const pill = html.indexOf(
      'aria-label="Standard latency, show startup of run #2"'
    );
    expect(pill).toBeGreaterThan(-1);
    expect(pill).toBeLessThan(html.indexOf('aria-label="v7:'));
  });

  it("is filled only for Low latency", () => {
    expect(render({ latency: "low" })).toContain("fill-current");
    expect(render({ latency: "standard" })).not.toContain("fill-current");
  });

  it("is not there when nothing is known", () => {
    expect(render()).not.toContain("show startup of run");
  });
});

describe("time ago on the info line", () => {
  it("keeps 11mo whole and lets only ago wrap out of sight", () => {
    const html = render({
      line: lineOf({
        startedAt: new Date(Date.now() - 330 * 24 * 60 * 60 * 1000),
      }),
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

  it("lets the step count truncate, not the time ago", () => {
    const html = render({ line: lineOf({ stepCount: 120 }) });
    expect(tagWith(html, 'data-testid="run-step-count"')).toContain(
      'class="min-w-0 truncate"'
    );
    expect(html).toContain(">120 steps<");
  });

  it("shows just now alone", () => {
    const html = render({ line: lineOf({ startedAt: new Date() }) });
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

  it.each([
    ["no pill", {}, "gap-x-2"],
    ["the version", { ranVersion: 12 }, "gap-x-2 pr-16"],
    ["the latency", { latency: "low" }, "gap-x-2 pr-10"],
    ["both", { latency: "low", ranVersion: 12 }, "gap-x-2 pr-25.5"],
  ] as const)(
    "may go under the number, and keeps clear of %s",
    (_, pills, classes) => {
      expect(render(pills)).toContain(`flex-wrap items-center ${classes}"`);
    }
  );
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
