import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { IsolatedCallResult } from "@/server/runner/isolation";

// The worker answers a Markdown brief with React source, as fake mode once did.
const reactBundle = "=== file-001.tsx ===\nexport function App() {\n  return <main>Settings</main>;\n}\n";
const runIsolatedCall = vi.fn(async (_envelope: unknown, _signal: unknown, onStart: (metadata: { processId: number; workspaceFingerprint: string; inputHash: string }) => void): Promise<IsolatedCallResult> => {
  const metadata = { processId: 1, workspaceFingerprint: randomUUID(), inputHash: "input" };
  onStart(metadata);
  return {
    ...metadata,
    outputHash: "output",
    result: { threadId: randomUUID(), finalResponse: "Created the source files.", usage: null },
    artifact: { bundle: reactBundle, bytes: reactBundle.length, hash: "hash", manifest: [{ ordinalPath: "file-001.tsx", originalPath: "App.tsx", bytes: reactBundle.length }] },
  };
});

vi.mock("@/server/runner/isolation", () => ({ runIsolatedCall }));

let root = "";

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "words-format-test-"));
  process.env.WORDS_DB_PATH = path.join(root, "test.sqlite");
});

afterAll(async () => {
  delete process.env.WORDS_DB_PATH;
  await rm(root, { recursive: true, force: true });
});

describe("artifact format gate", () => {
  it("does not record success for a Markdown task that returns another format", async () => {
    const { createExperiment, getExperiment } = await import("@/server/experiments/service");
    const { startScheduler } = await import("@/server/jobs/scheduler");
    const prompt = "Write a {{word}} paragraph about a bakery. Create output.md.";
    const id = createExperiment({
      name: "Wrong format",
      basePrompt: prompt,
      words: ["elegant", "polished"],
      runsPerCondition: 1,
      generatorModel: "fake",
      judgeModel: "fake",
      generatorReasoning: "low",
      judgeReasoning: "low",
      maxConcurrency: 2,
      tasks: [{ id: "bakery", name: "Bakery paragraph", family: "writing", split: "regression", placement: "inline", prompt, outputFormat: "markdown" }],
    });
    startScheduler();
    let result = getExperiment(id)!;
    for (let attempt = 0; attempt < 300 && result.experiment.status !== "completed_with_failures"; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      result = getExperiment(id)!;
    }
    expect(result.experiment.status).toBe("completed_with_failures");
    const runs = result.runs as Array<{ status: string; error: string; artifact_bundle: string | null; judgment_status: string }>;
    expect(runs).toHaveLength(3);
    for (const run of runs) {
      expect(run.status).toBe("failed");
      expect(run.error).toMatch(/Markdown artifact must contain only \.md files; found App\.tsx/);
      expect(run.artifact_bundle).toBeNull();
      expect(run.judgment_status).toBe("blocked");
    }
    // Every generation used its three attempts, and no judge call ran.
    expect(runIsolatedCall).toHaveBeenCalledTimes(9);
  }, 60_000);
});
