import { json, status } from "./http.ts";
import { isRecord } from "./shared.ts";

export interface McpEndpoint {
  protocolVersions: readonly string[];
  handle(
    message: Record<string, unknown>,
  ): Promise<Record<string, unknown> | null>;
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
): Promise<Response> {
  if (message === undefined) return rpcError(-32700, "Parse error");
  if (!isRecord(message) || message.jsonrpc !== "2.0") {
    return rpcError(-32600, "Invalid Request");
  }
  if (message.id === undefined || typeof message.method !== "string") {
    return status(202);
  }
  const reply = await mcp.handle(message);
  return reply ? json(reply) : status(202);
}
