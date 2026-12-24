#!/usr/bin/env -S deno run --allow-read --allow-write --allow-net --allow-env
/**
 * JSON CLI for AI agents and operators to inspect and control multi-profile
 * enil daemons.
 *
 * Environment guardrails:
 *   ENIL_PROFILE=<name>       default profile when --profile is omitted
 *   ENIL_LOCK_PROFILE=<name>  hard-lock to one profile (refuses overrides)
 *   ENIL_READONLY=1           block all mutating commands (send, drafts, profile edits, etc.)
 *   ENIL_AGENT_DRAFT_ONLY=1   refuse direct sends/approvals; allow draft suggestions
 *   ENIL_ALLOW_CHATS=<mids>   comma-separated chat mid allowlist for sends & drafts
 *   ENIL_AGENT_RATE_LIMIT=<N> max outbound sends per minute (0 = unlimited)
 *
 * Usage:
 *   enil-ctl.ts profiles [list|add <name>|remove <name> [--purge]|start <name>|stop <name>]
 *   enil-ctl.ts [--profile <name>] state | login
 *   enil-ctl.ts [--profile <name>] chats [--unread] [--query <text>] [--limit <N>]
 *   enil-ctl.ts [--profile <name>] history <chat> [--limit N] [--before ID [--refresh]]
 *   enil-ctl.ts [--profile <name>] search [query] [--chat <mid>] [--from <mid>] [--type <TYPE>] [--since <ms>] [--before <ms>] [--media] [--limit <N>]
 *   enil-ctl.ts [--profile <name>] events [--since <seq>] [--chat <mid>] [--kinds <k1,k2>] [--limit <N>]
 *   enil-ctl.ts [--profile <name>] watch [--since <seq>] [--chat <mid>] [--kinds <k1,k2>] [--limit <N>] [--mention-only] [--include-chats] [--webhook <local-url>]
 *   enil-ctl.ts [--profile <name>] drafts [list [--chat <mid>]|set <chat> <text> [--reply <id>]|clear <chat>|suggest <chat> <text> [--reply <id>] [--note <note>] [--by <name>]|dismiss <chat> <draftId>|approve <chat> <draftId> [--text <override>] [--reply <id>]]
 *   enil-ctl.ts [--profile <name>] recalled [--chat <mid>] [--id <messageId>] [--limit <N>]
 *   enil-ctl.ts [--profile <name>] send <chat> <text>
 *   enil-ctl.ts [--profile <name>] reply <chat> <messageId> <text>
 *   enil-ctl.ts [--profile <name>] send-file <chat> <path>
 *   enil-ctl.ts [--profile <name>] download <chat> <messageId>
 *   enil-ctl.ts [--profile <name>] albums <chat> [--refresh] [--cursor <cursor>]
 *   enil-ctl.ts [--profile <name>] album-photos <chat> <albumId> [--cursor <cursor>] [--limit <N>]
 *   enil-ctl.ts [--profile <name>] album-photo <chat> <albumId> <oid> [--video]
 *   enil-ctl.ts [--profile <name>] delete-message <chat> <messageId>
 *   enil-ctl.ts [--profile <name>] delete-chat <chat>
 *   enil-ctl.ts [--profile <name>] categories
 *   enil-ctl.ts [--profile <name>] set-category <chat> [name]
 *   enil-ctl.ts [--profile <name>] phone-notifications [on|off]
 *   enil-ctl.ts [--profile <name>] logs [--level <debug|info|warn|error>] [--source <all|daemon|web>] [--scope <name>] [--query <text>] [--since <seq>] [--limit <N>] [--plain]
 *   enil-ctl.ts [--profile <name>] logs level [debug|info|warn|error|reset] [--ttl <minutes>]
 *   enil-ctl.ts [--profile <name>] logs export [--level <debug|info|warn|error>] [--source <all|daemon|web>] [--scope <name>] [--query <text>] [--limit <N>]
 *   enil-ctl.ts [--profile <name>] raw '<json>'
 */
import {
  assertCanDraft,
  assertCanSend,
  assertCanUseRaw,
  assertWritable,
  baseStateDir,
  createSendRateLimiter,
  defaultSockPath,
  filterCategoriesReply,
  filterProfilesReply,
  isMentioningMe,
  listChatsLocal,
  MEDIA_COMMAND_TIMEOUT_MS,
  policyFromEnv,
  profilePaths,
  rateLimitStatePath,
  resolveProfile,
  type SendRateLimiter,
  sendSocketCommand,
  shouldRefundSendQuota,
  subscribeSocketEvents,
  validateLocalWebhookUrl,
} from "./ctl-core.ts";

