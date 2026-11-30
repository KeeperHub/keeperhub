# Bundle sends: operations

Operator notes for Send as Bundle / Bundle and public. User-facing behaviour is in docs/plugins/web3.md.

## Builders are trusted

Every builder in a chain's `builderRpcUrls` receives fully signed, valid transactions and their calldata. The bundle rules (no reverts, no block before Not before, a miss costs no gas) hold only for builders that follow them. List only builders you trust. Even a builder that follows them orders its block as it likes and may put other transactions before a bundle, so users keep minimum-output and deadline checks in their calldata (docs/plugins/web3.md, "What builders can do").

## Searcher identity per organization

Each organization signs `X-Flashbots-Signature` with its own key, derived from the master key (see `BUNDLE_SEARCHER_PRIVATE_KEY` below). What follows from that:

- Builders can link all of one organization's bundles, across all of its wallets, by the signing address. They cannot link two organizations.
- Each organization starts with a neutral reputation at every builder; one organization's bad bundles no longer cost the others theirs, and nobody inherits the platform's old reputation.
- BuilderNet pays gas-fee refunds to the bundle signer's address unless that signer sets a refund recipient (`flashbots_setFeeRefundRecipient`). Refunds therefore collect at each organization's derived signer address. That key is recoverable from the master key and the organization id (`deriveSearcherKey` in lib/web3/bundles/searcher-key.ts), so the balances can be swept. Setting each organization's refund recipient to its wallet is a follow-up.

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `BUNDLE_SEND_ROLLOUT` | off | Which organizations may use bundles (`orgs:<ids>` or `all`). |
| `BUNDLE_SEARCHER_PRIVATE_KEY` | none | Master key (32-byte hex, holds no funds). Each organization signs `X-Flashbots-Signature` with its own key derived from it (HKDF-SHA256, empty salt, info `keeperhub-bundle-searcher:v1:<organizationId>`); the master never signs. Missing or invalid: `bundleSendEnabled` is false for everyone and runs fail closed. |
| `BUNDLE_SEND_ORG_HOURLY_LIMIT` | `120` | Bundle sends per organization per rolling hour; one per run of a bundle step that sends, whatever its target blocks. Over it, the step refuses before taking the wallet (user error). A soft limit: it is checked before the wallet lock and again inside the wallet session right before signing, so a burst goes over by about one send per chain, and an unreadable count lets the send through. When a nonce row keeps its newest 20 sends all inside the hour, the count is estimated from their rate ("about N"), which can hold an organization back for about 25 minutes after a burst. Never used for billing. |
| `BUNDLE_BUILDER_RPS` | `20` | Requests per second per process to one builder. Past the budget a request waits up to 1 s, then that builder is skipped for that target (`not_sent`). Each runner pod and app pod has its own budget, so this is not a platform-wide limit: the real bounds on builder load are the per-organization hourly limit and the `orgs:` rollout list. Keep `BUNDLE_SEND_ROLLOUT=all` off until there is a shared limiter. |
| `WALLET_LOCK_MAX_WAITERS` | `3` | Runs that may wait for one wallet on one network while a bundle step holds it; the next one fails at once with "Wallet is busy". At most one of them per workflow: another run of a workflow that already has one waiting gets "Wallet is busy" at once (log `[NonceManager] queue_full` with `reason` `workflow-waiting`, else `full`); direct executions never count as a workflow. A queued run's wait is extended for each holder ahead of it (a bundle's longest hold + 8 s, or 120 s for a normal send). `0` refuses every such waiter ("Wallet is busy: no run or write may wait to send from <wallet> on chain <id> while a bundle step holds it, ..."). Every "Wallet is busy" text is classified a user error (no page). Behind a normal send there is no limit (200 ms polling, 120 s budget, as before bundles). A waiter whose process is killed leaves its queue row: until the row expires (up to 30 s after its last renewal), every take of that wallet on that network waits behind it, normal sends included. The reaper cron (`/api/internal/reaper`) deletes lapsed waiter rows on every wallet (a failure only logs `[Reaper] Lapsed wallet waiter rows not cleared`); waiter queries use the partial index `idx_wallet_locks_waiters` (migration 0179). Read by the app (runs in the app, direct execution), the executor's in-process runs and runner pods. |
| `JOB_ACTIVE_DEADLINE` | 600 s on the app | Also read by the app: the run time limit applied to bundle steps of runs started in the app (Run button, webhook, MCP/API). |

The searcher key, hourly limit, builder rate, rollout and waiter limit are passed to runner pods (`JOB_ACTIVE_DEADLINE` is not: pods have their own deadline). At startup with the rollout on, the app logs `[Bundle] Bundle sends are on for the rollout; searcher key ok`, or an error naming the missing or invalid key.

## Kill switch

