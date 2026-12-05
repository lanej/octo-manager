import type { Options } from "./contracts.js";

export const missingIdentity =
  "Run from a registered Codex or Pi session (CODEX_THREAD_ID or PI_SESSION_ID), set OCTO_MANAGER_AGENT_ID, or pass --agent-id.";

export function sessionTarget(values: Options) {
  const codex = process.env["CODEX_THREAD_ID"]?.trim() ?? "";
  const pi = process.env["PI_SESSION_ID"]?.trim() ?? "";
  const thread = values["thread-id"]?.trim();
  if (thread === "") throw new Error("--thread-id requires a nonblank session ID.");
  if (thread === undefined && values.harness === undefined && codex !== "" && pi !== "")
    throw new Error(
      "Both CODEX_THREAD_ID and PI_SESSION_ID are set. Specify --harness where available or pass --agent-id.",
    );
  const harness = values.harness ?? (thread !== undefined || pi === "" ? "codex" : "pi");
  const sessionId = thread ?? (harness === "codex" ? codex : harness === "pi" ? pi : "");
  if (sessionId === "") throw new Error(missingIdentity);
  return {
    harness,
    sessionId,
    endpoint: values.endpoint ?? process.env["OCTO_MANAGER_ENDPOINT"]?.trim() ?? "",
  };
}
