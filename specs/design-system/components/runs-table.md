# Analytics Runs Table and Run Times

## Metadata

| Field | Value |
|---|---|
| **Component** | `RunsTable`, `RunTimesView` |
| **File paths** | `components/analytics/runs-table.tsx`, `opened-run.tsx`, `run-times-view.tsx`, `slowest-workflows.tsx` |
| **Category** | Data display |

## Runs table

- Nine columns. Every row that spans the table uses `COLUMN_COUNT`.
- Startup: latency icon (tooltip, name for screen readers), then time. Without an icon its place stays empty, so times line up. "-" where there is nothing to measure.
- The table scrolls inside its card. An opened row stays in place while it does: `sticky left-0 w-[100cqw]`.
- An opened row is the body of a run card (`RunCause`, `OpenedRunTimes`), at most `max-w-140`. The Low latency offer opens the run in its workflow, in a new tab. The arrows of an opened row line up with the row's arrow, the names with the Name column.
- The schedule's own time, which a run card shows for another time zone, is left out: the rows do not carry the schedule's settings.
- Steps use `StepLine` and `StepRail`, shared with the Runs panel. Network, gas and RPC endpoint stand under the name, the error under them. Steps have no arrow. A loop and its iterations have the lengths they have there; when its iterations can run at the same time and several have a loop inside, these show none.
- Filters stand in the order of the columns and carry their names.

## Run times

- Startup: `foreground` at 50% mixed with `background`, solid. Execution: `foreground`. Total stacks both, with `card` between them.
- A time step without runs is a gap, not 0.
- Lengths are written as in the [Runs panel](./workflow-runs.md), but averages keep one decimal up to a minute ("12.6s"). Total is the sum of the two values as they are shown.
- The slowest run opens that run in its workflow.
- Slowest workflows is a `GroupHeading`, closed by default; below `md` a block per workflow instead of a table row.
- While loading, the card keeps its height; the parts appear together.
- Chart choices that do not fit scroll sideways with a fade at the cut edge.

## Tokens

Secondary text in the opened row and the graphs is `text-foreground/70` (4.5:1 on `background` and `muted`).

## Cross-references

- [Workflow Runs](./workflow-runs.md) -- the Runs panel
