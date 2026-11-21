/**
 * Automatic Tailscale HTTPS certificate provisioning for the web page.
 *
 * When ENIL_WEB_ADDR binds a tailnet IP and the tailnet has HTTPS certificates
 * enabled (`tailscale status --json` exposes `CertDomains`), the daemon fetches
 * and renews the host's Let's Encrypt certificate via `tailscale cert` into
 * `<stateDir>/tls/` and serves a companion HTTPS listener on `port + 1`.
 *
 * Direct TLS keeps the real Tailscale TCP peer IP intact, so Tailscale whois
 * login continues working without trusting proxy headers, while providing a
 * Secure Context for installable PWAs, Service Workers, App Badging and Web Push.
 *
 * Dependency direction: imports only ./tailscale.ts.
 */
import { runTailscaleCli, type TailscaleRunner } from "./tailscale.ts";

const STATUS_TIMEOUT_MS = 5_000;
const CERT_TIMEOUT_MS = 30_000;
const CERT_MIN_VALIDITY = "168h";
export const CERT_RENEW_INTERVAL_MS = 24 * 60 * 60 * 1000;

const TS_DOMAIN_RE =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.ts\.net$/;

export interface TlsMaterials {
  domain: string;
  cert: string;
  key: string;
}

export type TlsAttempt<T> = { ok: true; value: T } | {
  ok: false;
  reason: string;
};

export type { TailscaleRunner };

function firstLine(text: string): string {
  return text.split(/\r?\n/)[0]?.trim().slice(0, 200) ?? "";
}

/**
 * Parse ENIL_WEB_HTTPS: unset/"1"/"true"/"on"/"yes" -> auto,
 * "0"/"false"/"off"/"no"/"disabled" -> off, valid port -> override.
 * Unrecognized values fail closed (`enabled: false, invalid: true`).
 */
export function parseHttpsSetting(
  raw: string | undefined,
): { enabled: boolean; port?: number; invalid?: boolean } {
  const value = (raw ?? "").trim().toLowerCase();
  if (
    !value || value === "1" || value === "true" || value === "on" ||
    value === "yes"
  ) return { enabled: true };
  if (
    value === "0" || value === "false" || value === "off" || value === "no" ||
    value === "disabled"
  ) return { enabled: false };
  if (/^\d+$/.test(value)) {
    const port = Number(value);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) {
      return { enabled: true, port };
    }
  }
  return { enabled: false, invalid: true };
}

/** Extract the first valid `*.ts.net` domain from `tailscale status --json`. */
export function parseCertDomain(status: unknown): string | null {
  if (!status || typeof status !== "object" || Array.isArray(status)) {
    return null;
  }
  const domains = (status as Record<string, unknown>).CertDomains;
  if (!Array.isArray(domains)) return null;
  for (const raw of domains) {
    if (typeof raw !== "string") continue;
    const normalized = raw.trim().replace(/\.$/, "").toLowerCase();
    if (TS_DOMAIN_RE.test(normalized)) return normalized;
  }
  return null;
}

export async function discoverTailscaleCertDomain(
  run: TailscaleRunner = runTailscaleCli,
): Promise<TlsAttempt<string>> {
  const res = await run(["status", "--json"], STATUS_TIMEOUT_MS);
  if (!res.ok || !res.stdout) {
    return {
      ok: false,
      reason: firstLine(res.stderr) || "tailscale status unavailable",
    };
  }
  try {
    const domain = parseCertDomain(JSON.parse(res.stdout));
    return domain
      ? { ok: true, value: domain }
      : { ok: false, reason: "no Tailscale CertDomains enabled" };
  } catch {
    return { ok: false, reason: "invalid tailscale status JSON" };
  }
}

function looksLikePem(
  text: string,
  kind: "CERTIFICATE" | "PRIVATE KEY",
): boolean {
  const begin = kind === "CERTIFICATE"
    ? /^-----BEGIN CERTIFICATE-----\r?$/m
    : /^-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----\r?$/m;
  const end = kind === "CERTIFICATE"
    ? /^-----END CERTIFICATE-----\r?$/m
    : /^-----END (?:[A-Z0-9]+ )?PRIVATE KEY-----\r?$/m;
  return begin.test(text) && end.test(text);
}

/**
 * Fetch or renew the TLS cert and private key for `domain` into `tlsDir` using
 * atomic writes and `0600` permissions on the private key.
 */
export async function ensureTailscaleCert(
  domain: string,
  tlsDir: string,
  run: TailscaleRunner = runTailscaleCli,
): Promise<TlsAttempt<TlsMaterials>> {
  const normalized = domain.trim().replace(/\.$/, "").toLowerCase();
  if (!TS_DOMAIN_RE.test(normalized)) {
    return { ok: false, reason: "invalid Tailscale domain" };
  }
  const id = crypto.randomUUID();
  const tmpCert = `${tlsDir}/.cert-${id}.pem`;
  const tmpKey = `${tlsDir}/.key-${id}.pem`;
  const certPath = `${tlsDir}/cert.pem`;
  const keyPath = `${tlsDir}/key.pem`;
  let renamedCert = false;
  let renamedKey = false;
  try {
    await Deno.mkdir(tlsDir, { recursive: true, mode: 0o700 });
    const res = await run(
      [
        "cert",
        "--min-validity",
        CERT_MIN_VALIDITY,
        "--cert-file",
        tmpCert,
        "--key-file",
        tmpKey,
        normalized,
      ],
      CERT_TIMEOUT_MS,
    );
    if (!res.ok) {
      return {
        ok: false,
        reason: firstLine(res.stderr) || "tailscale cert failed",
      };
    }
    const [cert, key] = await Promise.all([
      Deno.readTextFile(tmpCert),
      Deno.readTextFile(tmpKey),
    ]);
    if (
      !looksLikePem(cert, "CERTIFICATE") || !looksLikePem(key, "PRIVATE KEY")
    ) {
      return { ok: false, reason: "invalid PEM certificate output" };
    }
    await Deno.chmod(tmpCert, 0o644).catch(() => {});
    await Deno.chmod(tmpKey, 0o600).catch(() => {});
    await Deno.rename(tmpCert, certPath);
    renamedCert = true;
    await Deno.rename(tmpKey, keyPath);
    renamedKey = true;
    return { ok: true, value: { domain: normalized, cert, key } };
  } catch (e) {
    return {
      ok: false,
      reason: firstLine(e instanceof Error ? e.message : String(e)) ||
        "TLS certificate setup failed",
    };
  } finally {
    if (!renamedCert) await Deno.remove(tmpCert).catch(() => {});
    if (!renamedKey) await Deno.remove(tmpKey).catch(() => {});
  }
}
