/**
 * Finish chat deletions an earlier run was interrupted in.
 *
 * Runs at startup before the socket opens, so nothing else reads or appends to
 * an archive while it is rewritten. The marker in `deleted.json` says which
 * messages go: a chat that got new mail after its deletion keeps that mail.
 */
import { writeAtomic } from "../atomicfile.ts";
import { removeChatMedia } from "./deletecommands.ts";
import type { LocalDeletesStore } from "./deletes.ts";
import { messageIdOf } from "./jsonl.ts";
import { scanJsonl } from "./store.ts";
import { errorLine } from "./text.ts";

export async function finishInterruptedDeletes(deps: {
  localDeletes: Pick<
    LocalDeletesStore,
    "pendingCleanups" | "isBeforeChatCutoff" | "save"
  >;
  messagesDir: string;
  mediaDir: string;
  /** Drop the chat's search rows; the next sync rebuilds what is kept. */
  forgetIndexed(myMid: string, chat: string): void;
}): Promise<void> {
  const { localDeletes } = deps;
  let finished = false;
  for (const { myMid, chat, cleaned } of localDeletes.pendingCleanups()) {
    const path = `${deps.messagesDir}/${myMid}/${chat}.jsonl`;
    try {
      const lines: Array<{ id: string; raw: string }> = [];
      const hidden = new Set<string>();
      await scanJsonl(path, (line, raw) => {
        const id = messageIdOf(line);
        lines.push({ id, raw });
        // Reaction and plaintext lines carry no time; the id decides for them.
        const time = Number(line.createdTime ?? 0);
        if (id && localDeletes.isBeforeChatCutoff(myMid, chat, id, time)) {
          hidden.add(id);
        }
      }).catch((e) => {
        if (!(e instanceof Deno.errors.NotFound)) throw e;
      });
      // The archive is the only list of these files, so it goes last.
      const mediaRemoved = await removeChatMedia(deps.mediaDir, chat, hidden);
      deps.forgetIndexed(myMid, chat);
      const kept = lines.filter((line) => !hidden.has(line.id));
      if (kept.length) {
        const text = kept.map((line) => line.raw + "\n").join("");
        await writeAtomic(path, text, 0o600);
      } else {
        await Deno.remove(path).catch((e) => {
          if (!(e instanceof Deno.errors.NotFound)) throw e;
        });
      }
      if (!mediaRemoved) {
        console.error("[deletes] cleanup left cached media behind");
      }
      cleaned();
      finished = true;
    } catch (e) {
      // The marker stays, so the next start tries again.
      console.error("[deletes] cleanup failed:", errorLine(e));
    }
  }
  if (finished) await localDeletes.save();
}
