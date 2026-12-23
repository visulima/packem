import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ObjectHook, Plugin } from "rollup";
import { rollup } from "rollup";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import resolveFilePlugin from "../../../src/plugins/resolve-file";

const resolveWith = async (plugin: Plugin, id: string): Promise<unknown> => {
    const { handler } = plugin.resolveId as Extract<ObjectHook<NonNullable<Plugin["resolveId"]>>, { handler: unknown }> & {
        handler: (id: string) => Promise<unknown>;
    };

    return handler(id);
};

describe("resolveFilePlugin", () => {
    let directory: string;

    beforeEach(async () => {
        directory = await realpath(await mkdtemp(join(tmpdir(), "packem-resolve-file-")));
        await writeFile(join(directory, "module.js"), "export const a = 1;\n");
    });

    afterEach(async () => {
        await rm(directory, { recursive: true });
    });

    it("should resolve an absolute path of an existing file to itself", async () => {
        expect.assertions(1);

        await expect(resolveWith(resolveFilePlugin(), join(directory, "module.js"))).resolves.toBe(join(directory, "module.js"));
    });

    it("should leave everything else to the bundler", async () => {
        expect.assertions(7);

        await mkdir(join(directory, "folder"));
        await symlink(join(directory, "module.js"), join(directory, "link.js"));

        const plugin = resolveFilePlugin();

        await expect(resolveWith(plugin, "./module.js")).resolves.toBeUndefined();
        await expect(resolveWith(plugin, "bare")).resolves.toBeUndefined();
        await expect(resolveWith(plugin, join(directory, "module"))).resolves.toBeUndefined();
        await expect(resolveWith(plugin, join(directory, "folder"))).resolves.toBeUndefined();
        // The bundler resolves a symlink to its target.
        await expect(resolveWith(plugin, join(directory, "link.js"))).resolves.toBeUndefined();
        // A case-insensitive file system would load it, and the build would break on a case-sensitive one.
        await expect(resolveWith(plugin, join(directory, "Module.js"))).resolves.toBeUndefined();
        await expect(resolveWith(plugin, join(directory, "missing", "module.js"))).resolves.toBeUndefined();
    });

    it("should read directories again in the next build", async () => {
        expect.assertions(3);

        const plugin = resolveFilePlugin();
        const added = join(directory, "added.js");

        await expect(resolveWith(plugin, join(directory, "module.js"))).resolves.toBeDefined();

        await writeFile(added, "");

        await expect(resolveWith(plugin, added)).resolves.toBeUndefined();

        (plugin.buildStart as () => void)();

        await expect(resolveWith(plugin, added)).resolves.toBe(added);
    });

    it("should not hide a file created during the build", async () => {
        expect.assertions(1);

        const entry = join(directory, "entry.js");
        const generated = join(directory, "generated.js");

        await writeFile(entry, `import "./module.js";\nimport ${JSON.stringify(generated)};\n`);

        const bundle = await rollup({
            input: entry,
            plugins: [
                {
                    name: "generate",
                    async transform(_code, id) {
                        if (id === entry) {
                            await writeFile(generated, "globalThis.generated = true;\n");
                        }
                    },
                },
                resolveFilePlugin(),
            ],
        });

        expect(bundle.watchFiles).toContain(generated);
    });
});
