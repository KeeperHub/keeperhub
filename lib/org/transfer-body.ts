import "server-only";

export const asString = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

type StepUpFactors = {
  code?: string;
  emailOtp?: string;
  signature?: string;
};

/** The JSON body's fields, and the step-up factors in it. */
export async function readFields(
  request: Request
): Promise<{ fields: Record<string, unknown>; factors: StepUpFactors }> {
  const body: unknown = await request.json().catch(() => null);
  const fields =
    typeof body === "object" && body !== null
      ? (body as Record<string, unknown>)
      : {};
  return {
    fields,
    factors: {
      code: asString(fields.code),
      emailOtp: asString(fields.emailOtp),
      signature: asString(fields.signature),
    },
  };
}
