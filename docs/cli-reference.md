# CLI Reference

The FHIR Canonical Manager CLI (`fcm`) provides command-line access to all core functionality.

## Installation

```bash
npm install -g @atomic-ehr/fhir-canonical-manager
# or
bun add -g @atomic-ehr/fhir-canonical-manager
```

## Global Options

| Option | Description |
|--------|-------------|
| `--help`, `-h` | Show help information |
| `--version`, `-v` | Show version number |

## Commands

### fcm init

Initialize FHIR packages in the current directory.

**Location:** [src/cli/init.ts](../src/cli/init.ts)

#### Syntax
```bash
fcm init [packages...] [options]
```

#### Options
| Option | Description |
|--------|-------------|
| `--registry <url>` | Custom NPM registry URL. Without an address after it — an error, not the default registry |

#### Behavior
1. Reads `package.json` of the current folder. None — a minimal one is made. One that is there and
   cannot be read, is not a JSON object, or whose `fcm` section has another shape (`packages` — a
   list of strings, `registry` — a string that is not empty, `packageManager` — `bun` or `npm`)
   is an error that names the field: it is never replaced. The same check holds for every command.
2. The list is the `fcm.packages` of the file, in its order, then the packages named on the command
   line that are new.
3. The manager installs and indexes the list — the same way a program gets it (`registry`,
   `packageManager` of the `fcm` section), into `.fcm/` of the current folder. Nothing is added to
   `node_modules` or `dependencies` of the project, and its `README.md` is not written.
   A package named on the command line is named again: an address (`https://…`) is downloaded and a
   tag (`name`, `name@latest`) is asked of the registry anew. `fcm init` without packages builds what
   `.fcm/` wrote down the last time — no network when nothing is missing.
4. Only then `package.json` is written. Packages that do not install leave it as it was, and the
   error is the error of the install. The registry and an address are written as they were given: when
   one holds a user name, a password or a query, a warning names the field (`fcm.registry`,
   `fcm.packages`) — keep such a `package.json` out of a shared repository.

#### Examples
```bash
# Initialize with single package
fcm init hl7.fhir.r4.core

# Initialize with specific version
fcm init hl7.fhir.r4.core@4.0.1

# Initialize multiple packages
fcm init hl7.fhir.r4.core hl7.fhir.us.core@6.1.0

# Use custom registry
fcm init hl7.fhir.r4.core --registry https://custom-registry.com/
```

#### package.json Configuration
The command adds an `fcm` section to `package.json`:
```json
{
  "fcm": {
    "packages": [
      "hl7.fhir.r4.core@4.0.1",
      "hl7.fhir.us.core@6.1.0"
    ],
    "registry": "https://fs.get-ig.org/pkgs/"
  }
}
```

### fcm list

List installed packages or resources within a package.

**Location:** [src/cli/list.ts](../src/cli/list.ts)

#### Syntax
```bash
fcm list [package-name] [options]
```

#### Options
| Option | Description |
|--------|-------------|
| `--json` | Output in JSON format |
| `--type <type>` | Filter by resource type |

#### Examples
```bash
# List all installed packages
fcm list

# List resources in a specific package
fcm list hl7.fhir.r4.core

# Filter by resource type
fcm list hl7.fhir.r4.core --type StructureDefinition

# Output as JSON
fcm list --json
```

#### Output Format
Default (human-readable):
```
Packages:
  hl7.fhir.r4.core@4.0.1
  hl7.fhir.us.core@6.1.0
```

With package name:
```
Resources in hl7.fhir.r4.core:
  StructureDefinition: 655
  ValueSet: 423
  CodeSystem: 152
  ...
  
Total: 4574 resources
```

### fcm search

Search for FHIR resources using smart search with abbreviation support.

**Location:** [src/cli/search.ts](../src/cli/search.ts)

#### Syntax
```bash
fcm search [search-terms...] [options]
```

#### Options
| Option | Alias | Description |
|--------|-------|-------------|
| `--json` | | Output in JSON format |
| `--type <type>` | | Filter by resourceType |
| `-t <type>` | | Filter by type field |
| `-k <kind>` | | Filter by kind |
| `--package <name>` | | Filter by package |
| `-sd` | | Shortcut for StructureDefinition |
| `-cs` | | Shortcut for CodeSystem |
| `-vs` | | Shortcut for ValueSet |

#### Smart Search Features
- **Prefix Matching:** Matches beginning of words in URLs
- **Abbreviation Support:** Automatically expands common abbreviations
- **Multi-term Search:** All terms must match (AND logic)

