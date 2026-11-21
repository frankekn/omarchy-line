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
 * Dependency direction: a leaf; imports nothing from the daemon.
 */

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

export type TailscaleRunner = (
  args: string[],
  timeoutMs: number,
) => Promise<{ ok: boolean; stdout: string }>;

function tailscaleBinary(): string {
  return Deno.build.os === "darwin"
    ? "/Applications/Tailscale.app/Contents/MacOS/Tailscale"
    : "tailscale";
}

export async function runTailscaleCli(
  args: string[],
  timeoutMs: number,
): Promise<{ ok: boolean; stdout: string }> {
  let child: Deno.ChildProcess;
  try {
    child = new Deno.Command(tailscaleBinary(), {
      args,
      stdin: "null",
      stdout: "piped",
      stderr: "null",
    }).spawn();
  } catch {
    return { ok: false, stdout: "" };
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      child.kill("SIGKILL");
    } catch { /* already exited */ }
  }, timeoutMs);
  try {
    const out = await child.output();
    return {
      ok: !timedOut && out.success,
      stdout: out.success ? new TextDecoder().decode(out.stdout) : "",
    };
  } catch {
    return { ok: false, stdout: "" };
  } finally {
    clearTimeout(timer);
  }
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
): Promise<string | null> {
  const res = await run(["status", "--json"], STATUS_TIMEOUT_MS);
  if (!res.ok || !res.stdout) return null;
  try {
    return parseCertDomain(JSON.parse(res.stdout));
  } catch {
    return null;
  }
}

function looksLikePem(text: string, marker: string): boolean {
  return text.includes(`-----BEGIN ${marker}`) &&
    text.includes(`-----END ${marker}`);
}

/**
 * Fetch or renew the TLS cert and private key for `domain` into `tlsDir` using
 * atomic writes and `0600` permissions on the private key.
 */
export async function ensureTailscaleCert(
  domain: string,
  tlsDir: string,
  run: TailscaleRunner = runTailscaleCli,
): Promise<TlsMaterials | null> {
  const normalized = domain.trim().replace(/\.$/, "").toLowerCase();
  if (!TS_DOMAIN_RE.test(normalized)) return null;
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
    if (!res.ok) return null;
    const [cert, key] = await Promise.all([
      Deno.readTextFile(tmpCert),
      Deno.readTextFile(tmpKey),
    ]);
    if (
      !looksLikePem(cert, "CERTIFICATE") || !looksLikePem(key, "PRIVATE KEY")
    ) {
      return null;
    }
    await Deno.chmod(tmpCert, 0o644).catch(() => {});
    await Deno.chmod(tmpKey, 0o600).catch(() => {});
    await Deno.rename(tmpCert, certPath);
    renamedCert = true;
    await Deno.rename(tmpKey, keyPath);
    renamedKey = true;
    return { domain: normalized, cert, key };
  } catch {
    return null;
  } finally {
    if (!renamedCert) await Deno.remove(tmpCert).catch(() => {});
    if (!renamedKey) await Deno.remove(tmpKey).catch(() => {});
  }
}
