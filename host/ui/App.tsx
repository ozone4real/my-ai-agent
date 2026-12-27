import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { ArrowUp, Menu, Plus, RefreshCw, Square, Trash2 } from "lucide-react";
import Markdown from "./Markdown";
import {
  deleteConversation,
  deleteMessagesFrom,
  deleteTask,
  getConversation,
  getTaskWithRuns,
  listConversations,
  listTaskRuns,
  listTasks,
  answerElicitation,
  sendChat,
  updateTask,
  type ElicitationAnswer,
  type ElicitationRequest,
  type ConversationSummary,
  type Page,
  type Task,
  type TaskUpdate,
  type TaskWithRuns,
} from "./api";
import { describeStep } from "./steps";
import { SettingsPane } from "./SettingsPane";
import { TaskDetail } from "./TaskDetail";
import { NewTask } from "./NewTask";
import { Elicitation } from "./Elicitation";
import { getSettings } from "./api";
import { PromptRail, ThreadSteps } from "./ThreadNav";
import { useStickToBottom } from "./threadScroll";
import { useArmedAction } from "./useArmedAction";
import { appendPage, emptyPage, InfiniteScroll, mergeFirstPage } from "./pagination";

interface Message {
  id: string;
  /** Its id in the database. Unset until stored, and for a reply that never landed. */
  serverId?: string;
  role: "user" | "assistant";
  createdAt: string;
  /** The effective reply — only ever set from the `done` payload. */
  content: string;
  /** The live one-line status while the turn is in flight; cleared when done. */
  status?: string;
  /** How many steps the agent took, for the footnote after it finishes. */
  steps: number;
  error?: string;
  /** The model's thinking, accumulated across `reasoning` payloads. */
  reasoning: string;
  /** Whether the thinking panel is expanded. Auto-collapses when the reply lands. */
  reasoningOpen: boolean;
  /** Wall-clock ms spent thinking, for the collapsed summary line. */
  reasoningMs?: number;
  /** Set on the first reasoning chunk, cleared when the turn ends. */
  reasoningStartedAt?: number;
  /**
   * A question the agent is blocked on. The turn stays open until it is
   * answered, so this replaces the status line while it is set.
   */
  elicitation?: ElicitationRequest;
  /** True while the answer is in flight, to stop a double submit. */
  answeringElicitation?: boolean;
}

const newId = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : String(Date.now() + Math.random());

/**
 * Append a reasoning chunk, breaking paragraphs between separate thinking
 * passes.
 *
 * The server slices chunks just after a word, so a continuation always *starts*
 * with the whitespace that followed it. A chunk starting on a non-space is
 * therefore the first of a fresh pass — the model thinking again after a tool
 * call — and would otherwise be glued onto the previous sentence.
 */
function appendReasoning(previous: string, chunk: string): string {
  if (!previous) return chunk;
  const joins = /\s$/.test(previous) || /^\s/.test(chunk);
  return joins ? previous + chunk : `${previous}\n\n${chunk}`;
}

/**
 * The thinking panel. Streams open while the model reasons, then collapses to a
 * one-line summary once the reply lands — the same shape Claude and DeepSeek
 * use, where the thinking is available but not in the way.
 */
function Thinking({
  message,
  onToggle,
}: {
  message: Message;
  onToggle: () => void;
}) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const live = Boolean(message.status);

  // Follow the text as it streams, but only while it's actually streaming —
  // yanking the scroll on a panel the user opened later would be hostile.
  useEffect(() => {
    if (!live || !message.reasoningOpen) return;
    const body = bodyRef.current;
    if (body) body.scrollTop = body.scrollHeight;
  }, [message.reasoning, message.reasoningOpen, live]);

  const seconds = message.reasoningMs
    ? Math.max(1, Math.round(message.reasoningMs / 1000))
    : 0;

  return (
    <div className={`thinking ${message.reasoningOpen ? "open" : ""}`}>
      <button
        className="thinking-head"
        onClick={onToggle}
        aria-expanded={message.reasoningOpen}
      >
        <span className="thinking-caret" aria-hidden="true">
          ▶
        </span>
        {live ? (
          <span className="status-text">Thinking…</span>
        ) : (
          <span className="thinking-label">
            Thought{seconds ? ` for ${seconds}s` : ""}
          </span>
        )}
      </button>

      {message.reasoningOpen && (
        <div className="thinking-body" ref={bodyRef}>
          {message.reasoning}
        </div>
      )}
    </div>
  );
}

