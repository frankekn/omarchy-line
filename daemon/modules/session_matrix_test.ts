import "../statehome_helper.ts";
import type { Client } from "@evex/linejs";
import { assert, assertEquals } from "@std/assert";
import {
  automaticWorkCancelled,
  automaticWorkSignal,
  bumpSessionGeneration,
  cancelAutomaticWork,
  captureSession,
  setClient,
  stopAutomaticWork,
  withAutomaticTrafficGuard,
} from "./session.ts";

// Exhaust every ordering of these boundaries, including completion before
// cancellation and cancellation between dispatch and publication.
function* schedules(steps: string[]): Generator<string[]> {
  if (!steps.length) yield [];
  for (const step of steps) {
    for (const rest of schedules(steps.filter((s) => s !== step))) {
      yield [step, ...rest];
    }
  }
}

Deno.test("manual and automatic continuations obey independent session lifetimes", async () => {
  const a = {} as Client, b = {} as Client;
  try {
    for (const order of schedules(["cancel", "replace", "renew", "finish"])) {
      setClient(a);
      const command = captureSession(a);
      const signal = automaticWorkSignal(a, command.generation);
      const gate = Promise.withResolvers<void>();
      const writes: string[] = [];
      const manual = gate.promise.then(() =>
        command.commit(() => writes.push("manual"))
      );
      const automatic = withAutomaticTrafficGuard(async () => {
        await gate.promise;
        if (!automaticWorkCancelled()) writes.push("automatic");
        else assert(automaticWorkSignal(a, command.generation).aborted);
      }, signal);
      let owner = a;
      for (const step of order) {
        if (step === "finish") {
          gate.resolve();
          await Promise.all([manual, automatic]);
          const before = order.slice(0, order.indexOf(step));
          const expected = before.some((s) => s !== "cancel")
            ? []
            : before.length
            ? ["manual"]
            : ["manual", "automatic"];
          assertEquals(writes, expected, order.join(","));
        } else {
          if (step === "replace") setClient(owner = b);
          if (step === "renew") bumpSessionGeneration();
          if (step === "cancel") cancelAutomaticWork();
          const fresh = captureSession(owner);
          assert(!automaticWorkSignal(owner, fresh.generation).aborted);
        }
      }
    }
    const last = captureSession(b);
    const signal = automaticWorkSignal(b, last.generation);
    let rearmed = false;
    signal.addEventListener("abort", () => {
      rearmed = !automaticWorkSignal(b, last.generation).aborted;
    });
    stopAutomaticWork();
    assert(!rearmed);
    assert(signal.aborted && automaticWorkSignal(b, last.generation).aborted);
  } finally {
    setClient(null);
  }
});
