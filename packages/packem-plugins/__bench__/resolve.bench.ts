import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Plugin } from "rollup";
import { rollup } from "rollup";
import { afterAll, beforeAll, test } from "vitest";

import oxcResolvePlugin from "../src/plugins/oxc/oxc-resolve-plugin";
import resolveFilePlugin from "../src/plugins/resolve-file";

/**
 * Module resolution of a whole graph: 400 modules, 200 to a directory, three imports each.
 *
 * Without `resolveFilePlugin` every import ends in rollup's own file lookup, which reads the directory of the file.
 */
const MODULES = 400;
const PER_DIRECTORY = 200;

let directory: string;

const pathOf = (index: number): string => `f${String(Math.floor(index / PER_DIRECTORY))}/m${String(index)}.js`;

beforeAll(() => {
    directory = realpathSync(mkdtempSync(join(tmpdir(), "packem-resolve-bench-")));

    writeFileSync(join(directory, "package.json"), JSON.stringify({ name: "bench", version: "1.0.0" }));

    for (let index = 0; index < MODULES; index += 1) {
        const imports = [2 * index + 1, 2 * index + 2, index + 7].filter((target) => target < MODULES);
        const file = join(directory, "src", pathOf(index));

        mkdirSync(join(file, ".."), { recursive: true });
        writeFileSync(file, `${imports.map((target) => `import "../${pathOf(target)}";`).join("\n")}\nconsole.log(${String(index)});\n`);
    }
});

afterAll(() => {
    rmSync(directory, { force: true, recursive: true });
});

const build = async (plugins: Plugin[]): Promise<void> => {
    await rollup({ input: join(directory, "src", pathOf(0)), logLevel: "silent", plugins });
};

test("resolve and load a graph of 400 modules", { timeout: 0 }, async ({ bench }) => {
    await bench.compare(
        bench("before (rollup's file lookup)", async () => {
            await build([oxcResolvePlugin({}, directory, console)]);
        }),
        bench("after (resolveFilePlugin)", async () => {
            await build([oxcResolvePlugin({}, directory, console), resolveFilePlugin()]);
        }),
    );
});
