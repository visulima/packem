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

// Runs the resolveId handler and records every candidate id the plugin asks rollup to resolve.
const collectCandidates = async (plugin: Plugin, id: string): Promise<string[]> => {
    const candidates: string[] = [];
    const context = {
        resolve: (candidate: string): Promise<ResolveIdResult> => {
            candidates.push(candidate);

            return Promise.resolve(null);
        },
    } as unknown as PluginContext;

    await getHandler(plugin).call(context, id, "/repo/packages/app/src/index.ts", { attributes: {}, isEntry: false });

    return candidates;
};

describe(resolveTsconfigRootDirectories, () => {
    it("resolves \"./\" and \"..\" rootDirs against the tsconfig directory", async () => {
        expect.assertions(1);

        const plugin = resolveTsconfigRootDirectories("/somewhere/else", logger, createTsconfig(["./", "..", "../shared", "lib"]));

        await expect(collectCandidates(plugin, "./foo")).resolves.toStrictEqual([
            "/repo/packages/app/foo",
            "/repo/packages/foo",
            "/repo/packages/shared/foo",
            "/repo/packages/app/lib/foo",
        ]);
    });

    it("accepts \".\" and \"../\" spellings as well", async () => {
        expect.assertions(1);

        const plugin = resolveTsconfigRootDirectories("/somewhere/else", logger, createTsconfig([".", "../"]));

        await expect(collectCandidates(plugin, "./foo")).resolves.toStrictEqual(["/repo/packages/app/foo", "/repo/packages/foo"]);
    });

    it("keeps absolute rootDirs as they are", async () => {
        expect.assertions(1);

        const plugin = resolveTsconfigRootDirectories("/somewhere/else", logger, createTsconfig(["/generated/types"]));

        await expect(collectCandidates(plugin, "./foo")).resolves.toStrictEqual(["/generated/types/foo"]);
    });
});
