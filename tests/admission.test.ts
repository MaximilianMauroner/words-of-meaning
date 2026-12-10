import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { UNSUPPORTED_JUDGES_MESSAGE } from "@/shared/domain";
import { preflightSummary, type Preflight, type SandboxProbe } from "@/shared/preflight";

const sandboxDown: SandboxProbe = { mode: "codex_workspace", available: false, detail: "injected: user namespaces are disabled" };
const sandboxUp: SandboxProbe = { mode: "codex_workspace", available: true, detail: "injected" };
let probe = sandboxUp;

vi.mock("@/server/runner/sandbox", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/server/runner/sandbox")>(),
  probeSandbox: async () => probe,
}));

const experiment = {
  name: "Admission",
  basePrompt: "Build a {{word}} page.",
  words: ["elegant", "polished"],
  runsPerCondition: 1,
  generatorModel: "fake",
  judgeModel: "fake",
  generatorReasoning: "low",
  judgeReasoning: "low",
  maxConcurrency: 1,
};

let root = "";
let signedInHome = "";
let signedOutHome = "";

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "words-admission-test-"));
  signedInHome = path.join(root, "signed-in");
  signedOutHome = path.join(root, "signed-out");
  await mkdir(signedInHome);
  await mkdir(signedOutHome);
  // Preflight checks only that this file exists; it holds no credential.
  await writeFile(path.join(signedInHome, "auth.json"), "{}\n");
  process.env.WORDS_DB_PATH = path.join(root, "test.sqlite");
});

afterEach(() => {
  vi.unstubAllEnvs();
  probe = sandboxUp;
});

afterAll(async () => {
  delete process.env.WORDS_DB_PATH;
  await rm(root, { recursive: true, force: true });
});

function useRealWorkers(home: string) {
  vi.stubEnv("WORDS_FAKE_CODEX", "0");
  vi.stubEnv("CODEX_HOME", home);
  // os.homedir() reads HOME, so the developer's own ~/.codex cannot satisfy the check.
  vi.stubEnv("HOME", home);
}

async function getPreflight(): Promise<Preflight> {
  const { GET } = await import("@/app/api/preflight/route");
  return (await GET()).json();
}

async function postExperiment(body: unknown): Promise<Response> {
  const { POST } = await import("@/app/api/experiments/route");
  return POST(new Request("http://localhost/api/experiments", { method: "POST", body: JSON.stringify(body) }));
}

async function experimentCount(): Promise<number> {
  const { listExperiments } = await import("@/server/experiments/service");
  return listExperiments().length;
}

describe("experiment admission", () => {
  it("rejects two judges with source and screenshot channels", async () => {
    vi.stubEnv("WORDS_FAKE_CODEX", "1");
    const response = await postExperiment({
      ...experiment,
      judges: [
        { id: "judge-a", model: "judge-a", reasoning: "medium", channels: ["source"] },
        { id: "judge-b", model: "judge-b", reasoning: "medium", channels: ["source", "screenshot"] },
      ],
    });
    expect(response.status).toBe(400);
    expect((await response.json()).issues).toMatchObject([{ path: ["judges"], message: UNSUPPORTED_JUDGES_MESSAGE }]);
    expect(await experimentCount()).toBe(0);
  });

  it("blocks Start when auth exists but the sandbox probe fails", async () => {
    useRealWorkers(signedInHome);
    probe = sandboxDown;
    const preflight = await getPreflight();
    expect(preflight).toMatchObject({ ok: false, blockedBy: "sandbox", authFilePresent: true, fakeCodex: false, sandbox: sandboxDown });
    expect(preflightSummary(preflight)).toMatchObject({ title: "Worker sandbox unavailable", status: "blocked" });
    expect(preflightSummary(preflight).detail).toContain(sandboxDown.detail);

    const response = await postExperiment(experiment);
    expect(response.status).toBe(409);
    expect((await response.json()).error).toContain("Worker sandbox unavailable");
    expect(await experimentCount()).toBe(0);
  });

  it("reports missing auth apart from a failed sandbox probe", async () => {
    useRealWorkers(signedOutHome);
    probe = sandboxDown;
    const preflight = await getPreflight();
    expect(preflight).toMatchObject({ ok: false, blockedBy: "auth", authFilePresent: false, fakeCodex: false });
    expect(preflightSummary(preflight).title).toBe("Codex login needed");
    expect((await postExperiment(experiment)).status).toBe(409);
    expect(await experimentCount()).toBe(0);
  });

  it("reports ready when auth exists and the sandbox probe passes", async () => {
    useRealWorkers(signedInHome);
    const preflight = await getPreflight();
    expect(preflight).toMatchObject({ ok: true, blockedBy: null, authFilePresent: true, fakeCodex: false });
    expect(preflightSummary(preflight).status).toBe("ready");
  });

  it("reports fake mode apart from missing auth, and blocks it when its sandbox fails", async () => {
    vi.stubEnv("WORDS_FAKE_CODEX", "1");
    vi.stubEnv("CODEX_HOME", signedOutHome);
    vi.stubEnv("HOME", signedOutHome);
    const preflight = await getPreflight();
    expect(preflight).toMatchObject({ ok: true, blockedBy: null, authFilePresent: false, fakeCodex: true });
    expect(preflightSummary(preflight)).toMatchObject({ title: "Fake workers active", status: "fake" });

    probe = { ...sandboxDown, mode: "external_bwrap" };
    expect(await getPreflight()).toMatchObject({ ok: false, blockedBy: "sandbox", fakeCodex: true });
  });
});
