import Link from "next/link";
import { Notice } from "@/components/ui/notice";

const FINAL_STOP_RE = /\.$/;

/** Where to fix a refusal that no code entered on the page can. */
const MFA_PAGES: Record<string, { href: string; label: string }> = {
  mfa_not_enrolled: {
    href: "/enroll-mfa",
    label: "Set up two-factor authentication",
  },
  mfa_enrollment_required: {
    href: "/enroll-mfa",
    label: "Set up two-factor authentication",
  },
  // Wallet accounts in an organization that requires a second factor.
  org_mfa_enrollment_required: {
    href: "/enforce-mfa",
    label: "Add a second factor",
  },
  mfa_pending: { href: "/verify-mfa", label: "Verify your second factor" },
};

export type MfaRefusal = {
  code: string;
  message: string;
  href: string;
  label: string;
};

/** The refusal in a response, with a link that comes back to `next`. */
export async function mfaRefusalOf(
  response: Response,
  next: string
): Promise<MfaRefusal | undefined> {
  if (response.status !== 403) {
    return;
  }
  const data = (await response
    .clone()
    .json()
    .catch(() => ({}))) as { code?: string; error?: string };
  const page = data.code ? MFA_PAGES[data.code] : undefined;
  if (!(data.code && page)) {
    return;
  }
  return {
    code: data.code,
    message: `${(data.error ?? "This needs two-factor authentication").replace(FINAL_STOP_RE, "")}.`,
    href: `${page.href}?next=${encodeURIComponent(next)}`,
    label: page.label,
  };
}

export function MfaRefusalNotice({
  refusal,
  onNavigate,
}: {
  refusal: MfaRefusal;
  /** The link was followed, for a window that should close. */
  onNavigate?: () => void;
}): React.ReactElement {
  return (
    <Notice role="alert" tone="danger">
      {refusal.message}{" "}
      <Link
        className="font-medium underline"
        href={refusal.href}
        onClick={onNavigate}
      >
        {refusal.label}
      </Link>
    </Notice>
  );
}
