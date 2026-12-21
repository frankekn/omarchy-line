import { assert, assertEquals, assertRejects } from "@std/assert";
import { Buffer } from "node:buffer";
// @ts-types="thrift-types"
import * as thrift from "thrift";
import { Thrift } from "@evex/linejs/thrift";
import { BaseClient, InternalError } from "@evex/linejs/base";
import type { Client } from "@evex/linejs";
import { classifyLoginError, restrictionCode } from "./modules/text.ts";
import { SessionStore } from "./sessionstore.ts";
import {
  uploadMedia,
  uploadNeverSent,
  uploadOutcome,
} from "./modules/media-upload.ts";

type Args = Parameters<typeof uploadMedia>[1];
const plainRefusal = () =>
  Object.assign(new Error("member settings off"), {
    type: "RequestError",
    data: { code: "E2EE_RETRY_PLAIN", reason: "member settings off" },
  });
const args = (oType: Args["oType"] = "file"): Args => ({
  data: new Blob(["test media"]),
  oType,
  to: "ctest",
  filename: "測試 file.pdf",
  contentMetadata: { CALLER_KEY: "web-file-1" },
});

function harness(options: {
  negotiate?: () => Promise<unknown>;
  encrypted?: () => Promise<unknown>;
  seq?: () => Promise<number>;
  respond?: (index: number) => Response;
} = {}) {
  const requests: { url: string; init: RequestInit; headers: Headers }[] = [];
  const encrypted: Args[] = [];
  let sequences = 0;
  const owner = {
    base: {
      e2ee: {
        getE2EELocalPublicKey: options.negotiate ?? (() => Promise.resolve()),
      },
      getReqseq: () => {
        sequences++;
        return options.seq?.() ?? Promise.resolve(42);
      },
      request: { getHeader: () => ({ "X-Line-Access": "synthetic-token" }) },
      obs: {
        prefix: "https://obs.line-apps.com/",
        uploadMediaByE2EE: (input: Args) => {
          encrypted.push(input);
          return options.encrypted?.() ?? Promise.resolve();
        },
      },
      fetch: (url: RequestInfo | URL, init: RequestInit) => {
        requests.push({
          url: String(url),
          init,
          headers: new Headers(init.headers),
        });
        return Promise.resolve(
          options.respond?.(requests.length) ??
            new Response(null, {
              status: 201,
              headers: { "x-obs-oid": "123456789" },
            }),
        );
      },
    },
  } as unknown as Client;
  return { owner, requests, encrypted, sequences: () => sequences };
}

function obsParams(headers: Headers): Record<string, string> {
  return JSON.parse(
    Buffer.from(headers.get("X-Obs-Params")!, "base64").toString(),
  );
}
function messageMetadata(headers: Headers): unknown {
  const { message } = JSON.parse(
    Buffer.from(headers.get("X-Talk-Meta")!, "base64").toString(),
  );
  return new Thrift().readThriftStruct(
    Buffer.from(message, "base64"),
    thrift.TBinaryProtocol,
  )[18];
}

Deno.test("sealed groups stop before staging media, including a plain retry refusal", async () => {
  for (
    const refusal of [
      plainRefusal(),
      new InternalError("GroupKeyUnsafe", "Incompatible group key"),
    ]
  ) {
    const h = harness();
    Object.assign(h.owner.base.e2ee, {
      guardGroupSends: true,
      requiresGroupKey: () => Promise.resolve(true),
      groupSendKey: () => Promise.reject(refusal),
    });
    const error = await assertRejects(() =>
      uploadMedia(h.owner, args(), () => true)
    );
    assert(error === refusal && uploadNeverSent(error));
    assertEquals([h.requests.length, h.encrypted.length, h.sequences()], [
      0,
      0,
      0,
    ]);
  }
});

