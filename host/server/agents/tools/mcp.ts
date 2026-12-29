// The external MCP servers' tools, as LangChain tools.

import { isDeepStrictEqual } from "util";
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

const describe = (content: McpContent[]): string => content.map(describeBlock).join("\n")

const isJsonOf = (text: string, value: unknown): boolean => {
  try {
    return isDeepStrictEqual(JSON.parse(text), value)
  } catch {
    return false
  }
}

/** Whether the structured data only says again what `content` already does. */
function isRepeated(structured: Record<string, unknown>, content: McpContent[]): boolean {
  const text = describe(content)
  return (
    content.some((block) => block.type === "text" && isJsonOf(block.text, structured)) ||
    Object.values(structured).every((value) => value === text || isDeepStrictEqual(value, content))
  )
}

/** A result's content, plus its structured data when that adds something. */
function contentOf({ content, structuredContent }: CallToolResult): McpContent[] {
  if (!structuredContent || isRepeated(structuredContent, content)) return content
  return [...content, { type: "text", text: JSON.stringify(structuredContent) }]
}

/** Message content: a string, or blocks when there are images the model can see. */
function toMessageContent(content: McpContent[], images: boolean) {
  if (!images || !content.some((block) => block.type === "image")) {
    return describe(content) || "(no output)"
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
          const content = contentOf(result)
          if (result.isError) throw new Error(describe(content))
          return toMessageContent(content, images)
        },
        { name, description, schema: inputSchema, verboseParsingErrors: true }
      )
    )
  )
}
