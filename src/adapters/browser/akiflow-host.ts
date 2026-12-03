const AKIFLOW_DOMAIN = "akiflow.com";

/**
 * True for `akiflow.com` and its subdomains, case-insensitively. Accepts the
 * leading-dot form cookie jars use for domain cookies (`.akiflow.com`).
 * Rejects look-alikes such as `evilakiflow.com` and `akiflow.com.evil.net`.
 */
export function isAkiflowHost(host: string): boolean {
  const h = host.toLowerCase();
  return h === AKIFLOW_DOMAIN || h.endsWith(`.${AKIFLOW_DOMAIN}`);
}
