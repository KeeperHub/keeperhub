---
title: "Failure Alerts API"
description: "KeeperHub Failure Alerts API - read and change a workflow's alert rules, pause its alerts, and list the alerts sent to your organization."
---

# Failure Alerts API

Failure alerts tell your team when a workflow that runs on its own keeps failing. These routes are available to organizations with failure alerts turned on; for any other organization they answer `404`.

A failed run is one of four kinds, listed in the same order as in the Analytics status filter, which calls User "Failed" and System "System error". User: the workflow itself, such as a revert, too little funds, a nonce problem, bad input, a missing or invalid credential, a 4xx from an endpoint you set, or an error KeeperHub does not recognise. External: a service the workflow calls or the network, such as an API or webhook that is down, your own RPC endpoint or relay, block builders that refuse a bundle, or a base fee above the step's Max Fee. A bundle step that sent nothing because an RPC or the signer, KeeperHub's included, was slow or behind, or an earlier transaction from the wallet is still waiting counts here too. System: KeeperHub's own side, such as the run queue, the database, or a run stopped after it ran too long. While it lasts, the workflow may not run. Provider: a service KeeperHub runs on, such as a KeeperHub-managed RPC endpoint that fails or rate-limits on a read, wallet signing, or a sponsored or on-chain-checked transaction KeeperHub could not confirm in time (it may still land). While it lasts, the workflow may send nothing. User failures always count. External, System and Provider failures count unless `countExternal`, `countSystem` or `countProvider` is `false`. All four count by default, except that System and Provider are off for organizations that existed before System failures could be counted, until an owner or admin turns them on. A failed run of a kind that does not count is stepped over by every rule, the time limit included: it neither adds to a streak nor ends one, so it never alerts. It still shows in Analytics. With a kind unchecked, KeeperHub looks at a workflow's newest 1,000 runs, so a counted failure older than that many unchecked ones is not counted until they age out. The kinds do not change the alerts for runs that did not start (late schedules, refused runs). Any counted failure, External included, can turn a workflow off at its limit; a System or Provider failure, or an error KeeperHub does not recognise, never does: it is skipped when counting toward turning the workflow off, even when it counts toward the alert. None of those adds to or breaks an out-of-funds streak, and none ends a bundles-not-landing alert. They count only from the release that started counting them; earlier ones are stepped over. Alerts quote them as the run page shows them, not KeeperHub's internal error text.

**Provider has its own setting.** Until `countProvider` existed, `countSystem` also covered Provider failures, so each organization and workflow starts with `countProvider` equal to its `countSystem`. So that scripts written before then keep working, a save that sends `countSystem` and leaves out `countProvider` sets both to the `countSystem` value. Send `countProvider` to set it on its own.

A run that ends `not_landed` is neither a failure nor a success, so it does not count toward a failure streak and does not end one. A bundle that could not be checked can still land within about a day; then the run changes to `success` (or, if one of its steps missed on more than one loop-back pass, stays `not_landed` and lists the transaction and its fee), or to `error` if the call reverted. A run that changes keeps its original place in the run history: a late error counts as a failure there (it extends a streak only when no success came after it), and a late success ends the count there but resolves nothing; an alert resolves only when the newest run succeeds.

A run that ends `unconfirmed` (a transaction was sent and is not mined yet, such as the public copy of a Bundle and public step) is not settled yet: it neither counts toward a streak nor ends one until it settles. A public copy that is mined and reverts is paid for, and its run ends `error`, which counts as a failure like any other.

A bundle step's run ends `not_landed` when no builder picked its bundle (`not-picked`), the call would now revert, would run out of gas at its signed gas limit, or has a signed gas limit above the network's limit for one transaction (`no-longer-needed`), the outcome could not be checked (`not-checked`), its public copy was found on no RPC for three checks and treated as dropped, or another transaction from the wallet used the public copy's nonce first. With If not included set to send publicly, the step's `fallbackNotSentReason` says why that public copy was not sent.