#### Supported Abbreviations
| Input | Matches |
|-------|---------|
| `str` | structure |
| `def` | definition |
| `pati` | patient |
| `obs` | observation |
| `org` | organization |
| `val` | value |
| `vs` | valueset |
| `cs` | codesystem |
| `sd` | structuredefinition |

#### Examples
```bash
# Search using abbreviations
fcm search str def pati
# Finds: StructureDefinition/Patient

# Search for Observation resources
fcm search obs

# Filter by StructureDefinition
fcm search patient -sd

# Filter by kind
fcm search -k resource

# Filter by type
fcm search -t Extension patient

# Search in specific package
fcm search patient --package hl7.fhir.us.core

# Output as JSON
fcm search patient --json
```

#### Output Format
Default (single-line per result):
```
Found 20 resources matching "str def pati":
http://hl7.org/fhir/StructureDefinition/Patient, {"resourceType":"StructureDefinition","kind":"resource","type":"Patient","package":"hl7.fhir.r4.core"}
http://hl7.org/fhir/StructureDefinition/patient-animal, {"resourceType":"StructureDefinition","kind":"complex-type","type":"Extension","package":"hl7.fhir.r4.core"}
...
```

### fcm resolve

Resolve a canonical URL to its full resource.

**Location:** [src/cli/resolve.ts](../src/cli/resolve.ts)

#### Syntax
```bash
fcm resolve <canonical-url> [options]
```

#### Options
| Option | Description |
|--------|-------------|
| `--fields <fields>` | Comma-separated list of fields to extract |

#### Examples
```bash
# Resolve and display full resource
fcm resolve http://hl7.org/fhir/StructureDefinition/Patient

# Extract specific fields
fcm resolve http://hl7.org/fhir/StructureDefinition/Patient --fields resourceType,url,name

# Resolve ValueSet
fcm resolve http://hl7.org/fhir/ValueSet/administrative-gender
```

#### Errors
- `Resource not found: <url>` — no package has the url (`NOT_FOUND`).
- A url that is there but not in the version or package asked for prints the message of the manager
  (`NO_MATCH`).
- Any other error — a resource file that cannot be read, a question with more than one answer — is
  printed with its own message. It is not reported as "not found".

#### Output
Returns the full JSON resource or selected fields:
```json
{
  "resourceType": "StructureDefinition",
  "url": "http://hl7.org/fhir/StructureDefinition/Patient",
  "name": "Patient",
  "kind": "resource",
  "abstract": false,
  ...
}
```

### fcm prune

Remove from `.fcm/` what the packages of the `fcm` section no longer use.

```bash
fcm prune [options]
```

**Options:**
- `--json` - Print the removed paths as a JSON array

**What it does:**
1. Reads the `fcm` section of `package.json` (no packages configured is an error)
2. Finds — or builds — the cache folder of that list of packages
3. Removes every other cache folder of `.fcm/`, and the kept copies of archives and local folders, and
   the fetched archives, that the list no longer has (`CanonicalManager.prune()`)
4. Prints the paths it removed, or `Nothing to remove`

Every `fcm init <package>` that changes the list leaves a cache folder with a full copy of the
packages; `fcm prune` keeps the one in use. Nothing outside `.fcm/` is touched.

**Example:**
```bash
$ fcm prune
Removed 2:
  .fcm/3f2a9c…
  .fcm/archives/9c41e0….tgz
```

## CLI Implementation Details

### Main Entry Point
**Location:** [src/cli/index.ts](../src/cli/index.ts)

The entry of the `fcm` command: it calls `run(process.argv.slice(2))` and ends the process with
the code `run` returned. It is the only place that calls `process.exit`.

### A run
**Location:** [src/cli/run.ts](../src/cli/run.ts)

`run(args): Promise<number>` is one run of the CLI:
1. Handles the global options (`--help`, `--version`)
2. Routes to the command handler
3. Returns the exit code: `0`, or `1` after printing the error

### Argument Parser
**Location:** [src/cli/shared.ts](../src/cli/shared.ts)

The `parseArgs()` function:
- Separates positional arguments from options
- Handles short aliases (-sd, -cs, -vs)
- Supports both single and double dash options
- Returns structured `{positional, options}` object

### Configuration Loading
**Location:** [src/cli/shared.ts](../src/cli/shared.ts)

Functions for package.json management:
- `loadPackageJson()` - Reads and parses package.json
- `getConfigFromPackageJson()` - Extracts FCM configuration

### Error Handling

A command says what went wrong by throwing; it prints no error and never ends the process.
`run()` catches the error, prints one `Error: <message>` to stderr and returns `1`:

