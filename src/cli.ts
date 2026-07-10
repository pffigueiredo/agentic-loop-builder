#!/usr/bin/env bun
// Single entrypoint for the loop-builder runtime: `bun src/cli.ts <subcommand> ...`.
// The direct analog of today's `python3.8 scripts/<x>.py`. Dispatches each
// subcommand to its module's main and exits with the returned code.
//
// Subcommands: validate (Phase 1); run / view land in later phases.

import { mainValidate } from "./validate.ts";

async function main(): Promise<number> {
  const [subcommand, ...rest] = process.argv.slice(2);

  switch (subcommand) {
    case "validate":
      return mainValidate(rest);
    default:
      process.stderr.write(
        `usage: cli.ts <validate|run|view> [args...]\n`,
      );
      return 2;
  }
}

main().then((code) => process.exit(code));