Bundles that keep missing get their own alert. When a workflow's newest runs, as many as its failed-run threshold, all end `not_landed` (a bundle sent to block builders was not seen in a block), an alert says its bundles have not landed in the last N runs and names the likely causes: a tip too low for builders to pick it, another keeper that already made the call (`notIncludedReason` `no-longer-needed`, normal when racing others), or builders that rarely build blocks. A run whose bundle could not be checked (`not-checked`) counts too; it may still land. It never counts toward or ends a failure streak, and never turns the workflow off. It resolves once the newest of these runs is not `not_landed`: a new run that succeeds or fails (a System or Provider failure, or an error KeeperHub does not recognise, is stepped over), or the newest one mined later and changed to `success` or `error`. Runs started by a person, refused runs, failed runs of a kind that does not count, and runs that only ended Skipped behind an earlier bundle or failed with "Wallet is busy" while KeeperHub had turned "Skip if the previous run is still running" off are stepped over, as for failures. While any other alert of the workflow is open, this one does not open: it waits until a failure alert has closed. Failed runs still count while it is open, even when a newer run ended `not_landed`: once the failure rules would alert (the failed-run threshold, out of funds, or the time limit), the failure alert takes over. This alert then closes without a recovery message, and the failure alert is sent and turns the workflow off when that is set. A PagerDuty channel gets it at `warning` severity, not `error`: nothing failed.

When a successful run resolves a failure alert, or any run that is not `not_landed` (a success or a failure, other than a System, Provider or unrecognised one) resolves a bundles-not-landing alert, its recovery message waits 30 minutes. A failure (for the bundles alert, a run that ends `not_landed`) within those 30 minutes, even a single run, continues the same alert, and that recovery message is not sent. This holds even when an alert of the other kind opened and closed in between. If a failed run resolved the bundles alert and failures go on until a failure alert opens, that "failed instead" recovery is not sent by email or chat (a PagerDuty warning is still resolved).

