/** Largest block count an Event trigger may wait for. */
export const MAX_TRIGGER_CONFIRMATIONS = 64;

const DIGITS = /^\d+$/;

/** Choices offered in the editor, as stored in the trigger config. */
export const CONFIRMATION_OPTIONS: ReadonlyArray<{
  value: string;
  label: string;
}> = [
  { value: "0", label: "None (fire at the chain head)" },
  { value: "1", label: "1 block" },
  { value: "2", label: "2 blocks" },
  { value: "3", label: "3 blocks" },
  { value: "6", label: "6 blocks" },
  { value: "12", label: "12 blocks" },
  { value: "32", label: "32 blocks" },
  { value: "64", label: "64 blocks" },
  { value: "finalized", label: "Finalized" },
];

/** Unset, a whole number from 0 to the maximum, or "finalized". */
export function isValidConfirmations(raw: unknown): boolean {
  if (raw === undefined || raw === null || raw === "" || raw === "finalized") {
    return true;
  }
  let value = Number.NaN;
  if (typeof raw === "number") {
    value = raw;
  } else if (typeof raw === "string" && DIGITS.test(raw.trim())) {
    value = Number(raw.trim());
  }
  return (
    Number.isInteger(value) && value >= 0 && value <= MAX_TRIGGER_CONFIRMATIONS
  );
}
