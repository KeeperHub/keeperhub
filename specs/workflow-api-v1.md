# Workflow API v1 (internal spec)

Shared by the app, the Terraform provider and the CLI. Sections marked "Planned" describe agreed behaviour that
later changes add; everything else is implemented.

All requests authenticate with an org API key: `Authorization: Bearer kh_...`. The key fixes the org.
Clients send `KeeperHub-Version: 1`. Errors are JSON `{ "error": "<CODE>", "message": "<human text>", ... }`.

## Representation

Routes that return a workflow (GET by id, create, import, PATCH, and each item of GET /api/workflows) add a `meta` object next to the existing
top-level fields. Nothing existing is removed or renamed.

Desired fields (what a client sends and compares):
- `name`: string. `description`: string | null. `enabled`: boolean.
- `projectId`: string | null. `tagId`: string | null.
- `nodes`: array. `edges`: array. Stored and returned exactly as saved in strict mode (key order aside).
- `key`: string | null, format `^[a-z0-9][a-z0-9._/-]{0,127}$`, unique per org among live rows.

Server-owned, read only, under `meta`:
- `id`, `organizationId`, `etag`, `contentHash`, `workflowType`, `createdAt`, `updatedAt` (ISO 8601),
  `deactivatedAt`, `deletedAt` (ISO or null), `disabledReason` (`"failure_alert"` | null).
- `etag` is `"<contentHash first 16 hex>-<updatedAt epoch ms>"`, quotes included, built by one helper.
- `disabledReason` is `"failure_alert"` when the workflow is off and an incident that turned it off still holds
  it (no re-enable since). `meta` is on create, import, read and update. On the list it is opt-in with `?include=meta` (a comma list that contains `meta`); without it the list is unchanged and does no hashing or incident lookup. With it, one batched lookup covers every disabled item; enabled items skip it. A failed lookup reports null and logs a warning instead of failing the request. A workflow just created, or just turned on by the request, is reported as null without
  a lookup.
- A reader without full access to a public or unlisted workflow gets `etag`, `contentHash` and `disabledReason` as null
  and no incidents lookup (the hash would let them test guesses against hidden config); the other fields were
  already public. `etag` and `contentHash` are also null when a stored definition nests too deeply to hash.
- A historical read (`GET /api/workflows/{id}?version=N`) returns a snapshot and carries no `meta`: its etag would
  not describe the live row.
- `/api/workflows/current` returns a draft shape (`id`, `nodes`, `edges`) and carries no `meta`.

## Equality and hash

