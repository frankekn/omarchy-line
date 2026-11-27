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
 *   enil-ctl.ts [--profile <name>] history <chat> [--limit N] [--before ID]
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
 *   enil-ctl.ts [--profile <name>] raw '<json>'
 */
import {
  assertCanDraft,
  assertCanSend,
  assertCanUseRaw,
  baseStateDir,
  createSendRateLimiter,
  defaultSockPath,
  filterCategoriesReply,
  isMentioningMe,
  listChatsLocal,
  policyFromEnv,
  profilePaths,
  rateLimitStatePath,
  resolveProfile,
  sendSocketCommand,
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
      "Usage: enil [--profile <name>] <profiles|state|chats|categories|history|search|events|watch|drafts|recalled|albums|album-photos|album-photo|send|reply|send-file|download|delete-message|delete-chat|set-category|login|raw> ...",
    );
    Deno.exit(cmd ? 0 : 2);
  }

  if (cmd === "profiles") {
    const sub = rest[1] ?? "list";
    if (sub === "list") {
      const res = await sendSocketCommand(defaultSock, { cmd: "profilesList" });
      if (
        policy.lockedProfile && res.ok && res.data &&
        typeof res.data === "object"
      ) {
        const data = res.data as { profiles?: { name?: string }[] };
        if (Array.isArray(data.profiles)) {
          data.profiles = data.profiles.filter((p) =>
            p.name === policy.lockedProfile
          );
        }
      }
      printJson(res);
      Deno.exit(res.ok ? 0 : 1);
    }
    assertCanSend(policy, `profiles ${sub}`);
    if (policy.lockedProfile) {
      throw new Error(
        `Profile management disabled while ENIL_LOCK_PROFILE="${policy.lockedProfile}"`,
      );
    }
    if (sub === "add") {
      const name = rest[2] ?? "";
      const res = await sendSocketCommand(defaultSock, {
        cmd: "profilesAdd",
        name,
      });
      printJson(res);
      Deno.exit(res.ok ? 0 : 1);
    }
    if (sub === "remove") {
      const name = rest[2] ?? "";
      const purge = rest.includes("--purge");
      const res = await sendSocketCommand(defaultSock, {
        cmd: "profilesRemove",
        name,
        purge,
      });
      printJson(res);
      Deno.exit(res.ok ? 0 : 1);
    }
    if (sub === "start" || sub === "stop") {
      const name = rest[2] ?? "";
      const res = await sendSocketCommand(defaultSock, {
        cmd: sub === "start" ? "profilesStart" : "profilesStop",
        name,
      });
      printJson(res);
      Deno.exit(res.ok ? 0 : 1);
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
      }
    }
    const res = await sendSocketCommand(sock, payload);
    printJson(res);
    Deno.exit(res.ok ? 0 : 1);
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
    const res = await sendSocketCommand(sock, payload);
    printJson(res);
    Deno.exit(res.ok ? 0 : 1);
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
    const res = await sendSocketCommand(sock, payload);
    printJson(res);
    Deno.exit(res.ok ? 0 : 1);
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
      const res = await sendSocketCommand(sock, payload);
      printJson(res);
      Deno.exit(res.ok ? 0 : 1);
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
      const res = await sendSocketCommand(sock, {
        cmd: "draftSet",
        chat,
        text: textParts.join(" "),
        ...(replyTo ? { replyTo } : {}),
        source: "agent",
      });
      printJson(res);
      Deno.exit(res.ok ? 0 : 1);
    }
    if (sub === "clear") {
      const chat = rest[2] ?? "";
      assertCanDraft(policy, "drafts clear", chat);
      const res = await sendSocketCommand(sock, { cmd: "draftClear", chat });
      printJson(res);
      Deno.exit(res.ok ? 0 : 1);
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
      const res = await sendSocketCommand(sock, {
        cmd: "draftSuggest",
        chat,
        text: textParts.join(" "),
        ...(replyTo ? { replyTo } : {}),
        ...(note ? { note } : {}),
        by: by ?? "agent",
      });
      printJson(res);
      Deno.exit(res.ok ? 0 : 1);
    }
    if (sub === "dismiss") {
      const chat = rest[2] ?? "";
      const draftId = rest[3] ?? "";
      assertCanDraft(policy, "drafts dismiss", chat);
      const res = await sendSocketCommand(sock, {
        cmd: "draftDismiss",
        chat,
        draftId,
      });
      printJson(res);
      Deno.exit(res.ok ? 0 : 1);
    }
    if (sub === "approve") {
      const chat = rest[2] ?? "";
      const draftId = rest[3] ?? "";
      assertCanSend(policy, "drafts approve", chat);
      rateLimiter.consume("drafts approve");
      let textOverride: string | undefined;
      let replyTo: string | undefined;
      for (let i = 4; i < rest.length; i++) {
        if (rest[i] === "--text") textOverride = rest[++i] ?? "";
        else if (rest[i] === "--reply") replyTo = rest[++i] ?? "";
      }
      const res = await sendSocketCommand(sock, {
        cmd: "draftApprove",
        chat,
        draftId,
        ...(textOverride !== undefined ? { text: textOverride } : {}),
        ...(replyTo !== undefined ? { replyTo } : {}),
      });
      printJson(res);
      Deno.exit(res.ok ? 0 : 1);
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
    const res = await sendSocketCommand(sock, payload);
    printJson(res);
    Deno.exit(res.ok ? 0 : 1);
  }
  if (cmd === "send") {
    const chat = rest[1] ?? "";
    assertCanSend(policy, "send", chat);
    rateLimiter.consume("send");
    const text = rest.slice(2).join(" ");
    const res = await sendSocketCommand(sock, { cmd: "send", chat, text });
    printJson(res);
    Deno.exit(res.ok ? 0 : 1);
  }
  if (cmd === "reply") {
    const chat = rest[1] ?? "";
    assertCanSend(policy, "reply", chat);
    rateLimiter.consume("reply");
    const replyTo = rest[2] ?? "";
    const text = rest.slice(3).join(" ");
    const res = await sendSocketCommand(sock, {
      cmd: "reply",
      chat,
      replyTo,
      text,
    });
    printJson(res);
    Deno.exit(res.ok ? 0 : 1);
  }
  if (cmd === "send-file") {
    const chat = rest[1] ?? "";
    assertCanSend(policy, "send-file", chat);
    rateLimiter.consume("send-file");
    const path = rest[2] ?? "";
    const res = await sendSocketCommand(
      sock,
      { cmd: "sendFile", chat, path },
      180_000,
    );
    printJson(res);
    Deno.exit(res.ok ? 0 : 1);
  }
  if (cmd === "download") {
    const chat = rest[1] ?? "";
    const messageId = rest[2] ?? "";
    const res = await sendSocketCommand(
      sock,
      { cmd: "download", chat, messageId },
      180_000,
    );
    printJson(res);
    Deno.exit(res.ok ? 0 : 1);
  }
  if (cmd === "albums") {
    const chat = rest[1] ?? "";
    const payload: Record<string, unknown> = { cmd: "albumsList", chat };
    for (let i = 2; i < rest.length; i++) {
      if (rest[i] === "--refresh") payload.refresh = true;
      else if (rest[i] === "--cursor") payload.cursor = rest[++i] ?? "";
    }
    const res = await sendSocketCommand(sock, payload);
    printJson(res);
    Deno.exit(res.ok ? 0 : 1);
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
    const res = await sendSocketCommand(sock, payload);
    printJson(res);
    Deno.exit(res.ok ? 0 : 1);
  }
  if (cmd === "album-photo") {
    const chat = rest[1] ?? "";
    const albumId = rest[2] ?? "";
    const oid = rest[3] ?? "";
    const sid = rest.includes("--video") ? "v" : "a";
    const res = await sendSocketCommand(
      sock,
      { cmd: "albumPhoto", chat, albumId, oid, sid },
      180_000,
    );
    printJson(res);
    Deno.exit(res.ok ? 0 : 1);
  }
  if (cmd === "delete-message") {
    const chat = rest[1] ?? "";
    assertCanSend(policy, "delete-message", chat);
    const messageId = rest[2] ?? "";
    const res = await sendSocketCommand(sock, {
      cmd: "deleteMessage",
      chat,
      messageId,
    });
    printJson(res);
    Deno.exit(res.ok ? 0 : 1);
  }
  if (cmd === "delete-chat") {
    const chat = rest[1] ?? "";
    assertCanSend(policy, "delete-chat", chat);
    const res = await sendSocketCommand(sock, {
      cmd: "deleteChat",
      chat,
    });
    printJson(res);
    Deno.exit(res.ok ? 0 : 1);
  }
  if (cmd === "categories") {
    printJson(
      filterCategoriesReply(
        policy,
        await sendSocketCommand(sock, { cmd: "categories" }),
      ),
    );
    return;
  }
  if (cmd === "set-category") {
    const chat = rest[1] ?? "";
    assertCanSend(policy, "set-category", chat);
    const payload: Record<string, unknown> = { cmd: "setCategory", chat };
    const name = rest[2] ?? "";
    if (name.trim()) payload.category = name;
    const res = await sendSocketCommand(sock, payload);
    printJson(res);
    Deno.exit(res.ok ? 0 : 1);
  }
  if (cmd === "login") {
    assertCanSend(policy, "login");
    const res = await sendSocketCommand(sock, { cmd: "login" });
    printJson(res);
    Deno.exit(res.ok ? 0 : 1);
  }
  if (cmd === "raw") {
    assertCanUseRaw(policy);
    const raw = JSON.parse(rest[1] ?? "{}") as Record<string, unknown>;
    const res = await sendSocketCommand(sock, raw);
    printJson(res);
    Deno.exit(res.ok ? 0 : 1);
  }

  console.error(`Unknown command: ${cmd}`);
  Deno.exit(2);
}

if (import.meta.main) await main();
