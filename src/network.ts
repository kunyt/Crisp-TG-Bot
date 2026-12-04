/** Process-wide network settings. */
import dns from "node:dns";
import net from "node:net";

/**
 * `bot.forceIPv4`: for servers whose IPv6 is configured but does not work.
 *
 * Every client in this process (grammY, Crisp REST and RTM, OpenAI, the image host) resolves
 * host names through Node's DNS defaults. Listing IPv4 addresses first and connecting only to
 * the first address makes all of them use IPv4 when the host has an IPv4 address.
 */
export function applyNetworkPreferences(opts: { forceIPv4: boolean }): void {
  if (!opts.forceIPv4) return;
  dns.setDefaultResultOrder("ipv4first");
  net.setDefaultAutoSelectFamily(false);
}
