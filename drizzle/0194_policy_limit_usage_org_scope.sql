-- The organization leads the limit-window key, so tenant isolation rests on the
-- schema rather than on policy ids happening to be globally unique. The table is
-- created earlier in this same release and is empty everywhere, so replacing the
-- index takes no meaningful lock and needs no out-of-band preparation.
DROP INDEX IF EXISTS "policy_limit_usage_window_idx";
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "policy_limit_usage_window_idx" ON "policy_limit_usage" ("organization_id","policy_id","sid","metric","window","window_start","scope_key");