Deno.test("a room gaining a key during reqseq cannot send plain media", async () => {
  let sealed = false;
  const h = harness({
    negotiate: () => Promise.reject(plainRefusal()),
    seq: () => {
      sealed = true;
      return Promise.resolve(1);
    },
  });
  Object.assign(h.owner.base.e2ee, {
    guardGroupSends: true,
    requiresGroupKey: () => Promise.resolve(sealed),
    groupSendKey: () => Promise.reject(plainRefusal()),
  });
  const error = await assertRejects(() =>
    uploadMedia(h.owner, { ...args(), to: "r-room" }, () => true)
  );
  assert(sealed && error instanceof Error && uploadNeverSent(error));
  assertEquals(error.name, "GroupKeyUnsafe");
  assertEquals([h.requests.length, h.encrypted.length], [0, 0]);
});

Deno.test("media negotiation keeps capable chats encrypted, with all upload arguments", async () => {
  const h = harness();
  const input = {
    ...args("video"),
    preview: new Blob(["jpeg"]),
    durationMs: 1234,
  };
  assertEquals(await uploadMedia(h.owner, input, () => true), { sent: true });
  assert(h.encrypted[0] === input);
  assertEquals(h.requests.length, 0);
  assertEquals(h.sequences(), 0);
});

Deno.test("member settings off selects one plain OBS send with filename, bytes and request id", async () => {
  const h = harness({ negotiate: () => Promise.reject(plainRefusal()) });
  const input = args();
  assert(input.filename);
  assertEquals(await uploadMedia(h.owner, input, () => true), { sent: true });
  assertEquals(h.encrypted, []);
  assertEquals(h.requests.length, 1);
  const { url, init, headers } = h.requests[0];
  assertEquals(url, "https://obs.line-apps.com/r/talk/m/reqseq");
  assertEquals(init.method, "POST");
  assertEquals(init.redirect, "error");
  assert(init.body === input.data);
  assertEquals(headers.get("X-Line-Access"), "synthetic-token");
  assertEquals(obsParams(headers), {
    ver: "2.0",
    oid: "reqseq",
    reqseq: "42",
    tomid: "ctest",
    type: "file",
    name: input.filename,
  });
  assertEquals(messageMetadata(headers), {
    CALLER_KEY: "web-file-1",
    FILE_NAME: input.filename,
    FILE_SIZE: String(input.data.size),
  });
});

Deno.test("direct-contact E2EE unsupported also uses the plain upload path", async () => {
  const h = harness({
    negotiate: () =>
      Promise.reject(Object.assign(new Error("utest"), {
        type: "Not support E2EE",
      })),
  });
  await uploadMedia(h.owner, { ...args("image"), to: "utest" }, () => true);
  assertEquals(h.requests.length, 1);
  assertEquals(obsParams(h.requests[0].headers).tomid, "utest");
  assertEquals(obsParams(h.requests[0].headers).cat, "original");
});