/** "Today 14:02" / "12 Mar" — enough to place a thread without the full stamp. */
function formatWhen(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const today = new Date();
  const sameDay = date.toDateString() === today.toDateString();
  return sameDay
    ? date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
    : date.toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

/** "14:02" today, "12 Mar, 14:02" otherwise — a message needs its time either way. */
function formatMessageTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const time = date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  if (date.toDateString() === new Date().toDateString()) return time;
  const day = date.toLocaleDateString(undefined, { day: "numeric", month: "short" });
  return `${day}, ${time}`;
}

/** Deletes a message and everything after it, behind a two-step confirm. */
function MessageDelete({
  messageId,
  disabled,
  onDelete,
}: {
  messageId: string;
  disabled: boolean;
  onDelete: () => void;
}) {
  const { armed, trigger } = useArmedAction(onDelete, messageId);
  const label = armed
    ? "Click again to delete this and all later messages"
    : "Delete this and all later messages";

  return (
    <button
      className={`message-delete ${armed ? "armed" : ""}`}
      title={label}
      aria-label={label}
      disabled={disabled}
      onClick={trigger}
    >
      <Trash2 size={13} />
      {armed && "Delete from here?"}
    </button>
  );
}

function ConversationRow({
  conversation,
  active,
  disabled,
  deleting,
  onOpen,
  onDelete,
}: {
  conversation: ConversationSummary;
  active: boolean;
  disabled: boolean;
  deleting: boolean;
  onOpen: () => void;
  onDelete: () => void;
}) {
  const { armed, trigger } = useArmedAction(onDelete, conversation.id);

  return (
    <div className={`row-wrap ${active ? "active" : ""} ${armed ? "armed" : ""}`}>
      <button className="conversation" onClick={onOpen} disabled={disabled}>
        <span className="conversation-preview">
          {conversation.preview || "Empty conversation"}
        </span>
        <span className="conversation-meta">
          {armed ? (
            // Replaces the metadata rather than sitting beside it — at this
            // width there is no room for both, and the warning matters more.
            <span className="row-armed-note">
              Delete {conversation.messageCount} message
              {conversation.messageCount === 1 ? "" : "s"}? Click ✕ again
            </span>
          ) : (
            <>
              {conversation.messageCount} message
              {conversation.messageCount === 1 ? "" : "s"} ·{" "}
              {formatWhen(conversation.lastMessageAt)}
            </>
          )}
        </span>
      </button>
      <button
        className={`row-delete ${armed ? "armed" : ""}`}
        title={
          armed
            ? "Click again to delete this conversation and its messages"
            : "Delete conversation"
        }
        aria-label={armed ? "Confirm delete conversation" : "Delete conversation"}
        disabled={disabled || deleting}
        onClick={trigger}
      >
        <Trash2 size={14} />
      </button>
    </div>
  );
}

/** Which collection the sidebar is browsing. */
type Pane = "chats" | "tasks" | "settings";

interface Route {
  pane: Pane;
  conversationId: string | null;
  taskId: string | null;
  /** /tasks/new — the create form. Not a task id, so `taskId` stays null. */
  newTask: boolean;
}

/**
 * The URL is the source of truth for what's selected, so refresh, back/forward
 * and deep links work without a second copy of the state.
 */
function parseRoute(pathname: string): Route {
  const [, head, id] = pathname.split("/");
  const base = { conversationId: null, taskId: null, newTask: false };
  if (head === "settings") return { ...base, pane: "settings" };
  if (head === "tasks") {
    if (id === "new") return { ...base, pane: "tasks", newTask: true };
    return { ...base, pane: "tasks", taskId: id || null };
  }
  if (head === "conversations" && id) {
    return { ...base, pane: "chats", conversationId: id };
  }
  return { ...base, pane: "chats" };
}

