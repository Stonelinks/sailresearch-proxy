import { config } from "./config.ts";

/**
 * Enable only when the listening port is reachable solely through Tailscale
 * Serve: Serve strips client-supplied copies of these identity headers.
 */
export function callerFor(req: Request): string | null {
  if (!config.trustTailscaleHeaders) return null;

  const login = req.headers.get("tailscale-user-login")?.trim().toLowerCase();
  if (login) return login;

  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) {
    const address = forwarded.split(",").at(-1)?.trim();
    if (address) return `ip:${address}`;
  }

  // Research and smoke tests call this proxy on loopback without either header.
  return "internal";
}
