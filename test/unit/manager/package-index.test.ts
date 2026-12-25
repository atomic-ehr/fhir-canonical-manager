import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type Config, createCanonicalManager, DEFAULT_PACKAGE_INDEX, isFcmError } from "../../../src";
import type { PackageIndexMode } from "../../../src/types";

const caught = (fn: () => unknown): unknown => {
    try {
        fn();
    } catch (e) {
        return e;
    }
    return undefined;
};

describe("packageIndex config resolution", () => {
    let workingDir: string;

    beforeEach(async () => {
        workingDir = await fs.mkdtemp(path.join(os.tmpdir(), "package-index-test-"));
    });

    afterEach(async () => {
        await fs.rm(workingDir, { recursive: true, force: true }).catch(() => {});
    });

    test("a mode that is not one of the three is INVALID_CONFIG when the manager is made, not the default", () => {
        const made = () =>
            createCanonicalManager({
                packages: [],
                workingDir,
                packageIndex: "regenarate" as unknown as PackageIndexMode,
            });
        expect(made).toThrow('packageIndex is "use", "recover" or "regenerate", not "regenarate"');
        expect(isFcmError(caught(made), "INVALID_CONFIG")).toBe(true);
    });

    test("each of the three modes is taken; left out it is DEFAULT_PACKAGE_INDEX", async () => {
        expect(DEFAULT_PACKAGE_INDEX).toBe("use");
        for (const packageIndex of ["use", "recover", "regenerate", undefined] as const) {
            const manager = createCanonicalManager({ packages: [], workingDir, packageIndex });
            await manager.init();
            expect(await manager.packages()).toEqual([]);
            await manager.destroy();
        }
    });

    test("an option that was removed is INVALID_CONFIG with what to give instead, not dropped without a word", () => {
        const withOption = (option: Record<string, unknown>) => () =>
            createCanonicalManager({ packages: [], workingDir, ...option } as Config);

        const ignore = withOption({ ignorePackageIndex: true });
        expect(ignore).toThrow(
            'Config.ignorePackageIndex was removed: give `packageIndex` — "regenerate" where it was true, "use" where it was false',
        );
        expect(isFcmError(caught(ignore), "INVALID_CONFIG")).toBe(true);
        // `false` is the option too: it is the value that is not there that is let through.
        expect(withOption({ ignorePackageIndex: false })).toThrow("Config.ignorePackageIndex was removed");
        expect(withOption({ ignorePackageIndex: undefined })).not.toThrow();

        const preprocess = withOption({ preprocessPackage: (ctx: unknown) => ctx });
        expect(preprocess).toThrow(
            "Config.preprocessPackage was removed: give `patches` — `packageJson` and `fhirResource` handlers",
        );
        expect(isFcmError(caught(preprocess), "INVALID_CONFIG")).toBe(true);
    });

    test("nothing is printed about options when a manager is made and initialized", async () => {
        const warnings: string[] = [];
        const original = console.warn;
        console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
        try {
            const manager = createCanonicalManager({ packages: [], workingDir, packageIndex: "recover" });
            await manager.init();
            expect(manager.report().filter((e) => e.kind === "deprecation")).toEqual([]);
            await manager.destroy();
        } finally {
            console.warn = original;
        }
        expect(warnings).toEqual([]);
    });
});
