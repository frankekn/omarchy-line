/**
 * Socket command handlers for querying, ingesting, and adjusting local
 * redacted debug logs (`logsQuery`, `logsConfig`, `logsIngest`).
 *
 * Works before LINE login so setup, QR login, restriction halts, and early
 * upload/transport failures remain debuggable from CLI and Web UI.
 */
import { type DebugLogger, parseLogTtlMs } from "./debuglog.ts";
import type { LogLevel } from "./config.ts";
import type { Json } from "./types.ts";

const LOG_COMMANDS = new Set(["logsQuery", "logsConfig", "logsIngest"]);

function parseExactLevel(raw: unknown): LogLevel | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  return v === "debug" || v === "info" || v === "warn" || v === "error"
    ? v
    : null;
}

export function handleLogCommand(
  req: Json,
  logger: DebugLogger,
): Promise<Json> | null {
  const cmd = String(req.cmd ?? "");
  if (!LOG_COMMANDS.has(cmd)) return null;

  if (cmd === "logsQuery") {
    const level = parseExactLevel(req.level) ?? undefined;
    const source = req.source === "daemon" || req.source === "web" ||
        req.source === "all"
      ? req.source
      : "all";
    const scope = typeof req.scope === "string" ? req.scope : undefined;
    const query = typeof req.query === "string" ? req.query : undefined;
    const sinceSeq = typeof req.sinceSeq === "number" &&
        Number.isSafeInteger(req.sinceSeq) && req.sinceSeq >= 0
      ? req.sinceSeq
      : undefined;
    const sinceTs = typeof req.sinceTs === "number" &&
        Number.isFinite(req.sinceTs) && req.sinceTs > 0
      ? req.sinceTs
      : undefined;
    const limit =
      typeof req.limit === "number" && Number.isInteger(req.limit) &&
        req.limit > 0
        ? Math.min(500, req.limit)
        : 200;
    return logger.query({
      level,
      source,
      scope,
      query,
      sinceSeq,
      sinceTs,
      limit,
    }).then((data) => ({ ok: true, data }));
  }

  if (cmd === "logsConfig") {
    return (async () => {
      await logger.ready();
      if (req.reset === true) {
        if (req.ttlMs !== undefined) {
          return { ok: false, error: "ttlMs 不可與 reset 同時使用" };
        }
        return { ok: true, data: logger.resetLevel() };
      }
      if (req.level !== undefined) {
        const level = parseExactLevel(req.level);
        if (!level) {
          return { ok: false, error: "不支援的 log 等級" };
        }
        const ttl = parseLogTtlMs(req.ttlMs);
        if (!ttl.ok) {
          return { ok: false, error: "不支援的 ttlMs" };
        }
        return {
          ok: true,
          data: logger.setLevel(level, ttl.ttlMs),
        };
      }
      if (req.ttlMs !== undefined) {
        return { ok: false, error: "ttlMs 必須搭配 level 使用" };
      }
      return { ok: true, data: logger.getConfig() };
    })();
  }

  // logsIngest
  if (!Array.isArray(req.entries)) {
    return Promise.resolve({ ok: false, error: "entries 必須是陣列" });
  }
  const source = req.source === "daemon" ? "daemon" : "web";
  const result = logger.ingest(req.entries, source);
  return Promise.resolve({ ok: true, data: result });
}
