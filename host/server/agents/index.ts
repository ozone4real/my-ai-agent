import { readFileSync } from "node:fs";
import path from "node:path";
import { createAgent, modelCallLimitMiddleware, toolErrorMiddleware, ToolInvocationError } from "langchain";
import { HumanMessage } from "@langchain/core/messages";
import { ChatAnthropic } from "@langchain/anthropic";
import { ChatDeepSeek } from "@langchain/deepseek";
import { ChatOpenRouter } from "@langchain/openrouter";
import { closeMcpServers, connectMcpServers } from "./mcp_client.js";
import { askUser } from "./tools/ask_user.js";
import { loadMcpTools } from "./tools/mcp.js";
import { shell } from "./tools/shell.js";
import { taskTools } from "./tools/tasks.js";
import { convert, serialize, toLangChainHistory } from "./message_converters/chat.js";
import type { ChatMessage, LangChainMessage } from "./message_converters/chat.js";
import { UsageTracker } from "./usage.js";


// Defined in ./models.js so Settings can name a model without importing the
// agent runtime. Re-exported here because this is where callers expect them.
import { ModelType, MODEL_FAMILIES, PROVIDERS } from "./models.js"
import { latestModelId } from "./latest_models.js"
export { ModelType } from "./models.js"

/** A prior turn: LangChain messages or the stored DeepSeek JSON. Both work. */
export type AgentMessage = ChatMessage | LangChainMessage

/** A tool invocation the agent has just started. */
export interface AgentToolCall {
  /** Tool name, e.g. "searxng_web_search". */
  tool: string
  /** Arguments the model passed, when the run reports them. */
  args?: unknown
}

/**
 * Discriminated on `phase`, so narrowing it narrows `content`:
 * reasoning (many per turn) -> working (one per tool call) -> done (once, last).
 */
export type AgentStreamEventPayload =
  | { phase: "reasoning"; content: string }
  | { phase: "working"; content: AgentToolCall }
  | { phase: "done"; content: string }

/** Model calls one run may make before it fails. */
const MAX_STEPS = 200

/** How much reasoning to gather before emitting a payload. */
const REASONING_CHUNK_WORDS = 10

/**
 * Index just past the `count`-th word, or -1 if not yet provable.
 *
 * A streamed buffer can end mid-word, so the cut is only returned once a
 * further word has been seen. Indices rather than split/join so the original
 * whitespace survives.
 */
const splitAfterWords = (text: string, count: number): number => {
  const words = /\S+/g
  let seen = 0
  let end = -1
  let match: RegExpExecArray | null

  while ((match = words.exec(text)) !== null) {
    seen++
    if (seen === count) {
      end = match.index + match[0].length
      continue
    }
    if (seen > count) return end
  }
  return -1
}

export interface AgentOptions {
  model?: ModelType
  /**
   * Surfaced to the model so it can pass provenance to tools that ask for it —
   * `schedule-task`'s `sourceConversation` is otherwise unknowable in-run.
   */
  conversationId?: string
  /** Who the user is and how they want to be addressed. */
  preferredName?: string
  /** Standing instructions from Settings, added to the system message. */
  userInstructions?: string
  /**
   * Whether the model call itself is streamed. Defaults to true.
   *
   * This is the HTTP request, not {@link Agent.streamEvents} — LangChain sends
   * `stream: true` whenever the model is built with it, and consumes the SSE
   * internally even for `run()`. A long-lived response body is what gets cut by
   * a mid-stream reset ("TypeError: terminated", cause ECONNRESET), and the SDK
   * cannot retry a stream that has already begun. Turn it off where nothing
   * consumes the tokens as they arrive.
   */
  streaming?: boolean
  /** Tags this agent's per-call usage log lines, e.g. with the task id. */
  usageLabel?: string
}

/**
 * Operating instructions, read once at startup.
 *
 * Loud on failure rather than silently running an agent with no rules — the
 * file ships with the source, so a missing one means a broken deploy.
 *
 * HTML comments are stripped: the file is prepended to every system message, so
 * notes meant for whoever edits it would otherwise be billed on every model
 * call. Writing them as comments makes them free.
 */