Clients compare structurally: parse both definitions, keep nodes' `id`, `type`, `data` minus `data.status`
(drop `position` and UI-only keys), edges' `id`, `source`, `target`, `sourceHandle`, `targetHandle`, `data`;
key order irrelevant, array order kept, numbers by value. Clients never recompute `contentHash`: it is a
server-side value (sha256 of the server's JS canonical serialization) used for ETags and history.
Strict mode guarantees a canonical file round-trips, so clients need no sanitizer of their own.
Fixtures: `tests/fixtures/workflow-canonical/<case>/{input.json,canonical.json,hash.txt,legacy-hash.txt}` and
`RULE.md`.

## Strict mode

Header `KeeperHub-Strict: 1` on create, import and PATCH (always on for canonicalize; planned for PUT by key).
The sanitizer runs as usual and its result is compared with what the caller sent, on the equality rule above.
Any value the sanitizer would change or drop is a 422:

```json
{ "error": "NON_CANONICAL_DEFINITION", "message": "...", "issues": [
  { "path": "nodes[3].data.config.conditionConfig.group.rules[0].operator",
    "code": "NON_CANONICAL_VALUE", "message": "...", "expected": "===" } ] }
```

Issue codes:
- `NON_CANONICAL_VALUE`: a value was changed (operator alias, step type used as node type) or a key would be
  dropped (field aliases, config keys placed at the data root, a `config` at the node root). `expected` is the value that would be stored.
- `UNKNOWN_OPERATOR`: a condition operator that is neither canonical nor a known alias. Without strict mode it is
  silently stored as `===` and a warning is logged. The hint covers rules in a nested group, an array-shaped
  group and a group at the config root.
- `UNSAFE_INTEGER`: an integer outside the safe range (below 1e21, where JSON prints digits) that loses precision.
  The hint is to send it as a string.

- `DEFINITION_TOO_DEEP`: the definition nests too deeply to sanitize or compare (a 422 in strict mode; a lenient
  save of such a definition is a 400 `{ "error": "..." }`, logged as a user error).

Not issues: keys the sanitizer only adds (derived condition ids, default label, status, positions), rendering
state (position, selection, size) and `data.status`. On PATCH only the `nodes` and `edges` the request sends are
compared. Import compares after the export's integration references are stripped. An empty `nodes` array on
create (defaults are generated) is not compared, but edges sent with it are reported because the default edge
replaces them. The check runs before the other save gates, which keep their
existing codes (`INVALID_ACTION_CONFIG` with `invalidFields[]`, etc.).

Without the header behaviour is unchanged.

## POST /api/workflows/canonicalize

Same auth as create (write scope, active organization). No extra rate limit beyond what create has. Never writes:
no row, audit event, history snapshot or schedule sync.

Body `{ nodes, edges, enabled?, projectId?, tagId?, key? }`; `key` is ignored for now. `nodes` and `edges` must be
arrays of objects and `projectId` and `tagId` strings or null, otherwise (or for malformed JSON) 400
`invalid_input`. A body over 1 MB (Content-Length) is a 413 `payload_too_large`. Errors use the standard
`{ error, detail, request_id }` envelope, and a 500 carries a fixed `detail`. Like create, empty `nodes` is
canonicalized to the default trigger and action. Their ids are random, so `contentHash` is null and `warnings`
carries `{ path: "nodes", code: "DEFAULT_NODES", message }` instead.

200 `{ "valid": bool, "canonical": { nodes, edges }, "contentHash": "..." | null, "issues": [ {path, code, message, expected?} ], "warnings": [ ] }`.
`valid: false` still returns 200. `issues` are the strict issues above plus the issues of every failing gate a PUT by key runs: the create gates plus template syntax (the same gates,
run through the save service's dry run without short-circuiting). Create and import do not run the template
syntax gate. Each
gate reports structured issues: `INVALID_ACTION_CONFIG` is one issue per invalid field, a plan gate rejection
(`UPGRADE_REQUIRED`) names the node and its `actionType` in the path, a template token issue names its node, and
project or tag rejections name `projectId` or `tagId`. Edges sent with an empty `nodes` list are reported, since
they are replaced by the default edge. `warnings` otherwise stays empty. A definition too deep to check returns
`DEFINITION_TOO_DEEP` with an empty `canonical` and a null `contentHash`.

## ETag and If-Match
- `ETag` response header and `meta.etag`: strong ETag as above. Sent on GET by id (members only), create, import,
  PATCH, and every by-key response. A non-member or anonymous reader of a public workflow gets no `ETag`.
- PUT by key and PATCH by id accept `If-Match`. Mismatch: 412 `{ "error": "PRECONDITION_FAILED",
  "message": "...", "currentEtag": "..." }`, nothing written. `If-Match: *` on PUT means "must exist". The check
  and the write run under a row lock, so two writers holding the same ETag cannot both succeed.
  No `If-Match` keeps last-write-wins. A weak validator (`W/"..."`, as a CDN may produce) matches the same ETag.
- PUT by key also accepts `If-None-Match: *` ("must not exist"): 412 `PRECONDITION_FAILED` with `currentEtag`
  when a live workflow already has the key.

## Error bodies of the by-key routes
The error envelope `{ error, detail, request_id }` (with an `x-request-id` header) is used for 400 `invalid_input`,
404 `not_found`, 500 `internal_error` and 503 `WRITE_CONTENTION` (with `Retry-After`). These keep their own shapes:
- 400 `INVALID_KEY`: `{ error, message }`
- 409 `KEY_CONFLICT`: `{ error, message }`; enabling a deactivated workflow is 409 `{ error: "Workflow is deactivated and cannot be enabled" }`
- 412 `PRECONDITION_FAILED`: `{ error, message, currentEtag }`
- 422 `NON_CANONICAL_DEFINITION`: `{ error, message, issues }`, with `DEFINITION_TOO_DEEP` among the issues for a definition nested too deeply
- 413 and the save-gate rejections (402, 403, 400 for a gate) keep the `{ error }` bodies of create.

## GET /api/workflows/by-key/{key}
200 representation, `ETag` header. 404 (error envelope, `not_found`) when absent or soft-deleted, or in another org.
Keys may contain `/`; the route is a catch-all and the client sends the key path-escaped per segment. An invalid
key is 400 `INVALID_KEY`.

## PUT /api/workflows/by-key/{key}
Body: `{ name, description?, enabled?, projectId?, tagId?, nodes, edges }` (key comes from the path).
Full replace: omitted optional fields reset to defaults. 201 created, 200 replaced; body is the representation
plus `"changed": true|false`. A no-op (canonical definition and scalars equal) is a 200 with `changed: false` and
no write: `updatedAt`, audit, history and schedules are untouched. Node positions are not part of that equality
rule, so a PUT that only moves nodes is a no-op. Always strict (422 `NON_CANONICAL_DEFINITION`; 422 `DEFINITION_TOO_DEEP`
for a definition nested too deeply). A body over 1 MiB is 413. A new key runs the create gates plus template syntax; an
existing one is saved through the same gates as PATCH by id: the node gates (integrations, plan, action configs, Send as) run when the nodes differ from the stored ones, otherwise only the edges are checked. Turning `enabled` on with unchanged nodes does not re-run the plan gate, as PATCH `{ enabled: true }` does not. Under the row lock the workflow must still have the key,
in the caller's organization, and not be deleted; otherwise the key is resolved again, so a workflow renamed in the
meantime is never overwritten. A save that keeps losing to concurrent writers is 503 `WRITE_CONTENTION` with
`Retry-After`. A PUT that only renames a listed workflow does not bump `listingVersion`, as PATCH does not. Two
creates of one key race on the unique index; the loser retries once as an update, and only a second failure is
409 `KEY_CONFLICT`.

## DELETE /api/workflows/by-key/{key}
Soft delete, keeps run history, never 409 for history. `?purgeHistory=true` is today's `force=true`. 204 on
success, 404 when absent or when the workflow no longer has that key. The key is checked again under the row lock, so
a renamed workflow is not deleted and its runs are never purged.

## PATCH /api/workflows/{id}
Accepts `key` (set, change, null to clear), honours `If-Match`, returns the representation with `ETag`.

## GET /api/workflows?key=&keyPrefix=
List filtered by exact key or key prefix, org scoped.

## Planned

### Projects and tags
`GET /api/projects/{id}`, `GET /api/tags/{id}`: 200 item, 404 cross-org or missing.

## OpenAPI

`/api/openapi` lists create, import, read, update and canonicalize, the `Workflow`, `WorkflowMeta` and
`DefinitionIssue` schemas and the strict header. The by-key paths, the `ETag` response header and the `If-Match` and `If-None-Match` parameters are included. Provider configure
check: the document contains `/api/workflows/by-key/{key}`; otherwise fail with "this KeeperHub server does not
support workflow keys yet".
