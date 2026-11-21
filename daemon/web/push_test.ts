import { assert, assertEquals, assertMatch } from "@std/assert";
import type { NoticeEntry, NoticeFeed } from "./notices.ts";
import { WebPushManager } from "./push.ts";
import {
  base64urlDecode,
  base64urlEncode,
  decryptPushPayload,
  encryptPushPayload,
  generateVapidKeys,
  validatePushEndpoint,
  vapidAuthHeader,
} from "./push-crypto.ts";

async function makeUaKeys(): Promise<{
  publicKey: CryptoKey;
  privateKey: CryptoKey;
  publicBytes: Uint8Array<ArrayBuffer>;
  p256dh: string;
  authBytes: Uint8Array<ArrayBuffer>;
  auth: string;
}> {
  const pair = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  );
  const publicBytes = new Uint8Array(
    await crypto.subtle.exportKey("raw", pair.publicKey),
  );
  const authBytes = crypto.getRandomValues(
    new Uint8Array(new ArrayBuffer(16)),
  );
  return {
    publicKey: pair.publicKey,
    privateKey: pair.privateKey,
    publicBytes,
    p256dh: base64urlEncode(publicBytes),
    authBytes,
    auth: base64urlEncode(authBytes),
  };
}

function makeNoticeFeed(): NoticeFeed & { emit(entry: NoticeEntry): void } {
  const listeners = new Set<(entry: NoticeEntry) => void>();
  return {
    since() {
      return { entries: [], gap: false };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit(entry) {
      for (const listener of listeners) listener(entry);
    },
  };
}

async function importP256KeyPairFromRaw(
  rawPublicB64: string,
  rawPrivateB64: string,
): Promise<CryptoKeyPair> {
  const pub = base64urlDecode(rawPublicB64)!;
  const x = base64urlEncode(pub.subarray(1, 33));
  const y = base64urlEncode(pub.subarray(33, 65));
  const publicKey = await crypto.subtle.importKey(
    "raw",
    pub,
    { name: "ECDH", namedCurve: "P-256" },
    true,
    [],
  );
  const privateKey = await crypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", x, y, d: rawPrivateB64, ext: true },
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  );
  return { publicKey, privateKey };
}

Deno.test("RFC 8291 Section 5 test vector matches exact aes128gcm ciphertext", async () => {
  const plaintext = new TextEncoder().encode(
    "When I grow up, I want to be a watermelon",
  );
  const uaPubB64 =
    "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";
  const uaPrivB64 = "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94";
  const asPubB64 =
    "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8";
  const asPrivB64 = "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw";
  const authB64 = "BTBZMqHH6r4Tts7J_aSIgg";
  const saltB64 = "DGv6ra1nlYgDCS1FRnbzlw";
  const expectedB64 =
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN";

  const asKeyPair = await importP256KeyPairFromRaw(asPubB64, asPrivB64);
  const uaKeyPair = await importP256KeyPairFromRaw(uaPubB64, uaPrivB64);
  const salt = base64urlDecode(saltB64)!;

  const encrypted = await encryptPushPayload(plaintext, uaPubB64, authB64, {
    salt,
    asKeyPair,
  });
  assertEquals(base64urlEncode(encrypted), expectedB64);

  const decrypted = await decryptPushPayload(
    encrypted,
    uaKeyPair.privateKey,
    base64urlDecode(uaPubB64)!,
    base64urlDecode(authB64)!,
  );
  assertEquals(
    new TextDecoder().decode(decrypted),
    "When I grow up, I want to be a watermelon",
  );
});

Deno.test("encryptPushPayload and decryptPushPayload round-trip UTF-8 JSON", async () => {
  const ua = await makeUaKeys();
  const sample = JSON.stringify({
    profile: "stella",
    chat: "c0123456789abcdef",
    title: "[stella] 家庭群組 🏠",
    body: "今晚吃火鍋嗎？🍲",
  });
  const ciphertext = await encryptPushPayload(
    new TextEncoder().encode(sample),
    ua.p256dh,
    ua.auth,
  );
  const decrypted = await decryptPushPayload(
    ciphertext,
    ua.privateKey,
    ua.publicBytes,
    ua.authBytes,
  );
  assertEquals(new TextDecoder().decode(decrypted), sample);
});