const OPERATING_INSTRUCTIONS = (() => {
  const file = path.join(import.meta.dirname, "instructions.md")
  try {
    return readFileSync(file, "utf8").replace(/<!--[\s\S]*?-->/g, "").trim()
  } catch (err) {
    throw new Error(
      `Could not read agent operating instructions at ${file}: ${
        err instanceof Error ? err.message : String(err)
      }`
    )
  }
})()

/** Bad arguments arrive wrapped with a stack trace; the model needs only the reason. */
const describeToolError = (error: unknown): string => {
  const cause = ToolInvocationError.isInstance(error) ? error.toolError : error
  return `Error: ${cause instanceof Error ? cause.message : String(cause)}`
}

export class Agent {
  private readonly llm: ChatDeepSeek | ChatAnthropic | ChatOpenRouter
  private readonly systemPrompt: string
  /** Whether the model takes images in tool results; only Anthropic's API does. */
  private readonly readsImages: boolean
  private messages: LangChainMessage[] = []
  public readonly usage: UsageTracker

  /**
   * An agent with Settings applied; explicit options win.
   *
   * A factory because settings come from Mongo and a constructor can't await.
   */
  static async withSettings(options: AgentOptions = {}): Promise<Agent> {
    const { loadSettings } = await import("../models/settings.js")
    const settings = await loadSettings()
    return new Agent({
      model: options.model ?? (settings.defaultModel as ModelType),
      preferredName: options.preferredName ?? settings.preferredName ?? undefined,
      userInstructions: options.userInstructions ?? settings.instructions ?? undefined,
      conversationId: options.conversationId,
      streaming: options.streaming,
      usageLabel: options.usageLabel,
    })
  }

  constructor({
    model = ModelType.DEEPSEEK_FLASH,
    conversationId,
    preferredName,
    userInstructions,
    streaming = true,
    usageLabel,
  }: AgentOptions = {}) {
    const family = MODEL_FAMILIES[model]
    if (!family) throw new Error(`Unknown model ${model}`)
    const { Model: ProviderModel, apiKeyEnv } = PROVIDERS[family.provider]
    // The model classes declare unrelated constructor signatures, so TypeScript
    // refuses to construct the union (TS2351). The fields passed below are
    // common to all of them, which is all the cast asserts.
    const Model = ProviderModel as new (
      fields: ConstructorParameters<typeof ChatDeepSeek>[0]
    ) => ChatDeepSeek | ChatAnthropic | ChatOpenRouter

    this.usage = new UsageTracker(usageLabel)

    this.llm = new Model({
      model: latestModelId(model),
      maxTokens: 10000,
      apiKey: process.env[apiKeyEnv],
      streaming,
      callbacks: [this.usage],
    })
    this.readsImages = family.provider === "anthropic"
    this.systemPrompt = this.buildSystemPrompt({ conversationId, preferredName, userInstructions })
  }

  /**
   * Connect the MCP servers. Call it at boot so the first request doesn't wait
   * for them to start; every run reconnects any that have gone away.
   */
  static async warmup(): Promise<void> {
    await connectMcpServers()
  }

  /** Disconnect every MCP server. Process shutdown only — this is shared state. */
  static async shutdown(): Promise<void> {
    await closeMcpServers()
  }

  private async buildExecutor() {
    return createAgent({
      model: this.llm,
      tools: [...taskTools, askUser, shell, ...(await loadMcpTools(this.readsImages))],
      systemPrompt: this.systemPrompt,
      middleware: [
        modelCallLimitMiddleware({ runLimit: MAX_STEPS, exitBehavior: "error" }),
        // A failed tool is something for the model to work around, not the end
        // of the run.
        toolErrorMiddleware({ onError: describeToolError }),
      ],
    })
  }

