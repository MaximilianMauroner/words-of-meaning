export type SandboxProbe = {
  // "none": fake workers that run outside the external sandbox start no sandbox.
  mode: "codex_workspace" | "external_bwrap" | "none";
  available: boolean;
  detail: string;
};

export type Preflight = {
  ok: boolean;
  blockedBy: "auth" | "sandbox" | null;
  fakeCodex: boolean;
  authFilePresent: boolean;
  sandbox: SandboxProbe;
  sdkVersion: string;
  nodeVersion: string;
  controls: {
    childProcessPerCall: boolean;
    freshCodexHomePerCall: boolean;
    freshThreadPerCall: boolean;
    workspaceOutsideRepository: boolean;
    networkDisabled: boolean;
    externalMountSandbox: boolean;
    approvalPolicy: "never";
  };
};

export type PreflightSummary = {
  title: string;
  detail: string;
  status: "blocked" | "fake" | "ready";
  label: string;
};

export function preflightSummary(preflight: Preflight | null): PreflightSummary {
  if (!preflight) {
    return { title: "Checking isolation", detail: "The preflight has not reported yet.", status: "blocked", label: "Checking" };
  }
  if (preflight.blockedBy === "auth") {
    return {
      title: "Codex login needed",
      detail: "Run `codex login` on this machine. The benchmark fails closed unless it can copy file-backed auth into each temporary Codex home.",
      status: "blocked",
      label: "Blocked",
    };
  }
  if (preflight.blockedBy === "sandbox") {
    return {
      title: "Worker sandbox unavailable",
      detail: `The sandbox probe failed, so workers cannot start. ${preflight.sandbox.detail}`,
      status: "blocked",
      label: "Blocked",
    };
  }
  if (preflight.fakeCodex) {
    return {
      title: "Fake workers active",
      detail: "WORDS_FAKE_CODEX=1 replaces every Codex call with fixed output. Use these runs for development only, never to interpret word behavior.",
      status: "fake",
      label: "Fake",
    };
  }
  return {
    title: "Ready for isolated runs",
    detail: `SDK ${preflight.sdkVersion}. Every call gets a fresh process, thread, workspace, and Codex home.`,
    status: "ready",
    label: "Passed",
  };
}
