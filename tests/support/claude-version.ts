// Fake `claude` commands that answer --version, for the tests of the Interrupt hook's version check.
import { writeFileSync } from 'node:fs';
import path from 'node:path';

const WIN = process.platform === 'win32';

/** A fake `claude` that prints `out` and exits with `code`: a .cmd on Windows (as npm's shim), a sh script elsewhere. */
export function fakeClaude(dir: string, name: string, out: string, code = 0): string {
  const file = path.join(dir, WIN ? `${name}.cmd` : name);
  writeFileSync(file, WIN ? `@echo off\r\necho ${out}\r\nexit /b ${code}\r\n` : `#!/bin/sh\necho '${out}'\nexit ${code}\n`, { mode: 0o755 });
  return file;
}

/** Runs `fn` without the tests' AGENT_OFFICE_CLAUDE_VERSION (tests/support/homes.mjs), so the command is really asked. */
export function asking<T>(fn: () => T): T {
  const saved = process.env.AGENT_OFFICE_CLAUDE_VERSION;
  delete process.env.AGENT_OFFICE_CLAUDE_VERSION;
  try {
    return fn();
  } finally {
    if (saved !== undefined) process.env.AGENT_OFFICE_CLAUDE_VERSION = saved;
  }
}