  /** A step is a model call, its middleware and its tools, so allow for each. */
  private static readonly RECURSION_LIMIT = MAX_STEPS * 5

  /**
   * Run a turn to the end and return the reply.
   *
   * The turn's messages are recorded as they arrive, so a run that throws still
   * leaves {@link Agent.serializedConversationHistory} holding what it did.
   */
  async run(prompt: string, context: AgentMessage[] = []): Promise<string> {
    const history = toLangChainHistory(context)
    const message = new HumanMessage(prompt)
    this.messages = [message]

    const executor = await this.buildExecutor()
    const states = await executor.stream(
      { messages: [...history, message] },
      { streamMode: "values", recursionLimit: Agent.RECURSION_LIMIT }
    )
    for await (const state of states) {
      this.messages = state.messages.slice(history.length) as LangChainMessage[]
    }

    return this.messages.at(-1)?.text || "No output generated"
  }

  /**
   * Stream a turn as reasoning, tool calls, and a final answer.
   *
   * Reads LangChain's v2 event stream, so it can surface the model's thinking as
   * it happens.
   */
  async *streamEvents(
    prompt: string,
    context: AgentMessage[] = []
  ): AsyncGenerator<AgentStreamEventPayload> {
    // The agent loops: model call -> tool calls -> model call -> ... Only the
    // last model call answers the user; the earlier ones are deciding which
    // tool to reach for, and their text is preamble we don't want to emit as
    // the reply. So accumulate per model call and keep the text of the most
    // recent one that asked for no tools.
    let turnText = ""
    let finalText = ""
    let lastText = ""

    // Providers emit reasoning a few characters at a time, so forwarding each
    // one is a payload per token. Batch into REASONING_CHUNK_WORDS pieces and
    // hold the remainder back — it gets topped up by the next chunk, or flushed
    // when the reasoning ends.
    let reasoningBuffer = ""

    /**
     * @param flush - Emit a short trailing piece too. Pass `true` wherever the
     * reasoning is over, so a partial chunk isn't stranded in the buffer behind
     * a tool call or the final answer.
     */
    function* drainReasoning(flush: boolean): Generator<AgentStreamEventPayload> {
      let cut: number
      while ((cut = splitAfterWords(reasoningBuffer, REASONING_CHUNK_WORDS)) !== -1) {
        yield { phase: "reasoning", content: reasoningBuffer.slice(0, cut) }
        reasoningBuffer = reasoningBuffer.slice(cut)
      }
      if (flush && reasoningBuffer.trim().length > 0) {
        yield { phase: "reasoning", content: reasoningBuffer }
        reasoningBuffer = ""
      }
    }

    const executor = await this.buildExecutor()
    const events = executor.streamEvents(
      { messages: [...toLangChainHistory(context), new HumanMessage(prompt)] },
      { version: "v2", recursionLimit: Agent.RECURSION_LIMIT }
    )

    for await (const event of events) {
      switch (event.event) {
        case "on_chat_model_start":
          turnText = ""
          break

        case "on_chat_model_stream": {
          const chunk = event.data?.chunk
          if (!chunk) break

          const reasoning = this.readReasoning(chunk)
          if (reasoning) {
            reasoningBuffer += reasoning
            yield* drainReasoning(false)
          }

          // `text` concatenates only `type: "text"` blocks, so Anthropic
          // thinking and Gemini thought parts don't leak into the answer.
          const text = typeof chunk.text === "string" ? chunk.text : ""
          if (text) turnText += text
          break
        }

        case "on_chat_model_end": {
          // This model call's thinking is finished — flush it so a later call's
          // reasoning can't be glued onto the tail of this one's.
          yield* drainReasoning(true)

          // A model call that requested tools is a step, not an answer.
          const output = event.data?.output as any
          const calledTools = (output?.tool_calls ?? []).length > 0
          if (turnText) lastText = turnText
          if (!calledTools && turnText) finalText = turnText
          break
        }

        case "on_tool_start":
          yield* drainReasoning(true)
          yield {
            phase: "working",
            content: { tool: event.name, args: this.readToolArgs(event.data?.input) },
          }
          break
      }
    }

    // Nothing follows but `done`, so anything still buffered goes out now.
    yield* drainReasoning(true)

    // Fall back to the last thing the model said, so a run whose final turn has
    // no text still terminates with a reply rather than silence.
    yield { phase: "done", content: finalText || lastText }
  }

