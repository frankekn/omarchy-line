import type { Client } from "@evex/linejs";
import { RESTRICTED_TEXT } from "./text.ts";
import type { Json } from "./types.ts";

export interface PhoneNotificationDeps {
  owner: Client;
  isCurrent(): boolean;
  restricted(): boolean;
}

const PHONE_NOTIFICATION_COMMANDS = new Set([
  "phoneNotifications",
  "setPhoneNotifications",
]);

export function handlePhoneNotificationCommand(
  req: Json,
  deps: PhoneNotificationDeps,
): Promise<Json> | null {
  const cmd = String(req.cmd ?? "");
  if (!PHONE_NOTIFICATION_COMMANDS.has(cmd)) return null;
  return cmd === "phoneNotifications"
    ? readSetting(deps)
    : changeSetting(req.silencedWhileConnected, deps);
}

function refusal(deps: PhoneNotificationDeps): Json | null {
  if (!deps.isCurrent()) return { ok: false, error: "尚未登入" };
  if (deps.restricted()) return { ok: false, error: RESTRICTED_TEXT };
  return null;
}

async function readSetting(deps: PhoneNotificationDeps): Promise<Json> {
  const refused = refusal(deps);
  if (refused) return refused;
  const settings = await deps.owner.base.talk.getSettings({
    syncReason: "INTERNAL",
  });
  if (!deps.isCurrent()) return { ok: false, error: "尚未登入" };
  const silencedWhileConnected = settings?.notificationDisabledWithSub;
  if (typeof silencedWhileConnected !== "boolean") {
    return { ok: false, error: "LINE 沒有回報手機通知設定" };
  }
  return { ok: true, data: { silencedWhileConnected } };
}

async function changeSetting(
  wanted: unknown,
  deps: PhoneNotificationDeps,
): Promise<Json> {
  if (typeof wanted !== "boolean") {
    return { ok: false, error: "silencedWhileConnected 必須是 true 或 false" };
  }
  const before = await readSetting(deps);
  if (!before.ok || silenced(before) === wanted) return before;
  const reqSeq = await deps.owner.base.getReqseq();
  const refused = refusal(deps);
  if (refused) return refused;
  await deps.owner.base.talk.updateSettingsAttributes2({
    reqSeq,
    settings: { notificationDisabledWithSub: wanted },
    attributesToUpdate: ["NOTIFICATION_DISABLED_WITH_SUB"],
  });
  const after = await readSetting(deps);
  if (after.ok && silenced(after) !== wanted) {
    return { ok: false, error: "LINE 沒有套用手機通知設定" };
  }
  return after;
}

function silenced(reply: Json): unknown {
  return (reply.data as Json).silencedWhileConnected;
}
