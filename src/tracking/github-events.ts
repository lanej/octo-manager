import { spawn } from "node:child_process";
import { canonicalPR } from "../github/pr-identity.js";

export type PullRequestEventListener = (url: string, onHint: () => void, signal: AbortSignal) => Promise<void>;

const eventTypes = [
  "com.github.pull_request.review.submitted.v1",
  "com.github.pull_request.state.changed.v1",
  "com.github.pull_request.head.changed.v1",
  "com.github.pull_request.merge_conflict.v1",
  "com.github.pull_request.check_suite.status.changed.v1",
];
const maxLineLength = 65536;

export class GitHubEventsUnavailableError extends Error {
  constructor(message = "GitHub event streams are unavailable") {
    super(message);
    this.name = "GitHubEventsUnavailableError";
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function eventHint(line: string): boolean {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return false;
  }
  return (
    record(value) &&
    value["specversion"] === "1.0" &&
    typeof value["id"] === "string" &&
    value["id"] !== "" &&
    typeof value["source"] === "string" &&
    value["source"] !== "" &&
    typeof value["type"] === "string" &&
    eventTypes.includes(value["type"])
  );
}

function unavailable(line: string): GitHubEventsUnavailableError | undefined {
  if (/unknown command ["'](?:event|listen)["']|unknown flag: --(?:resource|event|follow)/iu.test(line))
    return new GitHubEventsUnavailableError("GitHub event streams require gh 2.105.0 or later");
  if (/event subscriptions are not enabled for this account/iu.test(line))
    return new GitHubEventsUnavailableError("GitHub Event Streams preview is not enabled for this account");
  if (/gh auth login|authentication required|HTTP 401|bad credentials|not logged into any GitHub hosts/iu.test(line))
    return new GitHubEventsUnavailableError("GitHub event streams require valid gh authentication");
  return undefined;
}

function lines(consume: (line: string) => void): { write: (chunk: string) => void; end: () => void } {
  let pending = "";
  return {
    write(chunk) {
      let offset = 0;
      while (offset < chunk.length) {
        const newline = chunk.indexOf("\n", offset);
        const end = newline < 0 ? chunk.length : newline;
        if (pending.length + end - offset > maxLineLength)
          throw new Error("GitHub event stream exceeded the line limit");
        pending += chunk.slice(offset, end);
        if (newline < 0) return;
        consume(pending);
        pending = "";
        offset = newline + 1;
      }
    },
    end() {
      if (pending !== "") consume(pending);
      pending = "";
    },
  };
}

/**
 * Delivers refresh hints, including each stream attachment; it never applies event payloads.
 * gh owns subscription requests and reconnects outside the SDK dispatcher. The caller bounds
 * listener admission and keeps authoritative reads behind the existing request scheduler.
 * Cancellation joins the child; an unconfirmed forced stop rejects rather than hanging shutdown.
 */
export function createPullRequestEventListener(
  command: {
    executable: string;
    args?: readonly string[];
    env?: NodeJS.ProcessEnv;
    killAfterMs?: number;
  } = { executable: "gh" },
): PullRequestEventListener {
  const killAfterMs = command.killAfterMs ?? 1000;
  if (!Number.isFinite(killAfterMs) || killAfterMs < 1)
    throw new Error("GitHub event child termination deadline must be positive");
  return async (url, onHint, signal) => {
    if (signal.aborted) return;
    const resource = canonicalPR(url);
    const child = spawn(
      command.executable,
      [...(command.args ?? []), "event", "listen", "--resource", resource, "--follow", "--event", eventTypes.join(",")],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...(command.env ?? process.env), GH_PROMPT_DISABLED: "1", NO_COLOR: "1", GH_FORCE_TTY: "" },
      },
    );
    await new Promise<void>((resolve, reject) => {
      let failure: Error | undefined;
      let stopped = false;
      let settled = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      let joinTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = (code: number | null, exitSignal: NodeJS.Signals | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        clearTimeout(joinTimer);
        signal.removeEventListener("abort", cancel);
        if (failure) reject(failure);
        else if (signal.aborted) resolve();
        else if (code === 4)
          reject(new GitHubEventsUnavailableError("GitHub event streams require valid gh authentication"));
        else reject(new Error(`GitHub event listener exited unexpectedly (${exitSignal ?? `status ${String(code)}`})`));
      };
      const stop = (error?: Error) => {
        failure ??= error;
        if (stopped || settled) return;
        stopped = true;
        child.kill("SIGTERM");
        killTimer = setTimeout(() => {
          child.kill("SIGKILL");
          child.stdout.destroy();
          child.stderr.destroy();
          joinTimer = setTimeout(() => {
            failure = new Error("Could not confirm GitHub event listener termination after SIGKILL");
            child.unref();
            finish(null, null);
          }, killAfterMs);
        }, killAfterMs);
      };
      const cancel = () => {
        stop();
      };
      const hint = () => {
        if (stopped || signal.aborted) return;
        try {
          onHint();
        } catch {
          stop(new Error("GitHub event refresh callback failed"));
        }
      };
      const stdout = lines((line) => {
        if (eventHint(line)) hint();
      });
      const stderr = lines((line) => {
        const error = unavailable(line);
        if (error) stop(error);
        else if (line.trim() === "Listening for events.") hint();
      });
      for (const [stream, reader] of [
        [child.stdout, stdout],
        [child.stderr, stderr],
      ] as const) {
        // Node's decoder retains incomplete UTF-8 characters between pipe chunks.
        stream.setEncoding("utf8");
        stream.on("data", (chunk: unknown) => {
          if (stopped || settled) return;
          try {
            if (typeof chunk !== "string") throw new Error("Invalid GitHub event stream chunk");
            reader.write(chunk);
          } catch {
            stop(new Error("GitHub event stream exceeded the line limit or could not be read"));
          }
        });
        stream.once("end", () => {
          if (!stopped && !settled) reader.end();
        });
        stream.once("error", () => {
          stop(new Error("GitHub event stream could not be read"));
        });
      }
      child.once("error", (error: unknown) => {
        const missing = record(error) && ["ENOENT", "EACCES"].includes(String(error["code"]));
        stop(
          missing
            ? new GitHubEventsUnavailableError("GitHub CLI executable is unavailable; install gh 2.105.0 or later")
            : new Error("GitHub event listener process failed"),
        );
      });
      child.once("exit", () => {
        // A descendant retaining a pipe must not hold the listener open after its child exits.
        if (stopped) {
          child.stdout.destroy();
          child.stderr.destroy();
        } else {
          joinTimer = setTimeout(() => {
            child.stdout.destroy();
            child.stderr.destroy();
          }, killAfterMs);
        }
      });
      child.once("close", finish);
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) cancel();
    });
  };
}

export const listenForPullRequestEvents: PullRequestEventListener = createPullRequestEventListener();
