/** Static ownership checks for production TS and browser JS via Deno.lint. */
import { assert, assertEquals } from "@std/assert";

type Expr = Deno.lint.Expression;
type Stringish = Expr | Deno.lint.SpreadElement | Deno.lint.PrivateIdentifier;

const DAEMON_DIR = new URL("./", import.meta.url);
const SESSION = "modules/session.ts";
const RESTR = "modules/restriction.ts";
const LOGIN = "modules/login.ts";
const LIFT = "liftRestriction";
const SESS_LOGIN = new Set(["setClient", "bumpSessionGeneration"]);
const LIFT_FNS = new Set(["onLoggedIn", "logoutNow", "syncNow"]);
const CONN_JS = "web/public/js/connection.js";
const DRAFT_JS = "web/public/js/draft-sync.js";
const PREVIEW_JS = "web/public/js/preview-loader.js";
const RPC_OWNERS = new Map([
  ["draftSet", DRAFT_JS],
  ["draftClear", DRAFT_JS],
  ["draftsList", DRAFT_JS],
  ["preview", PREVIEW_JS],
]);
const SERVER_RE = /server$/i;
const SOCK_RE = /^(?:socket|ws|webSocket)$/i;
const SOCK_SUFFIX_RE = /(?:Socket|Ws)$/;
const PURE_POLICY = new Set([
  "web/public/js/sync-engine.js",
  "modules/index-lifecycle.ts",
]);
const EFFECTS = new Set([
  "document",
  "window",
  "navigator",
  "fetch",
  "WebSocket",
  "XMLHttpRequest",
  "localStorage",
  "sessionStorage",
  "indexedDB",
  "caches",
  "setTimeout",
  "setInterval",
  "clearTimeout",
  "clearInterval",
  "Deno",
]);