Deno.test("vapidAuthHeader signs a valid RFC 8292 ES256 JWT", async () => {
  const vapid = await generateVapidKeys();
  const nowSec = 1_750_000_000;
  const header = await vapidAuthHeader(
    "https://web.push.apple.com/Qexample-token",
    "https://machine.tail.ts.net",
    vapid,
    nowSec,
  );
  const match =
    /^vapid t=([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+), k=([A-Za-z0-9_-]+)$/
      .exec(
        header,
      );
  assert(match, `unexpected header: ${header}`);
  const [, jwt, keyParam] = match;
  assertEquals(keyParam, vapid.publicKey);
  const [h64, p64, s64] = jwt.split(".");
  assertEquals(
    JSON.parse(new TextDecoder().decode(base64urlDecode(h64)!)),
    { typ: "JWT", alg: "ES256" },
  );
  assertEquals(
    JSON.parse(new TextDecoder().decode(base64urlDecode(p64)!)),
    {
      aud: "https://web.push.apple.com",
      exp: nowSec + 12 * 60 * 60,
      sub: "https://machine.tail.ts.net",
    },
  );
  const sig = base64urlDecode(s64)!;
  assertEquals(sig.byteLength, 64);
  const pubKey = await crypto.subtle.importKey(
    "raw",
    base64urlDecode(vapid.publicKey)!,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
  const ok = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    pubKey,
    sig,
    new TextEncoder().encode(`${h64}.${p64}`),
  );
  assert(ok);
});

Deno.test("validatePushEndpoint accepts trusted browser push relays and blocks SSRF and DNS rebinding targets", () => {
  const valid = [
    "https://fcm.googleapis.com/fcm/send/abc123",
    "https://web.push.apple.com/Qabc-123_456",
    "https://sg2p.web.push.apple.com/Qabc-123_456",
    "https://updates.push.services.mozilla.com/wpush/v2/gAAAAAB",
    "https://wns2-bl2p.notify.windows.com/w/?token=abc",
    "https://fcm.googleapis.com:443/fcm/send/xyz",
  ];
  for (const url of valid) {
    assert(validatePushEndpoint(url) !== null, `expected valid: ${url}`);
  }

  const invalid = [
    "",
    "http://fcm.googleapis.com/fcm/send/abc",
    "javascript:alert(1)",
    "https://127.0.0.1/push",
    "https://127.0.0.1.sslip.io/push",
    "https://evil.example/push",
    "https://evilpush.apple.com/push",
    "https://push.apple.com/push",
    "https://100.113.231.96/push",
    "https://8.8.8.8/push",
    "https://0x7f000001/push",
    "https://[::1]/push",
    "https://[fd7a:115c:a1e0::1]/push",
    "https://localhost/push",
    "https://sub.localhost/push",
    "https://printer.local/push",
    "https://mac.tail2b72cd.ts.net/push",
    "https://service.internal/push",
    "https://intranet/push",
    "https://fcm.googleapis.com:8443/fcm/send/abc",
    "https://user:pass@fcm.googleapis.com/fcm/send/abc",
    `https://fcm.googleapis.com/${"a".repeat(2050)}`,
  ];
  for (const url of invalid) {
    assertEquals(validatePushEndpoint(url), null, `expected invalid: ${url}`);
  }
});

Deno.test("WebPushManager persists VAPID keys with 0600 mode and manages multi-profile subscriptions", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "enil-push-" });
  const stellaDir = `${stateDir}/profiles/stella`;
  await Deno.mkdir(stellaDir, { recursive: true });
  const profiles = {
    stateDirOf(name: string) {
      return name === "stella" ? stellaDir : null;
    },
  };
  const ua = await makeUaKeys();
  const endpoint = "https://web.push.apple.com/Qdevice-1";

  let manager = await WebPushManager.open({
    stateDir,
    profiles,
    log: () => {},
  });
  try {
    const firstKey = manager.publicKey;
    const stat = await Deno.stat(`${stateDir}/web-push.json`);
    if (stat.mode !== null) {
      assertEquals(stat.mode & 0o777, 0o600);
    }

    // Invalid profile & invalid keys are rejected.
    const badProfile = await manager.subscribe({
      endpoint,
      keys: { p256dh: ua.p256dh, auth: ua.auth },
      profile: "nonexistent",
    });
    assertEquals(badProfile.ok, false);
    const badKey = await manager.subscribe({
      endpoint,
      keys: { p256dh: "AAAA", auth: ua.auth },
      profile: "default",
    });
    assertEquals(badKey.ok, false);

    // Subscribe both default and stella on the same device endpoint.
    const subDefault = await manager.subscribe({
      endpoint,
      keys: { p256dh: ua.p256dh, auth: ua.auth },
      profile: "default",
      hidePreview: false,
    });
    assertEquals(subDefault.ok, true);
    const subStella = await manager.subscribe({
      endpoint,
      keys: { p256dh: ua.p256dh, auth: ua.auth },
      profile: "stella",
      hidePreview: true,
    });
    assertEquals(subStella.ok, true);
    assert(subDefault.ok && subStella.ok && subDefault.id === subStella.id);
    assertEquals(manager.subscriptionCount(), 1);
    assertEquals(manager.statusFor(endpoint, "default"), {
      subscribed: true,
      hidePreview: true,
      publicKey: firstKey,
    });
    assertEquals(manager.statusFor(endpoint, "stella"), {
      subscribed: true,
      hidePreview: true,
      publicKey: firstKey,
    });

    // Reload from disk keeps VAPID key and both profiles.
    manager.close();
    manager = await WebPushManager.open({ stateDir, profiles, log: () => {} });
    assertEquals(manager.publicKey, firstKey);
    assertEquals(manager.subscriptionCount(), 1);
    assertEquals(manager.statusFor(endpoint, "stella").subscribed, true);

    // Unsubscribing stella leaves default subscribed.
    assertEquals(
      await manager.unsubscribe({ endpoint, profile: "stella" }),
      { ok: true, removed: false },
    );
    assertEquals(manager.statusFor(endpoint, "stella").subscribed, false);
    assertEquals(manager.statusFor(endpoint, "default").subscribed, true);
    assertEquals(manager.subscriptionCount(), 1);

    // Unsubscribing default removes the subscription record completely.
    assertEquals(
      await manager.unsubscribe({ endpoint, profile: "default" }),
      { ok: true, removed: true },
    );
    assertEquals(manager.subscriptionCount(), 0);
  } finally {
    manager.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("WebPushManager dispatches encrypted notices, respects hidePreview, ignores clear, and prunes 410/stale", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "enil-push-send-" });
  const ua = await makeUaKeys();
  const endpoint = "https://fcm.googleapis.com/fcm/send/phone-1";
  const feed = makeNoticeFeed();
  let nowMs = 1_750_000_000_000;
  let nextStatus = 201;
  const sent: Array<{
    url: string;
    headers: Headers;
    body: Uint8Array;
  }> = [];
  const fakeFetch: typeof fetch = (input, init) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.href
      : input.url;
    const headers = new Headers(init?.headers);
    const body = init?.body instanceof Uint8Array
      ? new Uint8Array(init.body)
      : new Uint8Array();
    sent.push({ url, headers, body });
    return Promise.resolve(new Response(null, { status: nextStatus }));
  };

  const manager = await WebPushManager.open({
    stateDir,
    notices: feed,
    fetch: fakeFetch,
    log: () => {},
    pruneAfterMs: 1_000,
    maxFailures: 3,
    now: () => nowMs,
  });
  try {
    manager.setSubject("termtekmac-mini.tail2b72cd.ts.net");
    await manager.subscribe({
      endpoint,
      keys: { p256dh: ua.p256dh, auth: ua.auth },
      profile: "default",
      hidePreview: false,
    });

    // Clear events must NEVER trigger a push (userVisibleOnly compliance).
    await manager.dispatchNotice("default", {
      id: "boot.1",
      kind: "clear",
      chat: "u1234567890abcdef",
      upTo: "99",
    });
    assertEquals(sent.length, 0);

    // Normal notice sends encrypted payload with opaque Topic and VAPID auth.
    nowMs += 30 * 60 * 1000;
    await manager.dispatchNotice("default", {
      id: "boot.2",
      kind: "notice",
      chat: "u1234567890abcdef",
      msg: "100",
      title: "Alice",
      body: "吃飯了嗎？",
      at: nowMs,
    });
    assertEquals(sent.length, 1);
    assertEquals(sent[0].url, endpoint);
    assertEquals(sent[0].headers.get("content-encoding"), "aes128gcm");
    assertEquals(sent[0].headers.get("ttl"), "86400");
    assertEquals(sent[0].headers.get("urgency"), "high");
    assertMatch(
      sent[0].headers.get("authorization") ?? "",
      /^vapid t=.+, k=.+$/,
    );
    const topic = sent[0].headers.get("topic") ?? "";
    assertMatch(topic, /^[A-Za-z0-9_-]{1,32}$/);
    assert(!topic.includes("u1234567890abcdef"));

    const decrypted1 = JSON.parse(
      new TextDecoder().decode(
        await decryptPushPayload(
          sent[0].body,
          ua.privateKey,
          ua.publicBytes,
          ua.authBytes,
        ),
      ),
    );
    assertEquals(decrypted1, {
      profile: "default",
      chat: "u1234567890abcdef",
      msg: "100",
      title: "Alice",
      body: "吃飯了嗎？",
      at: nowMs,
    });

    // Frequent pushes (<1h apart) still persist lastSuccessAt once an hour elapses since last persist.
    nowMs += 35 * 60 * 1000;
    await manager.dispatchNotice("default", {
      id: "boot.2b",
      kind: "notice",
      chat: "u1234567890abcdef",
      msg: "100b",
      title: "Alice",
      body: "第二則",
      at: nowMs,
    });
    const onDisk = JSON.parse(
      await Deno.readTextFile(`${stateDir}/web-push.json`),
    );
    assertEquals(onDisk.subscriptions[0].lastSuccessAt, nowMs);

    // hidePreview hides sender name and message body but keeps chat for tap navigation.
    await manager.subscribe({
      endpoint,
      keys: { p256dh: ua.p256dh, auth: ua.auth },
      profile: "default",
      hidePreview: true,
    });
    await manager.dispatchNotice("default", {
      id: "boot.3",
      kind: "notice",
      chat: "u1234567890abcdef",
      msg: "101",
      title: "Alice",
      body: "秘密訊息",
      at: nowMs,
    });
    assertEquals(sent.length, 3);
    const decrypted2 = JSON.parse(
      new TextDecoder().decode(
        await decryptPushPayload(
          sent[2].body,
          ua.privateKey,
          ua.publicBytes,
          ua.authBytes,
        ),
      ),
    );
    assertEquals(decrypted2.title, "Line Web");
    assert(!String(decrypted2.body).includes("秘密訊息"));
    assertEquals(decrypted2.chat, "u1234567890abcdef");

    // 410 immediately prunes the expired subscription.
    nextStatus = 410;
    const testRes = await manager.sendTest({ endpoint, profile: "default" });
    assertEquals(testRes.ok, false);
    assertEquals(manager.subscriptionCount(), 0);

    // Re-subscribe and verify transient failure pruning after maxFailures + pruneAfterMs.
    nextStatus = 500;
    await manager.subscribe({
      endpoint,
      keys: { p256dh: ua.p256dh, auth: ua.auth },
      profile: "default",
    });
    await manager.dispatchNotice("default", {
      id: "boot.4",
      kind: "notice",
      chat: "u1",
      msg: "1",
      title: "A",
      body: "1",
    });
    await manager.dispatchNotice("default", {
      id: "boot.5",
      kind: "notice",
      chat: "u1",
      msg: "2",
      title: "A",
      body: "2",
    });
    assertEquals(manager.subscriptionCount(), 1);
    nowMs += 2_000;
    await manager.dispatchNotice("default", {
      id: "boot.6",
      kind: "notice",
      chat: "u1",
      msg: "3",
      title: "A",
      body: "3",
    });
    assertEquals(manager.subscriptionCount(), 0);
  } finally {
    manager.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("WebPushManager watches child profile events tail-only and filters own/muted/hidden messages", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "enil-push-profile-" });
  const stellaDir = `${stateDir}/profiles/stella`;
  await Deno.mkdir(stellaDir, { recursive: true });
  const nowMs = 1_750_000_000_000;

  // Pre-existing state and historical event before subscribing.
  await Deno.writeTextFile(
    `${stellaDir}/state.json`,
    JSON.stringify({
      me: { mid: "ume-stella" },
      chats: [
        { mid: "cgrp-team", name: "工作群組" },
        { mid: "cmuted", name: "靜音群", muted: true },
        { mid: "chidden", name: "隱藏群", hidden: true },
        { mid: "ubob", name: "Bob" },
      ],
    }),
  );
  await Deno.writeTextFile(
    `${stellaDir}/events.json`,
    JSON.stringify({
      bootId: "stella-boot-1",
      events: [
        {
          seq: 1,
          at: nowMs - 10_000,
          kind: "message",
          chat: "ubob",
          message: {
            id: "10",
            chat: "ubob",
            from: "ubob",
            fromName: "Bob",
            text: "歷史訊息不該推播",
            contentType: "NONE",
          },
        },
      ],
    }),
  );

  const ua = await makeUaKeys();
  const endpoint = "https://web.push.apple.com/Qstella-phone";
  const delivered: Array<Record<string, unknown>> = [];
  const fakeFetch: typeof fetch = async (_input, init) => {
    const body = init?.body instanceof Uint8Array
      ? new Uint8Array(init.body)
      : new Uint8Array();
    const plain = await decryptPushPayload(
      body,
      ua.privateKey,
      ua.publicBytes,
      ua.authBytes,
    );
    delivered.push(JSON.parse(new TextDecoder().decode(plain)));
    return new Response(null, { status: 201 });
  };

  const manager = await WebPushManager.open({
    stateDir,
    profiles: {
      stateDirOf(name: string) {
        return name === "stella" ? stellaDir : null;
      },
    },
    fetch: fakeFetch,
    log: () => {},
    profilePollMs: 60_000,
    now: () => nowMs,
  });

  try {
    await manager.subscribe({
      endpoint,
      keys: { p256dh: ua.p256dh, auth: ua.auth },
      profile: "stella",
      hidePreview: false,
    });
    // Historical seq 1 must NOT be pushed.
    assertEquals(delivered.length, 0);

    // Append own, muted, hidden, unsent, and two real incoming events.
    await Deno.writeTextFile(
      `${stellaDir}/events.json`,
      JSON.stringify({
        bootId: "stella-boot-1",
        events: [
          {
            seq: 2,
            at: nowMs,
            kind: "message",
            chat: "ubob",
            message: {
              id: "11",
              chat: "ubob",
              from: "ume-stella",
              fromName: "Stella",
              text: "自己傳的",
              contentType: "NONE",
            },
          },
          {
            seq: 3,
            at: nowMs,
            kind: "message",
            chat: "cmuted",
            message: {
              id: "12",
              chat: "cmuted",
              from: "ualice",
              fromName: "Alice",
              text: "靜音訊息",
              contentType: "NONE",
            },
          },
          {
            seq: 4,
            at: nowMs,
            kind: "message",
            chat: "chidden",
            message: {
              id: "13",
              chat: "chidden",
              from: "ualice",
              fromName: "Alice",
              text: "隱藏訊息",
              contentType: "NONE",
            },
          },
          {
            seq: 5,
            at: nowMs,
            kind: "message",
            chat: "cgrp-team",
            message: {
              id: "14",
              chat: "cgrp-team",
              from: "ualice",
              fromName: "Alice",
              text: "報表好了",
              contentType: "NONE",
            },
          },
          {
            seq: 6,
            at: nowMs,
            kind: "message",
            chat: "ubob",
            message: {
              id: "15",
              chat: "ubob",
              from: "ubob",
              fromName: "Bob",
              text: "",
              contentType: "IMAGE",
            },
          },
        ],
      }),
    );

    await manager.pollProfileNow("stella");
    await manager.flush();
    assertEquals(delivered.length, 2);
    delivered.sort((a, b) => Number(a.msg) - Number(b.msg));
    assertEquals(delivered[0], {
      profile: "stella",
      chat: "cgrp-team",
      msg: "14",
      title: "[stella] 工作群組",
      body: "Alice: 報表好了",
      at: nowMs,
    });
    assertEquals(delivered[1], {
      profile: "stella",
      chat: "ubob",
      msg: "15",
      title: "[stella] Bob",
      body: "[圖片]",
      at: nowMs,
    });

    await manager.removeProfile("stella");
    assertEquals(manager.subscriptionCount(), 0);
  } finally {
    manager.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("unsubscribing one profile on a shared endpoint drops queued notices for that profile", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "enil-push-queue-" });
  const stellaDir = `${stateDir}/profiles/stella`;
  await Deno.mkdir(stellaDir, { recursive: true });
  const ua = await makeUaKeys();
  const endpoint = "https://web.push.apple.com/Qshared-queue";
  let started = 0;
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const listeners = new Set<(entry: NoticeEntry) => void>();
  const feed: NoticeFeed = {
    since: () => ({ entries: [], gap: false }),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };

  const manager = await WebPushManager.open({
    stateDir,
    notices: feed,
    profiles: {
      stateDirOf: (name) => (name === "stella" ? stellaDir : null),
    },
    profilePollMs: 60_000,
    log: () => {},
    fetch: async () => {
      started++;
      await gate;
      return new Response(null, { status: 201 });
    },
  });
  try {
    // NoticeFeed listener attaches lazily only when default is subscribed.
    assertEquals(listeners.size, 0);
    await manager.subscribe({
      endpoint,
      keys: { p256dh: ua.p256dh, auth: ua.auth },
      profile: "default",
    });
    assertEquals(listeners.size, 1);
    await manager.subscribe({
      endpoint,
      keys: { p256dh: ua.p256dh, auth: ua.auth },
      profile: "stella",
    });

    const tasks = Array.from(
      { length: 6 },
      (_, i) =>
        manager.dispatchNotice("default", {
          id: `b.${i}`,
          kind: "notice",
          chat: "ufoo",
          msg: String(i),
          title: "Alice",
          body: `msg ${i}`,
        }),
    );
    while (started < 4) await new Promise((r) => setTimeout(r, 5));
    await manager.unsubscribe({ endpoint, profile: "default" });
    assertEquals(listeners.size, 0);
    assertEquals(manager.statusFor(endpoint, "default").subscribed, false);
    assertEquals(manager.statusFor(endpoint, "stella").subscribed, true);

    release();
    await Promise.all(tasks);
    // Only the 4 already-started pushes should have hit fetch; the 2 queued default notices were skipped.
    assertEquals(started, 4);
  } finally {
    manager.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("child profile event polling does not block on slow push delivery", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "enil-push-nonblock-" });
  const stellaDir = `${stateDir}/profiles/stella`;
  await Deno.mkdir(stellaDir, { recursive: true });
  const nowMs = 1_750_000_000_000;
  await Deno.writeTextFile(
    `${stellaDir}/state.json`,
    JSON.stringify({
      me: { mid: "ume-stella" },
      chats: [{ mid: "ubob", name: "Bob" }],
    }),
  );
  await Deno.writeTextFile(
    `${stellaDir}/events.json`,
    JSON.stringify({ bootId: "stella-boot-1", events: [] }),
  );
  const ua = await makeUaKeys();
  const endpoint = "https://web.push.apple.com/Qslow-relay";
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let delivered = 0;

  const manager = await WebPushManager.open({
    stateDir,
    profiles: {
      stateDirOf: (name) => (name === "stella" ? stellaDir : null),
    },
    profilePollMs: 60_000,
    log: () => {},
    now: () => nowMs,
    fetch: async () => {
      await gate;
      delivered++;
      return new Response(null, { status: 201 });
    },
  });
  try {
    await manager.subscribe({
      endpoint,
      keys: { p256dh: ua.p256dh, auth: ua.auth },
      profile: "stella",
    });

    // Write seq 1 and poll: pollProfileNow must return immediately even while fetch is blocked.
    await Deno.writeTextFile(
      `${stellaDir}/events.json`,
      JSON.stringify({
        bootId: "stella-boot-1",
        events: [{
          seq: 1,
          at: nowMs,
          kind: "message",
          chat: "ubob",
          message: {
            id: "101",
            chat: "ubob",
            from: "ubob",
            fromName: "Bob",
            text: "first",
            contentType: "NONE",
          },
        }],
      }),
    );
    await manager.pollProfileNow("stella");
    assertEquals(delivered, 0);

    // Write seq 2 while seq 1 push is still blocked; second poll must also complete immediately.
    await Deno.writeTextFile(
      `${stellaDir}/events.json`,
      JSON.stringify({
        bootId: "stella-boot-1",
        events: [{
          seq: 2,
          at: nowMs + 1,
          kind: "message",
          chat: "ubob",
          message: {
            id: "102",
            chat: "ubob",
            from: "ubob",
            fromName: "Bob",
            text: "second",
            contentType: "NONE",
          },
        }],
      }),
    );
    await manager.pollProfileNow("stella");
    assertEquals(delivered, 0);

    release();
    await manager.flush();
    assertEquals(delivered, 2);
  } finally {
    manager.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});
