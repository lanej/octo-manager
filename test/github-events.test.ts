import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPullRequestEventListener, GitHubEventsUnavailableError } from "../src/tracking/github-events.js";

const url = "https://github.com/Owner/Repo/pull/42";
const fixture = fileURLToPath(new URL("./fixtures/github-events-child.ts", import.meta.url));

async function childGone(directory: string): Promise<void> {
  const pid = Number(await readFile(join(directory, "pid"), "utf8"));
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, "listener must join its child before returning");
}

function listener(mode: string, directory: string) {
  return createPullRequestEventListener({
    executable: process.execPath,
    args: [fixture, mode, directory],
    env: {},
    killAfterMs: 50,
  });
}

test("the real child transport refreshes after attach, reconnect and complete subscribed events", async () => {
  const directory = await mkdtemp(join(tmpdir(), "octo-gh-events-"));
  let hints = 0;
  try {
    await assert.rejects(
      listener("stream", directory)(
        url,
        () => {
          hints++;
        },
        AbortSignal.timeout(3000),
      ),
      /exited unexpectedly \(status 0\)/u,
    );
    assert.equal(hints, 4, "two attachments and two valid events must produce four hints");
    const args: unknown = JSON.parse(await readFile(join(directory, "args"), "utf8"));
    assert.deepEqual(args, [
      "event",
      "listen",
      "--resource",
      "https://github.com/owner/repo/pull/42",
      "--follow",
      "--event",
      "com.github.pull_request.review.submitted.v1,com.github.pull_request.state.changed.v1,com.github.pull_request.head.changed.v1,com.github.pull_request.merge_conflict.v1,com.github.pull_request.check_suite.status.changed.v1",
    ]);
    await childGone(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("cancellation before startup creates no child", async () => {
  const directory = await mkdtemp(join(tmpdir(), "octo-gh-events-"));
  try {
    await listener("stream", directory)(
      url,
      () => assert.fail("cancelled listener emitted a hint"),
      AbortSignal.abort(),
    );
    await assert.rejects(readFile(join(directory, "pid")), { code: "ENOENT" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("cancellation kills and joins a child that ignores SIGTERM", async () => {
  const directory = await mkdtemp(join(tmpdir(), "octo-gh-events-"));
  const controller = new AbortController();
  const watchdog = setTimeout(() => {
    controller.abort();
  }, 3000);
  try {
    await listener("stubborn", directory)(
      url,
      () => {
        controller.abort();
      },
      controller.signal,
    );
    assert.equal(await readFile(join(directory, "term"), "utf8"), "received");
    await childGone(directory);
  } finally {
    clearTimeout(watchdog);
    controller.abort();
    await rm(directory, { recursive: true, force: true });
  }
});

test("unavailable CLI, preview access and authentication are explicit without exposing stderr", async () => {
  const directory = await mkdtemp(join(tmpdir(), "octo-gh-events-"));
  try {
    const missing = createPullRequestEventListener({ executable: join(directory, "missing-gh"), killAfterMs: 50 });
    await assert.rejects(
      missing(url, () => assert.fail("unexpected hint"), AbortSignal.timeout(3000)),
      GitHubEventsUnavailableError,
    );
    for (const mode of ["old", "preview", "auth", "auth-code"]) {
      await assert.rejects(
        listener(mode, directory)(url, () => assert.fail("unexpected hint"), AbortSignal.timeout(3000)),
        GitHubEventsUnavailableError,
        mode,
      );
      await childGone(directory);
    }
    await assert.rejects(
      listener("exit", directory)(url, () => assert.fail("unexpected hint"), AbortSignal.timeout(3000)),
      (error: unknown) => {
        assert(error instanceof Error);
        assert.equal(error.message, "GitHub event listener exited unexpectedly (status 0)");
        assert.doesNotMatch(error.message, /synthetic|Bearer/u);
        return true;
      },
    );
    await childGone(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("callback failure and oversized pipe lines stop and join the child", async () => {
  const directory = await mkdtemp(join(tmpdir(), "octo-gh-events-"));
  try {
    for (const mode of ["callback", "overflow", "stderr-overflow"]) {
      await assert.rejects(
        listener(mode, directory)(
          url,
          () => {
            throw new Error("synthetic callback failure");
          },
          AbortSignal.timeout(3000),
        ),
        mode === "callback" ? /refresh callback failed/u : /line limit/u,
      );
      await childGone(directory);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
