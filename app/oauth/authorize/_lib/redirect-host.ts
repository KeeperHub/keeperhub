// Host (with port) a redirect URI sends the user to, for display on the consent screen.
export function getRedirectDisplayHost(redirectUri: string): string {
  try {
    const url = new URL(redirectUri);
    return url.host || url.protocol;
  } catch {
    return redirectUri;
  }
}
