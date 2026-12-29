import { hash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

type Snapshot = { owner: string; revision: string; durationsMs: number[] };

// The worker imports this export. Keep app startup out of this module.
export function latencyReport(durationsMs: number[]) {
  const sorted = [...durationsMs].sort((a, b) => a - b);
  return {
    requests: sorted.length,
    p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1]!
  };
}

// Resolve the authorized, immutable snapshot on the server before either action.
export async function reportJob(
  action: "submit" | "check",
  snapshot: Snapshot
) {
  const { owner, revision, durationsMs } = snapshot;
  if (
    typeof owner !== "string" ||
    !owner.trim() ||
    typeof revision !== "string" ||
    !revision.trim() ||
    !Array.isArray(durationsMs) ||
    !durationsMs.length ||
    durationsMs.length > 10000 ||
    ![...durationsMs].every(ms => Number.isSafeInteger(ms) && ms >= 0)
  ) {
    return { status: 422, body: { state: "invalid" } };
  }

  const id = hash("sha256", JSON.stringify([owner, revision]));
  const count = durationsMs.length;
  const input = Buffer.from(JSON.stringify(durationsMs));
  const unknown = { status: 503, body: { state: "unknown" } };
  try {
    // Only use the queue explicitly generated for this report.
    const file = pathToFileURL(resolve("first-job-report/client.mjs"));
    const job = JSON.parse(await readFile(new URL("job.json", file), "utf8"));
    if (job.spec !== "./src/shared/jobs/report-worker.ts#latencyReport")
      return unknown;

    const client = await import(file.href);
    const saved =
      action === "submit"
        ? await client.requestJobChecked(id, input)
        : await client.readJobStatusChecked(id, input);
    if (!saved.ok) {
      return saved.outcome === "conflict"
        ? { status: 409, body: { state: "conflict" } }
        : unknown;
    }
    if (saved.receipt.status === "pending") {
      return { status: 202, body: { state: "pending" } };
    }
    const result = await client.readJobResult(saved.receipt);
    if (!result.ok) return unknown;
    const { requests, p95Ms } = result.value;
    if (requests !== count || !Number.isSafeInteger(p95Ms) || p95Ms < 0) {
      return unknown;
    }
    return { status: 200, body: { state: "ready", requests, p95Ms } };
  } catch {
    return unknown;
  }
}