export function App() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { pane, conversationId: activeId, taskId, newTask } = useMemo(
    () => parseRoute(pathname),
    [pathname]
  );
  /** Mobile drawer. Ignored above 720px, where the sidebar is always visible. */
  const [navOpen, setNavOpen] = useState(false);
  const [conversations, setConversations] = useState<Page<ConversationSummary>>(emptyPage);
  const [tasks, setTasks] = useState<Page<Task>>(emptyPage);
  /** Which lists have a next page in flight, so their button can't fire twice. */
  const [loadingMore, setLoadingMore] = useState({
    conversations: false,
    tasks: false,
    runs: false,
  });
  const [activeTask, setActiveTask] = useState<TaskWithRuns | null>(null);
  const [loadingTask, setLoadingTask] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [savingTask, setSavingTask] = useState(false);
  const [taskSaveError, setTaskSaveError] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);

  /**
   * Model ids for the composer's picker, and the thread's own model once one
   * is open. Settings supplies the list so the UI never hardcodes it.
   */
  const [availableModels, setAvailableModels] = useState<string[]>([]);
  /**
   * Model the next turn runs on. "" means let Settings decide.
   *
   * Seeded from the thread when one loads, and sent with every turn — the
   * server switches the thread to it, so changing it here changes the thread.
   */
  const [chosenModel, setChosenModel] = useState("");

  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  /**
   * Which thread is in `messages`. The load effect skips when it matches the
   * URL, so a mid-stream navigation doesn't refetch and wipe the live reply.
   */
  const loadedIdRef = useRef<string | null>(null);
  // Mirrors for callbacks that would otherwise capture a stale selection.
  const activeIdRef = useRef<string | null>(activeId);
  const taskIdRef = useRef<string | null>(taskId);
  activeIdRef.current = activeId;
  taskIdRef.current = taskId;
  const [input, setInput] = useState("");

  /**
   * Grow the composer to fit what's typed, up to a cap.
   *
   * Height is reset to `auto` first: `scrollHeight` only ever grows against a
   * fixed height, so without the reset the box could never shrink back. The cap
   * is in CSS as `max-height`, and `overflow-y: auto` takes over beyond it.
   */
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [input]);

  // Picking anything in the drawer navigates, so close it on every route change
  // rather than wiring a handler onto each row.
  useEffect(() => setNavOpen(false), [pathname]);
  // On narrow screens the document scrolls, so a new page must start at its top.
  // Chats position themselves, and a new one changes path mid-stream.
  useEffect(() => {
    if (pane !== "chats") window.scrollTo(0, 0);
  }, [pathname, pane]);
  const [busy, setBusy] = useState(false);
  const [loadingThread, setLoadingThread] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const { paneRef, setFollowing } = useStickToBottom(messages, pane === "chats");

  const refreshConversations = useCallback(async () => {
    try {
      const fresh = await listConversations();
      // Merged rather than replaced: this runs after every turn, and replacing
      // would drop any older pages the reader had loaded.
      setConversations((current) => mergeFirstPage(current, fresh));
      setListError(null);
    } catch (err) {
      setListError((err as Error)?.message ?? "Could not load conversations");
    }
  }, []);

  const loadMoreConversations = useCallback(async () => {
    const cursor = conversations.nextCursor;
    if (!cursor) return;
    setLoadingMore((s) => ({ ...s, conversations: true }));
    try {
      const next = await listConversations(cursor);
      setConversations((current) => appendPage(current, next));
      setListError(null);
    } catch (err) {
      setListError((err as Error)?.message ?? "Could not load more conversations");
    } finally {
      setLoadingMore((s) => ({ ...s, conversations: false }));
    }
  }, [conversations.nextCursor]);

  // Replaced, not merged: this is the Refresh button, so a task deleted
  // elsewhere — by the agent, say — should drop out.
  const refreshTasks = useCallback(async () => {
    try {
      setTasks(await listTasks());
      setListError(null);
    } catch (err) {
      setListError((err as Error)?.message ?? "Could not load tasks");
    }
  }, []);

  const loadMoreTasks = useCallback(async () => {
    const cursor = tasks.nextCursor;
    if (!cursor) return;
    setLoadingMore((s) => ({ ...s, tasks: true }));
    try {
      const next = await listTasks(cursor);
      setTasks((current) => appendPage(current, next));
      setListError(null);
    } catch (err) {
      setListError((err as Error)?.message ?? "Could not load more tasks");
    } finally {
      setLoadingMore((s) => ({ ...s, tasks: false }));
    }
  }, [tasks.nextCursor]);

  useEffect(() => {
    void refreshConversations();
  }, [refreshConversations]);

  // The model list, fetched once. A failure just leaves the picker empty —
  // omitting a model is valid, so the app still works without it.
  useEffect(() => {
    getSettings()
      .then((settings) => setAvailableModels(settings.availableModels))
      .catch(() => setAvailableModels([]));
  }, []);

  // Only when the pane is opened.
  useEffect(() => {
    if (pane === "tasks") void refreshTasks();
  }, [pane, refreshTasks]);

  useEffect(() => {
    if (pane !== "tasks" || !taskId) {
      setActiveTask(null);
      return;
    }
    let cancelled = false;
    setLoadingTask(true);
    void (async () => {
      try {
        const detail = await getTaskWithRuns(taskId);
        if (!cancelled) {
          setActiveTask(detail);
          setListError(null);
        }
      } catch (err) {
        if (!cancelled) {
          setActiveTask(null);
          setListError((err as Error)?.message ?? "Could not load task");
        }
      } finally {
        if (!cancelled) setLoadingTask(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [pane, taskId]);

  /**
   * Refetch the open task, e.g. once a run is queued. Its first page of runs is
   * merged in, so older runs the reader loaded stay put.
   */
  const refreshActiveTask = useCallback(async () => {
    const id = taskIdRef.current;
    if (!id) return;
    try {
      const fresh = await getTaskWithRuns(id);
      setActiveTask((current) => {
        if (!current || current.id !== fresh.id) return current;
        const runs = mergeFirstPage(
          { items: current.runs, nextCursor: current.nextRunsCursor },
          { items: fresh.runs, nextCursor: fresh.nextRunsCursor }
        );
        return { ...fresh, runs: runs.items, nextRunsCursor: runs.nextCursor };
      });
      setListError(null);
    } catch (err) {
      setListError((err as Error)?.message ?? "Could not refresh task");
    }
  }, []);

  const loadMoreRuns = useCallback(async () => {
    const task = activeTask;
    if (!task?.nextRunsCursor) return;
    setLoadingMore((s) => ({ ...s, runs: true }));
    try {
      const next = await listTaskRuns(task.id, task.nextRunsCursor);
      setActiveTask((current) => {
        // The reader may have moved to another task while this was in flight.
        if (!current || current.id !== task.id) return current;
        const runs = appendPage({ items: current.runs, nextCursor: current.nextRunsCursor }, next);
        return { ...current, runs: runs.items, nextRunsCursor: runs.nextCursor };
      });
      setListError(null);
    } catch (err) {
      setListError((err as Error)?.message ?? "Could not load more runs");
    } finally {
      setLoadingMore((s) => ({ ...s, runs: false }));
    }
  }, [activeTask]);

  /**
   * Drop a deleted run from the open task. Spliced out rather than refetched:
   * a refetch only brings back the first page, which can't show that a run
   * further down has gone.
   */
  const dropRun = useCallback((runId: string) => {
    setActiveTask(
      (current) => current && { ...current, runs: current.runs.filter((r) => r.id !== runId) }
    );
  }, []);

  const openTask = useCallback(
    (id: string) => navigate(`/tasks/${id}`),
    [navigate]
  );

  const removeTask = useCallback(async (taskId: string) => {
    setDeletingId(taskId);
    try {
      await deleteTask(taskId);
      setTasks((current) => ({
        ...current,
        items: current.items.filter((t) => t.id !== taskId),
      }));
      // The detail URL now points at nothing.
      if (taskId === taskIdRef.current) navigate("/tasks");
      setListError(null);
    } catch (err) {
      setListError((err as Error)?.message ?? "Could not delete task");
    } finally {
      setDeletingId(null);
    }
  }, [navigate]);

  const saveTask = useCallback(async (taskId: string, update: TaskUpdate) => {
    setSavingTask(true);
    setTaskSaveError(null);
    try {
      const saved = await updateTask(taskId, update);
      // Keep the detail view's runs — the response carries the task alone.
      setActiveTask((current) =>
        current && current.id === taskId ? { ...current, ...saved } : current
      );
      // And the sidebar row, so its schedule doesn't go stale.
      setTasks((current) => ({
        ...current,
        items: current.items.map((t) => (t.id === taskId ? { ...t, ...saved } : t)),
      }));
    } catch (err) {
      // Shown in the form: a rejected cron is the common case and belongs
      // next to the field, not in the sidebar.
      setTaskSaveError((err as Error)?.message ?? "Could not save task");
    } finally {
      setSavingTask(false);
    }
  }, []);

  const removeConversation = useCallback(
    async (conversationId: string) => {
      if (busy) return;
      setDeletingId(conversationId);
      try {
        await deleteConversation(conversationId);
        setConversations((current) => ({
          ...current,
          items: current.items.filter((c) => c.id !== conversationId),
        }));

        if (conversationId === activeIdRef.current) navigate("/");
        setListError(null);
      } catch (err) {
        setListError((err as Error)?.message ?? "Could not delete conversation");
      } finally {
        setDeletingId(null);
      }
    },
    [busy, navigate]
  );

  const removeMessagesFrom = useCallback(
    async (message: Message) => {
      const conversationId = activeIdRef.current;
      if (busy || !conversationId || !message.serverId) return;
      try {
        await deleteMessagesFrom(conversationId, message.serverId);
        setMessages((prev) => {
          const index = prev.findIndex((m) => m.id === message.id);
          return index < 0 ? prev : prev.slice(0, index);
        });
        void refreshConversations();
      } catch (err) {
        const error = (err as Error)?.message ?? "Could not delete messages";
        setMessages((prev) => prev.map((m) => (m.id === message.id ? { ...m, error } : m)));
      }
    },
    [busy, refreshConversations]
  );

  /**
   * Answer a question and release the blocked turn.
   *
   * The reply goes on a *separate* request — the turn's own connection is busy
   * streaming and is what receives whatever the agent does next.
   */
  const answerQuestion = useCallback(
    async (messageId: string, request: ElicitationRequest, answer: ElicitationAnswer) => {
      const conversationId = activeIdRef.current;
      if (!conversationId) return;

      patchMessage(messageId, (m) => ({ ...m, answeringElicitation: true }));
      try {
        await answerElicitation(conversationId, request.id, answer);
        // Clear on success only: if it failed the question may still be live.
        patchMessage(messageId, (m) => ({
          ...m,
          elicitation: undefined,
          answeringElicitation: false,
          status: "Continuing…",
        }));
      } catch (err) {
        patchMessage(messageId, (m) => ({
          ...m,
          answeringElicitation: false,
          error: (err as Error)?.message ?? "Could not send the answer",
        }));
      }
    },
    []
  );

  // Update a single message in place by id.
  const patchMessage = useCallback(
    (id: string, fn: (m: Message) => Message) => {
      setMessages((prev) => prev.map((m) => (m.id === id ? fn(m) : m)));
    },
    []
  );

  // URL-driven, so a refresh or pasted link loads what a click would.
  useEffect(() => {
    if (activeId === null) {
      // Only on a genuinely fresh chat, not mid-stream on a new thread.
      if (loadedIdRef.current !== null && !busy) {
        loadedIdRef.current = null;
        setMessages([]);
      }
      return;
    }
    if (loadedIdRef.current === activeId) return;

    let cancelled = false;
    setLoadingThread(true);
    void (async () => {
      try {
        const detail = await getConversation(activeId);
        if (cancelled) return;
        // Claimed only once the messages land: claiming up front breaks under
        // StrictMode, whose second pass then skips the fetch entirely.
        loadedIdRef.current = activeId;
        setChosenModel(detail.model ?? "");
        setFollowing(true);
        setMessages(
          detail.messages.map((m) => ({
            id: m.id,
            serverId: m.id,
            role: m.author,
            createdAt: m.createdAt,
            content: m.content,
            steps: 0,
            reasoning: "",
            reasoningOpen: false,
          }))
        );
        setListError(null);
      } catch (err) {
        if (cancelled) return;
        setMessages([]);
        setListError((err as Error)?.message ?? "Could not load conversation");
      } finally {
        if (!cancelled) setLoadingThread(false);
      }
    })();

    // Otherwise a slower earlier response could land last and win.
    return () => {
      cancelled = true;
    };
  }, [activeId, busy]);

  const openConversation = useCallback(
    (conversationId: string) => {
      if (busy || conversationId === activeId) return;
      navigate(`/conversations/${conversationId}`);
    },
    [busy, activeId, navigate]
  );

  const startNewChat = useCallback(() => {
    if (busy) return;
    setInput("");
    navigate("/");
  }, [busy, navigate]);

  const submit = useCallback(async () => {
    const prompt = input.trim();
    if (!prompt || busy) return;

    const sentAt = new Date().toISOString();
    const userMsg: Message = {
      id: newId(),
      role: "user",
      createdAt: sentAt,
      content: prompt,
      steps: 0,
      reasoning: "",
      reasoningOpen: false,
    };
    const assistantId = newId();
    const assistantMsg: Message = {
      id: assistantId,
      role: "assistant",
      createdAt: sentAt,
      content: "",
      status: "Thinking",
      steps: 0,
      reasoning: "",
      // Opens on the first reasoning chunk; collapses again when the reply lands.
      reasoningOpen: false,
    };

    setFollowing(true);
    setMessages((prev) => [...prev, userMsg, assistantMsg]);
    setInput("");
    setBusy(true);

    try {
      const controller = new AbortController();
      abortRef.current = controller;

      await sendChat(
        prompt,
        {
          signal: controller.signal,
          // Only fires when the server created the thread on this turn; from
          // here on the composer continues it instead of starting another.
          onConversation: (conversationId) => {
            // Claim before navigating so the load effect leaves the stream alone.
            loadedIdRef.current = conversationId;
            navigate(`/conversations/${conversationId}`, { replace: true });
          },
          onMessageStored: (id) => patchMessage(userMsg.id, (m) => ({ ...m, serverId: id })),
          onReplyStored: (id) => patchMessage(assistantId, (m) => ({ ...m, serverId: id })),
          // Thinking, batched server-side. Append and open the panel so it
          // streams in view; it collapses itself once the reply arrives.
          onReasoning: (chunk) =>
            patchMessage(assistantId, (m) => ({
              ...m,
              reasoning: appendReasoning(m.reasoning, chunk),
              reasoningOpen: true,
              reasoningStartedAt: m.reasoningStartedAt ?? Date.now(),
            })),
          // Intermediate step: replace the status line, never the reply.
          onStep: (call) =>
            patchMessage(assistantId, (m) => ({
              ...m,
              status: describeStep(call),
              steps: m.steps + 1,
            })),
          // The one payload that is the actual answer.
          onReply: (text) =>
            patchMessage(assistantId, (m) => ({
              ...m,
              content: text,
              status: undefined,
              // Fold the thinking away now that there's something to read.
              reasoningOpen: false,
              reasoningMs: m.reasoningStartedAt
                ? Date.now() - m.reasoningStartedAt
                : m.reasoningMs,
            })),
          // The agent is blocked mid-tool-call. Drop the status line — the
          // form is now the live thing — and keep the turn's stream open.
          onElicitation: (request) =>
            patchMessage(assistantId, (m) => ({
              ...m,
              elicitation: request,
              answeringElicitation: false,
              status: undefined,
            })),
          onError: (message) =>
            patchMessage(assistantId, (m) => ({
              ...m,
              error: message,
              status: undefined,
            })),
        },
        // undefined on a fresh thread → POST /conversations.
        activeId ?? undefined,
        // Switches the thread when it already exists.
        chosenModel || undefined
      );
    } catch (err) {
      if ((err as Error)?.name !== "AbortError") {
        patchMessage(assistantId, (m) => ({
          ...m,
          error: m.error ?? (err as Error)?.message ?? "Request failed",
        }));
      }
    } finally {
      // Clear the status even on abort/error. The thinking panel stays open —
      // a turn that ended without a reply is when it's worth reading.
      patchMessage(assistantId, (m) => ({
        ...m,
        status: undefined,
        reasoningMs:
          m.reasoningMs ??
          (m.reasoningStartedAt ? Date.now() - m.reasoningStartedAt : undefined),
      }));
      setBusy(false);
      abortRef.current = null;
      // Pick up the new thread, or the bumped message count on an existing one.
      void refreshConversations();
    }
  }, [input, busy, patchMessage, activeId, refreshConversations]);

  const stop = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void submit();
    }
  };

  return (
    <div className="layout">
      {/* Mobile only (hidden by CSS above 720px): the sidebar is off-canvas
          there, so it needs a way back. */}
      <div className="topbar">
        <button
          className="nav-toggle"
          aria-label="Open navigation"
          aria-expanded={navOpen}
          onClick={() => setNavOpen(true)}
        >
          <Menu size={20} />
        </button>
        <span className="topbar-title">
          {pane === "chats" ? "Conversations" : pane === "tasks" ? "Scheduled" : "Preferences"}
        </span>
      </div>

      {/* Catches the tap outside the drawer. Rendered only when open so it
          can't swallow clicks on desktop. */}
      {navOpen && (
        <div className="scrim" onClick={() => setNavOpen(false)} aria-hidden="true" />
      )}

      <aside className={`sidebar${navOpen ? " open" : ""}`}>
        <div className="pane-tabs" role="tablist">
          <button
            role="tab"
            aria-selected={pane === "chats"}
            className={pane === "chats" ? "active" : ""}
            onClick={() => navigate("/")}
          >
            Chats
          </button>
          <button
            role="tab"
            aria-selected={pane === "tasks"}
            className={pane === "tasks" ? "active" : ""}
            onClick={() => navigate("/tasks")}
          >
            Tasks
          </button>
          <button
            role="tab"
            aria-selected={pane === "settings"}
            className={pane === "settings" ? "active" : ""}
            onClick={() => navigate("/settings")}
          >
            Settings
          </button>
        </div>

        <div className="sidebar-head">
          <h2>
            {pane === "chats" ? "Conversations" : pane === "tasks" ? "Scheduled" : "Preferences"}
          </h2>
          {pane === "settings" ? null : pane === "chats" ? (
            <button
              className="btn new"
              onClick={startNewChat}
              disabled={busy}
              title={busy ? "Wait for the current turn to finish" : "New chat"}
            >
              <Plus size={14} />
              New
            </button>
          ) : (
            <div className="sidebar-head-actions">
              <button
                className="btn icon"
                onClick={() => void refreshTasks()}
                title="Refresh"
                aria-label="Refresh"
              >
                <RefreshCw size={14} />
              </button>
              <button className="btn new" onClick={() => navigate("/tasks/new")}>
                <Plus size={14} />
                New
              </button>
            </div>
          )}
        </div>

        {listError && <div className="error sidebar-error">{listError}</div>}

        {pane === "settings" ? (
          <div className="sidebar-empty">
            How the assistant addresses you, what it should always keep in mind,
            and which model it uses.
          </div>
        ) : pane === "chats" ? (
          <div className="conversation-list">
            {conversations.items.length === 0 && !listError && (
              <div className="sidebar-empty">No conversations yet.</div>
            )}

            {conversations.items.map((conversation) => (
              <ConversationRow
                key={conversation.id}
                conversation={conversation}
                active={conversation.id === activeId}
                disabled={busy}
                deleting={deletingId === conversation.id}
                onOpen={() => void openConversation(conversation.id)}
                onDelete={() => void removeConversation(conversation.id)}
              />
            ))}

            {conversations.nextCursor && (
              <InfiniteScroll
                loading={loadingMore.conversations}
                itemCount={conversations.items.length}
                onLoad={() => void loadMoreConversations()}
              />
            )}
          </div>
        ) : (
          <div className="conversation-list">
            {tasks.items.length === 0 && !listError && (
              <div className="sidebar-empty">
                No scheduled tasks yet. Create one with <strong>New</strong>, or
                ask the agent to — it schedules them with its
                <code> schedule-task </code> tool.
              </div>
            )}

            {tasks.items.map((task) => (
              <button
                key={task.id}
                className={`conversation ${task.id === activeTask?.id ? "active" : ""}`}
                onClick={() => void openTask(task.id)}
              >
                <span className="conversation-preview">{task.prompt}</span>
                <span className="conversation-meta">
                  {task.paused && "paused · "}
                  <code>{task.schedule}</code> ·{" "}
                  {task.limit === null ? "∞" : `max ${task.limit}`} ·{" "}
                  {formatWhen(task.createdAt)}
                </span>
              </button>
            ))}

            {tasks.nextCursor && (
              <InfiniteScroll
                loading={loadingMore.tasks}
                itemCount={tasks.items.length}
                onLoad={() => void loadMoreTasks()}
              />
            )}
          </div>
        )}
      </aside>

      <div className="app">
        <header className="header">
          <h1>MCP Agent</h1>
          <span className="subtitle">
            {pane === "settings"
              ? "Preferences"
              : pane === "tasks"
              ? newTask
                ? "New task"
                : activeTask
                ? `Task ${activeTask.id.slice(-6)}`
                : "Scheduled tasks"
              : activeId
              ? `Thread ${activeId.slice(-6)}`
              : "New conversation"}
          </span>
        </header>

        {pane === "settings" ? (
          <div className="messages">
            <SettingsPane />
          </div>
        ) : pane === "tasks" ? (
          <div className="messages">
            {newTask && (
              <NewTask
                onCreated={(task) => {
                  // Newest first, so it goes on top — no refetch, which would
                  // collapse the list back to its first page.
                  setTasks((current) => ({
                    ...current,
                    items: [task, ...current.items.filter((t) => t.id !== task.id)],
                  }));
                  navigate(`/tasks/${task.id}`);
                }}
                onCancel={() => navigate("/tasks")}
              />
            )}
            {!newTask && loadingTask && <div className="empty">Loading task…</div>}
            {!newTask && !loadingTask && !activeTask && (
              <div className="empty">
                Pick a task to see its schedule and run history.
              </div>
            )}
            {!newTask && !loadingTask && activeTask && (
              <TaskDetail
                task={activeTask}
                deleting={deletingId === activeTask.id}
                onDelete={() => void removeTask(activeTask.id)}
                onSave={(update) => void saveTask(activeTask.id, update)}
                saving={savingTask}
                saveError={taskSaveError}
                onRefresh={() => void refreshActiveTask()}
                onRunDeleted={dropRun}
                onLoadMoreRuns={() => void loadMoreRuns()}
                loadingMoreRuns={loadingMore.runs}
              />
            )}
          </div>
        ) : (
          <>
          <div className="thread">
            <div className="messages" ref={paneRef}>
              {loadingThread && <div className="empty">Loading conversation…</div>}

              {!loadingThread && messages.length === 0 && (
                <div className="empty">
                  Ask me anything...
                </div>
              )}

              {!loadingThread &&
                messages.map((m) => (
                  <div key={m.id} className={`message ${m.role}`}>
                    <div className="role">
                      {m.role === "user" ? "You" : "Agent"}
                      <time
                        className="message-time"
                        dateTime={m.createdAt}
                        title={new Date(m.createdAt).toLocaleString()}
                      >
                        {formatMessageTime(m.createdAt)}
                      </time>
                      {m.serverId && (
                        <MessageDelete
                          messageId={m.id}
                          disabled={busy}
                          onDelete={() => void removeMessagesFrom(m)}
                        />
                      )}
                    </div>
                    <div className="bubble">
                      {/* Thinking sits above the answer, as in Claude/DeepSeek. */}
                      {m.reasoning && (
                        <Thinking
                          message={m}
                          onToggle={() => {
                            // Opening finished thinking shouldn't scroll past it.
                            if (!m.status) setFollowing(false);
                            patchMessage(m.id, (prev) => ({
                              ...prev,
                              reasoningOpen: !prev.reasoningOpen,
                            }));
                          }}
                        />
                      )}

                      {/* Blocks the turn until answered — show it above the status. */}
                      {m.elicitation && (
                        <Elicitation
                          request={m.elicitation}
                          answering={Boolean(m.answeringElicitation)}
                          onAnswer={(answer) =>
                            void answerQuestion(m.id, m.elicitation!, answer)
                          }
                        />
                      )}

                      {/* One line, replaced in place as the agent works. */}
                      {m.status && (
                        <div className="status">
                          <span className="spinner" aria-hidden="true" />
                          <span className="status-text">{m.status}</span>
                        </div>
                      )}

                      {/* Only the agent writes markdown; a user's message stays
                          literal, so stray *asterisks* aren't eaten. */}
                      {m.content && (
                        <div className="content">
                          {m.role === "assistant" ? <Markdown>{m.content}</Markdown> : m.content}
                        </div>
                      )}

                      {/* Quiet footnote once the reply has landed. */}
                      {!m.status && m.content && m.steps > 0 && (
                        <div className="steps-note">
                          Worked through {m.steps} step{m.steps === 1 ? "" : "s"}
                        </div>
                      )}

                      {m.error && <div className="error">{m.error}</div>}
                    </div>
                  </div>
                ))}
            </div>
            {!loadingThread && <PromptRail paneRef={paneRef} messages={messages} />}
          </div>

          <div className="composer">
            {!loadingThread && <ThreadSteps paneRef={paneRef} messages={messages} />}
            <textarea
              ref={inputRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={onKeyDown}
              placeholder="Send a message…  (Enter to send, Shift+Enter for newline)"
              rows={1}
            />
            {/* Controls sit under the input so neither takes width from it. The
                model applies from the next turn, on a new thread or an old one. */}
            <div className="composer-toolbar">
              {availableModels.length > 0 && (
                <select
                  className="composer-model-select"
                  value={chosenModel}
                  onChange={(e) => setChosenModel(e.target.value)}
                  title="Model for the next message"
                >
                  <option value="">Default model</option>
                  {availableModels.map((id) => (
                    <option key={id} value={id}>
                      {id}
                    </option>
                  ))}
                </select>
              )}
              {busy ? (
                <button className="btn icon stop" onClick={stop} title="Stop" aria-label="Stop">
                  <Square size={16} />
                </button>
              ) : (
                <button
                  className="btn icon send"
                  onClick={() => void submit()}
                  disabled={!input.trim()}
                  title="Send"
                  aria-label="Send"
                >
                  <ArrowUp size={18} />
                </button>
              )}
            </div>
          </div>
          </>
        )}
      </div>
    </div>
  );
}
