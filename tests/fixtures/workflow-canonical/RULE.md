# Workflow equality rule (internal)

Two workflow definitions are equal when their parsed JSON is structurally equal after:

- removing each node's `position` and `data.status`;
- keeping only node keys `id`, `type`, `data` and edge keys `id`, `source`, `target`, `sourceHandle`, `targetHandle`, `data`.

Key order is irrelevant, arrays keep their order, numbers compare by value (`-0` equals `0`), and `null` differs from a missing key. Clients compare structurally; they do not need to reproduce the server's bytes.

The content hash is sha256 over the server's canonical serialization (JS `JSON.stringify` of the above with keys sorted by UTF-16 code unit). It is a server-side value for ETags and run-to-version joins only.

Per case: `input.json` is what a client sends, `canonical.json` is the canonical serialization of what the server stores, `hash.txt` is its sha256, and `legacy-hash.txt` is the pre-change hash of the stored definition, generated once from the old implementation.
