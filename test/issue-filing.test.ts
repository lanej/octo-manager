import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

test("issue file recovers a lost GitHub response without a second POST or coordinator", async () => {
  const directory = await mkdtemp(join(tmpdir(), "octo-issue-file-"));
  try {
    const bin = join(directory, "bin");
    const preload = join(directory, "github-fixture.js");
    const report = join(directory, "report.md");
    const title = "Document pane loses focus";
    const body = "Focus returns to the lead after saving in the document pane.\n";
    const state = join(directory, "state");
    const issue = join(directory, "issue.json");
    await mkdir(bin);
    await writeFile(join(bin, "gh"), "#!/bin/sh\nprintf '%s\\n' test-token\n", { mode: 0o700 });
    await writeFile(report, body);
    await writeFile(
      preload,
      `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
      const repo = "https://api.github.com/repos/example/studio/issues";
      const html_url = "https://github.com/example/studio/issues/42";
      globalThis.fetch = async (input, options) => {
        const url = String(input);
        const method = options?.method;
        const saved = process.env.TEST_ISSUE_FILE;
        if (method === "POST" && url === repo) {
          const report = JSON.parse(options.body);
          appendFileSync(saved + ".posts", "POST\\n");
          writeFileSync(saved, JSON.stringify({ ...report, html_url, state: "open", updated_at: "2026-12-04T00:00:00Z" }));
          throw new Error("Connection lost after the write");
        }
        if (method === "GET" && url.startsWith(repo + "?"))
          return Response.json(process.env.TEST_ISSUE_VISIBLE ? [JSON.parse(readFileSync(saved, "utf8"))] : []);
        if (method === "GET" && url === repo + "/42")
          return Response.json(JSON.parse(readFileSync(saved, "utf8")));
        throw new Error("Unexpected mock request " + method + " " + url);
      };`,
    );
    async function run(subject: string, visible: boolean) {
      const child = Bun.spawn(
        [
          process.execPath,
          "--preload",
          preload,
          "src/cli.ts",
          "--agent",
          "--state",
          state,
          "issue",
          "file",
          "--repo",
          "example/studio",
          "--title",
          subject,
          "--body-file",
          report,
          "--request-id",
          "case-42",
        ],
        {
          env: {
            ...process.env,
            PATH: `${bin}:${process.env["PATH"] ?? ""}`,
            TEST_ISSUE_FILE: issue,
            TEST_ISSUE_VISIBLE: visible ? "1" : "",
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [code, output, error] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      return { code, output, error };
    }
    const first = await run(title, false);
    expect(first.code).toBe(1);
    expect(first.output).toBe("");
    expect(first.error).toContain("unconfirmed");
    expect(first.error).toContain("--request-id case-42");

    const conflicting = await run("Another title", true);
    expect(conflicting.code).toBe(1);
    expect(conflicting.error).toContain("different input");

    const recovered = await run(title, true);
    expect(recovered.code).toBe(0);
    expect(recovered.error).toBe("");
    expect(recovered.output.trim()).toBe(
      JSON.stringify({ url: "https://github.com/example/studio/issues/42", requestId: "case-42" }),
    );
    expect(await run(title, false)).toEqual(recovered);
    expect(await readFile(issue + ".posts", "utf8")).toBe("POST\n");
    expect(await readFile(issue, "utf8")).toContain(JSON.stringify(body).slice(1, -1));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
