import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Plugin } from "rollup";
import { rollup } from "rollup";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import oxcResolvePlugin from "../../../src/plugins/oxc/oxc-resolve-plugin";

describe("oxcResolvePlugin", () => {
    let directory: string;

    const build = async (plugin: Plugin): Promise<string> => {
        const bundle = await rollup({ input: join(directory, "src/entry.js"), logLevel: "silent", plugins: [plugin] });
        const { output } = await bundle.generate({ format: "es" });

        return output[0].code;
    };

    const writeSideEffects = async (sideEffects: boolean | string[] | undefined): Promise<void> => {
        await writeFile(join(directory, "node_modules/pkg/package.json"), JSON.stringify({ main: "index.js", name: "pkg", sideEffects, version: "1.0.0" }));
    };

    beforeEach(async () => {
        directory = await realpath(await mkdtemp(join(tmpdir(), "packem-oxc-resolve-")));

        await mkdir(join(directory, "src"));
        await mkdir(join(directory, "node_modules/pkg/lib"), { recursive: true });
        await writeFile(join(directory, "package.json"), JSON.stringify({ name: "root", version: "1.0.0" }));
        await writeFile(join(directory, "src/entry.js"), `import { used } from "pkg";\nconsole.log(used);\n`);
        await writeFile(
            join(directory, "node_modules/pkg/index.js"),
            `import { first } from "./lib/first.js";\nimport { second } from "./lib/second.js";\nexport const used = 1;\nexport { first, second };\n`,
        );
        await writeFile(join(directory, "node_modules/pkg/lib/first.js"), `console.log("first effect");\nexport const first = 1;\n`);
        await writeFile(join(directory, "node_modules/pkg/lib/second.js"), `console.log("second effect");\nexport const second = 2;\n`);
    });

    afterEach(async () => {
        await rm(directory, { recursive: true });
    });

    it("should apply a `sideEffects` list to each file, also to files of one directory", async () => {
        expect.assertions(2);

        await writeSideEffects(["./lib/second.js"]);

        const code = await build(oxcResolvePlugin({}, directory, console));

        expect(code).not.toContain("first effect");
        expect(code).toContain("second effect");
    });

    it("should read a changed `sideEffects` field in the next build", async () => {
        expect.assertions(2);

        const plugin = oxcResolvePlugin({}, directory, console);

        await writeSideEffects(undefined);

        await expect(build(plugin)).resolves.toContain("first effect");

        await writeSideEffects(false);

        await expect(build(plugin)).resolves.not.toContain("first effect");
    });
});
