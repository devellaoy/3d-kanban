// What runs a script file. On Windows a Node script (.mjs, .cjs, .js) is run by the office's own Node, and anything else cannot
// run, so the script set is refused with a message that says what to do. On macOS/Linux a file is run as itself, as before (a
// shebang script, made executable): also a Node script that has a shebang and the executable bit, so the interpreter it names
// (zx, tsx, a Node with flags, the project's own Node on PATH) is still the one that runs it. A Node script without them is run
// by the office's own Node there too.

import { accessSync, closeSync, constants, openSync, readSync } from 'node:fs';
import path from 'node:path';

export type ScriptCommand = { cmd: string; args: string[] };

/** The file starts with `#!` and may be executed (false when it can't be read). */
function runsItself(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    const fd = openSync(file, 'r');
    try {
      const head = Buffer.alloc(2);
      return readSync(fd, head, 0, 2, 0) === 2 && head.toString('latin1') === '#!';
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

/** The command that runs `file`, or the reason it can't be run on `platform`. */
export function scriptCommand(file: string, platform: NodeJS.Platform = process.platform, node: string = process.execPath): ScriptCommand | string {
  const nodeScript = /^\.(mjs|cjs|js)$/i.test(path.extname(file));
  if (platform === 'win32') return nodeScript ? { cmd: node, args: [file] } : "on Windows a script must be a Node script (.mjs, .cjs or .js): regenerate the project's environment scripts";
  return nodeScript && !runsItself(file) ? { cmd: node, args: [file] } : { cmd: file, args: [] };
}
