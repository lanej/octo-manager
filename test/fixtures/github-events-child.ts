import { writeFileSync } from "node:fs";
import { join } from "node:path";

const mode = process.argv[2];
const directory = process.argv[3];
if (directory === undefined || mode === undefined) throw new Error("Missing fixture mode or directory");
writeFileSync(join(directory, "pid"), String(process.pid));
writeFileSync(join(directory, "args"), JSON.stringify(process.argv.slice(4)));

const event = (id: string) =>
  JSON.stringify({
    specversion: "1.0",
    id,
    source: "https://github.com/owner/repo/pull/42",
    type: "com.github.pull_request.review.submitted.v1",
    data: { api_url: "https://untrusted.invalid/review", body: "révision" },
  }) + "\n";

switch (mode) {
  case "stream": {
    const keepAlive = setInterval(() => {}, 1000);
    process.stdout.write('not json\n{"type":"com.github.pull_request.review.submitted.v1"}\n');
    process.stdout.write('{"specversion":"1.0","id":"ignored","source":"gh","type":"github.stream.end"}\n');
    process.stderr.write("Listening for ");
    setTimeout(() => process.stderr.write("events.\n"), 10);
    const bytes = Buffer.from(event("first"));
    const split = bytes.indexOf(Buffer.from("é")) + 1;
    setTimeout(() => process.stdout.write(bytes.subarray(0, split)), 20);
    setTimeout(() => process.stdout.write(bytes.subarray(split)), 30);
    setTimeout(() => process.stderr.write("Listening for events.\n"), 40);
    setTimeout(() => process.stdout.write(event("second").trimEnd()), 50);
    setTimeout(() => {
      clearInterval(keepAlive);
    }, 60);
    break;
  }
  case "stubborn":
    setInterval(() => {}, 1000);
    process.on("SIGTERM", () => {
      writeFileSync(join(directory, "term"), "received");
    });
    process.stderr.write("Listening for events.\n");
    break;
  case "callback":
    setInterval(() => {}, 1000);
    process.stderr.write("Listening for events.\n");
    break;
  case "overflow":
    setInterval(() => {}, 1000);
    process.stdout.write("x".repeat(131072));
    break;
  case "stderr-overflow":
    setInterval(() => {}, 1000);
    process.stderr.write("x".repeat(131072));
    break;
  case "old":
    process.stderr.write('unknown command "event" for "gh"\n');
    process.exitCode = 1;
    break;
  case "preview":
    process.stderr.write("HTTP 403: Event subscriptions are not enabled for this account\n");
    process.exitCode = 1;
    break;
  case "auth":
    process.stderr.write("HTTP 401: Bad credentials\n");
    process.exitCode = 1;
    break;
  case "auth-code":
    process.exitCode = 4;
    break;
  case "exit":
    process.stderr.write("Bearer ghp_synthetic_should_not_leak\n");
    process.exitCode = 0;
    break;
  default:
    throw new Error("Unknown fixture mode");
}
