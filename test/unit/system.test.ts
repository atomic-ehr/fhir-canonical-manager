import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type Canonicals, system } from "@atomic-ehr/core";
import { closeCanonicals, createCache, isFcmError, provideCanonicals } from "../../src";

// The manager as a step of system() of @atomic-ehr/core: made over the cache of the context,
// initialized when the step returns, destroyed when the system is closed.

const A = "http://example.org/fhir/StructureDefinition/StepA";
const sd = { resourceType: "StructureDefinition", id: "StepA", url: A, version: "1.0.0" };
const sp = {
    resourceType: "SearchParameter",
    id: "step-name",
    url: "http://example.org/fhir/SearchParameter/step-name",
    name: "name",
    code: "name",
    base: ["Patient"],
    type: "string",
    expression: "Patient.name",
};
const caught = (p: Promise<unknown>): Promise<unknown> =>
    p.then(
        () => undefined,
        (e) => e,
    );

describe("provideCanonicals: the manager as a step of system()", () => {
    const tmpRoot = path.join(process.cwd(), "tmp", "system-step-tests");
    let n = 0;
    const dir = () => path.join(tmpRoot, `wd-${++n}`);
    const localPackage = async (name: string, resources: Record<string, unknown>[]): Promise<string> => {
        const folder = path.join(tmpRoot, name);
        await fs.rm(folder, { recursive: true, force: true });
        await fs.mkdir(folder, { recursive: true });
        await fs.writeFile(path.join(folder, "package.json"), JSON.stringify({ name, version: "1.0.0" }));
        for (const r of resources) {
            await fs.writeFile(path.join(folder, `${String(r.resourceType)}-${String(r.id)}.json`), JSON.stringify(r));
        }
        return folder;
    };
    const kept = (cache: ReturnType<typeof createCache>) =>
        cache.stats().find((s) => s.name === "fcm.searchParameters")?.size ?? 0;

    beforeAll(async () => {
        await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
        await fs.mkdir(tmpRoot, { recursive: true });
    });
    afterAll(async () => {
        await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    });

    test("the step gives a manager that is initialized and keeps in the cache of the context; closing the system destroys it", async () => {
        const cache = createCache();
        const { ctx, destroy } = await system()
            .use(() => ({ cache }))
            .use(
                provideCanonicals({
                    packages: [],
                    workingDir: dir(),
                    skipLocalDependencyInstall: true,
                    resources: [sd],
                }),
                closeCanonicals,
            )
            .start();

        // Initialized: it answers at once, with no init() of the caller.
        const port: Canonicals = ctx.fcm; // what another library asks of it
        expect((await port.resolveEntry(A)).url).toBe(A);
        expect(Object.isFrozen(ctx)).toBe(true);

        // What it computes is kept in the cache of the context.
        await ctx.fcm.addLocalPackage({
            name: "step.local",
            version: "1.0.0",
            path: await localPackage("step.local", [sp]),
        });
        expect((await ctx.fcm.getSearchParametersForResource("Patient")).map((p) => p.code)).toEqual(["name"]);
        expect(kept(cache)).toBe(1);

        // Closed with the system: destroyed, and what it kept is forgotten.
        await destroy();
        expect(kept(cache)).toBe(0);
        const after = await caught(ctx.fcm.resolveEntry(A));
        expect(isFcmError(after) && after.code).toBe("NOT_INITIALIZED");
    });

    test("a cache of its own is an error, not an option dropped without a word", () => {
        let thrown: unknown;
        try {
            provideCanonicals({ packages: [], workingDir: dir(), cache: createCache() } as never);
        } catch (e) {
            thrown = e;
        }
        expect(isFcmError(thrown) && thrown.code).toBe("INVALID_CONFIG");
        expect(String((thrown as Error).message)).toContain("ctx.cache");
    });

    test("without a cache in the context the step fails: it makes none of its own", async () => {
        // What the compiler refuses in TypeScript, asked for from plain JavaScript. The working
        // folder cannot be made: a manager that was built anyway would fail on it instead.
        const config = { packages: [], workingDir: "/dev/null/not-a-folder" };
        const none = await caught(
            (system() as never as { use: (step: unknown) => { start: () => Promise<unknown> } })
                .use(provideCanonicals(config))
                .start(),
        );
        expect(isFcmError(none) && none.code).toBe("INVALID_CONFIG");
        expect(String((none as Error).message)).toContain("ctx.cache");

        const notOne = await caught(
            system()
                .use(() => ({ cache: { namespace() {} } as never }))
                .use(provideCanonicals(config))
                .start(),
        );
        expect(isFcmError(notOne) && notOne.code).toBe("INVALID_CONFIG");
        expect(String((notOne as Error).message)).toContain("not a cache");
    });

    test("the options are taken when the step is made: what is written into them later is not read", async () => {
        const config: Record<string, unknown> & { packages: string[]; workingDir: string } = {
            packages: [],
            workingDir: dir(),
            skipLocalDependencyInstall: true,
            resources: [sd],
        };
        const step = provideCanonicals(config);
        const other = createCache();
        config.cache = other;
        config.resources = [];

        const cache = createCache();
        const { ctx, destroy } = await system()
            .use(() => ({ cache }))
            .use(step, closeCanonicals)
            .start();
        expect((await ctx.fcm.resolveEntry(A)).url).toBe(A);
        expect(cache.stats().some((s) => s.name === "fcm.searchParameters")).toBe(true);
        expect(other.stats()).toEqual([]);
        await destroy();
    });

    test("a manager that cannot be made or initialized fails the start with its own error", async () => {
        const failed = await caught(
            system()
                .use(() => ({ cache: createCache() }))
                .use(provideCanonicals({ packages: [], workingDir: dir(), registry: "" }), closeCanonicals)
                .start(),
        );
        expect(isFcmError(failed) && failed.code).toBe("INVALID_CONFIG");
    });

    test("the order is checked by the compiler: the step needs the cache before it", () => {
        const config = { packages: [], workingDir: dir() };
        // @ts-expect-error cache is not given yet
        system().use(provideCanonicals(config));
        system()
            .use(() => ({ cache: createCache() }))
            .use(provideCanonicals(config), closeCanonicals);
        expect(true).toBe(true);
    });
});
