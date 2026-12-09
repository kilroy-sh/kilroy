import { describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { resolve } from "path";

const ROOT = resolve(import.meta.dir, "..");

function sessionContext(plugin: string): string {
  const run = spawnSync("bash", [
    resolve(ROOT, plugin, "hooks/scripts/session-start.sh"),
  ]);
  expect(run.status).toBe(0);
  return JSON.parse(run.stdout.toString()).hookSpecificOutput.additionalContext;
}

describe("session-start.sh", () => {
  // Past 10,000 characters, Claude Code swaps hook output for a file path and a
  // 2,000-character preview: https://code.claude.com/docs/en/hooks
  for (const plugin of ["plugin", "plugin-cowork"]) {
    test(`${plugin} output fits Claude Code's hook cap`, () => {
      expect(sessionContext(plugin).length).toBeLessThanOrEqual(10_000);
    });
  }

  test("plugin keeps check and capture, and says where the rest is", () => {
    const context = sessionContext("plugin");
    expect(context).toContain("## Step 1: Check");
    expect(context).toContain("## Step 2: Capture");
    expect(context).toContain("## Kilroy vs Local Memory");
    expect(context).toContain("## Red Flags: check & capture");
    expect(context).toContain("kilroy:using-kilroy");
  });
});
