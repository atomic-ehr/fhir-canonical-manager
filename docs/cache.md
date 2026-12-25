# What a manager keeps, and where

A manager holds two kinds of things. They are kept apart on purpose.

## State — the manager's own, never in a cache

State cannot be computed again from something else the manager holds. Losing it changes answers.

- the index in place (entries, packages, references) and the cache key it is under;
- the list of packages asked for, the local folders and the archives added;
- what was said in `report()`;
- what `resolveMissing` remembers: the urls it did not find, how many installs are left;
- `revision()`.

State changes whole or not at all: a new index is built aside and put in place in one step (README,
"What the number stands on"). It is never put into `Config.cache`, and clearing that cache changes no
answer and no `revision()`.

## Cache — what can be computed again

Everything here is derived from state and can be dropped at any moment; the next question computes it
again. It is kept in a cache of [`@atomic-ehr/core`](https://github.com/atomic-ehr/core)
(`createCache()`, re-exported by this package), in namespaces with a fixed size:

| namespace | key | value | size (constant) |
| --- | --- | --- | --- |
| `fcm.searchParameters` | resource type | the list `getSearchParametersForResource` answers | `SEARCH_PARAMETERS_KEPT` = 1 000 |
| `fcm.xver.tables` | FHIR version | the path table read (or that there is none) | `XVER_TABLES_KEPT` = 100 |
| `fcm.xver.targetTypes` | type name | what the name is in the target version | `XVER_TARGET_TYPES_KEPT` = 10 000 |
| `fcm.xver.definitions` | url | the StructureDefinition built | `XVER_DEFINITIONS_KEPT` = 10 000 |

The rules are those of the cache, the same for every library that uses it:

- the same question asked twice at once is computed once;
- an error is never kept; `undefined` ("not known") is never kept;
- past its size a namespace drops the least recently used value, which is computed again when asked;
- what is handed out is a copy — a caller cannot change what is kept.

## Sharing one cache

```typescript
import { createCanonicalManager, createCache, createXverResolver } from "@atomic-ehr/fhir-canonical-manager";

const cache = createCache();                     // one for the application
const xver = createXverResolver({ tables, fhirVersion: "4.0.1", targetTypes, cache });
const fcm = createCanonicalManager({ packages, workingDir, resolvers: [xver], cache });
```

`Config.cache` and `XverResolverConfig.cache` take the cache an application shares between its libraries
(fhirschema takes the same one as `createContext({ fcm, cache })`). Left out, each manager makes one of
its own. Anything given that is not a cache is `INVALID_CONFIG` when the manager is made.

Several managers may share one cache. Every key carries an id of the manager that wrote it, made when
the manager is made, so:

- two managers never read each other's values, even for the same resource type or url;
- a manager that changes forgets **its own** keys only.

A namespace has one size for everyone in the cache: the sizes are the constants above, exported, not
options.

An application that builds one context with `system()` of `@atomic-ehr/core` takes the manager as a
step, over the cache of the context:

```typescript
import { system } from "@atomic-ehr/core";
import { closeCanonicals, createCache, provideCanonicals } from "@atomic-ehr/fhir-canonical-manager";

const { ctx, destroy } = await system()
  .use(() => ({ cache: createCache() }))
  .use(provideCanonicals({ packages, workingDir }), closeCanonicals)   // ctx.fcm, initialized
  .start();
```

`provideCanonicals` takes the options of `CanonicalManager` without `cache` (a `cache` given to it is
`INVALID_CONFIG`); `closeCanonicals` destroys the manager when the system is closed, and what it kept
in the cache goes with it. The step needs `ctx.cache` before it: the compiler says so in TypeScript,
and a context without a cache is `INVALID_CONFIG` when the system starts — the step never makes a cache
of its own. Its options are taken when the step is made; what is written into the config object
afterwards is not read.

## When the cache is forgotten

- `CanonicalManager`: whenever the index changes — a package added, fetched or put back, `destroy`,
  `flushCache`, a new `init`. A list being read at that moment is given to who asked and is not kept:
  it is the answer of the index that was.
- `createXverResolver`: on `flushCache()` and on `destroy()` — the tables, the type kinds and the
  definitions are read and built again when asked next. Call `flushCache()` after the packages
  `targetTypes` reads have changed; `destroy()` a resolver you are done with, so that nothing of it
  stays in a cache it shares.

## An answer is of one index

`resolve`, `search` and `getSearchParametersForResource` find entries and then read their files. Both
steps are of one index: the index and its report are taken together, and the files are read from that
index without waiting for a change in between — entries of one index are never read from another. So
a package replaced while a question is being answered does not mix into the answer: who asked gets the
answer of the index that was, the next question gets the new one.

One case makes the answer again: the files of that index were removed under it (`flushCache()` removes
them before it drops the index). Then the whole question is asked again, of the index in place. Without
a change of the index nothing is repeated, so an error of a file that is simply broken is thrown as it
is.

`resolveEntry` reads files in one case only — `choice.several: "errorIfDifferent"` compares the
candidates to say whether they differ — and follows the same rule there: the choice is made again when
the index was replaced while the candidates were read.

`read(entry)` is the other way in: it reads an entry from the index in place, whichever index the entry
came from. An entry kept across a change may then be `INVALID_REFERENCE` — ask `resolveEntry` again when
`revision()` has moved.

What is given as `cache` must be a cache — `namespace`, `clear` and `stats`; anything else is
`INVALID_CONFIG` when the manager is made.

## Reading the packages again — there is no `reload()`

Every way an answer can change already goes through one build-aside-and-swap step, so a separate
`reload()` would add nothing:

- a package whose source changed — add it again: `addLocalPackage`, `addTgzPackage`, and `addPackages`
  with the path of an archive, read the source anew, and a failed build leaves the manager as it was.
  A package named by an address (`https://…`) or by a tag of the registry (`name`, `name@latest`) is
  asked again the same way — `addPackages` with that name or address downloads the address and asks the
  registry for the tag anew; what is the same builds nothing. `name@1.2.3` is a version: a registry does
  not replace one, and adding it again builds nothing;
- everything, from the registry — `flushCache()` then `init()`. Asked one after the other without
  waiting in between, they are one change for a reader: a question asked meanwhile waits for both and
  is answered by the new index.

What this does **not** give: if that `init()` fails (no network), the manager is empty until an `init()`
succeeds — `flushCache()` has already removed the records on disk. Rebuilding from the registry aside
and swapping only on success needs a folder per build rather than per list of packages, which the
manager does not have.

### An address and a tag are asked once

A name that moves — an address, `name`, `name@latest` — would make the cache key a name for different
bytes on different days. So the manager settles it before the key is computed:

| named by | asked | in the cache key | installed |
|---|---|---|---|
| `https://host/pkg.tgz` | downloaded by the manager (`fetch`) | the digest of the bytes | the copy in `archives/<sha256>.tgz` |
| `name`, `name@latest`, `name@<tag>` | `GET <registry>/<name>`, `dist-tags` | the version the tag pointed at | `name@<version>` |
| `name@1.2.3`, `name@v1.2.3` | not asked | the name as written | as written |

A tag is one however it is written: `name` and `name@latest` are the same tag, so a list that has both
gets one version, and naming either again (`addPackages`) moves both.

Each answer is written down in a file of its own under `<workingDir>/moving/` — `address-<digest>.json`
(the digest of the address: an address may hold a token) and `tag-<digest>.json` (of registry, name and
tag) — only after the build it belongs to took its place. A manager made later over the same directory
reads them and builds the same list without the network. Because an answer is a file, managers over one
directory that ask different names at the same time lose nothing; two that ask the *same* name at the
same time each write what they got, and the last one stands. A file that is there and is not what the
manager writes is `CACHE_FAILED`.

They are asked again when the package is named again — `addPackages(sameSpec)`, `addLocalPackage` for
its `dependencies`, `fcm init <package>` — and after `flushCache()`, which removes the folder.
`dropCache` reads nothing written down. A tag the registry does not have is `INSTALL_FAILED`.

### Who asks is not named

A user name, a password, a query or a fragment of an address — of a package or of `Config.registry` — is
sent where it has to be (the user and password of an address the manager downloads go as a `Basic`
header) and is written nowhere else: not into the cache key, a record or `moving/`, and not into an error.
An error names an address by where it points; when a package manager or a download fails, the `cause`
of `INSTALL_FAILED` is what it said with every address rewritten that way, not its own error object
(the error of a package manager holds the command line, the error of a `fetch` that did not connect
the address it asked). A registry or an address that is not a url is an error without a `cause`, for
the same reason. `Config.registry` has to be an `http(s)` url (`INVALID_CONFIG` otherwise); the `/` the
names of the packages are added to goes to the end of its path, so a query (`…/pkgs?token=…`) stays whole.

A package reference that is not one is shown in `INVALID_PACKAGE_REF` as it was given only when nothing
in it could name who asks (it has no `:`). One that is an address whole is shown by where it points.
Anything else — a text with an address somewhere in it, a password with a space — is not shown at all:
the message says so instead of guessing which part is safe.

One place keeps them, because you asked: `fcm init <address>` and `fcm init --registry <url>` write the
address into `package.json` as given, since the next `fcm` command has to ask the same place. When that
address holds a user, a password or a query, the command prints a warning that names the field.

## What stays on disk, and `prune()`

A working directory keeps a record — a folder named by its cache key, with the index and the installed
packages — for **every** list of packages it ever had, and beside the records a copy of every archive
(`archives/<sha256>.tgz`) and of every local folder (`locals/<sha256>/`) that was ever added, and every
archive `resolveMissing` fetched (`resolve-missing/`). Nothing of it is removed as the list changes: a
record that is not in use is a warm start for the manager that names that list next. So a directory
whose list changes often grows — a package added one at a time leaves a record with a full copy of the
packages for each step.

`prune()` removes what the manager does **not** name and returns the absolute paths it removed, sorted:

```typescript
const removed = await fcm.prune();   // ["/work/.fcm/3f2a…", "/work/.fcm/archives/9c41….tgz"]
```

What the manager names, and so what stays:

- the record of the index in place;
- the kept copies of the archives and of the local folders of its list;
- the packages of its list themselves, where they lie inside these folders: an archive
  `resolveMissing` fetched, and a folder or an archive of your own that you put there and named by its
  path — with the folder it lies in. Named through a link, or a link to a link, it stays where it
  really is, and so does every link and folder on the way. A path that goes through more links than a
  path may have (links in a circle) is `CACHE_FAILED` before anything is removed.

Everything else in those four places goes — the other records, the other copies, files a build left
half-written — and the `README.md` of the directory lists the records that are there: a record whose
folder is gone is taken out, with the package lines the manager wrote under it and nothing else.

**These names are the manager's.** In a working directory a folder named by 64 hex characters, and the
folders `archives/`, `locals/` and `resolve-missing/`, are the cache: what is in them and is not named
by the manager is removed. Everything else in the directory is not touched. A link in place of one of
them is not followed — nothing is removed through it, and a `README.md` that is a link is not rewritten.

**The directory is the one named when the manager was made.** A relative `workingDir` is of the current
folder of that moment; a process that changes its folder afterwards builds and prunes in the same place.

- **The answers stay.** No index is rebuilt and `revision()` does not move.
- **It is a change like the others**: it waits for the change before it, and a package being added is
  in place before anything is removed.
- **The manager must be initialized** (`NOT_INITIALIZED`): one that holds no index names nothing, and
  would remove everything — that is `flushCache()`.
- **A path that cannot be removed is `CACHE_FAILED`**, naming the path, with the cause. What was removed
  before it stays removed and is no longer listed in the `README.md`; ask again when the cause is gone.
- A manager with nothing on disk (`createMemoryManager`, `createResolver`, `createXverResolver`)
  removes nothing and answers `[]`; a chain asks each of its managers.

**The directory must be this manager's alone when you call it.** The manager knows what *it* names and
cannot know what another manager over the same directory — in this process or another — stands on: a
marker left on disk would lie after a crash, and an age limit would be a guess. So nothing is ever
removed without being asked for, and `prune()` removes the records of every other list. Another manager
over that directory then fails to read its files (`READ_FAILED`) until it builds them again
(`flushCache()` and `init()`). `flushCache()` has the same reach: it removes every record.

From the command line: `fcm prune` keeps what the packages of the `fcm` section stand on in `.fcm/`.