Deno.test("a room key published during the final peer lookup prevents plain OBS dispatch", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const storage = new SessionStore(`${dir}/store`);
    let uploads = 0, reserved = false, changed = false;
    const base = new BaseClient({
      device: "IOSIPAD",
      storage,
      fetch: () => {
        uploads++;
        return Promise.resolve(
          new Response(null, { status: 201, headers: { "x-obs-oid": "123" } }),
        );
      },
    });
    base.e2ee.guardGroupSends = true;
    const read = storage.get.bind(storage);
    storage.get = async (key) => {
      if (reserved && key === "e2eePeer:r-room" && !changed) {
        await storage.set("e2eeGroupKeys:r-room", JSON.stringify({ keyId: 7 }));
        changed = true;
      }
      return read(key);
    };
    base.getReqseq = () => {
      reserved = true;
      return Promise.resolve(42);
    };
    base.e2ee.getE2EELocalPublicKey = () => Promise.reject(plainRefusal());
    const error = await assertRejects(() =>
      uploadMedia(
        { base } as unknown as Client,
        { ...args(), to: "r-room" },
        () => true,
      )
    );
    assert(changed && uploadNeverSent(error));
    assertEquals(uploads, 0);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a group creator's unsupported E2EE does not downgrade the group", async () => {
  let uploads = 0;
  const negotiated: string[] = [];
  const base = new BaseClient({
    device: "IOSIPAD",
    fetch: () => {
      uploads++;
      return Promise.resolve(
        new Response(null, { status: 201, headers: { "x-obs-oid": "123" } }),
      );
    },
  });
  Object.assign(base, { getReqseq: () => Promise.resolve(42) });
  Object.assign(base.talk, {
    getLastE2EEGroupSharedKey: () =>
      Promise.resolve({
        groupKeyId: 1,
        creator: "ucreator",
        creatorKeyId: 1,
        receiverKeyId: 1,
        encryptedSharedKey: Buffer.alloc(32),
      }),
    negotiateE2EEPublicKey: ({ mid }: { mid: string }) => {
      negotiated.push(mid);
      return Promise.resolve({ specVersion: -1 });
    },
  });
  Object.assign(base.e2ee, {
    getE2EESelfKeyDataByKeyId: () =>
      Promise.resolve({ privKey: Buffer.alloc(32).toString("base64") }),
  });

  const error = await assertRejects(
    () =>
      uploadMedia(
        { base } as unknown as Client,
        { ...args(), to: "cgroup" },
        () => true,
      ),
    InternalError,
    "ucreator",
  );
  assertEquals(error.type, "Not support E2EE");
  assertEquals(negotiated, ["ucreator"]);
  assertEquals(uploads, 0);
});

for (
  const error of [
    new Error("E2EE_RETRY_PLAIN in unstructured text"),
    new DOMException("timeout", "TimeoutError"),
    Object.assign(new Error("missing key"), { type: "No E2EEKey" }),
    ...["ABUSE_BLOCK", "BANNED", "EXCESSIVE_ACCESS", "NOT_AUTHORIZED_DEVICE"]
      .map(
        (code) =>
          Object.assign(new Error(code), {
            type: "RequestError",
            data: { code },
          }),
      ),
  ]
) {
  Deno.test(`negotiation failure never downgrades or sends: ${error.message}`, async () => {
    const h = harness({ negotiate: () => Promise.reject(error) });
    const caught = await assertRejects(() =>
      uploadMedia(h.owner, args(), () => true)
    );
    assert(caught === error);
    assertEquals([h.requests.length, h.encrypted.length, h.sequences()], [
      0,
      0,
      0,
    ]);
  });
}

Deno.test("an encrypted upload failure is never retried as plain, even with the fallback code", async () => {
  const error = plainRefusal();
  const h = harness({ encrypted: () => Promise.reject(error) });
  assert(
    await assertRejects(() => uploadMedia(h.owner, args(), () => true)) ===
      error,
  );
  assertEquals([h.encrypted.length, h.requests.length], [1, 0]);
});

Deno.test("plain video preserves duration and uploads its preview against the sent object", async () => {
  const h = harness({ negotiate: () => Promise.reject(plainRefusal()) });
  const input = {
    ...args("video"),
    preview: new Blob(["jpeg"]),
    durationMs: 1234.6,
  };
  assertEquals(await uploadMedia(h.owner, input, () => true), { sent: true });
  assertEquals(h.requests.length, 2);
  assertEquals(messageMetadata(h.requests[0].headers), {
    CALLER_KEY: "web-file-1",
    FILE_NAME: input.filename,
    FILE_SIZE: String(input.data.size),
    DURATION: "1235",
  });
  assertEquals(obsParams(h.requests[0].headers).duration, "1235");
  assertEquals(
    h.requests[1].url,
    "https://obs.line-apps.com/r/talk/m/123456789__ud-preview",
  );
  assert(h.requests[1].init.body === input.preview);
  assertEquals(obsParams(h.requests[1].headers), {
    ver: "2.0",
    type: "image",
    name: "preview.jpg",
  });
  assertEquals(h.sequences(), 1);
});

