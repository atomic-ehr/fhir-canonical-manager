import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createCanonicalManager } from "../../../src";
import { ensureDependency, inPackage } from "../../../src/patches";
import type { PackagePatch } from "../../../src/types";

// Two small registry packages. Both declare hl7.fhir.r4.core; every manager strips declared
// dependencies so the install walk does not pull in more, then the dependency under test is added.
const BASE = "ihe.formatcode.fhir";
const ADDED = "hl7.fhir.uv.tools";
const stripDependencies: PackagePatch = (_pkg, packageJson) => ({ ...packageJson, dependencies: {} });
const addDependency = inPackage(BASE, [ensureDependency({ [ADDED]: "0.2.0" })]);

describe("packageJson patches on a warm cache", () => {
    let root: string;

    beforeEach(async () => {
        root = await fs.mkdtemp(path.join(os.tmpdir(), "package-json-patch-cache-"));
    });

    afterEach(async () => {
        await fs.rm(root, { recursive: true, force: true }).catch(() => {});
    });

    const init = async (packageJson: PackagePatch[]) => {
        const manager = createCanonicalManager({
            packages: [`${BASE}@1.1.0`],
            workingDir: path.join(root, "wd"),
            patches: { packageJson },
        });
        await manager.init();
        return manager;
    };

    test("a dependency added by a patch is installed even when the package set is already cached", async () => {
        const unpatched = await init([stripDependencies]);
        expect((await unpatched.packages()).map((p) => p.name)).not.toContain(ADDED);

        // Same package set, so the same cache record; only the patches differ.
        const patched = await init([stripDependencies, addDependency]);
        expect((await patched.packageJson(BASE)).dependencies).toEqual({ [ADDED]: "0.2.0" });
        expect((await patched.packages()).map((p) => p.name)).toContain(ADDED);

        // Dropping the patch again must not keep serving the patched manifest.
        const unpatchedAgain = await init([stripDependencies]);
        expect((await unpatchedAgain.packageJson(BASE)).dependencies).toEqual({});
    }, 120_000);
});
