"use client";

import {
  ChainDisplayProvider,
  useChainDisplay,
} from "@/lib/hooks/use-chain-display";

function Names({ chainIds }: { chainIds: number[] }): React.ReactElement {
  const { name } = useChainDisplay();
  return <>{chainIds.map((id) => name(String(id))).join(", ")}</>;
}

/** Chain names from the chains registry, e.g. "Base, BNB Chain". */
export function ChainNames({
  chainIds,
}: {
  chainIds: number[];
}): React.ReactElement {
  return (
    <ChainDisplayProvider>
      <Names chainIds={chainIds} />
    </ChainDisplayProvider>
  );
}