Deno.test("plain GIF remains animated and ignores inapplicable duration metadata", async () => {
  const h = harness({ negotiate: () => Promise.reject(plainRefusal()) });
  await uploadMedia(h.owner, {
    ...args("gif"),
    durationMs: 500,
    contentMetadata: { DURATION: "invalid", CALLER_KEY: "gif-1" },
  }, () => true);
  assertEquals(obsParams(h.requests[0].headers).cat, "original");
  assertEquals(obsParams(h.requests[0].headers).type, "image");
  assertEquals(messageMetadata(h.requests[0].headers), {
    CALLER_KEY: "gif-1",
    FILE_NAME: "測試 file.pdf",
    FILE_SIZE: "10",
  });
});

Deno.test("failed main plain upload reports restrictions without leaking response content or retrying", async () => {
  const h = harness({
    negotiate: () => Promise.reject(plainRefusal()),
    respond: () =>
      new Response("EXCESSIVE_ACCESS synthetic-secret", { status: 429 }),
  });
  const error = await assertRejects(
    () => uploadMedia(h.owner, args(), () => true),
    Error,
    "HTTP 429 / EXCESSIVE_ACCESS",
  );
  assert(!String(error).includes("synthetic-secret"));
  assertEquals(h.requests.length, 1);
});

Deno.test("preview failure preserves sent success and the restriction error; no second send", async () => {
  const h = harness({
    negotiate: () => Promise.reject(plainRefusal()),
    respond: (n) =>
      n === 1
        ? new Response(null, { status: 201, headers: { "x-obs-oid": "123" } })
        : new Response("ABUSE_BLOCK", { status: 403 }),
  });
  const result = await uploadMedia(h.owner, {
    ...args("video"),
    preview: new Blob(["jpeg"]),
  }, () => true);
  assert(result.sent);
  assert(String(result.previewError).includes("ABUSE_BLOCK"));
  assertEquals([h.requests.length, h.sequences(), h.encrypted.length], [
    2,
    1,
    0,
  ]);
});

for (const plain of [false, true]) {
  Deno.test(`session change during negotiation prevents upload (plain=${plain})`, async () => {
    let current = true;
    const h = harness({
      negotiate: () => {
        current = false;
        return plain ? Promise.reject(plainRefusal()) : Promise.resolve();
      },
    });
    assertEquals(await uploadMedia(h.owner, args(), () => current), {
      sent: false,
    });
    assertEquals([h.requests.length, h.encrypted.length, h.sequences()], [
      0,
      0,
      0,
    ]);
  });
}

Deno.test("session change while reserving plain sequence prevents sending", async () => {
  let current = true;
  const h = harness({
    negotiate: () => Promise.reject(plainRefusal()),
    seq: () => {
      current = false;
      return Promise.resolve(42);
    },
  });
  assertEquals(await uploadMedia(h.owner, args(), () => current), {
    sent: false,
  });
  assertEquals(h.requests.length, 0);
});

Deno.test("logout after a successful plain send skips preview and still reports success", async () => {
  let current = true;
  const h = harness({
    negotiate: () => Promise.reject(plainRefusal()),
    respond: () => {
      current = false;
      return new Response(null, {
        status: 201,
        headers: { "x-obs-oid": "123" },
      });
    },
  });
  assertEquals(
    await uploadMedia(h.owner, {
      ...args("video"),
      preview: new Blob(["jpeg"]),
    }, () => current),
    { sent: true },
  );
  assertEquals(h.requests.length, 1);
});

Deno.test("an E2EE upload reports the id of the message LINE created", async () => {
  const h = harness({ encrypted: () => Promise.resolve({ id: 9001n }) });
  assertEquals(await uploadMedia(h.owner, args(), () => true), {
    sent: true,
    messageId: "9001",
  });
});

