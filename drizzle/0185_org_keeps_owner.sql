-- An organization with members always keeps an Owner. Checked at commit, so an
-- ownership transfer (demote, then promote, in one transaction) passes, while a
-- role change or removal that lands just after a transfer is refused.
-- Creating the trigger briefly locks member: fail fast rather than queue sign-ins.
SET LOCAL lock_timeout = '3s';
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.member_org_keeps_owner()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  -- One check per organization at a time, so two commits that each remove a
  -- different Owner cannot both pass on what the other has not committed yet.
  -- Only bulk cleanups touch Owners of several organizations in one transaction.
  PERFORM pg_advisory_xact_lock(hashtext('member_org_keeps_owner:' || OLD.organization_id));
  IF EXISTS (
    SELECT 1 FROM public.member m WHERE m.organization_id = OLD.organization_id
  ) AND NOT EXISTS (
    SELECT 1 FROM public.member m
    WHERE m.organization_id = OLD.organization_id
      AND 'owner' = ANY (string_to_array(replace(m.role, ' ', ''), ','))
  ) THEN
    -- The app answers this one by name (lib/org/keeps-owner.ts).
    RAISE EXCEPTION USING
      MESSAGE = format('Organization %s would have members but no Owner', OLD.organization_id),
      ERRCODE = '23514',
      CONSTRAINT = 'member_org_keeps_owner';
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'public.member'::regclass AND tgname = 'member_org_keeps_owner'
  ) THEN
    CREATE CONSTRAINT TRIGGER member_org_keeps_owner
      AFTER UPDATE OF role, organization_id OR DELETE ON public.member
      DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW
      WHEN ('owner' = ANY (string_to_array(replace(OLD.role, ' ', ''), ',')))
      EXECUTE FUNCTION public.member_org_keeps_owner();
  END IF;
END $$;
--> statement-breakpoint
SET LOCAL lock_timeout = DEFAULT;