```typescript
if (!packageJson?.fcm?.packages || packageJson.fcm.packages.length === 0) {
  throw new Error("No FHIR packages configured\nRun 'fcm init' first to initialize packages");
}
```

| Exit code | When |
|-----------|------|
| `0` | The command did its work; `--help`, `--version`, and `fcm searchparam` without a resource type (it prints its usage) |
| `1` | Anything else: an unknown command, nothing configured, a package or a resource that is not there, a failed install |

Nothing in the CLI asks whether it runs under a test (there is no `NODE_ENV` check): a test
calls `run(args)` or a command and gets what a user gets.

## Environment Variables

The CLI reads none. The installer the manager starts (`bun add` or `npm add`, with a list of
arguments and no shell) gets the environment of the process, with this replaced so that it does
not read the user's own files and keeps what it downloaded under the working directory:

| Installer | Given | So that |
|-----------|-------|---------|
| bun, npm | `--ignore-scripts` | nothing is run: npm would run the install scripts of the package it installs, bun those of the `package.json` of the working directory (and, as it documents, of the dependencies on its list of trusted ones) |
| bun | `XDG_CONFIG_HOME` = the working directory | `.bunfig.toml` is not read, from there or from the home |
| bun | `NPM_CONFIG_USERCONFIG` = the null device | `~/.npmrc` and the file this variable names are not read (bun reads it in this spelling) |
| bun | `BUN_INSTALL_CACHE_DIR` = `<working directory>/.bun/install/cache` | a cache the environment names (`BUN_INSTALL_CACHE_DIR`, `BUN_INSTALL`) is not used |
| npm | `--userconfig=<the null device>` | `~/.npmrc` and the file `NPM_CONFIG_USERCONFIG` / `npm_config_userconfig` names are not read: npm takes either spelling and the last one in the environment wins, a flag wins over both |
| npm | `--cache=<working directory>/.npm` | a cache the environment names is not used |
| npm | `--no-audit --no-update-notifier` | the registry is asked for the package and for nothing else |

So the registry asked is the one the manager was given, and a token the user keeps in
`~/.npmrc` or `~/.bunfig.toml` for that host is not sent to it. Everything else in the
environment reaches the installer: a proxy (`HTTPS_PROXY`), a certificate
(`NODE_EXTRA_CA_CERTS`), and a token named there.

npm's global configuration is not closed: `<prefix>/etc/npmrc`, or whatever file `globalconfig`
names in the environment (a flag does not win over the variable there). It stays as it is and
may name who asks — a token written there for the host of the registry is sent.

**A registry that needs to know who asks.**

| Given as | Who sends it |
|----------|--------------|
| a user name and a password in the address, `https://user:password@host/pkgs/` | the manager (asking for a tag or an address), bun and npm, as `Basic`, for the versions of a package and for its archive — to that host and no other. npm sends them for the archive because the manager names them for the registry in its environment (`npm_config_//host/pkgs/:_auth`) |
| a token in the environment: `npm_config_//host/pkgs/:_authToken` for npm, `NPM_CONFIG_TOKEN` for bun | the installer only, as `Bearer` |

A password without a user name (`https://:secret@host/`) is `Basic` with an empty name from the
manager and npm; bun 1.5 sends it as `Bearer secret`.

Two limits. The manager's own requests carry what the address holds and not a token of the
environment: with a registry that takes a token only, name the exact version of a package
(`name@1.2.3`) — a tag (`name`, `name@latest`) is asked by the manager and fails with
`INSTALL_FAILED` (`HTTP 401`). And `fcm init --registry <address>` writes the address as given
into `package.json`, with a warning when it holds a user name, a password or a query: keep such
an address out of a file that is committed and give it as `Config.registry`.

Not run on Windows: the tests run on Linux and macOS. There npm is `npm.cmd`, and Node's
documentation says a `.cmd` file is not started without a shell — so expect only bun to be
found there.

## File System Usage

The CLI reads and writes:
- `package.json` - the `fcm` section: `packages`, `registry`, `packageManager`
- `.fcm/` - the working folder of the manager, the same for every command (add it to `.gitignore`):
  - `<cache key>/` - one folder per list of packages and settings: `index.json` and `node/` (where
    the package manager installs, with its lock file)
  - `archives/`, `locals/` - the bytes of the archives and local folders that were added
  - `README.md` - the cache folders and their packages, written by the manager

Every command builds the manager from the same configuration (`getConfigFromPackageJson`), so what
`fcm init` built is what `fcm list`, `search`, `resolve` and `searchparam` read.

See "Directory Structure" in the README.