function parseArgs(argv: string[]): {
  requestedProfile: string | undefined;
  rest: string[];
} {
  let requestedProfile: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--profile" || arg === "-p") {
      requestedProfile = argv[++i] ?? "";
    } else if (arg.startsWith("--profile=")) {
      requestedProfile = arg.slice("--profile=".length);
    } else {
      rest.push(arg);
    }
  }
  return { requestedProfile, rest };
}

function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

async function runSocket(
  sockPath: string,
  payload: Record<string, unknown>,
  opts?: {
    timeoutMs?: number;
    transform?: (res: Record<string, unknown>) => Record<string, unknown>;
    rateLimit?: { limiter: SendRateLimiter; action: string };
  },
): Promise<never> {
  const exec = () => sendSocketCommand(sockPath, payload, opts?.timeoutMs);
  const raw = opts?.rateLimit
    ? await opts.rateLimit.limiter.withQuota(
      opts.rateLimit.action,
      exec,
      shouldRefundSendQuota,
    )
    : await exec();
  const res = opts?.transform ? opts.transform(raw) : raw;
  printJson(res);
  Deno.exit(res.ok ? 0 : 1);
}

function parseEventArgs(args: string[]): {
  sinceSeq: number;
  chat?: string;
  kinds?: string[];
  limit?: number;
  mentionOnly: boolean;
  includeChats: boolean;
  webhook?: string;
} {
  let sinceSeq = 0;
  let chat: string | undefined;
  let kinds: string[] | undefined;
  let limit: number | undefined;
  let mentionOnly = false;
  let includeChats = false;
  let webhook: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--since") {
      const parsed = Number(args[++i]);
      if (Number.isSafeInteger(parsed) && parsed >= 0) sinceSeq = parsed;
    } else if (arg === "--chat") {
      chat = args[++i] ?? "";
    } else if (arg === "--kinds") {
      kinds = (args[++i] ?? "")
        .split(",")
        .map((k) => k.trim())
        .filter(Boolean);
    } else if (arg === "--limit" || arg === "-n") {
      const parsed = Number(args[++i]);
      if (Number.isInteger(parsed) && parsed > 0) limit = parsed;
    } else if (arg === "--mention-only") {
      mentionOnly = true;
    } else if (arg === "--include-chats") {
      includeChats = true;
    } else if (arg === "--webhook") {
      webhook = args[++i] ?? "";
    }
  }
  return {
    sinceSeq,
    chat,
    kinds,
    limit,
    mentionOnly,
    includeChats,
    webhook,
  };
}

async function readMyMid(statePath: string): Promise<string> {
  try {
    const raw = JSON.parse(await Deno.readTextFile(statePath)) as {
      me?: { mid?: unknown };
    };
    return typeof raw?.me?.mid === "string" ? raw.me.mid : "";
  } catch {
    return "";
  }
}

