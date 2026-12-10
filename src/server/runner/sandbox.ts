import "server-only";

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import type { SandboxProbe } from "@/shared/preflight";

export type SandboxPaths = {
  applicationRoot: string;
  workspace: string;
  codexHome: string;
  runtimeTemporary: string;
};

export function isExternalSandbox(): boolean {
  return process.env.WORDS_EXTERNAL_SANDBOX === "1";
}

// The worker launch and the preflight probe share this command line, so the
// probe exercises the mounts and privilege drop that a real call needs.
export function externalSandboxCommand(
  paths: SandboxPaths,
  environment: Record<string, string>,
  command: string[],
): { executable: string; arguments: string[] } {
  return {
    executable: "/usr/bin/sudo",
    arguments: [
      "-n", "/usr/bin/bwrap",
      "--unshare-pid", "--unshare-uts", "--unshare-ipc",
      "--die-with-parent", "--new-session",
      "--ro-bind", "/usr", "/usr",
      "--ro-bind", "/bin", "/bin",
      "--ro-bind", "/lib", "/lib",
      "--ro-bind", "/lib64", "/lib64",
      "--ro-bind", "/etc", "/etc",
      "--dir", "/run",
      "--dir", "/run/systemd",
      "--ro-bind", "/run/systemd/resolve", "/run/systemd/resolve",
      // The host's /etc/resolv.conf points at systemd-resolved's loopback stub.
      // That stub rejects lookups from the dropped uid in this mount namespace,
      // so expose the read-only upstream resolver list at the symlink target.
      "--ro-bind", "/run/systemd/resolve/resolv.conf", "/run/systemd/resolve/stub-resolv.conf",
      "--ro-bind", paths.applicationRoot, "/runner",
      "--proc", "/proc", "--dev", "/dev",
      "--bind", paths.workspace, "/workspace",
      "--bind", paths.codexHome, "/codex-home",
      "--bind", paths.runtimeTemporary, "/tmp",
      "--setenv", "HOME", "/workspace",
      "--setenv", "CODEX_HOME", "/codex-home",
      "--setenv", "PATH", "/usr/bin:/bin",
      "--setenv", "NODE_ENV", process.env.NODE_ENV,
      "--setenv", "NO_COLOR", "1",
      "--setenv", "WORDS_EXTERNAL_SANDBOX", "1",
      ...Object.entries(environment).flatMap(([key, value]) => ["--setenv", key, value]),
      "--chdir", "/workspace",
      "/usr/bin/setpriv",
      "--reuid=1000", "--regid=1000", "--clear-groups",
      "--bounding-set=-all", "--inh-caps=-all", "--ambient-caps=-all",
      ...command,
    ],
  };
}

function failureOf(executable: string, arguments_: string[], cwd: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(executable, arguments_, { cwd, timeout: 30_000, windowsHide: true }, (error, _stdout, stderr) => {
      if (!error) return resolve(null);
      const reason = stderr.trim().split("\n").at(-1) || error.message;
      resolve(reason.slice(0, 300));
    });
  });
}

// The SDK starts this same Codex CLI for every real call. `codex sandbox`
// runs one command under the platform sandbox without a sign-in or model call.
function codexSandboxCommand(applicationRoot: string): string[] | null {
  const platform = { linux: "linux", darwin: "macos" }[process.platform as string];
  if (!platform) return null;
  const sdk = createRequire(path.join(applicationRoot, "package.json")).resolve("@openai/codex-sdk");
  const launcher = createRequire(sdk).resolve("@openai/codex/bin/codex.js");
  return [launcher, "sandbox", platform, "--full-auto", "--", "true"];
}

async function runProbe(mode: Exclude<SandboxProbe["mode"], "none">): Promise<SandboxProbe> {
  const root = await mkdtemp(path.join(os.tmpdir(), "words-meaning-probe-"));
  const paths: SandboxPaths = {
    applicationRoot: process.cwd(),
    workspace: path.join(root, "workspace"),
    codexHome: path.join(root, "codex-home"),
    runtimeTemporary: path.join(root, "runtime-tmp"),
  };
  try {
    for (const directory of [paths.workspace, paths.codexHome, paths.runtimeTemporary]) await mkdir(directory, { mode: 0o700 });
    let failure: string | null;
    if (mode === "external_bwrap") {
      const launch = externalSandboxCommand(paths, {}, ["/usr/bin/true"]);
      failure = await failureOf(launch.executable, launch.arguments, paths.applicationRoot);
    } else {
      const command = codexSandboxCommand(paths.applicationRoot);
      failure = command
        ? await failureOf(process.execPath, command, paths.workspace)
        : `No sandbox probe exists for ${process.platform}.`;
    }
    if (failure === null) return { mode, available: true, detail: "A probe command ran inside the worker sandbox." };
    const hint = mode === "codex_workspace" && process.platform === "linux"
      ? " If this host disables unprivileged user namespaces, set WORDS_EXTERNAL_SANDBOX=1."
      : "";
    return { mode, available: false, detail: `${failure}${hint}` };
  } catch (error) {
    return { mode, available: false, detail: error instanceof Error ? error.message : "Sandbox probe failed" };
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

const probeLifetimeMs = 30_000;
let lastProbe: { mode: SandboxProbe["mode"]; at: number; result: Promise<SandboxProbe> } | null = null;

// The builder polls preflight every five seconds; one probe serves that window.
export function probeSandbox(): Promise<SandboxProbe> {
  const mode = isExternalSandbox() ? "external_bwrap" : process.env.WORDS_FAKE_CODEX === "1" ? "none" : "codex_workspace";
  if (mode === "none") {
    return Promise.resolve({ mode, available: true, detail: "Fake workers start no sandbox." });
  }
  if (!lastProbe || lastProbe.mode !== mode || Date.now() - lastProbe.at > probeLifetimeMs) {
    lastProbe = { mode, at: Date.now(), result: runProbe(mode) };
  }
  return lastProbe.result;
}
