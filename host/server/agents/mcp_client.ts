// Connections to the external MCP servers in mcp_servers/servers_definition.ts.
//
// One set for the whole process, shared by every agent: each server is a child
// process that takes seconds to start.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  ListRootsRequestSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import servers, { SERVER_TOOL_ALLOWLIST, type McpServer } from "../../../mcp_servers/servers_definition.js";

interface Connection {
  client: Client
  tools: Tool[]
}

const connections = new Map<string, Promise<Connection>>()

async function open(
  name: string,
  { roots, ...params }: McpServer,
  onclose: () => void
): Promise<Connection> {
  const client = new Client(
    { name: "agent-platform", version: "1.0.0" },
    { capabilities: roots ? { roots: {} } : {} }
  )
  if (roots) client.setRequestHandler(ListRootsRequestSchema, () => ({ roots }))
  client.onclose = onclose

  try {
    await client.connect(new StdioClientTransport(params))
    return { client, tools: await listTools(name, client) }
  } catch (err) {
    await client.close()
    throw new Error(`MCP server "${name}": ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    })
  }
}

/** Connect, or join the connection already open or being opened. */
function connect(name: string): Promise<Connection> {
  const existing = connections.get(name)
  if (existing) return existing

  // On exit or a failed start, so the next use starts the server again.
  const forget = () => {
    if (connections.get(name) === connection) connections.delete(name)
  }
  const connection = open(name, servers[name], forget)
  connections.set(name, connection)
  connection.catch(forget)
  return connection
}

/** The server's tools, narrowed to its allowlist when it has one. */
async function listTools(name: string, client: Client): Promise<Tool[]> {
  const tools: Tool[] = []
  let cursor: string | undefined
  do {
    const page = await client.listTools({ cursor })
    tools.push(...page.tools)
    cursor = page.nextCursor
  } while (cursor)

  const allowed = SERVER_TOOL_ALLOWLIST[name]
  if (!allowed) return tools

  const missing = allowed.filter((tool) => !tools.some((t) => t.name === tool))
  if (missing.length) console.warn(`${name}: allowlisted tools not published: ${missing.join(", ")}`)
  return tools.filter((tool) => allowed.includes(tool.name))
}

/**
 * Every server's tools, connecting whichever servers aren't up.
 *
 * Rejects if any server can't be reached: a run that silently lacked a tool
 * would do half its work.
 */
export async function connectMcpServers(): Promise<{ server: string; tools: Tool[] }[]> {
  return Promise.all(
    Object.keys(servers).map(async (server) => ({ server, tools: (await connect(server)).tools }))
  )
}

/** Looks the connection up per call, so a server that died mid-run comes back. */
export async function callMcpTool(
  server: string,
  name: string,
  args: Record<string, unknown>
): Promise<CallToolResult> {
  const { client } = await connect(server)
  return (await client.callTool({ name, arguments: args })) as CallToolResult
}

/** Stop every server. Process shutdown only — the connections are shared. */
export async function closeMcpServers(): Promise<void> {
  const open = await Promise.allSettled(connections.values())
  await Promise.all(
    open.map((result) => (result.status === "fulfilled" ? result.value.client.close() : undefined))
  )
}
