/**
 * Trailing-slash normalisation for base URLs.
 *
 * This normalisation had been declared eighteen times across the app under three
 * names (TRAILING_SLASH, TRAILING_SLASH_RE, RE_TRAILING_SLASH) in two
 * different flavours: /\/$/ strips one slash, /\/+$/ strips every trailing
 * slash. Both flavours shipped under the name TRAILING_SLASH, so a base URL
 * ending in "//" normalised to "https://host/" in the OAuth metadata routes
 * and to "https://host" in the MCP internal-URL builder, and copying the line
 * between files silently changed which.
 *
 * Every caller appends "/<path>" to the result, so stripping all of them is
 * the behaviour they all want.
 */

export function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") {
    end -= 1;
  }
  return value.slice(0, end);
}
