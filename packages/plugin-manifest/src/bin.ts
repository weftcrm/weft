#!/usr/bin/env node
// SPDX-License-Identifier: MIT

import { runCli } from "./cli.ts";

process.exitCode = runCli(process.argv.slice(2));