Table `platform_switches` (`name`, `off`, `note`, `changed_by`, `changed_at`). No row or `off = false` means on. `name` must be one of the three below (a CHECK constraint), so a typo such as `bundle-send` fails the insert instead of doing nothing. Each process re-reads it at most every 15 s; a failed read keeps the last answer. Before a process's first good read (the table missing before migration 0179, or the DB down), `bundle_send` counts as off (fails closed, retried after 15 s) and the other two as on.

| name | When off |
|---|---|
| `bundle_send` | New bundle steps send nothing: checked before taking the wallet and again right before signing, so runs already waiting for the wallet do not send either. The step ends like a waiting run (`route: "waiting"`, `paused: true`), the run ends Skipped (`skipReason`/`errorCode` `bundle-paused`), with no failure alert or page; `billable = false` unless another step of the run sent a transaction or paid gas (trigger gas does not count). When no read of `platform_switches` has worked yet in the process (`OFF_BEFORE_FIRST_READ`), bundle sends still count as off, but the step writes `switchUnread: true` instead of `paused: true` and the run ends Skipped with `skipReason`/`errorCode` `bundle-switch-unread` (metric reason `bundle_switch_unread`): also neutral, but billed normally and its PAYG charge is kept (no credit); a run with both kinds of step keeps the unread code. A later failed read keeps the last good answer, which counts as the operator's. A PAYG overflow charge taken at run start is credited when the run ends free (see [Pay-as-you-go credit for paused runs](#pay-as-you-go-credit-for-paused-runs)). Marketplace (x402/MPP) payments never cover a bundle step: a listed workflow with Write Contract is a calldata-only `write` listing and is not run for the caller. Bundles in flight, public copies and value reservations keep settling. |
| `skip_if_running` | "Skip if the previous run is still running" is ignored: every block dispatches (fails open, also before the first good read). That has a cost: a Block workflow that asked to skip starts a run every block, so bundle wallets see more "Wallet is busy" refusals and customers get more billable runs. This also drops the switch the editor turns on for a step picking Bundle or Bundle and public on a Block trigger, so every bundle Block workflow then starts a run per block while its bundle holds the wallet: expect many more runs, more "Wallet is busy" and more Skipped-in-flight runs on those wallets. |
| `missed_slot_runs` | Missed-slot runs are refused at dispatch (scheduler reason `platform_paused`); one that reached the executor through the dispatcher's id-less fallback is dropped there before it loads the workflow. Normal block runs continue. |

```sql
INSERT INTO platform_switches (name, off, note, changed_by, changed_at)
VALUES ('bundle_send', true, 'builder incident', '<who>', now())
ON CONFLICT (name) DO UPDATE
  SET off = excluded.off, note = excluded.note,
      changed_by = excluded.changed_by, changed_at = now();
```

Turn it back on with `false`, using this same upsert so `changed_at` records the change (a plain `UPDATE` without `changed_at`, or a `DELETE`, leaves no record of when sends came back on). Check with `SELECT * FROM platform_switches;` or the gauge `keeperhub_platform_switch_off`.

## Pay-as-you-go credit for paused runs

A run that `bundle_send` made free does not keep its PAYG overflow charge; the charge pays the organization's next PAYG charge instead. No USDC is sent back.

