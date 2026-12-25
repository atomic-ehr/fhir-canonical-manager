import { initCommand } from "./init.js";
import { listCommand } from "./list.js";
import { pruneCommand } from "./prune.js";
import { resolveCommand } from "./resolve.js";
import { searchCommand } from "./search.js";
import { searchParamCommand } from "./searchparam.js";
import { readVersion } from "./shared.js";

function showHelp() {
    console.log(`
fcm - FHIR Canonical Manager CLI

Usage: fcm <command> [options]

Commands:
  init         Initialize FHIR packages in current directory
  list         List packages or resources
  search       Search for resources
  resolve      Get a resource by canonical URL
  searchparam  Display search parameters for a resource type
  prune        Remove what the configured packages no longer use from .fcm

Options:
  --help     Show help
  --version  Show version

Examples:
  fcm init hl7.fhir.r4.core
  fcm list
  fcm search Patient
  fcm resolve http://hl7.org/fhir/StructureDefinition/Patient
  fcm searchparam Patient
  fcm prune
`);
}

const commands: Record<string, (args: string[]) => Promise<void>> = {
    init: initCommand,
    list: listCommand,
    search: searchCommand,
    resolve: resolveCommand,
    searchparam: searchParamCommand,
    prune: pruneCommand,
};

const dispatch = async (args: string[]): Promise<void> => {
    const command = args[0];
    if (!command || command === "--help" || command === "-h") return showHelp();
    if (command === "--version" || command === "-v") return console.log(readVersion());
    // Only what the table itself names: `constructor` is a key of every object, not a command.
    const handler = Object.hasOwn(commands, command) ? commands[command] : undefined;
    if (!handler) throw new Error(`Unknown command '${command}'\nRun 'fcm --help' for usage information`);
    await handler(args.slice(1));
};

/**
 * One run of the CLI: what `fcm <args>` does, and the exit code it ends with. A command says
 * what went wrong by throwing — here, and only here, the error becomes a line on stderr and
 * the code 1. Nothing asks whether it runs under a test: a test calls this function, or a
 * command, and gets what a user gets.
 */
export async function run(args: string[]): Promise<number> {
    try {
        await dispatch(args);
        return 0;
    } catch (error) {
        console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
        return 1;
    }
}
