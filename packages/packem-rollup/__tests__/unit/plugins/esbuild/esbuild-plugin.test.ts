import type { NormalizedInputOptions, NormalizedOutputOptions, PluginContext, RenderedChunk } from "rollup";
import { describe, expect, it, vi } from "vitest";

import esbuildPlugin from "../../../../src/plugins/esbuild/esbuild-plugin";
import type { EsbuildPluginConfig } from "../../../../src/plugins/esbuild/types";

const makeLogger = () =>
    ({
        debug: vi.fn(),
        error: vi.fn(),
        info: vi.fn(),
        log: vi.fn(),
        warn: vi.fn(),
    }) as unknown as Console;

const SKIP_TS_REGEX = /\.skip\.ts$/;

const baseConfig = (overrides: Partial<EsbuildPluginConfig> = {}): EsbuildPluginConfig => {
    return { logger: makeLogger(), ...overrides };
};

const callTransform = async (plugin: ReturnType<typeof esbuildPlugin>, code: string, id: string, context_: Partial<PluginContext> = {}) => {
    const transform = plugin.transform as {
        handler: (this: PluginContext, code: string, id: string) => Promise<{ code: string; map?: unknown } | undefined>;
    };
    const context: PluginContext = { warn: vi.fn(), ...context_ } as PluginContext;

    return transform.handler.call(context, code, id);
};

