#!/usr/bin/env -S deno run --allow-read --allow-write --allow-net --allow-env
/**
 * JSON CLI for AI agents and operators to inspect and control multi-profile
 * enil daemons.
 *
 * Environment guardrails:
 *   ENIL_PROFILE=<name>       default profile when --profile is omitted
 *   ENIL_LOCK_PROFILE=<name>  hard-lock to one profile (refuses overrides)
 *   ENIL_READONLY=1           block mutating commands (send, reply, send-file, etc.)
 *
 * Usage:
 *   enil-ctl.ts profiles [list|add <name>|remove <name> [--purge]|start <name>|stop <name>]
 *   enil-ctl.ts [--profile <name>] state | login
 *   enil-ctl.ts [--profile <name>] chats [--unread] [--query <text>] [--limit <N>]
 *   enil-ctl.ts [--profile <name>] history <chat> [--limit N] [--before ID]
 *   enil-ctl.ts [--profile <name>] send <chat> <text>
 *   enil-ctl.ts [--profile <name>] reply <chat> <messageId> <text>
 *   enil-ctl.ts [--profile <name>] send-file <chat> <path>
 *   enil-ctl.ts [--profile <name>] download <chat> <messageId>
 *   enil-ctl.ts [--profile <name>] raw '<json>'
 */
import {
  assertWritable,
  baseStateDir,
  defaultSockPath,
  listChatsLocal,
  policyFromEnv,
  profilePaths,
  resolveProfile,
  sendSocketCommand,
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

async function main(): Promise<void> {
  const { requestedProfile, rest } = parseArgs(Deno.args);
  const cmd = rest[0] ?? "";
  const policy = policyFromEnv();
  const base = baseStateDir();
  const defaultSock = defaultSockPath(base);

  if (!cmd || cmd === "-h" || cmd === "--help") {
    console.error(
      "Usage: enil [--profile <name>] <profiles|state|chats|history|send|reply|send-file|download|login|raw> ...",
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
    assertWritable(policy, `profiles ${sub}`);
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
  if (cmd === "send") {
    assertWritable(policy, "send");
    const chat = rest[1] ?? "";
    const text = rest.slice(2).join(" ");
    const res = await sendSocketCommand(sock, { cmd: "send", chat, text });
    printJson(res);
    Deno.exit(res.ok ? 0 : 1);
  }
  if (cmd === "reply") {
    assertWritable(policy, "reply");
    const chat = rest[1] ?? "";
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
    assertWritable(policy, "send-file");
    const chat = rest[1] ?? "";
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
  if (cmd === "login") {
    assertWritable(policy, "login");
    const res = await sendSocketCommand(sock, { cmd: "login" });
    printJson(res);
    Deno.exit(res.ok ? 0 : 1);
  }
  if (cmd === "raw") {
    assertWritable(policy, "raw");
    if (policy.lockedProfile) {
      throw new Error(
        `raw command is disabled while ENIL_LOCK_PROFILE="${policy.lockedProfile}"`,
      );
    }
    const raw = JSON.parse(rest[1] ?? "{}") as Record<string, unknown>;
    const res = await sendSocketCommand(sock, raw);
    printJson(res);
    Deno.exit(res.ok ? 0 : 1);
  }

  console.error(`Unknown command: ${cmd}`);
  Deno.exit(2);
}

if (import.meta.main) await main();
