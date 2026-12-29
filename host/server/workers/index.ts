// Worker entrypoint: `npm run worker`.
//
// Its own process, so it needs its own Mongo connection — without one mongoose
// buffers and then fails with "tasks.findOne() buffering timed out".

import { connectDB, disconnectDB } from "../db.js";
import { Agent } from "../agents/index.js";
import { watchLatestModels } from "../agents/latest_models.js";
import { migrateModelIds } from "../jobs/migrate_model_ids.js";
import ApplicationJob from "../jobs/application_job.js";
import CompactTranscriptsJob from "../jobs/compact_transcripts_job.js";
import CloseStalePagesJob from "../jobs/close_stale_pages_job.js";
import AgenticWorker from "./agentic_worker.js";
import DefaultWorker from "./default_worker.js";

await connectDB();
console.log("MongoDB connected");

// Before any job runs, so none starts on a fallback version or a stale id.
await watchLatestModels();
await migrateModelIds().catch((err: unknown) =>
  console.warn(`Could not migrate stored model ids: ${err instanceof Error ? err.message : String(err)}`)
);

// Connect the MCP servers up front so the first scheduled task doesn't wait
// for them to start. Best-effort: a failed warmup is retried by the run itself.
const warming = Date.now();
await Agent.warmup()
  .then(() => console.log(`MCP servers connected in ${Date.now() - warming}ms`))
  .catch((err: unknown) =>
    console.warn(
      `Could not connect the MCP servers; the first task run will retry: ${
        err instanceof Error ? err.message : String(err)
      }`
    )
  );

const workers = [new AgenticWorker(), new DefaultWorker()];
workers.forEach((worker) => worker.run());
console.log("Starting workers");

// Idempotent: re-registers the one hourly scheduler rather than adding another.
// Best-effort so a Redis blip doesn't stop the worker booting — the next start
// re-registers it.
await CompactTranscriptsJob.schedule()
  .then(() => console.log("Transcript compaction scheduled hourly"))
  .catch((err: unknown) =>
    console.warn(
      `Could not schedule transcript compaction: ${
        err instanceof Error ? err.message : String(err)
      }`
    )
  );

await CloseStalePagesJob.schedule()
  .then(() => console.log("Stale browser page cleanup scheduled every 10 minutes"))
  .catch((err: unknown) =>
    console.warn(
      `Could not schedule stale browser page cleanup: ${
        err instanceof Error ? err.message : String(err)
      }`
    )
  );

// Finish the in-flight job rather than leaving it looking stalled.
const shutdown = async (signal: string) => {
  console.log(`\n${signal} received, draining…`);
  try {
    await Promise.all(workers.map((worker) => worker.close()));
    await ApplicationJob.closeQueues();
    await Agent.shutdown();
    await disconnectDB();
  } finally {
    process.exit(0);
  }
};

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
