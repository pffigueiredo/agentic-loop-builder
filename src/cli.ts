#!/usr/bin/env bun
// Single entrypoint for the loop-builder runtime: `bun src/cli.ts <subcommand> ...`.
// The direct analog of today's `python3.8 scripts/<x>.py`. Dispatches each
// subcommand to its module's main and exits with the returned code.
//
// Subcommands: validate, compile, run, view.

import { mainRun } from "./run.ts";
import { mainValidate } from "./validate.ts";
import { mainView } from "./view.ts";
import { mainCompile } from "./compile.ts";

async function main(): Promise<number> {
  const [subcommand, ...rest] = process.argv.slice(2);

  switch (subcommand) {
    case "validate":
      return mainValidate(rest);
    case "compile":
      return mainCompile(rest);
    case "run":
      return mainRun(rest);
    case "view":
      return mainView(rest);
    default:
      process.stderr.write(
        `usage: cli.ts <validate|compile|run|view> [args...]\n`,
      );
      return 2;
  }
}

main().then((code) => process.exit(code));