async function main(): Promise<void> {
  const { requestedProfile, rest } = parseArgs(Deno.args);
  const cmd = rest[0] ?? "";
  const policy = policyFromEnv();
  const base = baseStateDir();
  const defaultSock = defaultSockPath(base);

  if (!cmd || cmd === "-h" || cmd === "--help") {
    console.error(
      "Usage: enil [--profile <name>] <profiles|state|chats|categories|history|search|events|watch|logs|drafts|recalled|albums|album-photos|album-photo|send|reply|send-file|download|delete-message|delete-chat|set-category|phone-notifications|login|raw> ...",
    );
    Deno.exit(cmd ? 0 : 2);
  }

  if (cmd === "profiles") {
    const sub = rest[1] ?? "list";
    if (sub === "list") {
      await runSocket(
        defaultSock,
        { cmd: "profilesList" },
        { transform: (res) => filterProfilesReply(policy, res) },
      );
    }
    assertCanSend(policy, `profiles ${sub}`);
    if (policy.lockedProfile) {
      throw new Error(
        `Profile management disabled while ENIL_LOCK_PROFILE="${policy.lockedProfile}"`,
      );
    }
    if (sub === "add") {
      await runSocket(defaultSock, { cmd: "profilesAdd", name: rest[2] ?? "" });
    }
    if (sub === "remove") {
      await runSocket(defaultSock, {
        cmd: "profilesRemove",
        name: rest[2] ?? "",
        purge: rest.includes("--purge"),
      });
    }
    if (sub === "start" || sub === "stop") {
      await runSocket(defaultSock, {
        cmd: sub === "start" ? "profilesStart" : "profilesStop",
        name: rest[2] ?? "",
      });
    }
    console.error(`Unknown profiles subcommand: ${sub}`);
    Deno.exit(2);
  }

  const profile = resolveProfile(
    requestedProfile,
    policy,
    Deno.env.get("ENIL_PROFILE"),
  );
  const { sock, statePath } = profilePaths(base, profile);
  const rateLimiter = createSendRateLimiter(
    policy.rateLimitPerMin,
    () => Date.now(),
    { statePath: rateLimitStatePath(base, profile) },
  );

  if (cmd === "state") {
    printJson(JSON.parse(await Deno.readTextFile(statePath)));
    return;
  }
  if (cmd === "chats") {
    let unreadOnly = false;
    let query = "";
    let limit = 50;
    for (let i = 1; i < rest.length; i++) {
      if (rest[i] === "--unread") unreadOnly = true;
      else if (rest[i] === "--query" || rest[i] === "-q") {
        query = rest[++i] ?? "";
      } else if (rest[i] === "--limit" || rest[i] === "-n") {
        const parsed = Number(rest[++i]);
        if (Number.isInteger(parsed) && parsed >= 0) limit = parsed;
      }
    }
    printJson(
      await listChatsLocal(base, profile, { unreadOnly, query, limit }),
    );
    return;
  }
  if (cmd === "history") {
    const chat = rest[1] ?? "";
    const payload: Record<string, unknown> = {
      cmd: "history",
      chat,
      markRead: false,
    };
    for (let i = 2; i < rest.length; i++) {
      if (rest[i] === "--limit" || rest[i] === "-n") {
        payload.count = Number(rest[++i]);
      } else if (rest[i] === "--before") {
        payload.before = rest[++i];
      } else if (rest[i] === "--refresh") {
        payload.refresh = true;
      }
    }
    await runSocket(sock, payload);
  }
  if (cmd === "search") {
    const payload: Record<string, unknown> = { cmd: "search" };
    let queryPositional = "";
    for (let i = 1; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "--query" || arg === "-q") {
        payload.q = rest[++i] ?? "";
      } else if (arg === "--chat") {
        payload.chat = rest[++i] ?? "";
      } else if (arg === "--from") {
        payload.from = rest[++i] ?? "";
      } else if (arg === "--type") {
        payload.contentType = rest[++i] ?? "";
      } else if (arg === "--since") {
        payload.since = Number(rest[++i]);
      } else if (arg === "--before") {
        payload.before = Number(rest[++i]);
      } else if (arg === "--media") {
        payload.hasMedia = true;
      } else if (arg === "--limit" || arg === "-n") {
        payload.limit = Number(rest[++i]);
      } else if (!arg.startsWith("-") && !queryPositional && !payload.q) {
        queryPositional = arg;
      }
    }
    if (!payload.q && queryPositional) payload.q = queryPositional;
    await runSocket(sock, payload);
  }
  if (cmd === "events") {
    const parsed = parseEventArgs(rest.slice(1));
    const payload: Record<string, unknown> = {
      cmd: "events",
      sinceSeq: parsed.sinceSeq,
    };
    if (parsed.chat) payload.chat = parsed.chat;
    if (parsed.kinds?.length) payload.kinds = parsed.kinds;
    if (parsed.limit !== undefined) payload.limit = parsed.limit;
    await runSocket(sock, payload);
  }
  if (cmd === "watch") {
    const parsed = parseEventArgs(rest.slice(1));
    const webhookUrl = parsed.webhook
      ? validateLocalWebhookUrl(parsed.webhook)
      : null;
    const myMid = parsed.mentionOnly ? await readMyMid(statePath) : "";
    const kinds = parsed.kinds?.length
      ? parsed.kinds
      : parsed.mentionOnly
      ? ["message"]
      : undefined;
    const ctrl = new AbortController();
    const stop = () => ctrl.abort();
    Deno.addSignalListener("SIGINT", stop);
    Deno.addSignalListener("SIGTERM", stop);
    try {
      await subscribeSocketEvents(
        sock,
        {
          sinceSeq: parsed.sinceSeq,
          limit: parsed.limit,
          chat: parsed.chat,
          kinds,
          includeChats: parsed.includeChats,
        },
        async (frame) => {
          if (parsed.mentionOnly) {
            if (!("event" in frame) || !isMentioningMe(frame.event, myMid)) {
              return;
            }
          }
          const line = JSON.stringify(frame);
          console.log(line);
          if (webhookUrl) {
            try {
              await fetch(webhookUrl, {
                method: "POST",
                redirect: "manual",
                headers: { "content-type": "application/json" },
                body: line,
                signal: AbortSignal.timeout(5_000),
              });
            } catch (e) {
              console.error(
                "[watch] webhook failed:",
                e instanceof Error ? e.message : String(e),
              );
            }
          }
        },
        ctrl.signal,
      );
    } finally {
      try {
        Deno.removeSignalListener("SIGINT", stop);
        Deno.removeSignalListener("SIGTERM", stop);
      } catch { /* ignored */ }
    }
    return;
  }
  if (cmd === "drafts") {
    const sub = rest[1] ?? "list";
    if (sub === "list") {
      const payload: Record<string, unknown> = { cmd: "draftsList" };
      for (let i = 2; i < rest.length; i++) {
        if (rest[i] === "--chat") payload.chat = rest[++i] ?? "";
      }
      await runSocket(sock, payload);
    }
    if (sub === "set") {
      const chat = rest[2] ?? "";
      assertCanDraft(policy, "drafts set", chat);
      let replyTo: string | undefined;
      const textParts: string[] = [];
      for (let i = 3; i < rest.length; i++) {
        if (rest[i] === "--reply") replyTo = rest[++i] ?? "";
        else textParts.push(rest[i]);
      }
      await runSocket(sock, {
        cmd: "draftSet",
        chat,
        text: textParts.join(" "),
        ...(replyTo ? { replyTo } : {}),
        source: "agent",
      });
    }
    if (sub === "clear") {
      const chat = rest[2] ?? "";
      assertCanDraft(policy, "drafts clear", chat);
      await runSocket(sock, { cmd: "draftClear", chat });
    }
    if (sub === "suggest") {
      const chat = rest[2] ?? "";
      assertCanDraft(policy, "drafts suggest", chat);
      let replyTo: string | undefined;
      let note: string | undefined;
      let by: string | undefined;
      const textParts: string[] = [];
      for (let i = 3; i < rest.length; i++) {
        if (rest[i] === "--reply") replyTo = rest[++i] ?? "";
        else if (rest[i] === "--note") note = rest[++i] ?? "";
        else if (rest[i] === "--by") by = rest[++i] ?? "";
        else textParts.push(rest[i]);
      }
      await runSocket(sock, {
        cmd: "draftSuggest",
        chat,
        text: textParts.join(" "),
        ...(replyTo ? { replyTo } : {}),
        ...(note ? { note } : {}),
        by: by ?? "agent",
      });
    }
    if (sub === "dismiss") {
      const chat = rest[2] ?? "";
      const draftId = rest[3] ?? "";
      assertCanDraft(policy, "drafts dismiss", chat);
      await runSocket(sock, {
        cmd: "draftDismiss",
        chat,
        draftId,
      });
    }
    if (sub === "approve") {
      const chat = rest[2] ?? "";
      const draftId = rest[3] ?? "";
      assertCanSend(policy, "drafts approve", chat);
      let textOverride: string | undefined;
      let replyTo: string | undefined;
      for (let i = 4; i < rest.length; i++) {
        if (rest[i] === "--text") textOverride = rest[++i] ?? "";
        else if (rest[i] === "--reply") replyTo = rest[++i] ?? "";
      }
      await runSocket(
        sock,
        {
          cmd: "draftApprove",
          chat,
          draftId,
          ...(textOverride !== undefined ? { text: textOverride } : {}),
          ...(replyTo !== undefined ? { replyTo } : {}),
        },
        { rateLimit: { limiter: rateLimiter, action: "drafts approve" } },
      );
    }
    console.error(`Unknown drafts subcommand: ${sub}`);
    Deno.exit(2);
  }
  if (cmd === "recalled") {
    const payload: Record<string, unknown> = { cmd: "recalled" };
    for (let i = 1; i < rest.length; i++) {
      if (rest[i] === "--chat") payload.chat = rest[++i] ?? "";
      else if (rest[i] === "--id") payload.messageId = rest[++i] ?? "";
      else if (rest[i] === "--limit" || rest[i] === "-n") {
        payload.limit = Number(rest[++i]);
      }
    }
    await runSocket(sock, payload);
  }
  if (cmd === "send") {
    const chat = rest[1] ?? "";
    assertCanSend(policy, "send", chat);
    const text = rest.slice(2).join(" ");
    await runSocket(
      sock,
      { cmd: "send", chat, text },
      { rateLimit: { limiter: rateLimiter, action: "send" } },
    );
  }
  if (cmd === "reply") {
    const chat = rest[1] ?? "";
    assertCanSend(policy, "reply", chat);
    const replyTo = rest[2] ?? "";
    const text = rest.slice(3).join(" ");
    await runSocket(
      sock,
      {
        cmd: "reply",
        chat,
        replyTo,
        text,
      },
      { rateLimit: { limiter: rateLimiter, action: "reply" } },
    );
  }
  if (cmd === "send-file") {
    const chat = rest[1] ?? "";
    assertCanSend(policy, "send-file", chat);
    const path = rest[2] ?? "";
    await runSocket(
      sock,
      { cmd: "sendFile", chat, path },
      {
        timeoutMs: MEDIA_COMMAND_TIMEOUT_MS,
        rateLimit: { limiter: rateLimiter, action: "send-file" },
      },
    );
  }
  if (cmd === "download") {
    const chat = rest[1] ?? "";
    const messageId = rest[2] ?? "";
    await runSocket(
      sock,
      { cmd: "download", chat, messageId },
      { timeoutMs: MEDIA_COMMAND_TIMEOUT_MS },
    );
  }
  if (cmd === "albums") {
    const chat = rest[1] ?? "";
    const payload: Record<string, unknown> = { cmd: "albumsList", chat };
    for (let i = 2; i < rest.length; i++) {
      if (rest[i] === "--refresh") payload.refresh = true;
      else if (rest[i] === "--cursor") payload.cursor = rest[++i] ?? "";
    }
    await runSocket(sock, payload);
  }
  if (cmd === "album-photos") {
    const chat = rest[1] ?? "";
    const albumId = rest[2] ?? "";
    const payload: Record<string, unknown> = {
      cmd: "albumPhotos",
      chat,
      albumId,
    };
    for (let i = 3; i < rest.length; i++) {
      if (rest[i] === "--cursor") payload.cursor = rest[++i] ?? "";
      else if (rest[i] === "--limit" || rest[i] === "-n") {
        payload.limit = Number(rest[++i]);
      }
    }
    await runSocket(sock, payload);
  }
  if (cmd === "album-photo") {
    const chat = rest[1] ?? "";
    const albumId = rest[2] ?? "";
    const oid = rest[3] ?? "";
    const sid = rest.includes("--video") ? "v" : "a";
    await runSocket(
      sock,
      { cmd: "albumPhoto", chat, albumId, oid, sid },
      { timeoutMs: MEDIA_COMMAND_TIMEOUT_MS },
    );
  }
  if (cmd === "delete-message") {
    const chat = rest[1] ?? "";
    assertCanSend(policy, "delete-message", chat);
    const messageId = rest[2] ?? "";
    await runSocket(sock, {
      cmd: "deleteMessage",
      chat,
      messageId,
    });
  }
  if (cmd === "delete-chat") {
    const chat = rest[1] ?? "";
    assertCanSend(policy, "delete-chat", chat);
    await runSocket(sock, {
      cmd: "deleteChat",
      chat,
    });
  }
  if (cmd === "categories") {
    await runSocket(
      sock,
      { cmd: "categories" },
      { transform: (res) => filterCategoriesReply(policy, res) },
    );
  }
  if (cmd === "set-category") {
    const chat = rest[1] ?? "";
    assertCanSend(policy, "set-category", chat);
    const payload: Record<string, unknown> = { cmd: "setCategory", chat };
    const name = rest[2] ?? "";
    if (name.trim()) payload.category = name;
    await runSocket(sock, payload);
  }
  if (cmd === "phone-notifications") {
    const wanted = rest[1];
    if (wanted === undefined) {
      await runSocket(sock, { cmd: "phoneNotifications" });
    }
    assertCanSend(policy, "phone-notifications", "");
    if (wanted !== "on" && wanted !== "off") {
      console.error("Usage: phone-notifications [on|off]");
      Deno.exit(2);
    }
    await runSocket(
      sock,
      {
        cmd: "setPhoneNotifications",
        silencedWhileConnected: wanted === "off",
      },
      { timeoutMs: 120_000 },
    );
  }
  if (cmd === "logs") {
    const sub = rest[1] ?? "";
    if (sub === "level") {
      const target = rest[2] ?? "";
      if (!target) await runSocket(sock, { cmd: "logsConfig" });
      assertWritable(policy, "logs level");
      const ttlIdx = rest.indexOf("--ttl");
      let ttlMs: number | undefined;
      if (ttlIdx >= 0) {
        if (target === "reset") {
          console.error("--ttl cannot be combined with reset");
          Deno.exit(2);
        }
        const rawTtl = rest[ttlIdx + 1];
        const ttlMin = rawTtl !== undefined && rawTtl !== ""
          ? Number(rawTtl)
          : NaN;
        const rawMs = ttlMin * 60_000;
        if (
          !Number.isFinite(ttlMin) ||
          !Number.isFinite(rawMs) ||
          rawMs < 1 ||
          rawMs > 86_400_000
        ) {
          console.error("Invalid --ttl minutes");
          Deno.exit(2);
        }
        ttlMs = Math.round(rawMs);
      }
      if (target === "reset") {
        await runSocket(sock, { cmd: "logsConfig", reset: true });
      }
      await runSocket(sock, {
        cmd: "logsConfig",
        level: target,
        ...(ttlMs !== undefined ? { ttlMs } : {}),
      });
    }
    const isExport = sub === "export";
    const startIdx = isExport ? 2 : 1;
    const payload: Record<string, unknown> = {
      cmd: "logsQuery",
      ...(isExport ? { limit: 500 } : {}),
    };
    let plain = false;
    for (let i = startIdx; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "--level") payload.level = rest[++i] ?? "";
      else if (arg === "--source") payload.source = rest[++i] ?? "";
      else if (arg === "--scope") payload.scope = rest[++i] ?? "";
      else if (arg === "--query" || arg === "-q") {
        payload.query = rest[++i] ?? "";
      } else if (arg === "--since") {
        const raw = rest[++i];
        const parsed = raw !== undefined && /^\d+$/.test(raw.trim())
          ? Number(raw.trim())
          : NaN;
        if (!Number.isSafeInteger(parsed) || parsed < 0) {
          console.error("Invalid --since seq");
          Deno.exit(2);
        }
        payload.sinceSeq = parsed;
      } else if (arg === "--limit" || arg === "-n") {
        const raw = rest[++i];
        const parsed = raw !== undefined && /^\d+$/.test(raw.trim())
          ? Number(raw.trim())
          : NaN;
        if (!Number.isSafeInteger(parsed) || parsed <= 0) {
          console.error("Invalid --limit count");
          Deno.exit(2);
        }
        payload.limit = parsed;
      } else if (arg === "--plain") plain = true;
    }
    const res = await sendSocketCommand(sock, payload);
    if (!res.ok) {
      printJson(res);
      Deno.exit(1);
    }
    const data = res.data && typeof res.data === "object"
      ? res.data as Record<string, unknown>
      : {};
    if (isExport) {
      const entries = Array.isArray(data.entries) ? data.entries : [];
      printJson({
        format: "enil-debug-v1",
        exportedAt: new Date().toISOString(),
        profile,
        ...data,
        count: entries.length,
      });
      Deno.exit(0);
    }
    if (plain) {
      const entries = Array.isArray(data.entries) ? data.entries : [];
      for (const item of entries) {
        const rec = item as Record<string, unknown>;
        const extra = rec.data && typeof rec.data === "object"
          ? ` ${JSON.stringify(rec.data)}`
          : "";
        console.log(
          `${rec.iso ?? ""} [${String(rec.level ?? "info").toUpperCase()}] [${
            rec.source ?? "daemon"
          }:${rec.scope ?? "general"}] ${rec.msg ?? ""}${extra}`,
        );
      }
      Deno.exit(0);
    }
    printJson(res);
    Deno.exit(0);
  }
  if (cmd === "login") {
    assertCanSend(policy, "login");
    await runSocket(sock, { cmd: "login" });
  }
  if (cmd === "raw") {
    assertCanUseRaw(policy);
    const raw = JSON.parse(rest[1] ?? "{}") as Record<string, unknown>;
    await runSocket(sock, raw);
  }

  console.error(`Unknown command: ${cmd}`);
  Deno.exit(2);
}

if (import.meta.main) await main();