- **Owed.** Finalize, the self-heal and the reconciler write the run's end through `writeRunEnd` (lib/billing/payg/refund.ts). When that write frees the run, the run's `payg_payments` row (same organization, `status = 'settled'`) turns `refund_due` in the same transaction, inside a savepoint. A crash cannot split the two. A failed flip rolls back alone, logs `[PAYG] A free paused run's charge could not be made owed; the reconciler's sweep usually retries it` (system error; execution_id, organization_id), and the run still ends. A `pending` charge is never made owed (every path settles the charge before the run starts). Each new owed row logs the warning `[PAYG] A free paused run's charge is owed to the organization as credit for its next pay-as-you-go run` (execution_id, organization_id, amount_raw, chain_id, charge_tx_hash, credited_from_id); nothing needs doing.
- **Repair sweep.** Each execution-reconciler pass (`/api/cron/execution-reconciler`, cron `1-59/2` in prod and staging) runs the repair job `sweepOwedChargesOfFreeRuns`. It reads `settled` charges created in the last 4 days, joins each one's run by primary key, and keeps those whose run is `skipped`, `billable = false`, `error_code = 'bundle-paused'`, ended (`completed_at`) in the last 3 days, same organization; it turns them `refund_due` (`ORDER BY id`, `FOR UPDATE SKIP LOCKED`, 200 a pass, `status = 'settled'` re-checked in the UPDATE). It reads `payg_payments` through `idx_payg_payments_status_created` (`status`, `created_at`, migration 0180); the run and workflow reads use their primary keys. It is repeat-safe and safe on overlapping passes, and does not depend on `platform_switches`. The 4-day charge window is the 3-day run-end window plus a day of margin; it bounds the cost, and it is not a cap on run length (nothing caps one: `JOB_ACTIVE_DEADLINE` stops runner pods only, and a run in the app is never stopped). So the sweep retries a failed flip until whichever comes first: 3 days after the run's end or 4 days after the charge. Known gap: a flip the sweep keeps failing until then is not repaired, nor is one whose paused run started more than 4 days before it ended (its inline flip failed and the sweep never sees it). The flip failure's system error names the run (execution_id, organization_id): repair it by hand, see [Manual repairs](#manual-repairs). Cost: every pass reads every `settled` charge of the last 4 days and looks up each one's run, so it grows with PAYG volume; with 500k charges over 30 days it took about 0.5 s (JIT is off; it doubled the time). A job slower than 2 s logs the warning below.
- **Credit.** `autopayForExecution` (lib/billing/payg/autopay.ts), after the pending claim and the cap check, locks its own claim, then takes the org's oldest `refund_due` row of the same `chain_id` and exact amount (`FOR UPDATE SKIP LOCKED`, then `UPDATE ... WHERE status = 'refund_due'`). In one transaction that row turns `credited` and the claim `settled` with `credited_from_id` = that row's id and no `tx_hash`; no USDC moves and no balance is read. The partial unique index `uq_payg_payments_credited_from` (migration 0180) lets one owed row pay at most one charge. No usable row (another org's, another amount or chain, or one a concurrent run holds) means the balance check and a normal transfer. A claim no longer `pending` is refused (`payment_failed`), never transferred. If the credit transaction errors, the run transfers only when its claim is still `pending`. A credit-paid run that itself ends free turns `refund_due` again (its `credited_from_id` stays), so each charge is owed once and used once. A transfer whose settle finds no pending row to record it, or whose settle write throws (the error is then rethrown and the claim stays `pending`), logs the system error `[PAYG] A settled transfer was not recorded on its charge` (execution_id, organization_id, tx_hash, amount_raw, chain_id, payer_address; the error says which case). In the throw case the claim stays `pending`, so it still counts against the spend caps and the finance query below misses it until it is recorded. On-call gathers the facts and escalates it to the billing owner: see [Manual repairs](#manual-repairs).
- **Stranded credit.** A credit matches only the same chain and exact amount, so after `PAYG_EXECUTION_PRICE_USDC` or the org's PAYG chain changes (or the org stops using PAYG) an owed row may never be used. The report job `alertStrandedCredits` runs on passes that start at UTC minute 1 to 4 (the time is read once when the pass starts), so a :01 or :03 pod that starts late still reports. It reports twice an hour on prod and staging (the :01 and :03 passes), once if one is missed; up to four times an hour on every-minute PR environments. The repeat is expected, not a bug. A two-key transaction advisory try-lock (its own class key) stops overlapping passes reporting twice. It logs one warning, `[PAYG] Pay-as-you-go credits have been owed to organizations for over 30 days` (count, total_amount_raw, oldest_owed_since), for `refund_due` rows owed for over 30 days; it reads `refund_due` rows through the same index. Age counts from the run's end (`workflow_executions.completed_at`), when the charge became owed; a row the repair job owed became owed usually one pass (about 2 minutes) later. No row is written. Billing owner: settle such a credit only through [Payout](#payout), which moves the row out of `refund_due` before any money or credit goes out, so no run uses it meanwhile. Known gap: a `refunded` row leaves the customer's charge history with nothing in its place, and the user docs do not say so.
- **Timeouts.** The repair job and the report job each run with `SET LOCAL statement_timeout = '5000ms'` (`JOB_STATEMENT_TIMEOUT_MS`). The route reads the clock once, runs the reconcile job, then runs the two credit jobs in a `finally`, each in its own try, so a failed reconcile (which still answers 500) does not skip them and one failing job never skips the other. Each statement of a job is cut off at 5 s; the job's own time also counts the wait for a connection and its setup statements. A failed job is logged with how long it ran (`[PAYG] The credit repair sweep failed; the next pass retries it` / `[PAYG] The stranded credit report failed; the next report pass retries it`; labels endpoint, duration_ms). A job slower than 2 s that finishes logs the warning `[PAYG] The credit repair sweep took over 2 s; each statement is cut off at 5 s` (or `The stranded credit report took ...`; labels endpoint, duration_ms), so growth shows before the cut-off. For the sweep, count the `settled` charges of the last 4 days; for the report, count the `refund_due` rows; then plan a cheaper query for that job.
- **Queries.** Owed rows: `SELECT * FROM payg_payments WHERE status = 'refund_due'`. Used ones: `status = 'credited'`, joined to the row whose `credited_from_id` names them. Finance reconciliation of USDC received must match transfers on `tx_hash IS NOT NULL` (any status: `settled`, `refund_due`, `credited` or `refunded`), not on `status = 'settled'`: `tx_hash IS NOT NULL` picks the rows with an on-chain transfer in, and a credit-paid row (any status) has no tx_hash. A `refunded` row was settled either by a treasury payment or by an agreed credit; the incident record says which, and only a treasury payment counts as USDC going out. Match `tx_hash` against explorer or ledger exports ignoring letter case: the code stores the facilitator's hash as returned, 3a, 3b and the pending Payout below store it lowercase.
- **Retention and deletion.** The retention purge keeps every execution with a payg row of any status. Deleting an organization deletes its `payg_payments` rows (`ON DELETE CASCADE`), owed credit included; only the warnings remain.

### Manual repairs

On-call's only write is repair A: a paused run's settled charge becomes `refund_due`. For a transfer the charge did not record (B), on-call gathers three outputs (the lookup, the on-chain check and the run's state) and escalates them to the billing owner. On-call never refunds, and money goes back to an organization only through [Payout](#payout).

Rules for every statement here:

- Take values only from the system log line or from the queries in this section, never from a customer ticket. Paste digits and hashes exactly as logged, with no spaces or line breaks. The statements trim the tx hash, compare it ignoring letter case, and 3a, 3b and the pending Payout store it lowercase.
- Keep the quotes as shown: `'<execution_id>'`, `'<organization_id>'`, `'<tx_hash>'`, `'<amount_raw>'` and `'<payer_address>'` are quoted, `<chain_id>` is not.
- Paste `BEGIN;` and the UPDATE, then read what came back:
  - Exactly one id: type `COMMIT;`.
  - An error: nothing was applied (psql rolls back a failed transaction even on `COMMIT;`). Type `ROLLBACK;`, then as for no id.
  - No id: type `ROLLBACK;`. On-call escalates to the billing owner. The billing owner re-runs that repair's lookup (A's for A, B's for 3a, 3b and 3c):
    - The row now shows that repair's end state: nothing more is needed. For A that is `refund_due` or `credited`. For 3a it is `settled` with the logged tx_hash (ignoring letter case). For 3b and 3c it is `refund_due` or `credited` with the logged tx_hash. A row `settled` with the logged tx_hash after an intended 3b is not done: 3c still applies.
    - Otherwise the billing owner decides.
- Money goes back to an organization only through [Payout](#payout), never any other way. An owed charge (`refund_due`) paying the organization's next PAYG run is credit, not a payment back.
- The 15-minute check assumes the database runs in UTC, as `created_at` is stored without a time zone.
- Each UPDATE touches at most one row (`payg_payments` is unique on organization and execution) and returns nothing when run again.
- Note every repair in the incident record: none of them logs the usual warning.

**A. A free paused run's charge left `settled`** (log `[PAYG] A free paused run's charge could not be made owed; ...`). On-call.

1. Look it up:

   ```sql
   SELECT id, organization_id, execution_id, status, tx_hash FROM payg_payments WHERE execution_id = '<execution_id>';
   ```

   - If the log's organization_id is empty, first read the run's organization with `SELECT coalesce(e.organization_id, w.organization_id) FROM workflow_executions AS e JOIN workflows AS w ON w.id = e.workflow_id WHERE e.id = '<execution_id>';`, and use it as the log's organization below.
   - One row, `settled`, whose organization_id equals the log's: go on.
   - One row, `refund_due` or `credited`, for that organization: the sweep already fixed it. Note it; nothing to do.
   - No row: escalate to the billing owner.
   - Anything else: escalate to the billing owner with the output.
2. Repair it:

   ```sql
   BEGIN;
   UPDATE payg_payments AS p SET status = 'refund_due'
   WHERE p.execution_id = '<execution_id>' AND p.organization_id = '<organization_id>' AND p.status = 'settled'
     AND EXISTS (SELECT 1 FROM workflow_executions AS e JOIN workflows AS w ON w.id = e.workflow_id
       WHERE e.id = p.execution_id AND e.status = 'skipped' AND e.billable = false
         AND e.error_code = 'bundle-paused' AND p.organization_id = coalesce(e.organization_id, w.organization_id))
   RETURNING p.id;
   ```

   It joins `workflows` as the code's flip does. No id back means the run is not a paused free run, or the row changed since the lookup: follow the no-id rule above.

**B. A transfer the charge did not record** (log `[PAYG] A settled transfer was not recorded on its charge`). On-call gathers these three outputs and escalates them all to the billing owner.

1. **Lookup.** Fill in both the execution id and the tx hash. It has no organization filter, so a wrong paste or a transfer already recorded elsewhere shows up here. A malformed tx hash returns nothing:

   ```sql
   SELECT id, organization_id, execution_id, status, tx_hash, amount_raw, chain_id, payer_address, treasury_address
   FROM payg_payments
   WHERE btrim('<tx_hash>', E' \t\r\n') ~* '^0x[0-9a-f]{64}$'
     AND (execution_id = '<execution_id>' OR lower(tx_hash) = lower(btrim('<tx_hash>', E' \t\r\n')));
   ```

   Expect one row for the logged organization and execution, either:
   - `pending` with `tx_hash` empty (the settle write threw before it was saved); or
   - `settled` with the logged tx_hash, ignoring letter case (the settle write was saved, then threw).

   `refund_due` or `credited` with the logged tx_hash means it was already repaired (3b or 3c ran): note it; nothing to do. Anything else, including the "no pending charge was left" case (the run went ahead and the lookup shows neither state), is escalated with the output.
2. **On-chain check** (B step 2). Look up tx_hash on the system log line's chain_id. PAYG pays through the x402 facilitator, so the transaction's own From and To are the facilitator's key and the USDC contract: do not check those. Check that:
   - the receipt is on that chain with status 1, in a finalized block (the explorer says so, or its number is at or below what an RPC for that chain_id returns for `eth_getBlockByNumber("finalized")`);
   - it has exactly one `Transfer` log emitted by that chain's USDC contract (`usdcByChainId` in lib/billing/payg/balance.ts);
   - that log has from = the system log line's payer_address, to = the row's `treasury_address`, and value = the system log line's amount_raw, comparing addresses ignoring letter case.

   Note any mismatch, or no such transaction.
3. **The run's state.** A throw stops the run before it starts, so "never ran" is the expected answer:

   ```sql
   SELECT 'workflow' AS kind, status, error_code, error_category, completed_at AS completed_at_utc FROM workflow_executions WHERE id = '<execution_id>'
   UNION ALL SELECT 'direct', status, error, NULL, completed_at FROM direct_executions WHERE id = '<execution_id>';
   SELECT count(*) AS step_logs FROM workflow_execution_logs WHERE execution_id = '<execution_id>';
   ```

   - No row in the first query: say so in the escalation.
   - A workflow run still `phantom`, `pending` or `running` is live: wait, then re-run this step's query. Escalate only once it has ended, or after an hour if it stays live.
   - A direct execution's row stays `pending` in this throw case.

**Billing owner only: recording a transfer the charge did not record.** Use the three outputs from B.

Known gap: an owed charge can pay twice if its run is run again. Until three follow-ups land (the execute route treats `system_error` as finished; `settledOrRefuse` stops counting `refund_due` as paid for a re-run; the executor's re-claim of `P-0001`/`P-0005` runs skips an owed charge), 3b and 3c refuse every `system_error` run.

| Lookup state | It ran (step logs above 0) | Never ran: a `pending` direct execution, or a workflow run `skipped` by a billing refusal, no step logs | Never ran: a workflow run that ended `system_error`, no step logs |
|---|---|---|---|
| `pending` | 3a | 3b | the billing owner decides ([Payout](#payout) if paying back) |
| `settled` with the logged tx_hash | nothing to do | 3c | the billing owner decides ([Payout](#payout) if paying back) |

In the middle column 3b (credit toward the next run) is the default; use the pending Payout instead only if the organization asks for its money back, never both. The `system_error` column is the usual case for the in-app routes; after an executor redelivery the run ends as a billing refusal instead (the middle column), which is final: neither the executor's claims nor the execute route take up a finished `skipped` run. Direct executions write no step logs, so "It ran" never applies to them. Any other lookup result or run state (for example a direct execution that is not `pending`, or a finished run with no step logs, whose logs retention may have purged): the billing owner decides. An on-chain mismatch or a missing transaction: pay nothing; the billing owner investigates. A statement that returns no id or an error: follow the no-id rule above.

3a, it ran (unexpected, since a throw stops the run):

```sql
BEGIN;
UPDATE payg_payments SET status = 'settled', tx_hash = lower(btrim('<tx_hash>', E' \t\r\n'))
WHERE organization_id = '<organization_id>' AND execution_id = '<execution_id>' AND status = 'pending'
  AND amount_raw = '<amount_raw>' AND chain_id = <chain_id> AND lower(payer_address) = lower('<payer_address>')
  AND btrim('<tx_hash>', E' \t\r\n') ~* '^0x[0-9a-f]{64}$'
  AND NOT EXISTS (SELECT 1 FROM payg_payments WHERE lower(tx_hash) = lower(btrim('<tx_hash>', E' \t\r\n')))
  AND EXISTS (SELECT 1 FROM workflow_execution_logs WHERE execution_id = '<execution_id>')
RETURNING id;
```

After 3a, the billing owner checks back for a paused free run (`skipped`, `billable = false`, `bundle-paused`). If the charge is older than 4 days or the run ended more than 3 days ago, the sweep misses it, so they ask on-call to run A, taking its execution and organization from B's log line; otherwise the sweep owes it.

3b, the charge is `pending` and the run never ran (the charge becomes `refund_due` and pays the organization's next PAYG run; finance still sees the transfer through `tx_hash IS NOT NULL`):

```sql
BEGIN;
UPDATE payg_payments SET status = 'refund_due', tx_hash = lower(btrim('<tx_hash>', E' \t\r\n'))
WHERE organization_id = '<organization_id>' AND execution_id = '<execution_id>' AND status = 'pending'
  AND amount_raw = '<amount_raw>' AND chain_id = <chain_id> AND lower(payer_address) = lower('<payer_address>')
  AND btrim('<tx_hash>', E' \t\r\n') ~* '^0x[0-9a-f]{64}$'
  AND NOT EXISTS (SELECT 1 FROM payg_payments WHERE lower(tx_hash) = lower(btrim('<tx_hash>', E' \t\r\n')))
  AND (EXISTS (SELECT 1 FROM direct_executions WHERE id = '<execution_id>' AND status = 'pending')
    OR EXISTS (SELECT 1 FROM workflow_executions WHERE id = '<execution_id>'
      AND status = 'skipped' AND error_category = 'billing' AND completed_at IS NOT NULL))
  AND NOT EXISTS (SELECT 1 FROM workflow_execution_logs WHERE execution_id = '<execution_id>')
RETURNING id;
```

3c, the charge is `settled` with the logged tx_hash and the run never ran:

```sql
BEGIN;
UPDATE payg_payments SET status = 'refund_due'
WHERE organization_id = '<organization_id>' AND execution_id = '<execution_id>' AND status = 'settled'
  AND btrim('<tx_hash>', E' \t\r\n') ~* '^0x[0-9a-f]{64}$'
  AND lower(tx_hash) = lower(btrim('<tx_hash>', E' \t\r\n'))
  AND (EXISTS (SELECT 1 FROM direct_executions WHERE id = '<execution_id>' AND status = 'pending')
    OR EXISTS (SELECT 1 FROM workflow_executions WHERE id = '<execution_id>'
      AND status = 'skipped' AND error_category = 'billing' AND completed_at IS NOT NULL))
  AND NOT EXISTS (SELECT 1 FROM workflow_execution_logs WHERE execution_id = '<execution_id>')
RETURNING id;
```

After 3b or 3c on a direct execution, its `direct_executions` row stays `pending`, so it still counts toward concurrency and the value ledger until a code follow-up ends it.

#### Payout

Billing owner only. Every payment back to an organization, from the treasury or as an agreed credit, goes through one of these two statements first; nothing else in this spec leads to a payment.

**An owed or settled charge.** Take `'<id>'` and `'<organization_id>'` from a lookup in this section or from the owed-rows query in Queries above. Pay back a `settled` charge only when its run has ended without delivering what was paid for, and write why in the incident record; never by default. The statement refuses a charge whose run is still live or created under 15 minutes ago. A `not_landed` or `unconfirmed` run may still land: wait for its final status first.

```sql
BEGIN;
UPDATE payg_payments AS p SET status = 'refunded'
FROM payg_payments AS before
WHERE before.id = p.id AND p.id = '<id>' AND p.organization_id = '<organization_id>'
  AND p.status IN ('settled', 'refund_due')
  AND p.created_at < (now() AT TIME ZONE 'UTC') - interval '15 minutes'
  AND NOT EXISTS (SELECT 1 FROM workflow_executions WHERE id = p.execution_id AND status IN ('phantom', 'pending', 'running'))
  AND NOT EXISTS (SELECT 1 FROM direct_executions WHERE id = p.execution_id AND status = 'running')
RETURNING p.id, p.organization_id, before.status AS was, p.amount_raw, p.chain_id, p.payer_address, p.tx_hash;
```

**A pending charge's unrecorded transfer (B).** Use it only when all three of B's outputs are for this row (its execution_id and organization_id):

- the lookup shows this row `pending` with no tx_hash;
- the on-chain check (B step 2) fully matched;
- the run never ran.

Another organization's unrecorded hash must never pay back this row. Fill in every placeholder from B's system log line for this row. The statement also refuses a row created under 15 minutes ago (still being settled), and a run that ran (that is 3a, never Payout).

```sql
BEGIN;
UPDATE payg_payments AS p SET status = 'refunded', tx_hash = lower(btrim('<tx_hash>', E' \t\r\n'))
FROM payg_payments AS before
WHERE before.id = p.id AND p.organization_id = '<organization_id>' AND p.execution_id = '<execution_id>'
  AND p.status = 'pending' AND p.tx_hash IS NULL
  AND p.amount_raw = '<amount_raw>' AND p.chain_id = <chain_id> AND lower(p.payer_address) = lower('<payer_address>')
  AND p.created_at < (now() AT TIME ZONE 'UTC') - interval '15 minutes'
  AND btrim('<tx_hash>', E' \t\r\n') ~* '^0x[0-9a-f]{64}$'
  AND NOT EXISTS (SELECT 1 FROM payg_payments WHERE lower(tx_hash) = lower(btrim('<tx_hash>', E' \t\r\n')))
  AND NOT EXISTS (SELECT 1 FROM workflow_execution_logs WHERE execution_id = p.execution_id)
  AND (EXISTS (SELECT 1 FROM direct_executions WHERE id = p.execution_id AND organization_id = p.organization_id AND status = 'pending')
    OR EXISTS (SELECT 1 FROM workflow_executions WHERE id = p.execution_id
      AND (status = 'system_error'
        OR (status = 'skipped' AND error_category = 'billing' AND completed_at IS NOT NULL))))
RETURNING p.id, p.organization_id, before.status AS was, p.amount_raw, p.chain_id, p.payer_address, p.tx_hash;
```

What came back:

- **Exactly one row:** `COMMIT;`. Then pay only the returned amount_raw on the returned chain_id to the returned payer_address, never values from a ticket. Or give a credit agreed with that organization's owner: write to the owner yourself, at the email the organization's member list in the app shows, never as a reply on the ticket. Refuse, and write in the incident record, any request to pay a different address or chain. Write the payment's tx hash, or the agreed credit, in the incident record.
- **An error:** nothing was applied. `ROLLBACK;` and pay nothing.
- **No row:** `ROLLBACK;` and pay nothing. Re-run the lookup or query you took the id from (B's lookup for the pending case):
  - The row is now `refunded`: someone already paid it back. Stop.
  - The row is now `settled` with the logged tx_hash on a run that never ran: go back to B's table (3c by default, or the owed-or-settled statement above if the organization asks for its money back).
  - Still `settled` or `refund_due` (owed-or-settled statement): the run is still live or the charge is under 15 minutes old, so wait and run it again; otherwise check the pasted id and organization.
  - Any other change: the billing owner decides; nothing is paid until a Payout statement returns one row.
  - It is still `pending` (pending case): check the paste and run it again. Causes:
    - the placeholder was left in, or the hash is malformed (it must be 0x plus 64 hex characters, with no spaces or line breaks);
    - the hash is already on another row;
    - a wrong execution_id or organization;
    - amount, chain or payer differ from the row;
    - the row was created under 15 minutes ago;
    - the run has step logs or is not an ended never-ran run.

    If it still returns nothing, leave the row `pending`, pay nothing, and write the lookup output in the incident record.

A `refunded` row is never treated as paid. If its execution is charged again, the claim already exists and `settledOrRefuse` refuses it (`payment_failed`), so the run is neither charged nor run free. That is why the pending case can take a run that ended `system_error`, which 3b refuses.

## Wallet queue behind bundles

- How long a normal write can wait: a queued run waits out each holder ahead of it in turn, each until that holder's take plus its longest hold: `LONGEST_BUNDLE_HOLD_MS` = 172 s (40 s pre-record budget + 132 s bundle window: 6 blocks x 12 s + 60 s) plus an 8 s margin = 180 s for a bundle holder, 120 s for a normal one. Only the current holder and waiters ahead of it can hold the wallet first (the `firstInLine` fence stops new takers), so with `WALLET_LOCK_MAX_WAITERS=3` the last waiter waits at most about 3 x 180 s = 540 s (9 min), plus a 3 s poll. A normal Write Contract step has no wait limit of its own (no `waitUntil`), so the run's limit is what bounds it: runner pods are killed at `JOB_ACTIVE_DEADLINE` (600 s in prod and staging, the executor's 300 s default when unset). 540 s fits under 600 s only when the run spent little time before that step; a run killed while queued leaves its waiter row to lapse (30 s) and the reaper records the run. With 300 s a third waiter behind full-window bundles can be killed before it sends. Keep `WALLET_LOCK_MAX_WAITERS` x 180 s well under `JOB_ACTIVE_DEADLINE`. Normal writes of runs in the app (Run button, webhook, MCP) and direct-execution writes have no run deadline of their own: the queue bound above applies, and a direct-execution caller's own timeout (docs tell clients to allow over three minutes).
- Stuck waiter rows: a live waiter renews its row every 10 s and the row lapses 30 s after its last renewal. A row not renewed for over 60 s is a crashed waiter the reaper has not cleared yet; while live it fences every take of that wallet on that chain. Alert when this returns rows for two reaper runs in a row:

```sql
SELECT wallet_address, chain_id, locked_by, locked_at, expires_at
FROM wallet_locks
WHERE wallet_address LIKE '%#wait#%'
  AND expires_at < NOW() - interval '30 seconds';
```

  Long but healthy waits show as live rows with an old arrival (`expires_at > NOW() AND locked_at < NOW() - interval '5 minutes'`): expected behind several full-window bundles, worth a look when they persist.

## Metrics

- `keeperhub_bundle_sends_total{chain_id, outcome}`: `landed`, `not_landed`, `pending`, `skipped`, `refused`, `failed`.
- `keeperhub_bundle_builder_answers_total{chain_id, builder, answer}`: `accepted`, `refused`, `unknown`, `rate_limited`, `not_sent`. `not_sent` means our own per-process budget skipped the builder and nothing was sent: leave it out of any alert on what builders answered (refusal ratios and the like).
- `keeperhub_bundle_searcher_key_problems_total{reason}`: `missing`, `invalid`.
- `keeperhub_bundle_paid_reverts_total{chain_id}`: bundle transactions mined although they revert (not the public copy), found live, on a replay or as a late landing (counted once per row). A builder broke the bundle rules, or the signed transaction was mined outside the bundle; the wallet paid the gas. Each one also logs a warning `[Bundle] A bundle transaction was mined although it reverts` with chain_id, tx_hash, block_number, miner, extra_data and source: find the builder and remove it from `builderRpcUrls`. The receipt and block are read on the platform's endpoints (`source` `platform`). A step sending through the organization's own RPC whose revert the platform's receipt does not show (unreadable within 5 s, missing, or not reverted there) logs `source` `user-rpc`, block read on that RPC, and is not counted: that RPC could name any builder, so do not act on such a line alone. So the counter may under-count user-RPC sends when the platform's receipt is more than 5 s behind that RPC.
- `keeperhub_workflow_executions_skipped_total{reason}` gains `bundle_paused` and `platform_paused`.
- `keeperhub_platform_switch_off{switch}` and `keeperhub_builder_coverage_measured_age_seconds{chain_id}` (DB gauges).

Suggested alerts are in lib/metrics/METRICS_REFERENCE.md, including growth of `keeperhub_block_dispatcher_skip_check_failed_total` and builder-share age over 2 days.

## Rate-limited builders

A builder's rate-limit answer is read as unclear. When no builder accepted and every answer was a refusal, a rate limit or `not_sent`, with at least one rate limit, KeeperHub assumes nobody holds the bundle (builder ingress such as BuilderNet's proxy throttles before it takes a request): the step ends at once as "no builder accepted" and releases the nonce. If a builder did hold it, the row is still swept for a late landing, which re-settles the run. Normal sends and extra-RPC broadcasts read a node's JSON-RPC rate limit as a refusal, as before bundles.

## User-RPC public copies

A public copy sent through an organization's own RPC is checked on that RPC when one of its runs starts a send. A clear "not known" counts a miss (one a minute, three release it) only while the latest base fee, read on the platform's endpoints (unreadable: no miss), is not above the copy's signed fee cap (`maxFeePerGas`), and for a copy that RPC took, only from 30 blocks after its send. A copy only that RPC has seen holds the nonce at most 1 hour (10 minutes with no clear answer). Before releasing, the platform's own endpoints are checked: seen there, the copy is kept (up to 7 days after its send, `USER_COPY_HOLD_MAX_MS`); unreadable, it waits; unknown, the nonce is freed and the run ends Not landed (a late landing within the day still re-settles it). At a day after the send the copy is released unless a platform endpoint clearly sees it (the user's RPC answer no longer matters); a platform that cannot be read or set up (for example a chain disabled on the platform) then counts as not seeing it, and the mined count falls back to the session's nonce node (the user's RPC) when the platform's cannot be read. Such a release does not settle the run: the reconciler ends it Error ("Transactions were broadcast but never appeared on chain; treating them as dropped after 24h"), like any public copy a day old, and a later landing does not re-settle it. A copy the platform sees pending is kept past the day (its run still ends Error at the day), until 7 days after its send; then it is released like a plain public copy a day old (nonce freed, run not re-settled). Deliberate trade-off: the user's RPC (or the platform's) may still show it pending; only one transaction can land at its nonce, so the wallet's next send there either replaces it or fails (nonce too low) if the copy lands first. Nothing is released while the wallet's mined count cannot be read anywhere. A session reading through a user RPC sets up the platform endpoints only when a bundle row first needs a verdict; if that fails, the row stays pending with a warning and other sends go on.

## Builder coverage job

- A run left running over 30 minutes is recorded as failed by the next claim; after a failure the next call measures that chain again at once.
- A failed run alerts (Sentry, `[BuilderCoverage]`) when the chain's newest good measurement is over 2 days old, or when the chain was never measured and its first run was over 2 days ago. That alert goes out at most once in 20 hours per chain (`builder_coverage.stale_alerted_at`), so the CronJob's retries do not repeat it.
- `GET /api/cron/builder-coverage` answers 502 when a chain's run failed (the CronJob retries), 200 when every chain was ok or skipped, 500 on a database error.
- Shares are shown only for builders recognised by fee recipient; tag-only builders (today btcs) show as not measured.

## Migrations

- `pnpm db:migrate` (drizzle) runs every pending migration in one transaction. 0179 sets `lock_timeout` to 3 s: if a lock is not granted in time, the whole batch rolls back and nothing is applied. Run the migrate again (when traffic is lower if it keeps timing out); a failed migrate must stop the rollout.
- 0179 changed after PR environments ran its earlier version. drizzle picks migrations by the journal's `when`, so a database that ran the earlier 0179 does not run it again: reset such a database (PR environments) before using it.

## Rollback

There are no down migrations. Rolling back leaves runs with the `not_landed` status, its trigger and the `platform_switches` table in place. To stop bundles without a deploy, use the `bundle_send` switch.
