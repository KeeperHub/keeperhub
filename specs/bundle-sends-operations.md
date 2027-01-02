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
| `BUNDLE_AUTO_FEE_ROLLOUT` | off | Which organizations have their bundle runs recorded for the automatic fee, same values as `BUNDLE_SEND_ROLLOUT` (a percent is refused). For now it changes no fee: their bundle steps write `bundle_steps` and `bundle_step_runs` ([Bundle run records](#bundle-run-records)). Needs `BUNDLE_SEND_ROLLOUT` too. |
| `BUNDLE_SEARCHER_PRIVATE_KEY` | none | Master key (32-byte hex, holds no funds). Each organization signs `X-Flashbots-Signature` with its own key derived from it (HKDF-SHA256, empty salt, info `keeperhub-bundle-searcher:v1:<organizationId>`); the master never signs. Missing or invalid: `bundleSendEnabled` is false for everyone and runs fail closed. |
| `BUNDLE_SEND_ORG_HOURLY_LIMIT` | `120` | Bundle sends per organization per rolling hour; one per run of a bundle step that sends, whatever its target blocks. Over it, the step refuses before taking the wallet (user error). A soft limit: it is checked before the wallet lock and again inside the wallet session right before signing, so a burst goes over by about one send per chain, and an unreadable count lets the send through. When a nonce row keeps its newest 20 sends all inside the hour, the count is estimated from their rate ("about N"), which can hold an organization back for about 25 minutes after a burst. Never used for billing. |
| `BUNDLE_BUILDER_RPS` | `20` | Requests per second per process to one builder. Past the budget a request waits up to 1 s, then that builder is skipped for that target (`not_sent`). Each runner pod and app pod has its own budget, so this is not a platform-wide limit: the real bounds on builder load are the per-organization hourly limit and the `orgs:` rollout list. Keep `BUNDLE_SEND_ROLLOUT=all` off until there is a shared limiter. |
| `WALLET_LOCK_MAX_WAITERS` | `3` | Runs that may wait for one wallet on one network while a bundle step holds it; the next one fails at once with "Wallet is busy". At most one of them per workflow: another run of a workflow that already has one waiting gets "Wallet is busy" at once (log `[NonceManager] queue_full` with `reason` `workflow-waiting`, else `full`); direct executions never count as a workflow. A queued run's wait is extended for each holder ahead of it (a bundle's longest hold + 8 s, or 120 s for a normal send). `0` refuses every such waiter ("Wallet is busy: no run or write may wait to send from <wallet> on chain <id> while a bundle step holds it, ..."). Every "Wallet is busy" text is classified a user error (no page). Behind a normal send there is no limit (200 ms polling, 120 s budget, as before bundles). A waiter whose process is killed leaves its queue row: until the row expires (up to 30 s after its last renewal), every take of that wallet on that network waits behind it, normal sends included. The reaper cron (`/api/internal/reaper`) deletes lapsed waiter rows on every wallet (a failure only logs `[Reaper] Lapsed wallet waiter rows not cleared`); waiter queries use the partial index `idx_wallet_locks_waiters` (migration 0179). Read by the app (runs in the app, direct execution), the executor's in-process runs and runner pods. |
| `JOB_ACTIVE_DEADLINE` | 600 s on the app | Also read by the app: the run time limit applied to bundle steps of runs started in the app (Run button, webhook, MCP/API). |

The searcher key, hourly limit, builder rate, rollout and waiter limit are passed to runner pods (`JOB_ACTIVE_DEADLINE` is not: pods have their own deadline). At startup with the rollout on, the app logs `[Bundle] Bundle sends are on for the rollout; searcher key ok`, or an error naming the missing or invalid key.

## Bundle run records

For organizations in `BUNDLE_AUTO_FEE_ROLLOUT` (migration 0199). Outside it a bundle step writes and reads neither table. Two scheduled jobs must run: `execution-reconciler` closes the reserves, and `retention` (with `EXECUTION_RETENTION_ENABLED=true`) deletes old rows; without it the tables only grow.

Nothing in these tables changes a send, so none of this is urgent:

| Log line | Meaning | What to do |
|---|---|---|
| `[Bundle] The bundle run's record failed (...)` | The database was slow or refused the write; the send went on. In brackets: `claim` and `hashes` are written again at the end of the step; `result`: how the run ended may be missing until the sweep fills in what the chain shows; `earlier attempt` can count a repeated run twice, as sent and not sent. | Nothing for a few. Many: check the database. |
| `[Bundle] A landing could not be read; the sweep does it` | The network was slow at the end of a step. | Nothing. |
| `[Bundle] A run's nonce could not be read; its reserve stays` | The sweep could not read the chain or the database. | Nothing for a few; the next sweep tries again. Always the same chain: check its RPC. |
| `[Bundle] An unsigned claim could not be given back`, `[Bundle] A nonce's check could not be noted` | A database write of the sweep failed. | Nothing; the next sweep tries again. |
| `[Reconciler] Bundle run sweep failed; retried next run` | The whole sweep failed. | If it repeats, check the database. |
| `[Retention] The bundle_runs pass failed; the other passes go on` | Old rows were not all deleted. The retention job ends as failed, but its other passes ran. | Nothing once; the next run tries again. If it repeats, check the database. |

The oldest open reserves:

```sql
SELECT wallet_address, chain_id, nonce, count(*), max(last_at) AS newest, max(checked_at) AS checked
FROM bundle_step_runs WHERE reserve_open GROUP BY 1, 2, 3 ORDER BY newest LIMIT 20;
```

An old one is normal when the wallet has sent nothing since: its nonce is still unused. An empty `checked` means not looked at yet. Rows of steps cut off before they signed are listed too and close by themselves after about 15 minutes. The nonce was used when the wallet's transaction count on a block explorer is higher than `nonce`. If that has been so for more than a day while `checked` keeps moving, the chain's RPC cannot show what used it: check that RPC (an archive node helps) and report it. Nothing is blocked meanwhile.

- `bundle_steps`: one row per workflow step that sends bundles. The columns for what later runs need from earlier ones are still empty.
- `bundle_step_runs`: one row per step run and nonce it signed at (`ref` as the value reservation's; a repeat that signs at a new nonce gets a second row), and one per streak of runs that sent nothing for the same reason (`ref` null, `runs` counts them; for `refused` also the same `not_sent_detail`, the step's error without addresses, quoted values, secrets and numbers).

Life of a row, lib/web3/bundles/run-recorder.ts: added with its reserve beside the signing, its hashes in the transaction that records the nonce, its result at the end of the step. With a fixed fee nothing waits for the claim: if it is still out when the nonce is recorded, or that write takes more than about 300 ms, the end of the step adds the hashes. The end of the step waits for its row, the ETH price and the landing's receipt, 5 s at most, so with a slow database a later step starts that much later. A failure is only logged. After a crash the repeated run's row can lack `eth_price_usd`. That price can come from the organization's own RPC; the cost in wei never does. No row says "not sent" while `pending_transactions.bundle_runs` holds hashes of its step.

- **Cost.** While `reserve_open` is true the run can still cost up to `highest_cost_wei`, whatever `paid_wei` says; once false it cost `paid_wei` (null: nothing), on the UTC day of `paid_at`, the time of its block. `paid_wei` is the gas fee only: neither ETH sent with the call nor what the called contract pays. Two open rows at one nonce can both show a cost until the sweep gives it to one. Rows at one nonce exclude each other: count only the dearest open one, and none once a closed row at the nonce has a landing. Several runs can sign the same transaction; one of them gets its cost and its win: the one that offered it for the block it was mined in (without stored blocks, after a crash: for any block up to its last target), else the one whose step saw it land, else the one that sent it as its public copy, else one not decided yet, else the oldest.
- **Closing.** The step stores the landing it saw and its cost, but only the reconciler closes a reserve (`sweepBundleRuns`, last in line, with a sixth of the time budget kept for it; a check already under way can run into that), at any age, on KeeperHub's endpoints, once the nonce was used 3 blocks deep. It corrects a landing that a reorganisation changed; a run that loses its landing reads `send_outcome` `not-checked`. It reads at most 20 receipts (landings on record, then the newest hashes), then looks for the block that used the nonce, so a step that missed for days still closes. The row that pays is closed first, then the others 500 at a time; when the time ends, the next sweep goes on. A node without an archive is enough while the nonce was used in its last 120 blocks or so; when the search fails, all receipts are read, 10 at a time. A nonce older than a day is read once an hour. A landing on a closed row ends the others at its nonce. An unreadable chain leaves the reserve open. When the mined count at an old block cannot be read, or every read failed for a day, the rule for a replaced bundle row decides (`provedReplaced`), but never against a landing that a step or the nonce record knows.
- **Late landings** of a run counted as missed get their cost and `landed_late`; the result stays. A win that a reorganisation moved past its last target block is a late landing too. `landed_late` is also set when the step wrongly read a miss: `landed_block` up to `last_target_block` tells the two apart.
- **Cut-off runs** (older than 15 minutes with no result) end as not sent when nothing was signed, else as not counted once their nonce was read and is free.
- **Public copies.** With a copy out the run is no race, so every landing is `public-won` or `public-lost`. A `landed_hash` other than `public_hash` is a builder's bundle. The same hash can be either: both are the same signed transaction.
- **Reading a run.** A run can have several rows (one per nonce): its cost is the sum over its `ref`, its card shows the row with the newest `first_at`, and runs are counted by distinct `ref` (shared rows by `runs`). Read `landed_ok` for whether it landed and `landed_late` for a landing after its last target, not `send_outcome`; `landed_block` has the block. After a crash `blocks` can be empty; `tip_wei` is then the first tip, also when a raised one landed.
- **Shares and percentages.** Count wins only against races: with a fixed fee nobody checks a miss, so it is `not-counted`. Use `blocks[].outcome` once it is filled.
- **History follows the step** (workflow and node), not the job: a step whose contract or function was changed keeps its rows.
- **Retention.** The retention job (pass `bundle_runs`) deletes runs once the organization's step-log window, at most 90 days, has passed since their last signing, closing and payment, but never an open reserve or the last 20 races of a step. It notes when a step's workflow or node is first found gone (`gone_since`) and removes the step's row a day later, once no reserve is open.
- **Rollout off.** Retention still runs, if its job is on; the sweep does not. Open rows keep their reserve until the rollout is on again for any organization, then close as usual, also those of an organization that left it.
- **`BUNDLE_SEND_ROLLOUT` off with this rollout on.** Bundle steps are refused as always, and each refusal is counted in a `refused` row.

## Kill switch

Table `platform_switches` (`name`, `off`, `note`, `changed_by`, `changed_at`). No row or `off = false` means on. `name` must be one of the four below (a CHECK constraint), so a typo such as `bundle-send` fails the insert instead of doing nothing. Each process re-reads it at most every 15 s; a failed read keeps the last answer. Before a process's first good read (the table missing before migration 0179, or the DB down), `bundle_send` counts as off (fails closed, retried after 15 s) and the others as on.

| name | When off |
|---|---|
| `bundle_send` | New bundle steps send nothing: checked before taking the wallet and again right before signing, so runs already waiting for the wallet do not send either. The step ends like a waiting run (`route: "waiting"`, `paused: true`), the run ends Skipped (`skipReason`/`errorCode` `bundle-paused`), with no failure alert or page; `billable = false` under the free-run rule below (trigger gas does not count). When no read of `platform_switches` has worked yet in the process (`OFF_BEFORE_FIRST_READ`), bundle sends still count as off, but the step writes `switchUnread: true` instead of `paused: true` and the run ends Skipped with `skipReason`/`errorCode` `bundle-switch-unread` (metric reason `bundle_switch_unread`): also neutral, but billed normally and its PAYG charge is kept (no credit); a run with both kinds of step keeps the unread code. A later failed read keeps the last good answer, which counts as the operator's. A PAYG overflow charge taken at run start is credited when the run ends free (see [Pay-as-you-go credit for paused runs](#pay-as-you-go-credit-for-free-runs)). Marketplace (x402/MPP) payments never cover a bundle step: a listed workflow with Write Contract is a calldata-only `write` listing and is not run for the caller. Bundles in flight, public copies and value reservations keep settling. |
| `skip_if_running` | "Skip if the previous run is still running" is ignored: every block dispatches (fails open, also before the first good read). That has a cost: a Block workflow that asked to skip starts a run every block, so bundle wallets see more "Wallet is busy" refusals. Those runs are not billed: a run dispatched while the switch is off for a workflow that asked to skip is marked (`workflow_executions.skip_switch_off = true`, migration 0181), and when it ends Skipped in flight (`skipReason` `bundle-in-flight`) or fails with "Wallet is busy" (the classifier's rule, lib/errors/classify.ts), finalize, the self-heal and the reconciler write `billable = false` under the free-run rule below, as for a paused run. Plan limits, usage and quota emails then leave it out, its PAYG charge turns `refund_due` (credit for the next charge), with the same repair sweep, and failure streaks and auto-disable step over it (lib/notifications/failure-alerts/streak.ts). A "Wallet is busy" caused by another workflow's bundle on a shared wallet is free too while the switch is off (accepted, in the customer's favour). This also drops the switch the editor turns on for a step picking Bundle or Bundle and public on a Block trigger, so every bundle Block workflow then starts a run per block while its bundle holds the wallet: expect many more runs, more "Wallet is busy" and more Skipped-in-flight runs on those wallets. |
| `missed_slot_runs` | Missed-slot runs are refused at dispatch (scheduler reason `platform_paused`); one that reached the executor through the dispatcher's id-less fallback is dropped there before it loads the workflow. Normal block runs continue. |
| `run_times` | Runs that start then get no `source_at`, `picked_up_at`, `execution_started_at`, `start_type` or `start_fallback_reason` (display only; nothing else reads them). `low_latency_setting` is still written, and a claim still clears the times of an earlier attempt. Use it if these writes ever slow the claim or the first step. |

```sql
INSERT INTO platform_switches (name, off, note, changed_by, changed_at)
VALUES ('bundle_send', true, 'builder incident', '<who>', now())
ON CONFLICT (name) DO UPDATE
  SET off = excluded.off, note = excluded.note,
      changed_by = excluded.changed_by, changed_at = now();
```

Turn it back on with `false`, using this same upsert so `changed_at` records the change (a plain `UPDATE` without `changed_at`, or a `DELETE`, leaves no record of when sends came back on). Check with `SELECT * FROM platform_switches;` or the gauge `keeperhub_platform_switch_off`.

## Pay-as-you-go credit for free runs

A run made free (paused by `bundle_send`, or let through by the `skip_if_running` switch, under the free-run rule below) does not keep its PAYG overflow charge; the charge pays the organization's next PAYG charge instead. No USDC is sent back.

- **Owed.** Finalize, the self-heal and the reconciler write the run's end through `writeRunEnd` (lib/billing/payg/refund.ts). When that write frees the run, the run's `payg_payments` row (same organization, `status = 'settled'`) turns `refund_due` in the same transaction, inside a savepoint. A crash cannot split the two. A failed flip rolls back alone, logs `[PAYG] A free run's charge (paused, or let through by the skip_if_running switch) could not be made owed; the reconciler's sweep usually retries it` (system error; execution_id, organization_id), and the run still ends. A `pending` charge is never made owed (every path settles the charge before the run starts). Each new owed row logs the warning `[PAYG] A free run's charge (paused, or let through by the skip_if_running switch) is owed to the organization as credit for its next pay-as-you-go run` (execution_id, organization_id, amount_raw, chain_id, charge_tx_hash, credited_from_id); nothing needs doing.
- **Free-run rule** (lib/workflow/switch-off-billing.ts), the same for a paused run (`skipped`, `bundle-paused`) and a run let through by the `skip_if_running` switch (`skip_switch_off`, Skipped in flight or Wallet is busy): free only when (a) the run's gas and sends were read (an unread fact means billed, logged as the system warning `[Billing] A run that may be free stays billed: its facts could not be read`; on-call has nothing to do: the run stays billed, and the billing owner credits it through [Payout](#payout) only if the customer asks), (b) no transaction hash and no gas on the run, in any of its step logs or in any `pending_transactions` row of the run, and (c) none of its other steps that ran (succeeded, failed with "Fail workflow on error" off, or were left running) acts or costs. The list is lib/workflow/neutral-steps.ts: the trigger, Condition, Math, data steps, For Each, Collect and State Get do not count, nor do reads at hosts KeeperHub picks (Read Contract, balances, RPC and fixed public API reads, a protocol's read actions) unless the run's user has any `user_rpc_preferences` row (a read may then go to their server; an unread answer counts as having one); everything else does, Blockscout, Predge and EVM Chain included (they call a URL the connection sets; `tests/unit/neutral-steps.test.ts` fails when an action whose declared egress is not `none` or `fixed-host` is on the list), an unknown step type included (an AI step such as Assess Risk counts: it calls a paid model). Every Database Query counts, a plain `SELECT` included: it can call a function with side effects (`net.http_post`, `dblink_exec`, `pg_notify`, a user function). A failed or cut-off (left running) earlier attempt of the step that then paused or skipped is that step's retry and does not count; any other step left running (its pod died) counts unless it is neutral. Examples: trigger, Read Contract, Condition and a paused bundle step: free. The same with a Discord message that went out: billed. Wallet is busy after a Condition, switch off: free. A step of a type the list does not name: billed.
- **Repair sweep.** Each execution-reconciler pass (`/api/cron/execution-reconciler`, cron `1-59/2` in prod and staging) runs the repair job `sweepOwedChargesOfFreeRuns`. It reads `settled` charges created in the last 4 days, joins each one's run by primary key, and keeps those whose run is `billable = false` and either `skipped` with `error_code = 'bundle-paused'` or `skipped`/`error` with `skip_switch_off` (let through by the `skip_if_running` switch), ended (`completed_at`) in the last 3 days, same organization; it turns them `refund_due` (`ORDER BY id`, `FOR UPDATE SKIP LOCKED`, 200 a pass, `status = 'settled'` re-checked in the UPDATE). It reads `payg_payments` through `idx_payg_payments_status_created` (`status`, `created_at`, migration 0180); the run and workflow reads use their primary keys. It is repeat-safe and safe on overlapping passes, and does not depend on `platform_switches`. The 4-day charge window is the 3-day run-end window plus a day of margin; it bounds the cost, and it is not a cap on run length (nothing caps one: `JOB_ACTIVE_DEADLINE` stops runner pods only, and a run in the app is never stopped). So the sweep retries a failed flip until whichever comes first: 3 days after the run's end or 4 days after the charge. Known gap: a flip the sweep keeps failing until then is not repaired, nor is one whose free run started more than 4 days before it ended (its inline flip failed and the sweep never sees it). The flip failure's system error names the run (execution_id, organization_id): repair it by hand, see [Manual repairs](#manual-repairs). Cost: every pass reads every `settled` charge of the last 4 days and looks up each one's run, so it grows with PAYG volume; with 500k charges over 30 days it took about 0.5 s (JIT is off; it doubled the time). A job slower than 2 s logs the warning below.
- **Credit.** `autopayForExecution` (lib/billing/payg/autopay.ts), after the pending claim and the cap check, locks its own claim, then takes the org's oldest `refund_due` row of the same `chain_id` and exact amount (`FOR UPDATE SKIP LOCKED`, then `UPDATE ... WHERE status = 'refund_due'`). In one transaction that row turns `credited` and the claim `settled` with `credited_from_id` = that row's id and no `tx_hash`; no USDC moves and no balance is read. The partial unique index `uq_payg_payments_credited_from` (migration 0180) lets one owed row pay at most one charge. No usable row (another org's, another amount or chain, or one a concurrent run holds) means the balance check and a normal transfer. A claim no longer `pending` is refused (`payment_failed`), never transferred. If the credit transaction errors, the run transfers only when its claim is still `pending`. A credit-paid run that itself ends free turns `refund_due` again (its `credited_from_id` stays), so each charge is owed once and used once. A transfer whose settle finds no pending row to record it, or whose settle write throws (the error is then rethrown and the claim stays `pending`), logs the system error `[PAYG] A settled transfer was not recorded on its charge` (execution_id, organization_id, tx_hash, amount_raw, chain_id, wallet_address; the error says which case; wallet_address is in the log line only, never sent to Sentry). In the throw case the claim stays `pending`, so it still counts against the spend caps and the finance query below misses it until it is recorded. On-call gathers the facts and escalates it to the billing owner: see [Manual repairs](#manual-repairs).
- **Stranded credit.** A credit matches only the same chain and exact amount, so after `PAYG_EXECUTION_PRICE_USDC` or the org's PAYG chain changes (or the org stops using PAYG) an owed row may never be used. The report job `alertStrandedCredits` runs on passes that start at UTC minute 1 to 4 (the time is read once when the pass starts), so a :01 or :03 pod that starts late still reports. It reports twice an hour on prod and staging (the :01 and :03 passes), once if one is missed; up to four times an hour on every-minute PR environments. The repeat is expected, not a bug. A two-key transaction advisory try-lock (its own class key) stops overlapping passes reporting twice. It logs one warning, `[PAYG] Pay-as-you-go credits have been owed to organizations for over 30 days` (count, total_amount_raw, oldest_owed_since), for `refund_due` rows owed for over 30 days; it reads `refund_due` rows through the same index. Age counts from the run's end (`workflow_executions.completed_at`), when the charge became owed; a row the repair job owed became owed usually one pass (about 2 minutes) later. No row is written. Billing owner: settle such a credit only through [Payout](#payout), which moves the row out of `refund_due` before any money or credit goes out, so no run uses it meanwhile. Known gap: a `refunded` row leaves the customer's charge history with nothing in its place, and the user docs do not say so.
- **Timeouts.** The repair job and the report job each run with `SET LOCAL statement_timeout = '5000ms'` (`JOB_STATEMENT_TIMEOUT_MS`). The route reads the clock once, runs the reconcile job, then runs the two credit jobs in a `finally`, each in its own try, so a failed reconcile (which still answers 500) does not skip them and one failing job never skips the other. Each statement of a job is cut off at 5 s; the job's own time also counts the wait for a connection and its setup statements. A failed job is logged with how long it ran (`[PAYG] The credit repair sweep failed; the next pass retries it` / `[PAYG] The stranded credit report failed; the next report pass retries it`; labels endpoint, duration_ms). A job slower than 2 s that finishes logs the warning `[PAYG] The credit repair sweep took over 2 s; each statement is cut off at 5 s` (or `The stranded credit report took ...`; labels endpoint, duration_ms), so growth shows before the cut-off. For the sweep, count the `settled` charges of the last 4 days; for the report, count the `refund_due` rows; then plan a cheaper query for that job.
- **Queries.** Owed rows: `SELECT * FROM payg_payments WHERE status = 'refund_due'`. Used ones: `status = 'credited'`, joined to the row whose `credited_from_id` names them. Finance reconciliation of USDC received must match transfers on `tx_hash IS NOT NULL` (any status: `settled`, `refund_due`, `credited` or `refunded`), not on `status = 'settled'`: `tx_hash IS NOT NULL` picks the rows with an on-chain transfer in, and a credit-paid row (any status) has no tx_hash. A `refunded` row was settled either by a treasury payment or by an agreed credit; the incident record says which, and only a treasury payment counts as USDC going out. Match `tx_hash` against explorer or ledger exports ignoring letter case: the code stores the facilitator's hash as returned, 3a, 3b and the pending Payout below store it lowercase.
- **Retention and deletion.** The retention purge keeps every execution with a payg row of any status. Deleting an organization deletes its `payg_payments` rows (`ON DELETE CASCADE`), owed credit included; only the warnings remain.

### Manual repairs

On-call's only write is repair A: a free run's settled charge (paused, or let through by the switch) becomes `refund_due`. For a transfer the charge did not record (B), on-call gathers three outputs (the lookup, the on-chain check and the run's state) and escalates them to the billing owner. On-call never refunds, and money goes back to an organization only through [Payout](#payout).

Rules for every statement here:

- Take values only from the system log line or from the queries in this section, never from a customer ticket. Paste digits and hashes exactly as logged, with no spaces or line breaks. The statements trim the tx hash, compare it ignoring letter case, and 3a, 3b and the pending Payout store it lowercase.
- Keep the quotes as shown: `'<execution_id>'`, `'<organization_id>'`, `'<tx_hash>'`, `'<amount_raw>'` and `'<wallet_address>'` are quoted, `<chain_id>` is not.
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

**A. A free run's charge left `settled`** (paused, or let through by the `skip_if_running` switch) (log `[PAYG] A free run's charge (paused, or let through by the skip_if_running switch) could not be made owed; ...`). On-call.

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
       WHERE e.id = p.execution_id AND e.billable = false
         AND ((e.status = 'skipped' AND e.error_code = 'bundle-paused') OR (e.status IN ('skipped', 'error') AND e.skip_switch_off))
         AND p.organization_id = coalesce(e.organization_id, w.organization_id))
   RETURNING p.id;
   ```

   It joins `workflows` as the code's flip does. No id back means the run is not a free run (paused, or let through by the switch), or the row changed since the lookup: follow the no-id rule above.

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
   - that log has from = the system log line's wallet_address, to = the row's `treasury_address`, and value = the system log line's amount_raw, comparing addresses ignoring letter case.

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
  AND amount_raw = '<amount_raw>' AND chain_id = <chain_id> AND lower(payer_address) = lower('<wallet_address>')
  AND btrim('<tx_hash>', E' \t\r\n') ~* '^0x[0-9a-f]{64}$'
  AND NOT EXISTS (SELECT 1 FROM payg_payments WHERE lower(tx_hash) = lower(btrim('<tx_hash>', E' \t\r\n')))
  AND EXISTS (SELECT 1 FROM workflow_execution_logs WHERE execution_id = '<execution_id>')
RETURNING id;
```

After 3a, the billing owner checks back for a free run (`billable = false`, and `skipped` `bundle-paused` or `skip_switch_off`). If the charge is older than 4 days or the run ended more than 3 days ago, the sweep misses it, so they ask on-call to run A, taking its execution and organization from B's log line; otherwise the sweep owes it.

3b, the charge is `pending` and the run never ran (the charge becomes `refund_due` and pays the organization's next PAYG run; finance still sees the transfer through `tx_hash IS NOT NULL`):

```sql
BEGIN;
UPDATE payg_payments SET status = 'refund_due', tx_hash = lower(btrim('<tx_hash>', E' \t\r\n'))
WHERE organization_id = '<organization_id>' AND execution_id = '<execution_id>' AND status = 'pending'
  AND amount_raw = '<amount_raw>' AND chain_id = <chain_id> AND lower(payer_address) = lower('<wallet_address>')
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
  AND p.amount_raw = '<amount_raw>' AND p.chain_id = <chain_id> AND lower(p.payer_address) = lower('<wallet_address>')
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

A builder's rate-limit answer is read as unclear: the builder may have forwarded the bundle (a bare 429 from a CDN proves nothing), so the nonce is kept and the step watches the target blocks to their end. The step ends at once as "no builder accepted" and releases the nonce only when every answer was a refusal or `not_sent`. Normal sends and extra-RPC broadcasts read a node's JSON-RPC rate limit as a refusal, as before bundles.

## User-RPC public copies

A public copy sent through an organization's own RPC is checked on that RPC when one of its runs starts a send. A clear "not known" counts a miss (one a minute, three release it) only while the latest base fee, read on the platform's endpoints (unreadable: no miss), is not above the copy's signed fee cap (`maxFeePerGas`), and for a copy that RPC took, only from 30 blocks after its send. A copy only that RPC has seen holds the nonce at most 1 hour (10 minutes with no clear answer). Before releasing, the platform's own endpoints are checked: seen there, the copy is kept (up to 7 days after its send, `USER_COPY_HOLD_MAX_MS`); unreadable, it waits; unknown, the nonce is freed and the run ends Not landed (a late landing within the day still re-settles it). At a day after the send the copy is released unless a platform endpoint clearly sees it (the user's RPC answer no longer matters); a platform that cannot be read or set up (for example a chain disabled on the platform) then counts as not seeing it, and the mined count falls back to the session's nonce node (the user's RPC) when the platform's cannot be read. Such a release does not settle the run: the reconciler ends it Failed ("Transactions were broadcast but never appeared on chain; treating them as dropped after 24h"), like any public copy a day old, and a later landing does not re-settle it. A copy the platform sees pending is kept past the day (its run still ends Failed at the day), until 7 days after its send; then it is released like a plain public copy a day old (nonce freed, run not re-settled). Deliberate trade-off: the user's RPC (or the platform's) may still show it pending; only one transaction can land at its nonce, so the wallet's next send there either replaces it or fails (nonce too low) if the copy lands first. Nothing is released while the wallet's mined count cannot be read anywhere. A session reading through a user RPC sets up the platform endpoints only when a bundle row first needs a verdict; if that fails, the row stays pending with a warning and other sends go on.

## Builder coverage job

- A run left running over 30 minutes is recorded as failed by the next claim; after a failure the next call measures that chain again at once.
- A failed run alerts (Sentry, `[BuilderCoverage]`) when the chain's newest good measurement is over 2 days old, or when the chain was never measured and its first run was over 2 days ago. That alert goes out at most once in 20 hours per chain (`builder_coverage.stale_alerted_at`), so the CronJob's retries do not repeat it.
- `GET /api/cron/builder-coverage` answers 502 when a chain's run failed (the CronJob retries), 200 when every chain was ok or skipped, 500 on a database error.
- Shares are shown only for builders recognised by fee recipient; tag-only builders (today btcs) show as not measured.

## Migrations

- `pnpm db:migrate` (drizzle) runs every pending migration in one transaction, so a lock one file takes is held until the last file commits. Left to the migrate, 0172 to 0181 would hold ACCESS EXCLUSIVE on `chains`, `pending_transactions`, `org_value_reservations`, `payg_payments` and `workflow_executions` (0181's `ADD COLUMN`), SHARE ROW EXCLUSIVE on `workflow_executions` (0175's trigger), and SHARE on `workflow_executions` (the 0173, 0174 and 0176 indexes) and `wallet_locks` (0179's index), and could deadlock with the value cap query (`bundleNonceTotals` joins `org_value_reservations`, `pending_transactions` and `chains`); a deadlock rolls back the whole batch.
- So every statement on those tables in 0172 to 0177 and 0179 to 0181 sits in a catalog-checked `DO` block that runs its DDL only when the column, index or trigger is missing, and those files carry `@requires-db-prep`. On staging (before merge) and prod (before the release PR), run the statements below one at a time, outside a transaction (`CONCURRENTLY` cannot run in a transaction block), then run the two checks at the end and add `db-prepped-staging` (later `db-prepped-prod`). Run all the lines in ONE session (psql interactive, or `psql -f` with the block saved to a file), each line as one query: the brief `ALTER TABLE` and `CREATE TRIGGER` lines carry their own 3 s `lock_timeout`; the `CREATE INDEX CONCURRENTLY` lines come last, each alone (it cannot share a query with another statement), after `SET lock_timeout = 0` and `SET statement_timeout = 0` (it waits for older transactions and scans the whole table, so a role default timeout would cancel it), and the two `RESET` lines end the block. The migrate then takes no lock on those tables. A `lock_timeout` error on an `ALTER TABLE` line: run that line again, when traffic is lower if it keeps failing. A `CREATE INDEX CONCURRENTLY` line that fails leaves an INVALID index behind: run `DROP INDEX CONCURRENTLY IF EXISTS <name>;` first, then the line again.

```sql
SET lock_timeout = '3s'; ALTER TABLE chains ADD COLUMN IF NOT EXISTS broadcast_rpc_urls jsonb DEFAULT '[]'::jsonb NOT NULL;
SET lock_timeout = '3s'; CREATE TRIGGER queue_alert_check_not_landed AFTER INSERT OR UPDATE OF status ON workflow_executions FOR EACH ROW WHEN (NEW.status = 'not_landed') EXECUTE FUNCTION public.queue_alert_check();
SET lock_timeout = '3s'; ALTER TABLE pending_transactions ADD COLUMN IF NOT EXISTS last_target_block bigint;
SET lock_timeout = '3s'; ALTER TABLE pending_transactions ADD COLUMN IF NOT EXISTS bundle_runs jsonb DEFAULT '[]'::jsonb NOT NULL;
SET lock_timeout = '3s'; ALTER TABLE org_value_reservations ADD COLUMN IF NOT EXISTS bundle_chain_id integer;
SET lock_timeout = '3s'; ALTER TABLE org_value_reservations ADD COLUMN IF NOT EXISTS bundle_wallet_address text;
SET lock_timeout = '3s'; ALTER TABLE org_value_reservations ADD COLUMN IF NOT EXISTS bundle_nonce integer;
SET lock_timeout = '3s'; ALTER TABLE payg_payments ADD COLUMN IF NOT EXISTS credited_from_id text;
SET lock_timeout = '3s'; ALTER TABLE workflow_executions ADD COLUMN IF NOT EXISTS skip_switch_off boolean;
-- CREATE INDEX CONCURRENTLY waits for older transactions and scans the table: no lock or statement timeout, each line alone.
SET lock_timeout = 0;
SET statement_timeout = 0;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_workflow_executions_skipped_behind ON workflow_executions (workflow_id, completed_at) WHERE status = 'skipped' AND dispatch_key LIKE 'skipped-behind:%';
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_workflow_executions_live_started ON workflow_executions (workflow_id, started_at DESC NULLS LAST) WHERE status IN ('phantom', 'pending', 'running');
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_workflow_executions_workflow_started_landed ON workflow_executions USING btree (workflow_id, (CASE WHEN status <> 'skipped' THEN started_at END) DESC) WHERE (status <> 'skipped' AND completed_at IS NOT NULL AND deleted_at IS NULL AND (status <> 'error' OR (error_type IS DISTINCT FROM 'system' AND (error_category IS DISTINCT FROM 'billing' OR billable)))) AND status <> 'not_landed';
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_wallet_locks_waiters ON wallet_locks (chain_id, wallet_address text_pattern_ops) WHERE wallet_address LIKE '%#wait#%';
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_payg_payments_credited_from ON payg_payments (credited_from_id) WHERE credited_from_id IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payg_payments_status_created ON payg_payments (status, created_at);
RESET lock_timeout;
RESET statement_timeout;
-- Lists every INVALID index in the database: look for this PR's names above (expect none of them).
SELECT i.relname FROM pg_index ix JOIN pg_class i ON i.oid = ix.indexrelid WHERE NOT ix.indisvalid;
-- Then the definitions (15 rows, as shown after this block).
SELECT 'index' AS kind, indexrelid::regclass::text AS name, regexp_replace(pg_get_indexdef(indexrelid), '\s+', ' ', 'g') AS definition, indisvalid::text AS ok
FROM pg_index WHERE indexrelid::regclass::text IN ('idx_workflow_executions_skipped_behind', 'idx_workflow_executions_live_started', 'idx_workflow_executions_workflow_started_landed', 'idx_wallet_locks_waiters', 'uq_payg_payments_credited_from', 'idx_payg_payments_status_created')
UNION ALL
SELECT 'column', table_name || '.' || column_name, data_type || ' ' || CASE WHEN is_nullable = 'YES' THEN 'NULL' ELSE 'NOT NULL' END || coalesce(' DEFAULT ' || column_default, ''), 'true'
FROM information_schema.columns WHERE table_schema = 'public' AND (table_name, column_name) IN (('chains', 'broadcast_rpc_urls'), ('pending_transactions', 'last_target_block'), ('pending_transactions', 'bundle_runs'), ('org_value_reservations', 'bundle_chain_id'), ('org_value_reservations', 'bundle_wallet_address'), ('org_value_reservations', 'bundle_nonce'), ('payg_payments', 'credited_from_id'), ('workflow_executions', 'skip_switch_off'))
UNION ALL
SELECT 'trigger', tgname, regexp_replace(pg_get_triggerdef(oid), '\s+', ' ', 'g'), (NOT tgisinternal)::text FROM pg_trigger WHERE tgname = 'queue_alert_check_not_landed'
ORDER BY 1, 2;
```

Expected output of the definitions query (`kind | name | definition | ok`), one line per row:

```text
column | chains.broadcast_rpc_urls | jsonb NOT NULL DEFAULT '[]'::jsonb | true
column | org_value_reservations.bundle_chain_id | integer NULL | true
column | org_value_reservations.bundle_nonce | integer NULL | true
column | org_value_reservations.bundle_wallet_address | text NULL | true
column | payg_payments.credited_from_id | text NULL | true
column | pending_transactions.bundle_runs | jsonb NOT NULL DEFAULT '[]'::jsonb | true
column | pending_transactions.last_target_block | bigint NULL | true
column | workflow_executions.skip_switch_off | boolean NULL | true
index | idx_payg_payments_status_created | CREATE INDEX idx_payg_payments_status_created ON public.payg_payments USING btree (status, created_at) | true
index | idx_wallet_locks_waiters | CREATE INDEX idx_wallet_locks_waiters ON public.wallet_locks USING btree (chain_id, wallet_address text_pattern_ops) WHERE (wallet_address ~~ '%#wait#%'::text) | true
index | idx_workflow_executions_live_started | CREATE INDEX idx_workflow_executions_live_started ON public.workflow_executions USING btree (workflow_id, started_at DESC NULLS LAST) WHERE (status = ANY (ARRAY['phantom'::text, 'pending'::text, 'running'::text])) | true
index | idx_workflow_executions_skipped_behind | CREATE INDEX idx_workflow_executions_skipped_behind ON public.workflow_executions USING btree (workflow_id, completed_at) WHERE ((status = 'skipped'::text) AND (dispatch_key ~~ 'skipped-behind:%'::text)) | true
index | idx_workflow_executions_workflow_started_landed | CREATE INDEX idx_workflow_executions_workflow_started_landed ON public.workflow_executions USING btree (workflow_id, ( CASE WHEN (status <> 'skipped'::text) THEN started_at ELSE NULL::timestamp without time zone END) DESC) WHERE ((status <> 'skipped'::text) AND (completed_at IS NOT NULL) AND (deleted_at IS NULL) AND ((status <> 'error'::text) OR ((error_type IS DISTINCT FROM 'system'::text) AND ((error_category IS DISTINCT FROM 'billing'::text) OR billable))) AND (status <> 'not_landed'::text)) | true
index | uq_payg_payments_credited_from | CREATE UNIQUE INDEX uq_payg_payments_credited_from ON public.payg_payments USING btree (credited_from_id) WHERE (credited_from_id IS NOT NULL) | true
trigger | queue_alert_check_not_landed | CREATE TRIGGER queue_alert_check_not_landed AFTER INSERT OR UPDATE OF status ON public.workflow_executions FOR EACH ROW WHEN ((new.status = 'not_landed'::text)) EXECUTE FUNCTION queue_alert_check() | true
```


- An index left INVALID by a failed `CONCURRENTLY` makes the migrate fail with "... is INVALID": `DROP INDEX CONCURRENTLY IF EXISTS <name>` and run its line again. A line that already ran is harmless to repeat, except the `CREATE TRIGGER`, which fails with "already exists" on a second run by design (nothing to do).
- Dev and PR-environment databases skip the prep: the `DO` blocks run the DDL inside the migrate, with each file's `lock_timeout` of 3 s. A lock not granted in time, or a deadlock, rolls back the whole batch; run the migrate again.
- drizzle picks migrations by the journal's `when`: it skips, while reporting success, any file older than the last one applied, and never runs a file again after it changed (0175 and 0179 changed after PR environments ran them). So reset this PR's environment once before using it, and any other PR environment that ran this branch's migrations: remove the `deploy-pr-environment` label (the cleanup job deletes its namespace and database), wait for that job to finish, then add the label again. An environment created after that needs nothing.

## Rollback

There are no down migrations. Rolling back the code leaves in place: runs with the `not_landed` status and its alert trigger, `chains.broadcast_rpc_urls`, the bundle columns on `pending_transactions` and `org_value_reservations`, the `builder_coverage` and `platform_switches` tables, `payg_payments.credited_from_id` and its indexes, `workflow_executions.skip_switch_off`, the new indexes on `workflow_executions` and `wallet_locks`, the `bundle_steps` and `bundle_step_runs` tables (nothing deletes their old rows any more), and any `refund_due` / `credited` charges. To stop bundles without a deploy, use the `bundle_send` switch.
