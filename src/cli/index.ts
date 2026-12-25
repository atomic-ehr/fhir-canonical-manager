#!/usr/bin/env node

import { run } from "./run.js";

// The entry of the `fcm` command, and the only place that ends the process.
const code = await run(process.argv.slice(2));
if (code !== 0) process.exit(code);
