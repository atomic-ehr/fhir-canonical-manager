/**
 * Package management functionality
 * Merged from package/detector.ts, package/installer.ts, and package/index.ts
 */

import { execFile, execFileSync } from "node:child_process";
import * as afs from "node:fs/promises";
import { devNull } from "node:os";
import * as Path from "node:path";
import { promisify } from "node:util";
import { addressWithoutCredentials, basicCredentials, namedReference, textWithoutCredentials } from "./cache.js";
import { FcmError } from "./errors.js";
import { ensureDir, fileExists } from "./fs/index.js";
import { isAddressSpec, isValidPackageRef } from "./manager/package-spec.js";
import { applyPatches } from "./patches.js";
import type { PackageJson, PackageManager, PackageName, PackagePatch, PatchReportSink } from "./types/index.js";

const execFileAsync = promisify(execFile);

/** How much an installer may print before it is stopped. */
const INSTALLER_OUTPUT_LIMIT = 10 * 1024 * 1024;

/** The installers a manager can start, in the order they are looked for. */
export const PACKAGE_MANAGERS: readonly PackageManager[] = ["bun", "npm"];

export const detectPackageManager = (): PackageManager | undefined => {
    for (const candidate of PACKAGE_MANAGERS) {
        try {
            execFileSync(candidate, ["--version"], { stdio: "ignore" });
            return candidate;
        } catch {}
    }
    return undefined;
};

const ensurePackageJson = async (pwd: string) => {
    const packageJsonPath = Path.join(pwd, "package.json");
    if (!(await fileExists(packageJsonPath))) {
        const minimalPackageJson = {
            name: "fhir-canonical-manager-workspace",
            version: "1.0.0",
            private: true,
            dependencies: {},
        };
        await afs.writeFile(packageJsonPath, JSON.stringify(minimalPackageJson, null, 2));
    }
};

/**
 * Parse package reference to extract name (without version)
 */
const parsePackageName = (pkg: string): string => {
    // Handle URLs
    if (isAddressSpec(pkg)) {
        return pkg;
    }
    // Handle scoped packages @scope/name@version
    if (pkg.startsWith("@")) {
        const match = pkg.match(/^(@[^/]+\/[^@]+)(?:@.*)?$/);
        return match?.[1] ? match[1] : pkg;
    }
    // Handle regular packages name@version
    const atIndex = pkg.indexOf("@");
    return atIndex > 0 ? pkg.substring(0, atIndex) : pkg;
};

/**
 * Get installed package path in node_modules
 */
const getInstalledPackagePath = (packageName: PackageName, pwd: string): string => {
    const name = parsePackageName(packageName);
    return Path.join(pwd, "node_modules", name);
};

/**
 * Read an installed package's package.json with the `packageJson` patches applied, so a
 * patched `dependencies` decides what gets installed next. The scan phase applies the same
 * handlers again when the package is indexed; handlers are pure, so running them twice is
 * safe.
 */
export const readPatchedPackageJson = async (
    packagePath: string,
    patches: PackagePatch[],
    report: PatchReportSink,
): Promise<PackageJson | undefined> => {
    const packageJsonPath = Path.join(packagePath, "package.json");
    if (!(await fileExists(packageJsonPath))) {
        return undefined;
    }
    let packageJson: PackageJson;
    try {
        packageJson = JSON.parse(await afs.readFile(packageJsonPath, "utf8")) as PackageJson;
    } catch (error) {
        throw new FcmError("PACKAGE_INVALID", `Cannot read ${packageJsonPath}`, { cause: error });
    }
    if (typeof packageJson.name !== "string" || typeof packageJson.version !== "string") {
        return packageJson;
    }
    const pkg = { name: packageJson.name, version: packageJson.version };
    try {
        return (applyPatches(patches, pkg, packageJson, report) as PackageJson | null) ?? packageJson;
    } catch (error) {
        throw new FcmError("PACKAGE_INVALID", `A patch failed on ${pkg.name}@${pkg.version}`, { cause: error });
    }
};

// The registry as the command line holds it — as it was given — is replaced by where it
// points: a password with a space in it is not an address a text could be searched for
// (textWithoutCredentials takes an address up to the space).
const withoutRegistryAsGiven = (text: string, registry: string): string => {
    let named: string;
    try {
        named = addressWithoutCredentials(new URL(registry));
    } catch {
        named = "(the registry)";
    }
    return text.replaceAll(registry, named);
};

// A user name and a password in the address of the registry: the manager and bun send them
// to the registry with every request, the archive of a package included. npm sends them
// with the request for the versions only, so it is given them for the registry by name
// (`//host/path:_auth`) — then it sends them for the archive too, to that host and no other.
const npmCredentials = (registry: string): NodeJS.ProcessEnv => {
    const url = new URL(registry);
    const who = basicCredentials(url);
    return who === undefined ? {} : { [`npm_config_//${url.host}${url.pathname}:_auth`]: who };
};

