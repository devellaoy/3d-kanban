// What runs a script file. A Node script (.mjs, .cjs, .js) is run by the office's own Node on every platform (no shebang, no
// executable bit, no PATH lookup). Anything else is the file itself on macOS/Linux (a shebang script, as before); on Windows it
// cannot run, so the script set is refused with a message that says what to do.

import path from 'node:path';

export type ScriptCommand = { cmd: string; args: string[] };

/** The command that runs `file`, or the reason it can't be run on `platform`. */
export function scriptCommand(file: string, platform: NodeJS.Platform = process.platform, node: string = process.execPath): ScriptCommand | string {
  if (/^\.(mjs|cjs|js)$/i.test(path.extname(file))) return { cmd: node, args: [file] };
  if (platform === 'win32') return "on Windows a script must be a Node script (.mjs, .cjs or .js): regenerate the project's environment scripts";
  return { cmd: file, args: [] };
}