A PagerDuty incident is resolved on the service it was opened on, through the first connection that can reach that service: first the method's connection while the method still sends to that service; then the connection that sent the page; then the method's connection, if not tried yet; then those of the organization's methods and this workflow's own methods on that service, stopped ones last (never another workflow's own). So a method can be removed or changed while its incident is open. When PagerDuty's Events API turns the resolve away (a rate limit or an outage), no other connection is tried, since every connection posts to the same service: the resolve waits and tries again, for up to a day. If the method still sends to that service and its connection fails for good, the method is stopped and the organization is told, even when another connection resolves the incident. A removed method's connection still resolves the incidents it opened, unless that connection is deleted, no longer shared with the organization, or its creator was deactivated; then another method on the service is used, if there is one.

If no connection can resolve the incident, its entry in the delivery history says so: resolve the incident in PagerDuty.

## Authentication

Routes accept a session cookie or an organization API key (`Authorization: Bearer $KEEPERHUB_API_KEY`). Any member can read. Changing a workflow's alert settings needs an owner or admin; a key needs the `mcp:write` scope.

## Get Workflow Alert Settings

```http
GET /api/workflows/{workflowId}/failure-alerts
```

Returns the organization's rules, the workflow's own settings (`override`), the settings in effect (`effective`), its current failing state, and `version`, which a change can send back so it is refused if someone else saved first. Which failed runs count is in `countExternal`, `countSystem` and `countProvider` on each of `org`, `override` (`null` follows the organization) and `effective`.

`effective.source` is `"custom"` when the workflow has any rule of its own: a threshold, a time limit, which failed runs count, its own people or methods, or turning the workflow off at the limit. A pause alone does not count. Its people and methods can still follow the organization: `override.recipientUserIds` is `null` while its email follows the organization's people, and `override.customChannels` is `false` while its methods follow the organization's. `effective.unreachable` is `true` when nobody the workflow's alerts go to can get them: no email can be sent (nobody on the list can receive it and no owner or admin can either, or the monthly email limit is reached) and every method is stopped or has lost its connection.

While the workflow's alerts are paused, `override` carries `pausedUntil`, `pauseUntilSuccess`, `pauseReason`, `pausedBy` and `pausedByAccount`; otherwise they are `null` (`pauseUntilSuccess` is `false`).

`connections` lists the connections shared with the organization that a method can use. `unsharedConnections` lists your own connections that are not shared, which a method cannot use until they are.

## Update Workflow Alert Settings

```http
PUT /api/workflows/{workflowId}/failure-alerts
```

### Request Body

| Field | Type | Description |
|-------|------|-------------|
| `version` | number | Optional. The `version` from the last read. A stale one is refused with `409` and `code` `VERSION_CONFLICT` |
| `threshold` | number \| null | Failed runs in a row before an alert, 1 to 20. `null` follows the organization |
| `timeLimitMinutes` | number \| `"off"` \| null | Also alert after this long failing. `null` follows the organization |
| `countExternal` | boolean \| null | Whether External failures count. Left out keeps the current value; `null` follows the organization; any other value is refused with `400`. `effective.countExternal` is the value that applies |
| `countSystem` | boolean \| null | Whether System failures count. Left out keeps the current value; `null` follows the organization; any other value is refused with `400`. Sent without `countProvider`, it sets that too. `effective.countSystem` is the value that applies |
| `countProvider` | boolean \| null | Whether Provider failures count. Left out takes the `countSystem` value when that is sent, else keeps the current value; `null` follows the organization; any other value is refused with `400`. `effective.countProvider` is the value that applies |
| `recipientUserIds` | string[] \| null | Members to email. `null` follows the organization. The list must keep at least one owner or admin who can receive email |
| `customChannels` | boolean | `true` uses the workflow's own `channels`; `false` follows the organization's methods and deletes the workflow's own |
| `channels` | object[] | With `customChannels: true`, the workflow's full list of chat and PagerDuty methods, up to 20; leave it out to keep its own list as it is |
| `disableWorkflow` | boolean | Disable the workflow when it reaches the limit |
| `pausedUntil` | string \| null | Pause alerts until this ISO time, at most 7 days ahead |
| `pauseUntilSuccess` | boolean | Pause until the workflow works again, at most 7 days |
| `pauseReason` | string | Required to pause, extend or change a pause: 3 to 200 characters |

A save replaces the workflow's settings: send every field, including ones you are not changing. A rule left out follows the organization (`disableWorkflow` becomes `false`). Leaving out `recipientUserIds` sends email to the organization's people. Leaving out `customChannels` sends to the organization's methods and deletes the workflow's own. Left out, `countExternal`, `countSystem` and `countProvider` stay as they are (send `null` to follow the organization), and so does `channels` while `customChannels` is `true`. One exception: a save that sends `countSystem` and leaves out `countProvider` sets `countProvider` to the same value. If nothing is left of the workflow's own, it goes back to the organization's rules; to get there, send `countExternal`, `countSystem` and `countProvider` as `null` (a `countProvider` left out follows `countSystem`). A `409` carries a `code`. `VERSION_CONFLICT` means someone saved first: read the settings again and send the change with the new `version`. `DUPLICATE_CHANNEL` means the same channel is in the list twice: remove the repeat and send again.

Each item in `channels` has the same shape as in the organization's settings: `integrationId`, `destination`, `role`, `id` to keep a method, and `stoppedReason`. New and changed methods are checked the same way: one that cannot receive alerts is refused with `400`, too many checks in a minute are refused with `429`, and a new method sent with a non-empty `stoppedReason` is saved stopped without a check. Sending the `id` of one of the organization's methods, with its target unchanged, copies it with its health and does not check it again; a stopped one is copied stopped. An item whose target matches one of the workflow's own methods keeps that method, with its own health; sent without its `id`, it is checked again like a new method, so send the `id` to skip the check. A copy or a kept method takes its health from the saved method, whatever `stoppedReason` says. An `id` that is not one of the organization's or this workflow's methods is ignored: the item counts as a new method. With `customChannels: true` on a workflow that follows the organization, leaving `channels` out gives it an empty list of its own.

Sending the pause fields unchanged keeps the pause as it is. Sending neither `pausedUntil` nor `pauseUntilSuccess` resumes. The response is the same as the `GET`, plus `pauseChange`: `paused`, `changed`, `resumed`, or `null` when the pause did not change.

Every pause, change to a pause and resume is announced: the people the workflow's alerts reached before the change, and every owner, get a notice by email and on the workflow's chat methods, and it is listed in the organization's sent alerts. People taken off a recipient list are told the same way. A workflow's pause can change at most 6 times an hour; more is refused with `429`.

## Get Organization Alert Settings

```http
GET /api/organizations/{organizationId}/failure-alerts
```

Returns the organization's rules, who gets email, its methods (with each one's health), the connections methods can use, any pause, every workflow with its own rules or paused alerts, and `version`, which a change can send back so it is refused if someone else saved first. Which failed runs count is in `countExternal`, `countSystem` and `countProvider`, at the top level and on each item of `customWorkflows` (`null` follows the organization).

## Update Organization Alert Settings

```http
PUT /api/organizations/{organizationId}/failure-alerts
```

Needs an owner or admin.

### Request Body