  /** Drop the last run's messages. */
  cleanup() {
    this.messages = []
  }

  /**
   * The last {@link Agent.run}'s messages as plain chat-completions JSON, for
   * persisting: inert objects that survive a round trip through a database.
   */
  get serializedConversationHistory(): AgentMessage[] {
    return convert(serialize(this.messages))
  }

  /** Operating rules first, then run-scoped facts, then the user's own. */
  private buildSystemPrompt({
    conversationId,
    preferredName,
    userInstructions,
  }: Pick<AgentOptions, "conversationId" | "preferredName" | "userInstructions">): string {
    // First: the operating rules are the baseline everything else sits on.
    const parts: string[] = [OPERATING_INSTRUCTIONS]

    if (preferredName) {
      parts.push(`The user prefers to be called ${preferredName}.`)
    }

    if (conversationId) {
      parts.push(
        [
          `You are answering inside conversation ${conversationId}.`,
          `When a tool takes a conversation id — for example the sourceConversation`,
          `argument of schedule-task — pass exactly that value. Do not invent one, and`,
          `do not mention the id to the user unless they ask for it.`,
        ].join(" ")
      )
    }

    // Last, so the user's own instructions win any disagreement with the above.
    if (userInstructions) parts.push(userInstructions)

    return parts.join("\n\n")
  }

  /** Reasoning text from a streamed chunk, whatever provider produced it. */
  private readReasoning (chunk: any): string  {
    if (!chunk) return ""

    // 1. v1 standard blocks. `contentBlocks` dispatches on
    //    response_metadata.model_provider, so Anthropic thinking, Gemini thought
    //    parts, DeepSeek/Grok reasoning_content and OpenAI summaries all land
    //    here as `{ type: "reasoning" }`.
    try {
      const blocks = chunk.contentBlocks
      if (Array.isArray(blocks)) {
        const reasoning = blocks
          .filter((block: any) => block?.type === "reasoning")
          .map((block: any) => block?.reasoning ?? "")
          .join("")
        if (reasoning) return reasoning
      }
    } catch {
      // Not a real AIMessageChunk; the raw-shape fallbacks below still work.
    }

    // 2. Raw fields, for chunks with no model_provider to dispatch on.
    const kwargs = chunk.additional_kwargs ?? {}
    if (typeof kwargs.reasoning_content === "string") return kwargs.reasoning_content
    if (typeof kwargs.reasoning === "string") return kwargs.reasoning
    if (kwargs.reasoning && typeof kwargs.reasoning === "object") {
      const summary = kwargs.reasoning.summary
      if (Array.isArray(summary)) {
        return summary.map((part: any) => part?.text ?? "").join("")
      }
      if (typeof kwargs.reasoning.text === "string") return kwargs.reasoning.text
    }

    // 3. Anthropic-shaped arrays, where thinking deltas live in the content list.
    if (Array.isArray(chunk.content)) {
      return chunk.content
        .filter((block: any) => block?.type === "thinking" || block?.type === "reasoning")
        .map((block: any) => block?.thinking ?? block?.reasoning ?? "")
        .join("")
    }

    return ""
  }

  /**
   * LangChain reports tool args as `{ input: ... }`, where the inner value is the
   * raw JSON string. Unwrap both; anything else passes through.
  */
  private readToolArgs (input: unknown): unknown {
    const unwrapped =
      input && typeof input === "object" && "input" in input
        ? (input as { input: unknown }).input
        : input

    if (typeof unwrapped === "string") {
      try {
        return JSON.parse(unwrapped)
      } catch {
        return unwrapped
      }
    }
    return unwrapped
  }
}
