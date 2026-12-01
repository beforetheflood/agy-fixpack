/**
 * Spawning a `.cmd` / `.bat` file (for example an `agy.cmd` launcher) on Windows has to go through
 * `cmd.exe`, and cmd.exe parses its command line with its own rules, not the MSVCRT rules that the
 * default argument quoting targets:
 * - `cmd /c "C:\A B\agy.cmd" -p "x"` has more than two quotes, so cmd strips the first and the last
 *   one and then fails on `C:\A`; `/s` plus one extra pair of outer quotes makes that stripping harmless.
 * - `%NAME%` expands even inside double quotes; `%%` is NOT an escape on an interactive command line.
 *   `%%cd:~,%` expands to a single `%` (substring of an empty slice of %cd%), which is what Rust's
 *   standard library uses for the same problem.
 * - `"` toggles cmd's quote state; a doubled `""` keeps the state consistent and the batch file's `%*`
 *   hands it to the target program, whose MSVCRT parser reads `""` inside a quoted argument as `"`.
 * - A line break ends the command, so arguments containing CR/LF/NUL cannot be passed safely at all.
 */

export interface WindowsSpawnPlan {
  cmd: string[];
  /** True when `cmd` is an already escaped cmd.exe command line that must be passed verbatim. */
  windowsVerbatimArguments: boolean;
}

export function isWindowsBatchFile(file: string): boolean {
  return /\.(?:cmd|bat)$/i.test(file);
}

/** Quotes one argument for a cmd.exe command line that runs a batch file. Throws when that is impossible. */
export function quoteWindowsBatchArg(arg: string): string {
  if (/[\r\n\0]/.test(arg)) {
    throw new Error(
      "argument contains a line break and cannot be passed through a .cmd/.bat launcher; point AGY_FIXPACK_REAL_AGY at agy.exe",
    );
  }
  let out = '"';
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === "\\") {
      backslashes += 1;
      continue;
    }
    if (ch === '"') {
      // Backslashes right before a quote are doubled so the target's argv parser keeps them literal.
      out += "\\".repeat(backslashes * 2) + '""';
    } else {
      out += "\\".repeat(backslashes) + (ch === "%" ? "%%cd:~,%" : ch);
    }
    backslashes = 0;
  }
  // Trailing backslashes are doubled so they do not escape the closing quote.
  out += "\\".repeat(backslashes * 2) + '"';
  return out;
}

/**
 * Returns how to spawn `cmd` on `platform`. Batch files on Windows run through
 * `cmd.exe /d /s /c "<escaped command line>"` with verbatim arguments; everything else is unchanged.
 */
export function planWindowsBatchSpawn(cmd: readonly string[], platform: NodeJS.Platform = process.platform): WindowsSpawnPlan {
  if (platform !== "win32" || cmd.length === 0 || !isWindowsBatchFile(cmd[0]!)) {
    return { cmd: [...cmd], windowsVerbatimArguments: false };
  }
  const inner = cmd.map(quoteWindowsBatchArg).join(" ");
  return { cmd: ["cmd.exe", "/d", "/s", "/c", `"${inner}"`], windowsVerbatimArguments: true };
}
