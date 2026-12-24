import Link from "next/link";
import { memberLabel } from "./member-label";

/** Says that a person in a picker cannot be emailed yet, and where they can fix it. */
export function UnreachableMember({
  member,
  onNavigate,
}: {
  member: Parameters<typeof memberLabel>[0];
  /** E.g. closes the dialog the picker is in. */
  onNavigate?: () => void;
}): React.ReactElement {
  return (
    <>
      {memberLabel(member)} cannot get email yet. They can add one in{" "}
      <Link
        className="underline"
        href="/settings/security"
        onClick={onNavigate}
      >
        Account security
      </Link>
      .
    </>
  );
}
