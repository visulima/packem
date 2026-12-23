import type { TsConfigResult } from "@visulima/tsconfig";
import type { ObjectHook, Plugin, PluginContext, ResolveIdResult } from "rollup";
import { describe, expect, it, vi } from "vitest";

import { resolveTsconfigPathsPlugin } from "../../../../src/plugins/typescript/resolve-tsconfig-paths-plugin";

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

// Runs the resolveId handler and records every candidate id the plugin asks rollup to resolve.
const collectCandidates = async (plugin: Plugin, id: string, importer = "/repo/app/src/index.ts"): Promise<string[]> => {
    const candidates: string[] = [];
    const context = {
        resolve: (candidate: string): Promise<ResolveIdResult> => {
            candidates.push(candidate);

            return Promise.resolve(null);
        },
    } as unknown as PluginContext;

    await getHandler(plugin).call(context, id, importer, { attributes: {}, importerAttributes: {}, isEntry: false });

    return candidates;
};

describe(resolveTsconfigPathsPlugin, () => {
    it("resolves a relative baseUrl against the tsconfig directory, not the project root", async () => {
        expect.assertions(1);

        // `tsc --showConfig` / @visulima/tsconfig report baseUrl relative to the tsconfig file.
        const tsconfig: TsConfigResult = {
            config: { compilerOptions: { baseUrl: "../", paths: { "@/*": ["src/*"] } } },
            path: "/repo/app/config/tsconfig.json",
        };

        const plugin = resolveTsconfigPathsPlugin("/repo/app", tsconfig, logger, {});

        await expect(collectCandidates(plugin, "@/foo")).resolves.toStrictEqual(["/repo/app/src/foo"]);
    });

    it("falls back to the tsconfig directory when baseUrl is not set", async () => {
        expect.assertions(1);

        const tsconfig: TsConfigResult = {
            config: { compilerOptions: { paths: { "@/*": ["../src/*"] } } },
            path: "/repo/app/config/tsconfig.json",
        };

        const plugin = resolveTsconfigPathsPlugin("/repo/app", tsconfig, logger, {});

        await expect(collectCandidates(plugin, "@/foo")).resolves.toStrictEqual(["/repo/app/src/foo"]);
    });

    it.each([
        ["with a relative baseUrl", { baseUrl: "../", paths: { "@/*": ["src/*"] } }],
        ["without a baseUrl", { paths: { "@/*": ["../src/*"] } }],
    ])("keeps a tsconfig on a network share on the share %s", async (_, compilerOptions) => {
        expect.assertions(1);

        const tsconfig: TsConfigResult = {
            config: { compilerOptions },
            path: "//server/share/app/config/tsconfig.json",
        };

        const plugin = resolveTsconfigPathsPlugin("//server/share/app", tsconfig, logger, {});

        await expect(collectCandidates(plugin, "@/foo", "//server/share/app/src/index.ts")).resolves.toStrictEqual(["//server/share/app/src/foo"]);
    });
});
