// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ActivityRow } from "@/components/activity/activity-row";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AUDIT_ACTIONS } from "@/lib/security/audit-actions";

type Event = React.ComponentProps<typeof ActivityRow>["event"];

const shown = (diff: unknown): string =>
  renderToStaticMarkup(
    <TooltipProvider>
      <ActivityRow
        event={
          {
            id: "e1",
            action: AUDIT_ACTIONS.orgDigestSettingsChanged,
            resourceType: "organization",
            resourceId: "org_1",
            createdAt: "2026-12-23T10:00:00.000Z",
            metadata: null,
            actor: null,
            diff,
          } as unknown as Event
        }
      />
    </TooltipProvider>
  );
const SWITCH = { kind: "E", path: ["enabled"], lhs: true, rhs: false };

it.each([
  [
    "swapped",
    { kind: "E", path: ["subscriberUserIds", 0], lhs: "u_1", rhs: "u_2" },
  ],
  [
    "removed",
    {
      kind: "A",
      path: ["subscriberUserIds"],
      index: 1,
      item: { kind: "D", lhs: "u_3" },
    },
  ],
])("notes a %s digest subscriber without showing ids", (_name, change) => {
  const html = shown([SWITCH, change]);
  expect(html).toContain("Subscribers updated");
  expect(html).not.toMatch(/u_[123]/);
});

it("has no note when the subscribers did not change", () => {
  expect(shown([SWITCH])).not.toContain("Subscribers updated");
});
