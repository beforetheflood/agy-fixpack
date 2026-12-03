#!/usr/bin/env bun
import { runAgyWrapper, STATE_DIR_ARG } from "../core/agy-wrapper.ts";

/**
 * Drop-in 100% `agy`-compatible CLI wrapper entrypoint (`agy-fixpack agy <...native args>`).
 * Forwards ALL arguments verbatim to `agy` without intercepting `--help`, `--version`, or `--lang`.
 */
export async function runAgyWrapperCli(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  // Internal: a pane the wrapper opened runs the wrapper again with the state dir in front, because `hc run` hands
  // the pane the herdr server's environment, not ours (AGY_FIXPACK_STATE_DIR would be lost). Never passed to agy.
  if (argv[0] === STATE_DIR_ARG && argv[1] !== undefined) {
    return runAgyWrapper(argv.slice(2), { stateDir: argv[1] });
  }
  return runAgyWrapper(argv);
}

if (import.meta.main) {
  runAgyWrapperCli().then((code) => {
    process.exit(code);
  });
}