Deno.test("only failures that created no message are marked as never sent", async () => {
  const fail = async (h: ReturnType<typeof harness>) =>
    uploadNeverSent(
      await assertRejects(() => uploadMedia(h.owner, args(), () => true)),
    );
  const plain = () => Promise.reject(plainRefusal());
  // The preflight or the sequence request failed: nothing was uploaded.
  assert(
    await fail(harness({ negotiate: () => Promise.reject(new Error("x")) })),
  );
  assert(
    await fail(
      harness({ negotiate: plain, seq: () => Promise.reject(new Error("x")) }),
    ),
  );
  // LINE's media server refused the object.
  assert(
    await fail(
      harness({
        negotiate: plain,
        respond: () => new Response("", { status: 403 }),
      }),
    ),
  );
  // The server may have stored it before failing, or the send may have
  // reached LINE before the reply was lost.
  assertEquals(
    await fail(
      harness({
        negotiate: plain,
        respond: () => new Response("", { status: 503 }),
      }),
    ),
    false,
  );
  assertEquals(
    await fail(
      harness({ encrypted: () => Promise.reject(new Error("socket closed")) }),
    ),
    false,
  );
});

Deno.test("an upload's end maps to the outcome its send is tracked with", async () => {
  assertEquals(
    uploadOutcome({ result: { sent: true, messageId: "9001" } }),
    { messageId: "9001" },
  );
  // Plain OBS: LINE took it but named only the object, so the echo binds it.
  assertEquals(uploadOutcome({ result: { sent: true } }), {
    sentWithoutId: true,
  });
  // The session ended before anything was uploaded.
  assertEquals(uploadOutcome({ result: { sent: false } }), { notSent: true });
  const refused = await assertRejects(() =>
    uploadMedia(
      harness({ negotiate: () => Promise.reject(new Error("x")) }).owner,
      args(),
      () => true,
    )
  );
  assertEquals(uploadOutcome({ error: refused }), { notSent: true });
  const lost = new Error("connection reset");
  assertEquals(uploadOutcome({ error: lost }), { error: lost });
});