| Field | Type | Description |
|-------|------|-------------|
| `version` | number | Optional. The `version` from the last read; a stale one is refused with `409` and `code` `VERSION_CONFLICT` |
| `threshold` | number | Failed runs in a row before an alert, 1 to 20 |
| `timeLimitMinutes` | number \| null | Also alert after this long failing: `60`, `360` or `1440`; `null` or `0` for no time limit |
| `countExternal` | boolean | Whether External failures count. Leave it out (or send `null`) to keep it as it is (on by default); any other value is refused with `400` |
| `countSystem` | boolean | Whether System failures count. Leave it out (or send `null`) to keep it as it is; any other value is refused with `400`. Sent without `countProvider`, it sets that too. On by default for organizations created after System failures could be counted; off for older ones until turned on |
| `countProvider` | boolean | Whether Provider failures count. Left out, it takes the `countSystem` value when that is sent, else keeps its value; `null` keeps its value; any other value is refused with `400`. On by default for new organizations; existing ones start with their `countSystem` value |
| `remindDaily` | boolean | Remind once a day while a workflow keeps failing. Leave it out to keep it as it is (on by default) |
| `notifyRecovery` | boolean | Tell people when a workflow works again. Leave it out to keep it as it is (on by default) |
| `recipientUserIds` | string[] | Members to email. Must include at least one owner or admin who can receive email |
| `channels` | object[] | Optional. The full list of chat and PagerDuty methods, up to 20; leave it out to keep them as they are |

Each item in `channels` has `integrationId` (a connection shared with the organization), `destination` (chat ID, channel or PagerDuty service, depending on the connection) and `role` (`"always"` or `"backup"`); send `id` to keep an existing method. Each new or changed method is checked before it is saved; one that cannot receive alerts is refused with `400`. A new method sent with a non-empty `stoppedReason` (a stopped method put back) is not checked: it is saved stopped and sends nothing until a test passes, or, except for Slack, the next health check passes.

## Pause Organization Alerts

```http
PUT /api/organizations/{organizationId}/failure-alerts/pause
DELETE /api/organizations/{organizationId}/failure-alerts/pause
```

Needs an owner or admin. `PUT` pauses every alert of the organization until `until` (an ISO time, at most 7 days from when the pause started), with an optional `reason`. `DELETE` resumes at once. Workflows keep running while alerts are paused. Each pause, change and resume is announced to everyone who gets alerts, and at most 5 can happen in an hour; more is refused with `429`.

## Send a Test

```http
POST /api/organizations/{organizationId}/failure-alerts/test
```

Needs an owner or admin. Sends one test message and reports whether it was delivered.

| Field | Type | Description |
|-------|------|-------------|
| `channel` | string | `email`, `slack`, `discord`, `telegram` or `pagerduty` |
| `to` | string | Email only: `"me"` (default) or `"recipients"` |
| `recipientUserIds` | string[] | Email only, with `to: "recipients"`: who to email |
| `integrationId` | string | Chat and PagerDuty: the connection to test |
| `destination` | string | Chat and PagerDuty: where to send it |
| `channelId` | string | Optional: a saved method; a passing test turns a method that stopped working back on |
| `pagerDutyMode` | string | PagerDuty only: `"change"` (default, no page) or `"page"` |

Tests are rate limited; too many are refused with `429`.

## Preview a Message

```http
GET /api/organizations/{organizationId}/failure-alerts/preview?sample=alert
```

Returns a sample message as each method would show it. `sample` is `alert` (default), `missed`, `disabled` or `recovery`.

All `PUT` and `POST` bodies must be a JSON object; anything else is refused with `400`.

## List Sent Alerts

```http
GET /api/organizations/{organizationId}/failure-alerts/history
```

Every alert, reminder, recovery and notice sent to the organization, newest first.

### Query Parameters

| Parameter | Type | Description |
|-----------|------|-------------|
| `page` | number | A numbered page from 1 to 100000, with `total` and `pages` in the response |
| `cursor` | string | The `nextCursor` of the previous response, in place of `page` |
| `limit` | number | Rows per page, at most 500 |
| `workflow` | string | A workflow's exact id, or part of its current name, so alerts sent before a rename still match. At most 200 characters |
| `workflowId` | string | One workflow's exact id |
| `kind` | string | One message kind, such as `alert`, `reminder`, `recovery`, `workflow_alerts_paused`, `workflow_alerts_resumed`, `workflow_alerts_pause_ended` or `recipients_removed` |
| `scope` | string | `alerts`: alerts, reminders, recoveries and notices about silencing, without the organization-wide pause notices or tests. `people`: what people did: pauses and resumes (of one workflow or the whole organization), removals from alerts and tests |
| `result` | string | `delivered`, `failed`, `waiting` or `withdrawn` |
| `channel` | string | `email`, `slack`, `discord`, `telegram` or `pagerduty` |
| `by` | string | Who caused it: a person's name, or `KeeperHub` |
| `to` | string | Part of the address or channel it went to |
| `since` | string | `24h`, `7d` or `30d` |
| `format` | string | `csv` returns up to 500 rows as a CSV file |
