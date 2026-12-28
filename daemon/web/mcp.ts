import { json, status } from "./http.ts";
import { isRecord } from "./shared.ts";

export interface McpFiles {
  read(
    profile: string,
    path: string,
  ): Promise<{ mimeType: string; bytes: Uint8Array }>;
  send<T>(
    profile: string,
    name: string,
    bytes: Uint8Array<ArrayBuffer>,
    send: (path: string) => Promise<T>,
  ): Promise<T>;
}

export interface McpEndpoint {
  protocolVersions: readonly string[];
  handle: (
    message: Record<string, unknown>,
    files: McpFiles,
  ) => Promise<Record<string, unknown> | null>;
}

const rpcError = (code: number, message: string): Response =>
  json({ jsonrpc: "2.0", id: null, error: { code, message } }, 400);

export function mcpRefusal(req: Request, mcp: McpEndpoint): Response | null {
  if (req.method !== "POST") {
    const res = status(405);
    res.headers.set("Allow", "POST");
    return res;
  }
  const type = req.headers.get("content-type")?.split(";")[0].trim();
  if (type?.toLowerCase() !== "application/json") return status(415);
  const version = req.headers.get("mcp-protocol-version");
  return version === null || mcp.protocolVersions.includes(version)
    ? null
    : rpcError(-32600, "Unsupported MCP-Protocol-Version");
}

export async function mcpReply(
  message: unknown,
  mcp: McpEndpoint,
  files: McpFiles,
): Promise<Response> {
  if (message === undefined) return rpcError(-32700, "Parse error");
  if (!isRecord(message) || message.jsonrpc !== "2.0") {
    return rpcError(-32600, "Invalid Request");
  }
  if (message.id === undefined || typeof message.method !== "string") {
    return status(202);
  }
  const reply = await mcp.handle(message, files);
  return reply ? json(reply) : status(202);
}
