import { createHash } from "node:crypto";
import type { AbiEntry } from "@/lib/abi/types";

export function hashAbi(abi: string): string {
  return createHash("sha256").update(abi).digest("hex");
}

export function parseAbi(abi: string): readonly AbiEntry[] {
  const parsed: unknown = JSON.parse(abi);
  if (!Array.isArray(parsed)) {
    throw new Error("ABI is not an array");
  }
  return parsed as AbiEntry[];
}