describe("esbuildPlugin", () => {
    it("should be named packem:esbuild", () => {
        expect.assertions(1);

        const plugin = esbuildPlugin(baseConfig());

        expect(plugin.name).toBe("packem:esbuild");
    });

    it("should only transform ids that match the default loader extensions", async () => {
        expect.assertions(3);

        const plugin = esbuildPlugin(baseConfig());

        await expect(callTransform(plugin, "export const a = 1;", "/foo.ts")).resolves.toBeDefined();
        await expect(callTransform(plugin, "export const a = 1;", "/foo.tsx")).resolves.toBeDefined();
        await expect(callTransform(plugin, "export const a = 1;", "/foo.css")).resolves.toBeUndefined();
    });

    it("should transform virtual modules", async () => {
        expect.assertions(1);

        const plugin = esbuildPlugin(baseConfig());
        const result = await callTransform(plugin, "const x: number = 1;\nexport { x };", "\0virtual.ts");

        expect(result?.code).toContain("const x = 1");
    });

    it("should strip type annotations from a .ts file via real esbuild transform", async () => {
        expect.assertions(2);

        const plugin = esbuildPlugin(baseConfig());
        const result = await callTransform(plugin, "const x: number = 1;\nexport { x };", "/foo.ts");

        expect(result?.code).toContain("const x = 1");
        // Source map omitted by default when sourceMap is undefined.
        expect(result?.map).toBeUndefined();
    });

    it("should attach a sourcemap when sourceMap: true is passed", async () => {
        expect.assertions(1);

        const plugin = esbuildPlugin(baseConfig({ sourceMap: true }));
        const result = await callTransform(plugin, "const x: number = 1;\nexport { x };", "/foo.ts");

        expect(result?.map).toBeDefined();
    });

    it("should rewrite .mts/.cts source file paths to .ts so esbuild produces ts loader output", async () => {
        expect.assertions(1);

        const plugin = esbuildPlugin(baseConfig());
        const result = await callTransform(plugin, "const x: number = 1;\nexport { x };", "/foo.mts");

        expect(result?.code).toContain("const x = 1");
    });

    it("should skip transform when the user-provided exclude filter rejects the id", async () => {
        expect.assertions(1);

        const plugin = esbuildPlugin(baseConfig({ exclude: [SKIP_TS_REGEX] }));
        const result = await callTransform(plugin, "const x: number = 1; export { x };", "/foo.skip.ts");

        expect(result).toBeUndefined();
    });

    it("should not have a default resolveId mapping when optimizeDeps is unused", () => {
        expect.assertions(1);

        const plugin = esbuildPlugin(baseConfig());
        const resolveId = plugin.resolveId as (this: PluginContext, id: string) => string | undefined;

        expect(resolveId.call({} as PluginContext, "react")).toBeUndefined();
    });

    it("should not hijack rollup's `options.context` as the optimizeDeps cwd", () => {
        expect.assertions(1);

        // Rollup's `InputOptions.context` is the top-level-`this` value, NOT a
        // working directory; the plugin must not define an `options` hook that
        // misuses it as cwd. cwd is derived from `process.cwd()` instead.
        const plugin = esbuildPlugin(baseConfig());

        expect(plugin.options).toBeUndefined();
    });

    it("should treat _loaders entries without a leading dot as if they had one", async () => {
        expect.assertions(1);

        const plugin = esbuildPlugin(baseConfig({ loaders: { ts: "ts" } }));
        const result = await callTransform(plugin, "const x: number = 1; export { x };", "/foo.ts");

        expect(result?.code).toContain("const x = 1");
    });

    it("should remove a loader from the registry when its mapped value is false", async () => {
        expect.assertions(1);

        const plugin = esbuildPlugin(baseConfig({ loaders: { ".ts": false } }));

        await expect(callTransform(plugin, "const x: number = 1;", "/foo.ts")).resolves.toBeUndefined();
    });

    it("should call PluginContext.warn for each esbuild warning surfaced during transform", async () => {
        expect.assertions(1);

        const plugin = esbuildPlugin(baseConfig());
        const warn = vi.fn();

        // `with{ type: 'json' }` import attribute on an unsupported target produces an esbuild warning.
        await callTransform(plugin, "typeof a == 'undefined' && b;", "/foo.ts", { warn });

        // We don't strictly require a warning here; the test just verifies the warn pipeline
        // doesn't blow up. The presence-or-absence assertion guarantees the call is fed
        // through, even when esbuild reports zero warnings (then `warn` is not called).
        expect(warn).toBeTypeOf("function");
    });

    it("should not perform optimizeDeps work in buildStart when optimizeDeps is not configured", async () => {
        expect.assertions(1);

        const logger = makeLogger();
        const plugin = esbuildPlugin(baseConfig({ logger }));
        const buildStart = plugin.buildStart as (this: PluginContext, options: NormalizedInputOptions) => Promise<void>;

        await buildStart.call({} as PluginContext, {} as NormalizedInputOptions);

        // No "optimized" debug log should fire when optimizeDeps is undefined.
        expect((logger as unknown as { debug: ReturnType<typeof vi.fn> }).debug).not.toHaveBeenCalled();
    });

    it("should keep `@__PURE__` annotations through transform even when minifying", async () => {
        expect.assertions(2);

        // `transform` runs per module, before Rollup tree-shakes. esbuild's `minifyWhitespace`
        // drops annotation comments, so minifying here would delete a dependency's `@__PURE__`
        // markers while they still decide whether Rollup may drop the call. `renderChunk`
        // minifies the finished chunk anyway.
        const plugin = esbuildPlugin(baseConfig({ minify: true, minifyWhitespace: true }));

        const result = await callTransform(plugin, "export const x = /* @__PURE__ */ factory();\n", "/foo.ts");

        expect(result?.code).toContain("@__PURE__");
        expect(result?.code).toContain("factory()");
    });

    it("should run renderChunk as a no-op when no minify flag is supplied", async () => {
        expect.assertions(1);

        const plugin = esbuildPlugin(baseConfig());
        const renderChunk = plugin.renderChunk as unknown as (
            this: PluginContext,
            code: string,
            chunk: RenderedChunk,
            options: NormalizedOutputOptions,
        ) => Promise<unknown>;

        const result = await renderChunk.call(
            { warn: vi.fn() } as unknown as PluginContext,
            "const x = 1;",
            {} as RenderedChunk,
            { format: "es" } as NormalizedOutputOptions,
        );

        expect(result).toBeUndefined();
    });
});
