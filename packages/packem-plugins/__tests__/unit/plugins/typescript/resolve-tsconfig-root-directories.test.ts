import type { TsConfigResult } from "@visulima/tsconfig";
import type { ObjectHook, Plugin, PluginContext, ResolveIdResult } from "rollup";
import { describe, expect, it, vi } from "vitest";

import resolveTsconfigRootDirectories from "../../../../src/plugins/typescript/resolve-tsconfig-root-directories";

type ResolveIdHook = NonNullable<Plugin["resolveId"]>;
type ResolveIdHandler = ResolveIdHook extends ObjectHook<infer Handler> ? Handler : ResolveIdHook;

const logger = { debug: vi.fn<() => void>() } as unknown as Console;

const getHandler = (plugin: Plugin): ResolveIdHandler => {
    const hook = plugin.resolveId;

    if (hook && typeof hook === "object" && "handler" in hook) {
        return hook.handler;
    }

    throw new Error("plugin.resolveId has no handler");
};

const createTsconfig = (rootDirs: string[]): TsConfigResult => {
    return {
        config: { compilerOptions: { rootDirs } },
        path: "/repo/packages/app/tsconfig.json",
    };
};

// Runs the resolveId handler and records every candidate id the plugin asks rollup to resolve;
// `existing` is the one candidate that resolves.
const collectCandidates = async (plugin: Plugin, id: string, importer = "/repo/packages/app/src/index.ts", existing?: string) => {
    const candidates: string[] = [];
    const context = {
        resolve: (candidate: string): Promise<ResolveIdResult> => {
            candidates.push(candidate);

            return Promise.resolve(candidate === existing ? { external: false, id: candidate } : null);
        },
    } as unknown as PluginContext;

    const result = await getHandler(plugin).call(context, id, importer, { attributes: {}, importerAttributes: {}, isEntry: false });

    return { candidates, result };
};

describe(resolveTsconfigRootDirectories, () => {
    it("resolves \"./\" and \"..\" rootDirs against the tsconfig directory", async () => {
        expect.assertions(1);

        const plugin = resolveTsconfigRootDirectories("/somewhere/else", logger, createTsconfig(["./", "..", "../shared", "lib"]));

        // `./foo` from `app/src` is `src/foo` inside the longest matching root, `app/`.
        await expect(collectCandidates(plugin, "./foo")).resolves.toHaveProperty("candidates", [
            "./foo",
            "/repo/packages/src/foo",
            "/repo/packages/shared/src/foo",
            "/repo/packages/app/lib/src/foo",
        ]);
    });

    it("accepts \".\" and \"../\" spellings as well", async () => {
        expect.assertions(1);

        const plugin = resolveTsconfigRootDirectories("/somewhere/else", logger, createTsconfig([".", "../"]));

        await expect(collectCandidates(plugin, "./foo")).resolves.toHaveProperty("candidates", ["./foo", "/repo/packages/src/foo"]);
    });

    it("keeps absolute rootDirs as they are", async () => {
        expect.assertions(1);

        const plugin = resolveTsconfigRootDirectories("/somewhere/else", logger, createTsconfig(["/generated/types", "src"]));

        await expect(collectCandidates(plugin, "./foo")).resolves.toHaveProperty("candidates", ["./foo", "/generated/types/foo"]);
    });

    it("matches absolute Windows rootDirs written with backslashes", async () => {
        expect.assertions(1);

        const plugin = resolveTsconfigRootDirectories("C:/somewhere/else", logger, createTsconfig([String.raw`C:\repo\src`, String.raw`C:\repo\generated`]));

        await expect(collectCandidates(plugin, "./foo", "C:/repo/src/index.ts", "C:/repo/generated/foo")).resolves.toStrictEqual({
            candidates: ["./foo", "C:/repo/generated/foo"],
            result: "C:/repo/generated/foo",
        });
    });

    it("keeps the importer's path inside its root", async () => {
        expect.assertions(1);

        const plugin = resolveTsconfigRootDirectories("/somewhere/else", logger, createTsconfig(["src", "generated"]));

        await expect(collectCandidates(plugin, "./index", "/repo/packages/app/src/a/b.ts")).resolves.toHaveProperty("candidates", [
            "./index",
            "/repo/packages/app/generated/a/index",
        ]);
    });

    it("prefers the import where it is over a same-named file at a root", async () => {
        expect.assertions(1);

        const plugin = resolveTsconfigRootDirectories("/somewhere/else", logger, createTsconfig(["./", ".."]));

        await expect(collectCandidates(plugin, "./index", "/repo/packages/app/src/a/b.ts", "./index")).resolves.toStrictEqual({
            candidates: ["./index"],
            result: { external: false, id: "./index" },
        });
    });

    it("leaves an import outside every root alone", async () => {
        expect.assertions(1);

        const plugin = resolveTsconfigRootDirectories("/somewhere/else", logger, createTsconfig(["src", "lib"]));

        await expect(collectCandidates(plugin, "./foo", "/elsewhere/index.ts")).resolves.toStrictEqual({ candidates: [], result: undefined });
    });
});
