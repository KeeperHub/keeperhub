/** The server's own words when a request took too long; null for other answers. */
export async function tooLongMessage(
  response: Response
): Promise<string | null> {
  if (response.status !== 503) {
    return null;
  }
  const body = (await response.json().catch(() => null)) as {
    error?: unknown;
  } | null;
  return typeof body?.error === "string" ? body.error : null;
}
