/**
 * Owner login through the local Tailscale daemon, never HTTP headers. On by
 * default for the account that owns this server's node; see TailscaleAuth.
 */
import { isIP } from "node:net";

const CACHE_MS = 15_000;
const MAX_ENTRIES = 128;
const MAX_PENDING = 8;
const LOOKUP_TIMEOUT_MS = 2_000;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Only native tailnet addresses can identify a browser; no LAN or proxy IPs. */
export function tailnetIp(address: string): string | null {
  if (isIP(address) === 4) {
    const parts = address.split(".").map(Number);
    return parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127
      ? address
      : null;
  }
  if (isIP(address) !== 6) return null;
  const normalized = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  return normalized.startsWith("fd7a:115c:a1e0:") ? normalized : null;
}

/**
 * The LoginName that owns the node at `ip`, or null. Shared, tagged and
 * unauthorized nodes have no owner here even when a user profile is present.
 */
export function ownerOf(value: unknown, ip: string): string | null {
  if (!record(value) || !record(value.Node) || !record(value.UserProfile)) {
    return null;
  }
  const node = value.Node;
  if (
    node.IsTagged === true || node.MachineAuthorized === false ||
    // tailcfg.Node.Sharer is set when another user shared this node in.
    (node.Sharer !== undefined && node.Sharer !== 0) ||
    (node.Tags !== undefined &&
      (!Array.isArray(node.Tags) || node.Tags.length !== 0))
  ) return null;
  const login = value.UserProfile.LoginName;
  if (typeof login !== "string" || !login) return null;
  const owns = Array.isArray(node.Addresses) &&
    node.Addresses.some((address: unknown) => {
      if (typeof address !== "string") return false;
      const [host, mask] = address.split("/");
      return tailnetIp(host) === ip &&
        mask === (isIP(host) === 4 ? "32" : "128");
    });
  return owns ? login : null;
}

/** Reject shared/tagged nodes even if a user profile is present. */
export function ownsAddress(
  value: unknown,
  ip: string,
  login: string,
): boolean {
  return ownerOf(value, ip) === login;
}

export interface TailscaleCliResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  /** The CLI could not be started at all (missing binary, no permission). */
  spawnFailed?: boolean;
  timedOut?: boolean;
}

export type TailscaleRunner = (
  args: string[],
  timeoutMs: number,
) => Promise<TailscaleCliResult>;

function tailscaleBinary(): string {
  return Deno.build.os === "darwin"
    ? "/Applications/Tailscale.app/Contents/MacOS/Tailscale"
    : "tailscale";
}

