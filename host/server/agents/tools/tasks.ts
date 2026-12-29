// The agent's tools for its own scheduled tasks.
//
// A thrown error reaches the model as the tool's result, so each message says
// what the model can do about it.

import { tool } from "langchain";
import { Types } from "mongoose";
import { z } from "zod";
import { MODEL_CHOICES, ModelType } from "../model_types.js";
import { TaskModel, type TaskDocument } from "../../models/task.js";
import { TaskRunModel } from "../../models/task_run.js";
import {
  applyTaskUpdate,
  serializeTask,
  serializeTaskRun,
  serializeTaskRunSummary,
  taskUpdateShape,
} from "../../serializers/task.js";

const taskId = z.string().describe("The task's id, as returned by schedule-task.");

function assertId(id: string, kind: "task" | "run" | "conversation"): void {
  if (!Types.ObjectId.isValid(id)) throw new Error(`Not a valid ${kind} id: ${id}`);
}

/**
 * Load a task for a write, refusing anything the assistant didn't create.
 *
 * The REST API has no such restriction — a person editing their own task
 * through the UI is fine. This is specifically about the agent not quietly
 * rewriting or deleting instructions a human set up.
 */
async function loadOwnTask(id: string): Promise<TaskDocument> {
  assertId(id, "task");
  const task = await TaskModel.findById(id);
  if (!task) throw new Error(`No task with id ${id}`);

  if (task.creator !== "assistant") {
    throw new Error(
      `Task ${id} was created by the user, so it can't be changed from here. ` +
        `Only tasks the assistant created itself may be updated or deleted. ` +
        `Tell the user they can edit or remove it themselves.`
    );
  }
  return task;
}

const scheduleTask = tool(
  async ({ prompt, schedule, limit, sourceConversation, model }) => {
    if (sourceConversation) assertId(sourceConversation, "conversation");

    const task = await TaskModel.create({
      prompt,
      schedule,
      creator: "assistant",
      ...(limit !== undefined && { limit }),
      ...(model !== undefined && { agentModel: model }),
      ...(sourceConversation && { sourceConversation }),
    });
    return JSON.stringify(serializeTask(task));
  },
  {
    name: "schedule-task",
    description:
      "Create a scheduled task: a prompt the agent will be run with, once or repeatedly on a cron schedule. Returns the created task.",
    schema: z.object({
      prompt: z
        .string()
        .min(1)
        .describe(
          "The instruction to run the agent with when the task fires. Write it standalone — the agent won't have this conversation for context."
        ),
      schedule: z
        .string()
        .min(1)
        .describe(
          "Cron expression for when to run, e.g. '0 9 * * 1' for 09:00 every Monday. For a one-off, give the cron for the moment it should run and set limit to 1."
        ),
      limit: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Maximum number of times to run. Omit to repeat indefinitely; use 1 for a one-off."),
      sourceConversation: z
        .string()
        .optional()
        .describe("Id of the conversation this task came out of, when there is one."),
      model: z
        .enum(MODEL_CHOICES as [ModelType, ...ModelType[]])
        .optional()
        .describe(
          "Model to run this task on. Omit unless the user asked for a specific one — otherwise the app default applies, and it can be changed later without touching the task."
        ),
    }),
  }
);

const getTask = tool(
  async ({ id }) => {
    assertId(id, "task");
    const task = await TaskModel.findOne({ creator: "assistant", _id: id });
    if (!task) throw new Error(`No task with id ${id}`);
    return JSON.stringify({ ...serializeTask(task), notes: task.notes ?? null });
  },
  {
    name: "get-task",
    description:
      "Fetch one scheduled task by id, with the notes its runs have recorded. Run history is not included — call list-task-runs for that.",
    schema: z.object({ id: taskId }),
  }
);

