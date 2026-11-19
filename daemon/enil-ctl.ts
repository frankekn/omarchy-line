#!/usr/bin/env -S deno run --allow-read --allow-write --allow-net --allow-env
/**
 * JSON CLI for AI agents and operators to inspect and control multi-profile
 * enil daemons.
 *
 * Usage:
 *   enil-ctl.ts profiles [list|add <name>|remove <name> [--purge]|start <name>|stop <name>]
 *   enil-ctl.ts [--profile <name>] state | chats | login
 *   enil-ctl.ts [--profile <name>] history <chat> [--limit N] [--before ID]
 *   enil-ctl.ts [--profile <name>] send <chat> <text>
 *   enil-ctl.ts [--profile <name>] reply <chat> <messageId> <text>
 *   enil-ctl.ts [--profile <name>] send-file <chat> <path>
 *   enil-ctl.ts [--profile <name>] download <chat> <messageId>
 *   enil-ctl.ts [--profile <name>] raw '<json>'
 */
import { TextLineStream } from "@std/streams/text-line-stream";
import {
  DEFAULT_PROFILE,
  parseProfileName,
  profileStateDir,
} from "./profiles.ts";

function baseStateDir(): string {
  const home = Deno.env.get("HOME") ?? "";
  return `${Deno.env.get("XDG_STATE_HOME") || `${home}/.local/state`}/enil`;
}

async function sendSocketCommand(
  sockPath: string,
  payload: Record<string, unknown>,
  timeoutMs = 30_000,
): Promise<Record<string, unknown>> {
  const conn = await Deno.connect({ transport: "unix", path: sockPath });
  const id = `ctl-${crypto.randomUUID()}`;
  const req = JSON.stringify({ id, ...payload }) + "\n";
  const timer = setTimeout(() => {
    try {
      conn.close();
    } catch { /* closed */ }
  }, timeoutMs);
  try {
    const bytes = new TextEncoder().encode(req);
    let off = 0;
    while (off < bytes.length) off += await conn.write(bytes.subarray(off));
    const lines = conn.readable
      .pipeThrough(new TextDecoderStream())
      .pipeThrough(new TextLineStream());
    for await (const line of lines) {
      if (!line.trim()) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (parsed.id === id) return parsed;
    }
    throw new Error("daemon closed socket before replying");
  } finally {
    clearTimeout(timer);
    try {
      conn.close();
    } catch { /* already closed */ }
  }
}

function parseArgs(argv: string[]): {
  profile: string;
  rest: string[];
} {
  let profile = parseProfileName(Deno.env.get("ENIL_PROFILE"));
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--profile" || arg === "-p") {
      profile = parseProfileName(argv[++i]);
    } else if (arg.startsWith("--profile=")) {
      profile = parseProfileName(arg.slice("--profile=".length));
    } else {
      rest.push(arg);
    }
  }
  return { profile, rest };
}

function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

async function main(): Promise<void> {
  const { profile, rest } = parseArgs(Deno.args);
  const cmd = rest[0] ?? "";
  const base = baseStateDir();
  const defaultSock = `${profileStateDir(base, DEFAULT_PROFILE)}/sock`;

  if (!cmd || cmd === "-h" || cmd === "--help") {
    console.error(
      "Usage: enil-ctl.ts [--profile <name>] <profiles|state|chats|history|send|reply|send-file|download|login|raw> ...",
    );
    Deno.exit(cmd ? 0 : 2);
  }

  if (cmd === "profiles") {
    const sub = rest[1] ?? "list";
    if (sub === "list") {
      const res = await sendSocketCommand(defaultSock, { cmd: "profilesList" });
      printJson(res);
      Deno.exit(res.ok ? 0 : 1);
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

  const dir = profileStateDir(base, profile);
  const sock = `${dir}/sock`;
  const statePath = `${dir}/state.json`;

  if (cmd === "state") {
    printJson(JSON.parse(await Deno.readTextFile(statePath)));
    return;
  }
  if (cmd === "chats") {
    const state = JSON.parse(await Deno.readTextFile(statePath)) as {
      chats?: unknown[];
    };
    printJson({ profile, chats: state.chats ?? [] });
    return;
  }
  if (cmd === "history") {
    const chat = rest[1] ?? "";
    const payload: Record<string, unknown> = { cmd: "history", chat };
    for (let i = 2; i < rest.length; i++) {
      if (rest[i] === "--limit") payload.limit = Number(rest[++i]);
      else if (rest[i] === "--before") payload.before = rest[++i];
    }
    const res = await sendSocketCommand(sock, payload);
    printJson(res);
    Deno.exit(res.ok ? 0 : 1);
  }
  if (cmd === "send") {
    const chat = rest[1] ?? "";
    const text = rest.slice(2).join(" ");
    const res = await sendSocketCommand(sock, { cmd: "send", chat, text });
    printJson(res);
    Deno.exit(res.ok ? 0 : 1);
  }
  if (cmd === "reply") {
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
    const res = await sendSocketCommand(sock, {
      cmd: "download",
      chat,
      messageId,
    }, 180_000);
    printJson(res);
    Deno.exit(res.ok ? 0 : 1);
  }
  if (cmd === "login") {
    const res = await sendSocketCommand(sock, { cmd: "login" });
    printJson(res);
    Deno.exit(res.ok ? 0 : 1);
  }
  if (cmd === "raw") {
    const raw = JSON.parse(rest[1] ?? "{}") as Record<string, unknown>;
    const res = await sendSocketCommand(sock, raw);
    printJson(res);
    Deno.exit(res.ok ? 0 : 1);
  }

  console.error(`Unknown command: ${cmd}`);
  Deno.exit(2);
}

if (import.meta.main) await main();