Deno.test("unsealed room NOT_FOUND from BaseClient leaves room unsealed without missing warning", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const storage = new SessionStore(`${dir}/store`);
    let uploads = 0;
    const base = new BaseClient({
      device: "IOSIPAD",
      storage,
      fetch: () => {
        uploads++;
        return Promise.resolve(
          new Response(null, { status: 201, headers: { "x-obs-oid": "123" } }),
        );
      },
    });
    base.e2ee.guardGroupSends = true;
    const warnings: (string | undefined)[] = [];
    base.e2ee.onGroupKeyWarning = (_chat, warning) => {
      warnings.push(warning);
    };
    const notFound = new InternalError("RequestError", "NOT_FOUND", {
      code: "NOT_FOUND",
    });
    base.e2ee.getE2EELocalPublicKey = () => Promise.reject(notFound);

    const error = await assertRejects(() =>
      uploadMedia(
        { base } as unknown as Client,
        { ...args(), to: "r-room" },
        () => true,
      )
    );
    assert(error === notFound && uploadNeverSent(error));
    assertEquals(base.e2ee.sealingKnown("r-room"), false);
    assertEquals(warnings, []);
    assertEquals(uploads, 0);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("ObsError Invalid mid from uploadMediaByE2EE is marked uploadNeverSent", async () => {
  let fetches = 0;
  const base = new BaseClient({
    device: "IOSIPAD",
    fetch: () => {
      fetches++;
      return Promise.resolve(new Response(null, { status: 200 }));
    },
  });
  base.e2ee.guardGroupSends = true;
  base.e2ee.requiresGroupKey = () => Promise.resolve(false);
  base.e2ee.groupSendKey = () =>
    Promise.resolve({ keyId: 1, privKey: Buffer.alloc(32).toString("base64") });

  const error = await assertRejects(() =>
    uploadMedia(
      { base } as unknown as Client,
      { ...args(), to: "r-room" },
      () => true,
    )
  );
  assert(error instanceof InternalError && error.type === "ObsError");
  assert(uploadNeverSent(error));
  assertEquals(fetches, 0);
});

Deno.test("E2EE OBS HTTP 429 restriction on main, preview, and __ud-hash yields restricted classification, restrictionCode, and uploadNeverSent", async () => {
  const signedUrl = "https://obs.line-apps.com/secret?sig=SIGNED";
  for (const failStage of [0, 1, 2]) {
    let fetches = 0;
    let talks = 0;
    const base = new BaseClient({
      device: "IOSIPAD",
      fetch: () => {
        const idx = fetches++;
        if (idx === failStage) {
          return Promise.resolve(
            new Response(`EXCESSIVE_ACCESS ${signedUrl}`, { status: 429 }),
          );
        }
        return Promise.resolve(
          new Response(null, { status: 201, headers: { "x-obs-oid": "123" } }),
        );
      },
    });
    base.e2ee.guardGroupSends = false;
    base.e2ee.getE2EELocalPublicKey = () => Promise.resolve(Buffer.alloc(32));
    base.e2ee.encryptE2EEMessage = () => Promise.resolve([Buffer.from([1])]);
    base.talk.sendMessage = () => {
      talks++;
      return Promise.resolve({ id: "m-1" }) as never;
    };

    const error = await assertRejects(() =>
      uploadMedia(
        { base } as unknown as Client,
        {
          data: new Blob([new Uint8Array(64)], { type: "video/mp4" }),
          oType: "video",
          to: "u-recipient",
          filename: "clip.mp4",
          preview: new Blob([new Uint8Array(16)]),
        },
        () => true,
      )
    );
    assertEquals(restrictionCode(error), "EXCESSIVE_ACCESS");
    assertEquals(classifyLoginError(error), "restricted");
    assertEquals(uploadNeverSent(error), true);
    assertEquals(uploadOutcome({ error }), { notSent: true });
    assertEquals(talks, 0);
    assert(error instanceof Error && !error.message.includes(signedUrl));
  }
});

Deno.test("OBS __ud-hash HTTP 500 failure settles as notSent so sentRequests drops the flight", async () => {
  let fetches = 0;
  let talks = 0;
  const base = new BaseClient({
    device: "IOSIPAD",
    fetch: () => {
      const idx = fetches++;
      if (idx === 1) {
        return Promise.resolve(new Response("server error", { status: 500 }));
      }
      return Promise.resolve(
        new Response(null, { status: 201, headers: { "x-obs-oid": "123" } }),
      );
    },
  });
  base.e2ee.guardGroupSends = false;
  base.e2ee.getE2EELocalPublicKey = () => Promise.resolve(Buffer.alloc(32));
  base.e2ee.encryptE2EEMessage = () => Promise.resolve([Buffer.from([1])]);
  base.talk.sendMessage = () => {
    talks++;
    return Promise.resolve({ id: "m-1" }) as never;
  };

  const error = await assertRejects(() =>
    uploadMedia(
      { base } as unknown as Client,
      {
        data: new Blob([new Uint8Array(64)], { type: "video/mp4" }),
        oType: "video",
        to: "u-recipient",
        filename: "clip.mp4",
      },
      () => true,
    )
  );
  assertEquals(uploadNeverSent(error), true);
  assertEquals(uploadOutcome({ error }), { notSent: true });
  assertEquals(talks, 0);
});

Deno.test("media to an operator-listed plain group is refused before any lookup or upload", async () => {
  let fetches = 0;
  let lookups = 0;
  const base = new BaseClient({
    device: "IOSIPAD",
    fetch: () => {
      fetches++;
      return Promise.resolve(new Response(null, { status: 200 }));
    },
  });
  base.e2ee.guardGroupSends = true;
  // A listed group whose key LINE reports as absent is not guarded.
  base.e2ee.requiresGroupKey = () => Promise.resolve(false);
  base.e2ee.getE2EELocalPublicKey = () => {
    lookups++;
    return Promise.reject(plainRefusal());
  };
  base.e2ee.groupSendKey = () => {
    lookups++;
    return Promise.reject(new Error("unexpected"));
  };

  const error = await assertRejects(() =>
    uploadMedia({ base } as unknown as Client, args(), () => true)
  );
  assert(error instanceof Error && error.name === "GroupKeyUnsafe");
  assert(uploadNeverSent(error));
  assertEquals(lookups, 0);
  assertEquals(fetches, 0);
});