/** Run the local Tailscale CLI with a bounded timeout and clean reaping. */
export async function runTailscaleCli(
  args: string[],
  timeoutMs: number,
): Promise<TailscaleCliResult> {
  let child: Deno.ChildProcess;
  try {
    child = new Deno.Command(tailscaleBinary(), {
      args,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
  } catch (e) {
    return {
      ok: false,
      stdout: "",
      stderr: e instanceof Error ? e.message : String(e),
      spawnFailed: true,
    };
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      child.kill("SIGKILL");
    } catch { /* The process may already have exited. */ }
  }, timeoutMs);
  try {
    const out = await child.output();
    const decoder = new TextDecoder();
    const stderr = timedOut
      ? `timed out after ${timeoutMs}ms`
      : decoder.decode(out.stderr).trim();
    return {
      ok: !timedOut && out.success,
      stdout: out.success ? decoder.decode(out.stdout) : "",
      stderr,
      timedOut,
    };
  } catch (e) {
    return {
      ok: false,
      stdout: "",
      stderr: e instanceof Error ? e.message : String(e),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A lookup that settled without an identity and will not settle differently
 * by asking again soon: no CLI, no permission to run or query it, or an
 * answer that is not JSON. It means "use the key", not "wait".
 */
export const WHOIS_NONE = Symbol("whois-none");

/**
 * tailscaled answered but its netmap has no node at that address. For a peer
 * that means a stranger; for this daemon's own address it means Tailscale is
 * stopped or has not loaded its netmap yet, so the owner is not known yet.
 */
export const WHOIS_NOT_FOUND = Symbol("whois-not-found");

// The CLI prints client/local.ErrPeerNotFound; the raw local API body is
// "no match for IP:port".
const NOT_FOUND_RE = /peer not found|no match for IP:port/i;

// tailscaled itself is down or still starting: worth asking again shortly.
const TRANSIENT_RE =
  /not running|is tailscale running|connection refused|failed to connect|no such file or directory.*tailscaled\.sock|starting|NoState|NeedsLogin/i;

/** Classify one `tailscale whois` result for {@link whois}. */
export function whoisResult(
  res: TailscaleCliResult,
): unknown | typeof WHOIS_NONE | typeof WHOIS_NOT_FOUND | null {
  if (res.spawnFailed) return WHOIS_NONE;
  if (res.timedOut) return null;
  if (!res.ok) {
    if (TRANSIENT_RE.test(res.stderr)) return null;
    return NOT_FOUND_RE.test(res.stderr) ? WHOIS_NOT_FOUND : WHOIS_NONE;
  }
  try {
    return JSON.parse(res.stdout);
  } catch {
    return WHOIS_NONE;
  }
}

/**
 * The parsed identity, {@link WHOIS_NONE} for a lasting "cannot tell",
 * {@link WHOIS_NOT_FOUND} when the netmap has no such node, or null when the
 * local Tailscale daemon did not answer in time.
 */
export async function whois(ip: string): Promise<unknown> {
  return whoisResult(
    await runTailscaleCli(["whois", "--json", ip], LOOKUP_TIMEOUT_MS),
  );
}

/**
 * "owner": the browser's node belongs to the owner. "other": it does not, or
 * the request cannot be tied to a node. "unknown": the local Tailscale daemon
 * did not answer, so the caller must not treat the browser as signed out.
 */
export type TailscaleVerdict = "owner" | "other" | "unknown";

/** The ENIL_WEB_TAILSCALE_LOGIN value that turns keyless sign-in off. */
export const TAILSCALE_LOGIN_OFF = "off";

const OWNER_TTL_MS = 5 * 60_000;
const NO_OWNER_TTL_MS = 60_000;
const OWNER_FAILURE_COOLDOWN_MS = 2_000;

export class TailscaleAuth {
  readonly #cache = new Map<string, { until: number; allowed: boolean }>();
  readonly #pending = new Map<string, Promise<TailscaleVerdict>>();
  readonly #fixedLogin: string | null;
  readonly #selfIp: string | null;
  #owner: { login: string | null; until: number } | null = null;
  #ownerPending: Promise<string | null | undefined> | null = null;
  #ownerFailedAt = -Infinity;
  #ownerLogged = "";

  /**
   * `login` names the owner. Empty means the account that owns `selfAddress`,
   * this server's own tailnet address, looked up when first needed and again
   * after a while, because Tailscale may still be starting when the daemon
   * does. "off", or an empty login without a tailnet `selfAddress`, disables
   * keyless sign-in.
   */
  constructor(
    login: string,
    private readonly lookup: (ip: string) => Promise<unknown> = whois,
    private readonly now: () => number = Date.now,
    selfAddress?: string,
    private readonly log: (line: string) => void = () => {},
  ) {
    const trimmed = login.trim();
    this.#fixedLogin = trimmed.toLowerCase() === TAILSCALE_LOGIN_OFF
      ? null
      : trimmed;
    this.#selfIp = trimmed || !selfAddress ? null : tailnetIp(selfAddress);
  }

  get enabled(): boolean {
    return Boolean(this.#fixedLogin) || this.#selfIp !== null;
  }

  async signedIn(req: Request, remoteAddress?: string): Promise<boolean> {
    return await this.verdict(req, remoteAddress) === "owner";
  }

  async verdict(
    req: Request,
    remoteAddress?: string,
  ): Promise<TailscaleVerdict> {
    if (!this.enabled || !remoteAddress) return "other";
    const ip = tailnetIp(remoteAddress);
    if (!ip) return "other";
    // A proxy's address identifies the proxy, not the browser behind it.
    if (
      ["forwarded", "x-forwarded-for", "tailscale-user-login"].some((name) =>
        req.headers.has(name)
      )
    ) return "other";
    const cached = this.#cache.get(ip);
    if (cached && cached.until > this.now()) {
      return cached.allowed ? "owner" : "other";
    }
    const pending = this.#pending.get(ip);
    if (pending) return await pending;
    if (this.#pending.size >= MAX_PENDING) return "unknown";
    const task = this.check(ip);
    this.#pending.set(ip, task);
    try {
      return await task;
    } finally {
      this.#pending.delete(ip);
    }
  }

  /** The owner's LoginName, null when there is none, undefined when unknown. */
  private async owner(): Promise<string | null | undefined> {
    if (this.#fixedLogin) return this.#fixedLogin;
    const self = this.#selfIp;
    if (!self) return null;
    const now = this.now();
    if (this.#owner && this.#owner.until > now) return this.#owner.login;
    if (this.#ownerPending) return await this.#ownerPending;
    if (now - this.#ownerFailedAt < OWNER_FAILURE_COOLDOWN_MS) return undefined;
    const task = (async () => {
      let value: unknown = null;
      try {
        value = await this.lookup(self);
      } catch { /* Treated like no answer below. */ }
      if (
        value === null || value === undefined || value === WHOIS_NOT_FOUND
      ) {
        // No answer is not a decision: never cache it beyond the cooldown.
        // Neither is a netmap without this daemon's own node, which is what
        // a stopped or still-starting Tailscale reports.
        this.#ownerFailedAt = this.now();
        this.#logOwner("waiting for the local Tailscale daemon");
        return undefined;
      }
      // A tagged or shared server node has no owner, and a missing CLI cannot
      // name one: fail closed to the key, and ask again after a while.
      const login = value === WHOIS_NONE ? null : ownerOf(value, self);
      this.#logOwner(
        login
          ? `owner ${login}`
          : value === WHOIS_NONE
          ? "off (tailscale CLI unavailable or cannot identify this node)"
          : "off (this node is tagged or shared)",
      );
      this.#owner = {
        login,
        until: this.now() + (login ? OWNER_TTL_MS : NO_OWNER_TTL_MS),
      };
      return login;
    })();
    this.#ownerPending = task;
    try {
      return await task;
    } finally {
      this.#ownerPending = null;
    }
  }

  #logOwner(state: string): void {
    if (state === this.#ownerLogged) return;
    this.#ownerLogged = state;
    this.log(`[web] tailscale keyless sign-in: ${state}`);
  }

  private async check(ip: string): Promise<TailscaleVerdict> {
    const login = await this.owner();
    if (login === undefined) return "unknown";
    if (login === null) return "other";
    let value: unknown = null;
    try {
      value = await this.lookup(ip);
    } catch { /* A failed identity lookup never grants access. */ }
    // The connection came over the tailnet, so a missing answer means the
    // local Tailscale daemon is unwell, not that the peer is a stranger.
    if (value === null || value === undefined) return "unknown";
    const allowed = value !== WHOIS_NONE && value !== WHOIS_NOT_FOUND &&
      ownsAddress(value, ip, login);
    if (this.#cache.size >= MAX_ENTRIES) {
      const oldest = this.#cache.keys().next().value;
      if (oldest !== undefined) this.#cache.delete(oldest);
    }
    this.#cache.set(ip, { allowed, until: this.now() + CACHE_MS });
    return allowed ? "owner" : "other";
  }
}
