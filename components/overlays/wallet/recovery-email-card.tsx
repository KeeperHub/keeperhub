"use client";

export function RecoveryEmailCard({
  email,
}: {
  email: string;
}): React.ReactElement {
  return (
    <section>
      <div className="mb-2 flex items-center justify-between">
        <span className="font-medium text-sm">Recovery email</span>
      </div>
      <div className="space-y-1">
        <p className="text-sm">{email}</p>
        <p className="text-muted-foreground text-xs">
          The email the wallet was created with. KeeperHub does not use it to
          sign in or to approve key exports. Contact support to change it.
        </p>
      </div>
    </section>
  );
}
