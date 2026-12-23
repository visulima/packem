import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FileCache } from "@visulima/packem-share/utils";
import type { OutputBundle, Plugin } from "rollup";
import { rollup } from "rollup";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import cachingPlugin from "../../../src/plugins/cache-plugin";

const logger = { debug: () => {}, error: () => {}, info: () => {}, warn: () => {} };

describe("cachingPlugin", () => {
    let directory: string;
    let entry: string;
    let dependency: string;

    /** One build, with a cache that knows only what is on disk. */
    const build = async (plugin: Plugin): Promise<OutputBundle> => {
        const cache = new FileCache(directory, join(directory, "cache"), "key", logger);
        const bundle = await rollup({ input: entry, logLevel: "silent", plugins: [cachingPlugin(plugin, cache)] });
        const { output } = await bundle.generate({ format: "es" });

        await cache.flush();

        return Object.fromEntries(output.map((file) => [file.fileName, file]));
    };

    beforeEach(async () => {
        directory = await realpath(await mkdtemp(join(tmpdir(), "packem-cache-plugin-")));
        entry = join(directory, "entry.js");
        dependency = join(directory, "dependency.txt");

        await writeFile(entry, "export const value = 1;\n");
        await writeFile(dependency, "first");
    });

    afterEach(async () => {
        await rm(directory, { recursive: true });
    });

    it("should not transform a module again that did not change", async () => {
        expect.assertions(2);

        const transform = vi.fn((code: string) => {
            return { code: `${code}export const added = true;\n`, map: null };
        });

        const first = await build({ name: "test", transform });

        await expect(build({ name: "test", transform })).resolves.toMatchObject({ "entry.js": { code: (first["entry.js"] as { code: string }).code } });
        expect(transform).toHaveBeenCalledTimes(1);
    });

    it("should transform a module again when a file it watches changed or is gone", async () => {
        expect.assertions(3);

        const transform = vi.fn(function transformModule(this: { addWatchFile: (file: string) => void }, code: string) {
            this.addWatchFile(dependency);

            return { code, map: null };
        });
        const plugin = { name: "test", transform } as unknown as Plugin;

        await build(plugin);
        await build(plugin);

        expect(transform).toHaveBeenCalledTimes(1);

        await writeFile(dependency, "second");
        await build(plugin);

        expect(transform).toHaveBeenCalledTimes(2);

        await rm(dependency);
        await build(plugin);

        expect(transform).toHaveBeenCalledTimes(3);
    });

    it("should emit the assets of a transform again", async () => {
        expect.assertions(2);

        const transform = vi.fn(function transformModule(this: { emitFile: (file: object) => string }, code: string) {
            this.emitFile({ fileName: "image.bin", source: new Uint8Array([1, 2, 255]), type: "asset" });

            return { code, map: null };
        });
        const plugin = { name: "test", transform } as unknown as Plugin;

        await build(plugin);

        const { "image.bin": image } = await build(plugin);

        expect(transform).toHaveBeenCalledTimes(1);
        expect(image).toMatchObject({ source: new Uint8Array([1, 2, 255]), type: "asset" });
    });

    it("should not cache a transform that emits a file whose name the bundler chooses", async () => {
        expect.assertions(2);

        const transform = vi.fn(function transformModule(this: { emitFile: (file: object) => string }) {
            const reference = this.emitFile({ name: "image.bin", source: "image", type: "asset" });

            return { code: `export const image = import.meta.ROLLUP_FILE_URL_${reference};`, map: null };
        });
        const plugin = { name: "test", transform } as unknown as Plugin;

        await build(plugin);

        const output = await build(plugin);

        expect(transform).toHaveBeenCalledTimes(2);
        expect(Object.keys(output)).toHaveLength(2);
    });

    it("should ask the plugin to resolve and load in every build", async () => {
        expect.assertions(2);

        const resolveId = vi.fn((source: string) => (source === "virtual" ? "\0virtual" : undefined));
        const load = vi.fn((id: string) => (id === "\0virtual" ? "export default 1;" : undefined));

        await writeFile(entry, 'export { default } from "virtual";\n');

        const plugin: Plugin = { load, name: "test", resolveId, transform: () => undefined };

        await build(plugin);
        await build(plugin);

        expect(resolveId.mock.calls.filter(([source]) => source === "virtual")).toHaveLength(2);
        expect(load.mock.calls.filter(([id]) => id === "\0virtual")).toHaveLength(2);
    });
});