function norm(name: string): string {
  return name.replaceAll("\\", "/").replace(/^\.\//, "");
}

function resolveRel(from: string, spec: string): string | null {
  if (!spec.startsWith(".") && !spec.startsWith("/")) return null;
  const url = new URL(spec, new URL(from, DAEMON_DIR));
  return url.href.startsWith(DAEMON_DIR.href)
    ? url.href.slice(DAEMON_DIR.href.length).split(/[?#]/)[0]
    : null;
}

function unwrap(e: Expr): Expr {
  for (;;) {
    if (e.type === "ChainExpression") e = e.expression;
    else if (e.type === "TSNonNullExpression") e = e.expression;
    else if (e.type === "TSAsExpression") e = e.expression;
    else if (e.type === "TSSatisfiesExpression") e = e.expression;
    else if (e.type === "TSTypeAssertion") e = e.expression;
    else return e;
  }
}

function strLit(n: Stringish): string | null {
  if (n.type === "Literal" && typeof n.value === "string") return n.value;
  if (n.type !== "TemplateLiteral") return null;
  if (n.expressions.length !== 0 || n.quasis.length !== 1) return null;
  return n.quasis[0].cooked;
}

function keyOf(n: Stringish, computed: boolean): string | null {
  return !computed && n.type === "Identifier" ? n.name : strLit(n);
}

function isGlobal(expr: Expr, name: string): boolean {
  const e = unwrap(expr);
  if (e.type === "Identifier") return e.name === name;
  if (e.type !== "MemberExpression") return false;
  return keyOf(e.property, e.computed) === name;
}

function isValueRef(node: Deno.lint.Identifier): boolean {
  const p = node.parent;
  if (p.type.startsWith("Import") && p.type !== "ImportExpression") {
    return false;
  }
  if (p.type === "ExportSpecifier") return p.local === node;
  if (p.type === "MemberExpression") return p.computed || p.property !== node;
  if (p.type === "Property") {
    if (p.parent.type === "ObjectPattern") return p.computed && p.key === node;
    return p.computed || p.shorthand || p.key !== node;
  }
  if (p.type === "MethodDefinition" || p.type === "PropertyDefinition") {
    return p.computed || p.key !== node;
  }
  return p.type !== "TSPropertySignature" || p.computed || p.key !== node;
}

function topLevelFn(ctx: Deno.lint.RuleContext, n: Deno.lint.Node): string {
  const raw = ctx.sourceCode.getAncestors(n);
  const c = raw[0]?.type === "Program" ? raw : [...raw].reverse();
  let i = 1;
  let d = c[0]?.type === "Program" ? c[i] : undefined;
  if (d?.type === "ExportNamedDeclaration") d = c[++i];
  else if (d?.type === "ExportDefaultDeclaration") d = c[++i];
  if (d?.type === "FunctionDeclaration") return d.id?.name ?? "";
  const v = d?.type === "VariableDeclaration" ? c[i + 1] : undefined;
  if (v?.type !== "VariableDeclarator") return "";
  if (v.id.type !== "Identifier") return "";
  const t = v.init?.type;
  const fn = t === "ArrowFunctionExpression" || t === "FunctionExpression";
  return fn ? v.id.name : "";
}

function isAllowedListen(expr: Expr): boolean {
  const o = unwrap(expr);
  if (o.type === "Identifier") {
    return o.name === "Deno" || SERVER_RE.test(o.name);
  }
  const fn = o.type === "CallExpression" ? unwrap(o.callee) : o;
  if (fn.type === "Identifier") return SERVER_RE.test(fn.name);
  if (fn.type !== "MemberExpression") return false;
  const p = keyOf(fn.property, fn.computed);
  if (o === fn && p === "Deno") return isGlobal(o.object, "globalThis");
  return p !== null && SERVER_RE.test(p);
}

function createTsRule(ctx: Deno.lint.RuleContext): Deno.lint.LintVisitor {
  const file = norm(ctx.filename);
  if (!/\.[cm]?tsx?$/.test(file)) return {};
  const ns = new Map<string, string>();
  const sqlConstants = new Map<string, Expr>();
  const liftIds = new Set<string>();
  const rep = (node: Deno.lint.Node, message: string) =>
    ctx.report({ node, message });
  const checkLift = (node: Deno.lint.Node) => {
    if (file === RESTR) return;
    if (file !== LOGIN || !LIFT_FNS.has(topLevelFn(ctx, node))) {
      rep(node, `${LIFT} is restricted to ${LOGIN} owners`);
    }
  };
  const checkSym = (node: Deno.lint.Node, mod: string, name: string) => {
    if (mod === SESSION && SESS_LOGIN.has(name)) {
      if (file !== LOGIN && file !== SESSION) {
        rep(node, `${name} from ${SESSION} is owned by ${LOGIN}`);
      }
    } else if (mod === RESTR && name === LIFT) {
      checkLift(node);
    }
  };

  return {
    Program(node: Deno.lint.Program) {
      for (const s of node.body) {
        if (s.type === "ImportDeclaration") {
          if (s.importKind === "type") continue;
          const mod = resolveRel(file, s.source.value);
          if (mod !== SESSION && mod !== RESTR) continue;
          for (const sp of s.specifiers) {
            if (sp.type === "ImportNamespaceSpecifier") {
              ns.set(sp.local.name, mod);
              continue;
            }
            if (sp.type !== "ImportSpecifier") continue;
            if (sp.importKind === "type") continue;
            const name = keyOf(sp.imported, false);
            if (mod === RESTR && name === LIFT && file === LOGIN) {
              liftIds.add(sp.local.name);
            } else if (name) {
              checkSym(sp, mod, name);
            }
          }
        } else if (s.type === "ExportNamedDeclaration") {
          if (s.exportKind === "type" || !s.source) continue;
          const mod = resolveRel(file, s.source.value);
          if ((mod !== SESSION && mod !== RESTR) || file === mod) continue;
          for (const sp of s.specifiers) {
            if (sp.exportKind === "type") continue;
            const name = keyOf(sp.local, false);
            if (!name) continue;
            const sess = mod === SESSION && SESS_LOGIN.has(name);
            if (sess || (mod === RESTR && name === LIFT)) {
              rep(sp, `re-export of ${name} from ${mod} is forbidden`);
            }
          }
        } else if (s.type === "ExportAllDeclaration") {
          if (s.exportKind === "type") continue;
          const mod = resolveRel(file, s.source.value);
          if ((mod === SESSION || mod === RESTR) && file !== mod) {
            rep(s, `wildcard re-export from ${mod} is forbidden`);
          }
        }
      }
    },
    Identifier(node: Deno.lint.Identifier) {
      if (liftIds.has(node.name) && isValueRef(node)) checkLift(node);
    },
    MemberExpression(node: Deno.lint.MemberExpression) {
      const o = unwrap(node.object);
      const mod = o.type === "Identifier" ? ns.get(o.name) : undefined;
      const p = mod ? keyOf(node.property, node.computed) : null;
      if (mod && p) checkSym(node, mod, p);
    },
    VariableDeclarator(node: Deno.lint.VariableDeclarator) {
      if (!node.init) return;
      const init = unwrap(node.init);
      const mod = init.type === "Identifier" ? ns.get(init.name) : undefined;
      if (node.id.type === "Identifier") {
        if (mod) ns.set(node.id.name, mod);
        if (
          node.parent.type === "VariableDeclaration" &&
          node.parent.kind === "const" &&
          (init.type === "Literal" || init.type === "TemplateLiteral")
        ) sqlConstants.set(node.id.name, init);
        return;
      }
      if (!mod || node.id.type !== "ObjectPattern") return;
      for (const prop of node.id.properties) {
        if (prop.type !== "Property") continue;
        const name = keyOf(prop.key, prop.computed);
        if (name) checkSym(prop, mod, name);
      }
    },
    CallExpression(node: Deno.lint.CallExpression) {
      const c = unwrap(node.callee);
      if (
        c.type === "Identifier" &&
        ((file === RESTR && c.name === LIFT) ||
          (file === SESSION && SESS_LOGIN.has(c.name)))
      ) {
        rep(node, `${c.name} must be called from ${LOGIN}`);
      }
      if (c.type !== "MemberExpression") return;
      const method = keyOf(c.property, c.computed);
      if (method === "prepare" || method === "exec") {
        checkSqlWrite(ctx, file, node, sqlConstants);
      }
      if (method !== "listen" || file === SESSION) return;
      if (!isAllowedListen(c.object)) {
        rep(node, `direct LINE .listen() is owned by ${SESSION}`);
      }
    },
  };
}

function createBrowserRule(ctx: Deno.lint.RuleContext): Deno.lint.LintVisitor {
  const file = norm(ctx.filename);
  if (!file.startsWith("web/public/") || !/\.[cm]?js$/.test(file)) return {};
  const wsCtors = new Set(["WebSocket", "WebSocketClass"]);
  const sockVars = new Set<string>();
  const xhrVars = new Set<string>();
  const rpcVars = new Set<string>();
  const rep = (node: Deno.lint.Node, message: string) =>
    ctx.report({ node, message });
  const isWs = (expr: Expr): boolean => {
    const e = unwrap(expr);
    if (e.type === "Identifier" && wsCtors.has(e.name)) return true;
    return isGlobal(e, "WebSocket");
  };
  const isSock = (expr: Expr): boolean => {
    const e = unwrap(expr);
    if (e.type === "NewExpression") return isWs(e.callee);
    if (e.type === "LogicalExpression") {
      return isSock(e.left) || isSock(e.right);
    }
    if (e.type === "MemberExpression") {
      const p = keyOf(e.property, e.computed);
      return p !== null && SOCK_RE.test(p);
    }
    if (e.type !== "Identifier" || xhrVars.has(e.name)) return false;
    if (sockVars.has(e.name)) return true;
    return SOCK_RE.test(e.name) || SOCK_SUFFIX_RE.test(e.name);
  };
  const isRpc = (expr: Expr): boolean => {
    const e = unwrap(expr);
    if (e.type === "Identifier") {
      if (rpcVars.has(e.name) || e.name === "rpc") return true;
      return /command$/i.test(e.name);
    }
    if (e.type !== "MemberExpression") return false;
    const p = keyOf(e.property, e.computed);
    return p === "command" || p === "rpc";
  };
  const track = (name: string, rhs: Expr) => {
    const e = unwrap(rhs);
    if (e.type === "NewExpression" && isGlobal(e.callee, "XMLHttpRequest")) {
      xhrVars.add(name);
      sockVars.delete(name);
    } else if (isWs(e)) {
      wsCtors.add(name);
    } else if (isSock(e)) {
      sockVars.add(name);
      xhrVars.delete(name);
    }
    if (isRpc(e)) rpcVars.add(name);
  };

  return {
    VariableDeclarator(node: Deno.lint.VariableDeclarator) {
      if (!node.init) return;
      if (node.id.type === "Identifier") {
        track(node.id.name, node.init);
        return;
      }
      if (node.id.type !== "ObjectPattern") return;
      for (const prop of node.id.properties) {
        if (prop.type !== "Property") continue;
        const k = keyOf(prop.key, prop.computed);
        const v = prop.value;
        const id = v.type === "AssignmentPattern" ? v.left : v;
        if (!k || id.type !== "Identifier") continue;
        if (k === "WebSocket") wsCtors.add(id.name);
        if (SOCK_RE.test(k)) sockVars.add(id.name);
        if (k === "command" || k === "rpc") rpcVars.add(id.name);
      }
    },
    AssignmentExpression(node: Deno.lint.AssignmentExpression) {
      if (node.left.type === "Identifier") track(node.left.name, node.right);
    },
    NewExpression(node: Deno.lint.NewExpression) {
      if (file !== CONN_JS && isWs(node.callee)) {
        rep(node, `WebSocket construction is owned by ${CONN_JS}`);
      }
    },
    CallExpression(node: Deno.lint.CallExpression) {
      const c = unwrap(node.callee);
      if (file !== CONN_JS && c.type === "MemberExpression") {
        if (keyOf(c.property, c.computed) === "send" && isSock(c.object)) {
          rep(node, `direct socket .send() is owned by ${CONN_JS}`);
        }
      }
      if (!isRpc(c) || node.arguments.length === 0) return;
      const cmd = strLit(node.arguments[0]);
      const owner = cmd ? RPC_OWNERS.get(cmd) : undefined;
      if (owner && file !== owner) {
        rep(node, `RPC "${cmd}" is owned by ${owner}`);
      }
    },
  };
}

// The import graph controls access to SQLite. Also check literal writes on
// borrowed handles, including writes accidentally made by the other owner.
function checkSqlWrite(
  ctx: Deno.lint.RuleContext,
  file: string,
  node: Deno.lint.CallExpression,
  constants: Map<string, Expr>,
) {
  const first = node.arguments[0];
  const arg = first?.type === "Identifier" ? constants.get(first.name) : first;
  if (!arg) return;
  const sql = arg.type === "TemplateLiteral"
    ? arg.quasis.map((q) => q.cooked).join("?")
    : strLit(arg);
  if (!sql) return;
  const writes =
    /\b(?:insert(?:\s+or\s+\w+)?\s+into|replace\s+into|update(?:\s+or\s+\w+)?|delete\s+from|drop\s+table(?:\s+if\s+exists)?|alter\s+table)\s+(?:main\.)?["`\[]?(event_meta|events|messages(?:_cjk_fts|_fts)?|indexed_files|history_sources|history_rows)\b/gi;
  for (const match of sql.matchAll(writes)) {
    const table = match[1].toLowerCase();
    const owner = table.startsWith("event")
      ? "modules/eventlog.ts"
      : "modules/index.ts";
    if (
      file === owner ||
      (file === "modules/historypages.ts" && table.startsWith("history_"))
    ) continue;
    ctx.report({ node, message: `write to ${table} belongs in ${owner}` });
  }
}

function policyRule(ctx: Deno.lint.RuleContext): Deno.lint.LintVisitor {
  const pure = PURE_POLICY.has(norm(ctx.filename));
  function check(node: Deno.lint.Node, name: string | null) {
    if (name && EFFECTS.has(name)) {
      ctx.report({ node, message: `keep ${name} outside the policy module` });
    }
  }
  return {
    // Computed import targets need an AST check even when the resolver has
    // no corresponding edge. Type queries use TSImportType and are safe.
    ImportExpression(node) {
      ctx.report({ node, message: "use a static production import" });
    },
    Identifier(node) {
      if (pure && isValueRef(node)) check(node, node.name);
    },
    MemberExpression(node) {
      if (
        pure && node.object.type === "Identifier" &&
        node.object.name === "globalThis"
      ) check(node, keyOf(node.property, node.computed));
    },
  };
}

const PLUGIN: Deno.lint.Plugin = {
  name: "ownership",
  rules: {
    "policy": { create: policyRule },
    "ts-owners": { create: createTsRule },
    "browser-owners": { create: createBrowserRule },
  },
};

function lint(file: string, source: string): Deno.lint.Diagnostic[] {
  return Deno.lint.runPlugin(PLUGIN, file, source);
}

// Only test harness files that need non-production patterns (dynamic import of
// sliced test blocks) are excluded; production *_helper.ts files stay scanned.
const TEST_HARNESS = new Set(["slice_helper.ts"]);

function shouldLint(rel: string): boolean {
  const file = norm(rel);
  if (/\.[cm]?tsx?$/.test(file)) {
    return !/_test\.[cm]?tsx?$/.test(file) && !TEST_HARNESS.has(file);
  }
  return file.startsWith("web/public/") && /\.[cm]?js$/.test(file) &&
    file !== "web/public/js/app-bundle.js";
}

async function collectFiles(dir: URL, rel = ""): Promise<string[]> {
  const out: string[] = [];
  for await (const e of Deno.readDir(dir)) {
    if (e.name.startsWith(".")) continue;
    const next = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory) {
      if (next !== "vendor" && next !== "bench") {
        out.push(...await collectFiles(new URL(`${e.name}/`, dir), next));
      }
      continue;
    }
    if (e.isFile && shouldLint(next)) out.push(next);
  }
  return out.sort();
}

Deno.test("production TS and browser JS obey ownership rules", async () => {
  const files = await collectFiles(DAEMON_DIR);
  for (const r of [LOGIN, SESSION, RESTR, CONN_JS, DRAFT_JS, PREVIEW_JS]) {
    assert(files.includes(r), `expected ${r} in scan`);
  }
  const hits: string[] = [];
  for (const file of files) {
    const src = await Deno.readTextFile(new URL(file, DAEMON_DIR));
    for (const d of lint(file, src)) {
      const line = src.slice(0, d.range[0]).split("\n").length;
      hits.push(`${file}:${line}: ${d.message}`);
    }
  }
  assertEquals(hits, []);
});

Deno.test("ownership fixtures cover owners, aliases, comments, violations", () => {
  const allowed: Array<[string, string]> = [
    [
      LOGIN,
      `import { setClient as sc, bumpSessionGeneration as b } from "./session.ts";
import { liftRestriction as lift } from "./restriction.ts";
import * as r from "./restriction.ts";
function onLoggedIn(c: unknown) { b(); sc(c); lift(); }
function logoutNow() { return (async () => { lift(); })(); }
function syncNow() { r.liftRestriction(); }
function other() { r.haltForRestriction(); }`,
    ],
    [SESSION, "export function f(c: { listen(): void }) { c.listen(); }"],
    [
      "daemon.ts",
      `import type { setClient } from "./modules/session.ts";
Deno.listen({ port: 0 });
globalThis.Deno.listen({ port: 0 });
server.listen(8080);`,
    ],
    [
      "modules/other.ts",
      `import { setClient } from "./other-session.ts";
import * as s from "./session.ts";
// import { setClient } from "./session.ts"; client.listen();
/* liftRestriction(); bumpSessionGeneration(); */
const t = "setClient(null); liftRestriction(); c.listen();";
setClient(null); void s.client; void t;`,
    ],
    [CONN_JS, 'const s = new WebSocket(u); model.socket.send("ok"); void s;'],
    [
      DRAFT_JS,
      `command("draftSet", {});
command("draftClear", {});
activeCommand("draftsList", {});`,
    ],
    [PREVIEW_JS, 'command("preview", {});'],
    [
      "web/public/js/other.js",
      `// new WebSocket(u); model.socket.send("x"); command("preview", {});
/* ctx.command("draftSet", {}); ctx.command("draftClear", {}); */
const s = 'ws.send(); command("draftsList"); new WebSocket(u);';
const xhr = new XMLHttpRequest(); xhr.send(file);
el.classList.add("preview"); ctx.command("draftApprove", {}); void s;`,
    ],
  ];
  for (const [file, src] of allowed) {
    assertEquals(lint(file, src), [], `expected clean: ${file}`);
  }

  const js = "web/public/js/other.js";
  const denied: Array<[string, string]> = [
    ["modules/index-lifecycle.ts", "Deno.readTextFile(path);"],
    ["web/public/js/sync-engine.js", "setTimeout(retry, 1000);"],
    ["modules/index.ts", "const sql = 'DELETE FROM events'; db.exec(sql);"],
    [
      "modules/other.ts",
      'import * as s from "./session.ts"; const api = s; api.setClient(null);',
    ],
    ["web/public/js/sync-engine.js", "document.body;"],
    ["web/public/js/sync-engine.js", "globalThis['indexedDB'].open('test');"],
    ["web/public/js/sync-engine.js", "fetch(url);"],
    ["modules/other.ts", "db.prepare('DELETE FROM messages');"],
    ["modules/index.ts", "db.exec('UPDATE events SET payload=?');"],
    [
      "modules/other.ts",
      "db.prepare(`INSERT OR REPLACE INTO history_rows VALUES (${value})`);",
    ],
    [RESTR, "function retry() { liftRestriction(); }"],
    [js, "void import(url);"],
    ["modules/other.ts", 'import { setClient } from "./session.ts";'],
    ["modules/session_helper.ts", 'import { setClient } from "./session.ts";'],
    ["modules/other.ts", 'import { setClient as sc } from "./session.ts";'],
    [
      "modules/other.ts",
      'import { bumpSessionGeneration } from "./session.ts";',
    ],
    ["daemon.ts", 'import * as s from "./modules/session.ts"; s.setClient(1);'],
    [
      "daemon.ts",
      `import * as s from "./modules/session.ts";
const { bumpSessionGeneration: b } = s; b();`,
    ],
    [
      "web/server.ts",
      'import { liftRestriction as l } from "../modules/restriction.ts"; l();',
    ],
    [
      "modules/other.ts",
      'import * as r from "./restriction.ts"; r.liftRestriction();',
    ],
    [
      LOGIN,
      `import { liftRestriction as l } from "./restriction.ts";
function logoutClaimed() { l(); }`,
    ],
    [
      LOGIN,
      `import * as r from "./restriction.ts";
function startLogin() { r["liftRestriction"](); }`,
    ],
    ["modules/other.ts", 'export { setClient } from "./session.ts";'],
    ["modules/other.ts", 'export * from "./restriction.ts";'],
    ["modules/watchdog.ts", "c.listen({ talk: true });"],
    [LOGIN, "client?.listen({ talk: true });"],
    [js, 'new WebSocket("wss://x");'],
    [js, 'new globalThis.WebSocket("wss://x");'],
    [js, 'const WS = window.WebSocket; new WS("wss://x");'],
    [js, 'model.socket.send("x");'],
    [js, 'model.socket?.send("x");'],
    [js, 'const p = model.socket; p.send("x");'],
    [js, 'const { socket: s } = model; s.send("x");'],
    [js, 'ws.send("x");'],
    [js, 'ctx.command("draftSet", {});'],
    [js, 'command("draftClear", {});'],
    [js, 'activeCommand("draftsList", {});'],
    [js, 'ctx.command?.("preview", {});'],
    [js, 'const { command: run } = ctx; run("preview", {});'],
    [CONN_JS, 'command("preview", {});'],
    [DRAFT_JS, 'command("preview", {});'],
    [PREVIEW_JS, 'command("draftSet", {});'],
  ];
  for (const [file, src] of denied) {
    assert(shouldLint(file), `expected scanned: ${file}`);
    assert(lint(file, src).length > 0, `expected violation: ${file}: ${src}`);
  }
  assert(shouldLint("modules/session_helper.ts"));
  assert(shouldLint("modules/slice_helper.ts"));
  assert(!shouldLint("slice_helper.ts"));
  assert(!shouldLint("modules/session_test.ts"));
});
