#!/usr/bin/env bun
import { runAgyWrapper } from "../core/agy-wrapper.ts";

/**
 * Drop-in 100% `agy`-compatible CLI wrapper entrypoint (`agy-fixpack agy <...native args>`).
 * Forwards ALL arguments verbatim to `agy` without intercepting `--help`, `--version`, or `--lang`.
 */
export async function runAgyWrapperCli(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  return runAgyWrapper(argv);
}

if (import.meta.main) {
  runAgyWrapperCli().then((code) => {
    process.exit(code);
  });
}
