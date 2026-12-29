// The external MCP servers' tools, as LangChain tools.

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { tool } from "langchain";
import { callMcpTool, connectMcpServers } from "../mcp_client.js";

type McpContent = CallToolResult["content"][number]

const describeBlock = (block: McpContent): string => {
  switch (block.type) {
    case "text":
      return block.text
    case "resource":
      return "text" in block.resource ? block.resource.text : `[binary resource ${block.resource.uri}]`
    case "resource_link":
      return block.uri
    default:
      return `[${block.type} omitted: this model can't read it]`
  }
}

/**
 * A tool result as message content: a string, or blocks when it has images the
 * model can see. `structuredContent` repeats `content`, so it is only a fallback.
 */
function toMessageContent({ content, structuredContent }: CallToolResult, images: boolean) {
  if (!content.length) return structuredContent ? JSON.stringify(structuredContent) : "(no output)"

  if (!images || !content.some((block) => block.type === "image")) {
    return content.map(describeBlock).join("\n") || "(no output)"
  }
  return content.map((block) =>
    block.type === "image"
      ? { type: "image_url", image_url: { url: `data:${block.mimeType};base64,${block.data}` } }
      : { type: "text", text: describeBlock(block) }
  )
}

/** @param images - Whether the model accepts images in tool results. */
export async function loadMcpTools(images: boolean) {
  const servers = await connectMcpServers()

  return servers.flatMap(({ server, tools }) =>
    tools.map(({ name, description = "", inputSchema }) =>
      tool(
        async (args) => {
          const result = await callMcpTool(server, name, args as Record<string, unknown>)
          if (result.isError) throw new Error(result.content.map(describeBlock).join("\n"))
          return toMessageContent(result, images)
        },
        { name, description, schema: inputSchema, verboseParsingErrors: true }
      )
    )
  )
}
