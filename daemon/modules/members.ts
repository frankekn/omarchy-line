import { BRIDGE_COMMAND_BUSY_TEXT } from "../bridge-contract.ts";
import { WorkLane } from "../runtime.ts";
import type { PluginMember } from "./types.ts";

interface MemberRequest {
  owner: object;
  generation: number;
  isCurrent: () => boolean;
  sessionSignal: AbortSignal;
  signal?: AbortSignal;
  load: (signal: AbortSignal) => Promise<PluginMember[]>;
}

interface PendingMembers {
  job: Promise<PluginMember[]>;
  controller: AbortController;
  consumers: number;
}

export class MemberLookup {
  #cache = new Map<string, {
    owner: object;
    generation: number;
    at: number;
    list: PluginMember[];
  }>();
  #pending = new WeakMap<object, Map<string, PendingMembers>>();
  #epoch = 0;

  constructor(
    private ttlMs: number,
    private lane = new WorkLane(2, 16),
    private now = Date.now,
  ) {}

  clear(): void {
    this.#cache.clear();
    this.#pending = new WeakMap();
    this.#epoch++;
  }

  async get(chat: string, request: MemberRequest): Promise<PluginMember[]> {
    const waitingSignal = request.signal
      ? AbortSignal.any([request.signal, request.sessionSignal])
      : request.sessionSignal;
    waitingSignal.throwIfAborted();
    if (!request.isCurrent()) throw new Error("尚未登入");
    const hit = this.#cache.get(chat);
    if (
      hit?.owner === request.owner && hit.generation === request.generation &&
      this.now() - hit.at < this.ttlMs
    ) return hit.list;

    let pending = this.#pending.get(request.owner);
    if (!pending) {
      pending = new Map();
      this.#pending.set(request.owner, pending);
    }
    const key = `${request.generation}:${chat}`;
    let entry = pending.get(key);
    if (!entry || entry.controller.signal.aborted) {
      const controller = new AbortController();
      const signal = AbortSignal.any([
        controller.signal,
        request.sessionSignal,
      ]);
      const epoch = this.#epoch;
      const job = this.lane.tryRun(async () => {
        if (!request.isCurrent()) throw new Error("尚未登入");
        const list = await request.load(signal);
        signal.throwIfAborted();
        if (!request.isCurrent()) throw new Error("尚未登入");
        if (epoch === this.#epoch) {
          this.#cache.set(chat, {
            owner: request.owner,
            generation: request.generation,
            at: this.now(),
            list,
          });
        }
        return list;
      }, signal);
      if (!job) throw new Error(BRIDGE_COMMAND_BUSY_TEXT);
      const group = pending;
      const next: PendingMembers = {
        job: job.finally(() => {
          if (group.get(key) === next) group.delete(key);
        }),
        controller,
        consumers: 0,
      };
      pending.set(key, next);
      entry = next;
    }

    entry.consumers++;
    try {
      return await waitForMembers(entry.job, waitingSignal);
    } finally {
      if (--entry.consumers === 0) entry.controller.abort();
    }
  }
}

function waitForMembers(
  job: Promise<PluginMember[]>,
  signal: AbortSignal,
): Promise<PluginMember[]> {
  return new Promise((resolve, reject) => {
    const aborted = () => {
      signal.removeEventListener("abort", aborted);
      reject(signal.reason);
    };
    signal.addEventListener("abort", aborted, { once: true });
    job.then(
      (value) => {
        signal.removeEventListener("abort", aborted);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", aborted);
        reject(error);
      },
    );
    if (signal.aborted) aborted();
  });
}
