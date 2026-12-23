import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, test } from "vitest";

import type { TscContext } from "../src/tsc/context";
import { createContext } from "../src/tsc/context";
import { tscEmit } from "../src/tsc/index";

/**
 * Declarations of entries that do not import each other, which get a TypeScript program each. All of the
 * programs need the default library, and take it from an earlier one. Few entries and a small library, as
 * CodSpeed runs this under a simulator, which takes minutes for what takes a second here.
 */
const ENTRIES = 4;

let directory: string;

beforeAll(() => {
    directory = realpathSync(mkdtempSync(path.join(tmpdir(), "rollup-plugin-dts-bench-")));

    for (let index = 0; index < ENTRIES; index += 1) {
        writeFileSync(path.join(directory, `entry${String(index)}.ts`), `export const value${String(index)} = [${String(index)}];\n`);
    }
});

afterAll(() => {
    rmSync(directory, { force: true, recursive: true });
});

const emitAll = (contextFor: () => TscContext): void => {
    for (let index = 0; index < ENTRIES; index += 1) {
        tscEmit({
            build: false,
            context: contextFor(),
            cwd: directory,
            id: path.join(directory, `entry${String(index)}.ts`),
            incremental: false,
            sourcemap: false,
            tsconfigRaw: { compilerOptions: { lib: ["ES5"], module: "ESNext", moduleResolution: "Bundler", strict: true, target: "ESNext", types: [] } },
        });
    }
};

test("declarations of 4 independent entries", { timeout: 0 }, async ({ bench }) => {
    await bench.compare(
        // A context of its own shares nothing, as programs did before.
        bench("before (every program parses all files)", () => {
            emitAll(createContext);
        }),
        bench("after (programs share parsed files)", () => {
            const context = createContext();

            emitAll(() => context);
        }),
    );
});