const listTaskRuns = tool(
  async ({ id, limit }) => {
    assertId(id, "task");
    const task = await TaskModel.exists({ creator: "assistant", _id: id });
    if (!task) throw new Error(`No task with id ${id}`);

    const [runs, total] = await Promise.all([
      TaskRunModel.find({ task: task._id }).select("-transcript").sort({ startedAt: -1 }).limit(limit),
      TaskRunModel.countDocuments({ task: task._id }),
    ]);
    return JSON.stringify({ runs: runs.map(serializeTaskRunSummary), total });
  },
  {
    name: "list-task-runs",
    description:
      "List the runs of one scheduled task, newest first, without their transcripts. Use this to check whether a task has been running and whether its runs succeeded; call get-task-run for what one run did.",
    schema: z.object({
      id: taskId,
      limit: z
        .number()
        .int()
        .positive()
        .max(50)
        .default(10)
        .describe("How many runs to return, newest first. Defaults to 10."),
    }),
  }
);

const getTaskRun = tool(
  async ({ id }) => {
    assertId(id, "run");
    const run = await TaskRunModel.findById(id);
    const own = run && (await TaskModel.exists({ creator: "assistant", _id: run.task }));
    if (!run || !own) throw new Error(`No run with id ${id}`);
    return JSON.stringify(serializeTaskRun(run));
  },
  {
    name: "get-task-run",
    description:
      "Fetch one run of a scheduled task by id, with its transcript: what the agent did on that run. Transcripts can be very long, so fetch only the run you need.",
    schema: z.object({
      id: z.string().describe("The run's id, as returned by list-task-runs."),
    }),
  }
);

const appendTaskNotes = tool(
  async ({ id, text }) => {
    assertId(id, "task");

    // One atomic update rather than load-and-save: save() would fire the hook
    // that reschedules the task, and two appends can't overwrite each other.
    // No timestamps: adding notes is not an edit of the task.
    const result = await TaskModel.updateOne(
      { _id: id },
      [{ $set: { notes: { $concat: [{ $ifNull: ["$notes", ""] }, text.trimEnd(), "\n"] } } }],
      { updatePipeline: true, timestamps: false }
    );
    if (!result.matchedCount) throw new Error(`No task with id ${id}`);
    return "Appended to the task's notes.";
  },
  {
    name: "append-task-notes",
    description:
      "Add to a scheduled task's notes, which every later run of that task is given. Record what later runs need: what was done (one short line or table row per item), what was skipped and why, and quirks worth remembering. Append each entry as soon as the work it records is done, not at the end of the run. Notes can only be added to, never edited.",
    schema: z.object({
      id: z.string().describe("The task's id, as given at the start of the run."),
      text: z
        .string()
        .min(1)
        .max(2000)
        .describe("What to add. Keep it short: a line or a table row, not a report."),
    }),
  }
);

const updateTask = tool(
  async ({ id, ...fields }) => {
    const parsed = taskUpdateShape.safeParse(fields);
    if (!parsed.success) throw new Error(parsed.error.issues.map((i) => i.message).join("; "));

    const task = await loadOwnTask(id);
    applyTaskUpdate(task, parsed.data);
    await task.save();
    return JSON.stringify(serializeTask(task));
  },
  {
    name: "update-task",
    description:
      "Change the prompt, schedule or run limit of a scheduled task. Only tasks the assistant created can be changed; user-created ones are refused. Returns the updated task.",
    schema: z.object({
      id: taskId,
      prompt: z
        .string()
        .min(1)
        .optional()
        .describe("New instruction to run the agent with. Omit to leave unchanged."),
      schedule: z
        .string()
        .min(1)
        .optional()
        .describe("New cron expression, e.g. '0 9 * * 1'. Omit to leave unchanged."),
      limit: z
        .number()
        .int()
        .positive()
        .nullable()
        .optional()
        .describe("New maximum number of runs. null clears the cap; omit to leave unchanged."),
    }),
  }
);

const deleteTask = tool(
  async ({ id }) => {
    const task = await loadOwnTask(id);
    // Runs are unreachable once the task is gone, so they go with it.
    const { deletedCount } = await TaskRunModel.deleteMany({ task: task._id });
    await task.deleteOne();
    return JSON.stringify({ id, deletedRuns: deletedCount ?? 0 });
  },
  {
    name: "delete-task",
    description:
      "Delete a scheduled task and its run history. Only tasks the assistant created can be deleted; user-created ones are refused.",
    schema: z.object({ id: taskId }),
  }
);

export const taskTools = [
  scheduleTask,
  getTask,
  listTaskRuns,
  getTaskRun,
  appendTaskNotes,
  updateTask,
  deleteTask,
];
