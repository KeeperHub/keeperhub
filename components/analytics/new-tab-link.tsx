import { ExternalLink } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/** An underlined link with the arrow of a new tab. */
export function NewTabLink({
  href,
  children,
  className,
}: {
  href: string;
  children: ReactNode;
  className?: string;
}): ReactNode {
  return (
    <a
      className={cn(
        "inline-flex min-h-6 max-w-full items-center gap-1.5 hover:opacity-80",
        className
      )}
      href={href}
      rel="noopener"
      target="_blank"
    >
      <span className="truncate underline underline-offset-4">{children}</span>
      <ExternalLink
        aria-hidden="true"
        className="size-3 shrink-0 text-foreground/70"
      />
      <span className="sr-only">, opens in a new tab</span>
    </a>
  );
}