// What each installer is started with. Its arguments are a list and there is no shell, so
// nothing in a name, a path or a registry is read as a command. Its environment is the
// manager's own — a proxy, a certificate, a token named there reach the installer — but
// the user's own files do not: ~/.npmrc, ~/.bunfig.toml and the file `userconfig` names.
// Each of these is closed by its own setting below.
// The registry asked is the one the manager was given, and a token the user keeps in a file
// for that host is not sent to it. What an installer downloaded is kept under the working
// directory, whatever cache the environment names: another working directory asks the
// registry itself.
//
// bun looks for .bunfig.toml in XDG_CONFIG_HOME and in the home directory only without it,
// and reads the file NPM_CONFIG_USERCONFIG names (in that spelling) instead of ~/.npmrc.
// npm reads a setting from the environment in either case of its name and the last one
// there wins, so what must hold for npm is a flag. npm is also told to ask for the package
// only — no advisories, no look for a newer npm.
//
// Neither runs a script (`--ignore-scripts`): a FHIR package is files. Without the flag npm
// runs the install scripts of the package it installs, and bun those of the package.json of
// the working directory (and, as it documents, of the dependencies on its list of trusted ones).
type Installer = { args(pwd: string): string[]; env(pwd: string, registry: string): NodeJS.ProcessEnv };
const INSTALLERS: Record<PackageManager, Installer> = {
    bun: {
        args: () => ["add", "--ignore-scripts"],
        env: (pwd) => ({
            XDG_CONFIG_HOME: pwd,
            NPM_CONFIG_USERCONFIG: devNull,
            BUN_INSTALL_CACHE_DIR: Path.join(pwd, ".bun", "install", "cache"),
        }),
    },
    npm: {
        args: (pwd) => [
            "add",
            "--no-audit",
            "--no-update-notifier",
            "--ignore-scripts",
            `--userconfig=${devNull}`,
            `--cache=${Path.join(pwd, ".npm")}`,
        ],
        env: (_pwd, registry) => npmCredentials(registry),
    },
};

const installSinglePackage = async (
    pkg: string,
    pwd: string,
    packageManager: PackageManager,
    registry: string,
): Promise<void> => {
    const installer = INSTALLERS[packageManager];
    await execFileAsync(packageManager, [...installer.args(pwd), pkg, `--registry=${registry}`], {
        cwd: pwd,
        env: { ...process.env, ...installer.env(pwd, registry) },
        maxBuffer: INSTALLER_OUTPUT_LIMIT,
    });
};

export const installPackages = async (
    packages: string[],
    pwd: string,
    packageManager: PackageManager,
    registry: string,
    /** `packageJson` patches applied to each installed manifest before its dependencies are
     *  enumerated — this is what lets a patch redirect a transitive dependency version.
     *  A redirect only takes effect while the package is not installed yet: `installed` is
     *  keyed by name, so the first version reached in the walk wins. Patch every package
     *  that declares the dependency to make the outcome independent of the walk order. */
    patching?: { patches: PackagePatch[]; report: PatchReportSink },
): Promise<void> => {
    await ensureDir(pwd);
    await ensurePackageJson(pwd);

    // Build a map of user-specified package names to their full refs
    // User-specified versions take precedence over transitive dependency versions
    const userSpecifiedVersions = new Map<string, string>();
    for (const pkg of packages) {
        const name = parsePackageName(pkg);
        userSpecifiedVersions.set(name, pkg);
    }

    // Track installed packages to avoid circular dependencies
    const installed = new Set<string>();

    const installWithDependencies = async (pkg: string): Promise<void> => {
        const packageName = parsePackageName(pkg);

        // Skip if already installed
        if (installed.has(packageName)) {
            return;
        }

        if (!isValidPackageRef(pkg)) {
            throw new FcmError("INVALID_PACKAGE_REF", `Invalid package reference: ${namedReference(pkg)}`);
        }

        try {
            await installSinglePackage(pkg, pwd, packageManager, registry);
            installed.add(packageName);

            // Read dependencies from installed package and install them recursively
            // This is needed because some registries (like Simplifier) don't expose
            // dependencies in their npm metadata
            const packagePath = getInstalledPackagePath(packageName, pwd);
            const manifest = await readPatchedPackageJson(
                packagePath,
                patching?.patches ?? [],
                patching?.report ?? (() => {}),
            );
            const dependencies = manifest?.dependencies ?? {};

            for (const [depName, depVersion] of Object.entries(dependencies)) {
                if (!installed.has(depName)) {
                    // Prefer user-specified version over transitive dependency version
                    const depRef = userSpecifiedVersions.get(depName) ?? `${depName}@${depVersion}`;
                    await installWithDependencies(depRef);
                }
            }
        } catch (err) {
            // Nothing is printed here: the error is thrown, with its cause. What a package
            // manager that failed says holds its command line and its output — and in them
            // the address of the registry as it was given, user and token included: the cause
            // is what it said with every address written without who asks, not its error
            // (which holds the same command line in its fields).
            if (err instanceof FcmError) throw err;
            const said = err instanceof Error ? err.message : String(err);
            throw new FcmError("INSTALL_FAILED", `Failed to install package ${textWithoutCredentials(pkg)}`, {
                cause: new Error(textWithoutCredentials(withoutRegistryAsGiven(said, registry))),
            });
        }
    };

    for (const pkg of packages) {
        await installWithDependencies(pkg);
    }
};
