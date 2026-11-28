/**
 * Command handlers for profile management.
 *
 * The socket owns transport, session ordering and failure reporting.  This
 * module owns only the profile command family and depends on the narrow
 * manager shape it uses, so the dispatcher does not need to know the
 * ProfileManager implementation.
 */

import { errorText } from "./text.ts";

export interface ProfileCommandManager {
  list(): Promise<unknown[]>;
  add(name: string): Promise<unknown>;
  remove(name: string, purge?: boolean): Promise<void>;
  start(name: string): Promise<void>;
  stop(name: string): Promise<void>;
}

type ProfileCommandRequest = Record<string, unknown>;
type ProfileCommandReply = Record<string, unknown>;

const PROFILE_COMMANDS = new Set([
  "profilesList",
  "profilesAdd",
  "profilesRemove",
  "profilesStart",
  "profilesStop",
]);

const NO_MANAGER_ERROR = "只有 default daemon 支援 profile 管理";

function commandName(req: ProfileCommandRequest): string {
  return String(req.cmd ?? "");
}

function profileName(req: ProfileCommandRequest): string {
  return String(req.name ?? "").trim().toLowerCase();
}

function errorReply(error: unknown): ProfileCommandReply {
  return {
    ok: false,
    error: errorText(error),
  };
}

/**
 * Returns null for commands outside this family so the caller can preserve
 * the existing dispatch order and session gates without a generic table.
 */
export function handleProfileCommand(
  req: ProfileCommandRequest,
  manager: ProfileCommandManager | null,
): Promise<ProfileCommandReply> | null {
  const cmd = commandName(req);
  if (!PROFILE_COMMANDS.has(cmd)) return null;
  if (!manager) {
    return Promise.resolve({ ok: false, error: NO_MANAGER_ERROR });
  }

  if (cmd === "profilesList") {
    return manager.list().then((profiles) => ({
      ok: true,
      data: { profiles },
    }));
  }

  const name = profileName(req);
  if (cmd === "profilesAdd") {
    return manager.add(name).then(
      (profile) => ({ ok: true, data: { profile } }),
      errorReply,
    );
  }
  if (cmd === "profilesRemove") {
    return manager.remove(name, req.purge === true).then(
      () => ({ ok: true }),
      errorReply,
    );
  }
  if (cmd === "profilesStart") {
    return manager.start(name).then(
      () => ({ ok: true }),
      errorReply,
    );
  }
  return manager.stop(name).then(
    () => ({ ok: true }),
    errorReply,
  );
}
