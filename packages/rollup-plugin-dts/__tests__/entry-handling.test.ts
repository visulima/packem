import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { InputOptions, OutputChunk, OutputOptions, Plugin } from "rollup";
import { rollup } from "rollup";
import { afterEach, describe, expect, it } from "vitest";

import type { Options } from "../src/index.js";
import { dts } from "../src/index.js";

const RE_DEFAULT_IMPORT = /^import \{ \w+ as _default \} from "\.\/[\w-]+\.js";$/mu;
const RE_EXPORT_ASSIGNMENT = /^export = _default;$/mu;
const RE_HASHED_DECLARATION = /^index-[\w-]+\.d\.mts$/u;

const temporaryDirectories: string[] = [];

const createProject = async (files: Record<string, string>): Promise<string> => {
    const directory = await realpath(await mkdtemp(path.join(tmpdir(), "dts-entries-")));
    const tsconfig = JSON.stringify({ compilerOptions: { declaration: true, module: "ESNext", moduleResolution: "Bundler", strict: true, target: "ESNext" } });

    temporaryDirectories.push(directory);

    await Promise.all(
        Object.entries({ "tsconfig.json": tsconfig, ...files }).map(async ([file, code]) => {
            await writeFile(path.join(directory, file), code);
        }),
    );

    return directory;
};

const buildChunks = async (
    directory: string,
    entries: string[],
    options: Options = {},
    inputOptions: InputOptions = {},
    outputOptions: OutputOptions = {},
): Promise<Map<string, OutputChunk>> => {
    const bundle = await rollup({
        input: entries.map((entry) => path.join(directory, entry)),
        onwarn: () => {},
        plugins: [dts({ cwd: directory, tsconfig: path.join(directory, "tsconfig.json"), ...options })],
        ...inputOptions,
    });

    try {
        const { output } = await bundle.generate(outputOptions);

        return new Map(output.filter((item): item is OutputChunk => item.type === "chunk").map((chunk) => [chunk.fileName, chunk]));
    } finally {
        await bundle.close();
    }
};

// Holds back rollup's resolution of `extra.ts` as an entry until the module has been transformed as a dependency of
// `index.ts`, so the transform runs while rollup does not know yet that the module is an entry. `events` records the order.
const holdEntryResolution = (events: string[]): Plugin => {
    let resolutions = 0;
    let release: () => void = () => {};
    // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the package compiles against a lib without `Promise.withResolvers`
    const transformed = new Promise<void>((resolve) => {
        release = resolve;
    });

    return {
        moduleParsed({ id }) {
            if (!id.endsWith("extra.ts")) {
                return;
            }

            events.push("transformed");
            release();
        },
        name: "hold-entry-resolution",
        async resolveId(source, importer) {
            if (!importer && source.endsWith("extra.ts")) {
                resolutions += 1;

                // The first lookup is made by the dts plugin in `buildStart`, before any module loads.
                if (resolutions > 1) {
                    await transformed;
                    events.push("resolved");
                }
            }

            return null;
        },
    };
};

/** What the plugin does to a source file on the JavaScript side. */
const stripTypes: Plugin = {
    name: "strip-types",
    resolveId: (source, importer) => (importer && source.startsWith(".") ? path.resolve(path.dirname(importer), `${source}.ts`) : null),
    transform: (code) => {
        return { code: code.replaceAll(": number", ""), map: null };
    },
};

const exportsOf = (chunks: Map<string, OutputChunk>, fileName: string): string[] | undefined =>
    chunks.get(fileName)?.exports.toSorted((left, right) => left.localeCompare(right));

describe("entry handling", () => {
    afterEach(async () => {
        const directories = [...temporaryDirectories];

        temporaryDirectories.length = 0;

        await Promise.all(directories.map(async (directory) => rm(directory, { force: true, recursive: true })));
    });

    describe("several entries sharing a declaration module", () => {
        const common = "export interface A {}\nexport interface B {}";

        it.each(["exports-only", "strict"] as const)("keeps each entry to its own exports with preserveEntrySignatures %s", async (preserveEntrySignatures) => {
            expect.assertions(2);

            const directory = await createProject({
                "common.ts": common,
                "main-a.ts": "export type { A } from './common'",
                "main-b.ts": "export type { B } from './common'",
            });
            const chunks = await buildChunks(directory, ["main-a.ts", "main-b.ts"], { emitDtsOnly: true, generator: "tsc" }, { preserveEntrySignatures });

            expect(exportsOf(chunks, "main-a.d.ts")).toStrictEqual(["A"]);
            expect(exportsOf(chunks, "main-b.d.ts")).toStrictEqual(["B"]);
        });

        it("keeps each entry to its own exports in a build that also emits JavaScript, whose chunks stay as they are", async () => {
            expect.assertions(4);

            const directory = await createProject({
                "common.ts": "export const a: number = 1;\nexport const b: number = 2;",
                "main-a.ts": "export { a } from './common'",
                "main-b.ts": "export { b } from './common'",
            });
            const entries = ["main-a.ts", "main-b.ts"];
            const chunks = await buildChunks(directory, entries, { generator: "tsc" });
            const withoutDeclarations = await buildChunks(directory, entries, {}, { plugins: [stripTypes] });
            const javaScript = (all: Map<string, OutputChunk>) =>
                [...all.values()].filter(({ fileName }) => fileName.endsWith(".js")).map(({ code, fileName }) => [fileName, code]);

            expect(exportsOf(chunks, "main-a.d.ts")).toStrictEqual(["a"]);
            expect(exportsOf(chunks, "main-b.d.ts")).toStrictEqual(["b"]);
            expect(javaScript(chunks)).toHaveLength(2);
            expect(javaScript(chunks)).toStrictEqual(javaScript(withoutDeclarations));
        });

        it("keeps the globals of a script-style entry in a build that also emits JavaScript", async () => {
            expect.assertions(3);

            const directory = await createProject({
                "extra.ts": "export { b } from './shared';",
                "globals.ts": "interface Glob { a: 1 }\ndeclare const VERSION: Glob;",
                "index.ts": "export { a } from './shared';",
                "shared.ts": "export const a: number = 1;\nexport const b: number = 2;",
            });
            const chunks = await buildChunks(directory, ["index.ts", "extra.ts", "globals.ts"]);

            expect(chunks.get("globals.d.ts")?.code.trim()).toBe("interface Glob {\n  a: 1;\n}\ndeclare const VERSION: Glob;");
            expect(chunks.get("index.d.ts")?.exports).toStrictEqual(["a"]);
            expect(chunks.get("extra.d.ts")?.exports).toStrictEqual(["b"]);
        });

        it("keeps each entry to its own exports for declaration inputs", async () => {
            expect.assertions(2);

            const directory = await createProject({
                "common.d.ts": common,
                "main-a.d.ts": "export type { A } from './common'",
                "main-b.d.ts": "export type { B } from './common'",
            });
            const chunks = await buildChunks(directory, ["main-a.d.ts", "main-b.d.ts"], { dtsInput: true }, { preserveEntrySignatures: "strict" });

            expect(exportsOf(chunks, "main-a.d.ts")).toStrictEqual(["A"]);
            expect(exportsOf(chunks, "main-b.d.ts")).toStrictEqual(["B"]);
        });

        it.each([
            ["source", ".ts", { emitDtsOnly: true, generator: "tsc" }],
            ["declaration", ".d.ts", { dtsInput: true }],
        ] as const)("keeps an explicit experimentalMinChunkSize for %s inputs", async (_kind, extension, options) => {
            expect.assertions(1);

            const directory = await createProject({
                [`common${extension}`]: common,
                [`main-a${extension}`]: "export type { A } from './common'",
                [`main-b${extension}`]: "export type { B } from './common'",
            });
            const chunks = await buildChunks(directory, [`main-a${extension}`, `main-b${extension}`], options, {}, { experimentalMinChunkSize: 1 });

            expect(exportsOf(chunks, "main-a.d.ts")).toStrictEqual(["A", "B"]);
        });
    });

    describe("commonjs declaration output", () => {
        const sourceImpl = "export default function make(): string {\n    return 'made';\n}\nexport const helper = (): number => 1;";
        const declarationImpl = "export default function make(): string;\nexport declare const helper: () => number;";

        it.each([
            ["cjs", ".ts", sourceImpl, { emitDtsOnly: true, generator: "tsc" }],
            ["commonjs", ".ts", sourceImpl, { emitDtsOnly: true, generator: "tsc" }],
            ["cjs", ".d.ts", declarationImpl, { dtsInput: true }],
        ] as const)("keeps each entry to its own exports with format %s for %s inputs", async (format, extension, impl, options) => {
            expect.assertions(2);

            const directory = await createProject({
                [`impl${extension}`]: impl,
                [`index${extension}`]: "export { default } from './impl'",
                [`other${extension}`]: "export { helper } from './impl'",
            });
            const chunks = await buildChunks(directory, [`index${extension}`, `other${extension}`], options, {}, { format });

            expect(exportsOf(chunks, "index.d.ts")).toStrictEqual(["default"]);
            expect(exportsOf(chunks, "other.d.ts")).toStrictEqual(["helper"]);
        });

        it("writes `export =` for a default from a shared chunk with cjsDefault", async () => {
            expect.assertions(2);

            const directory = await createProject({
                "impl.ts": sourceImpl,
                "index.ts": "export { default } from './impl'",
                "other.ts": "export { helper } from './impl'",
            });
            const chunks = await buildChunks(directory, ["index.ts", "other.ts"], { cjsDefault: true, emitDtsOnly: true, generator: "tsc" });
            const code = chunks.get("index.d.ts")?.code;

            expect(code).toMatch(RE_DEFAULT_IMPORT);
            expect(code).toMatch(RE_EXPORT_ASSIGNMENT);
        });
    });

    describe("entryFileNames for declaration inputs", () => {
        it.each([
            ["[name].d.ts", "index.d.ts"],
            ["[name].d.mts", "index.d.mts"],
            ["types/[name].d.cts", "types/index.d.cts"],
            ["[name].ts", "index.d.ts"],
            ["[name].mts", "index.d.mts"],
            ["[name].mjs", "index.d.mts"],
            ["[name].cjs", "index.d.cts"],
            ["[name].d.mjs", "index.d.mts"],
            ["[name].d.cjs", "index.d.cts"],
        ])("writes %s as %s", async (entryFileNames, expected) => {
            expect.assertions(1);

            const directory = await createProject({ "index.d.ts": "export declare const a: number" });
            const chunks = await buildChunks(directory, ["index.d.ts"], { dtsInput: true }, {}, { entryFileNames });

            expect([...chunks.keys()]).toStrictEqual([expected]);
        });

        it("writes the JavaScript name a callback returns as a declaration file without a doubled .d", async () => {
            expect.assertions(1);

            const directory = await createProject({ "index.d.ts": "export declare const a: number" });
            const chunks = await buildChunks(directory, ["index.d.ts"], { dtsInput: true }, {}, { entryFileNames: (chunk) => `${chunk.name}.mjs` });

            expect([...chunks.keys()]).toStrictEqual(["index.d.mts"]);
        });

        it("writes a callback name with its own .d as a declaration file without a doubled .d", async () => {
            expect.assertions(1);

            const directory = await createProject({ "index.d.ts": "export declare const a: number" });
            const chunks = await buildChunks(directory, ["index.d.ts"], { dtsInput: true }, {}, { entryFileNames: (chunk) => `${chunk.name}.d.mjs` });

            expect([...chunks.keys()]).toStrictEqual(["index.d.mts"]);
        });

        it.each([["[name].mjs"], ["[name].d.mjs"]])("keeps a .d that belongs to the file's own name with %s", async (entryFileNames) => {
            expect.assertions(1);

            const directory = await createProject({ "api.d.d.ts": "export declare const a: number" });
            const chunks = await buildChunks(directory, ["api.d.d.ts"], { dtsInput: true }, {}, { entryFileNames });

            expect([...chunks.keys()]).toStrictEqual(["api.d.d.mts"]);
        });

        it("writes a hashed JavaScript template as a declaration file without a doubled .d", async () => {
            expect.assertions(1);

            const directory = await createProject({ "index.d.ts": "export declare const a: number" });
            const chunks = await buildChunks(directory, ["index.d.ts"], { dtsInput: true }, {}, { entryFileNames: "[name]-[hash].mjs" });

            expect([...chunks.keys()]).toStrictEqual([expect.stringMatching(RE_HASHED_DECLARATION)]);
        });
    });

    describe("an entry transformed before its entry resolution finishes", () => {
        const files = {
            "extra.ts": "export const extra: number = 2\nexport const missing: number = 3",
            "index.ts": "export { extra } from './extra'\nexport const index: number = 1",
        };

        const lateEntryDts = (directory: string): Plugin[] =>
            dts({ cwd: directory, emitDtsOnly: true, generator: "tsc", tsconfig: path.join(directory, "tsconfig.json") });

        it("still gets its declaration file", async () => {
            expect.assertions(2);

            const events: string[] = [];
            const directory = await createProject(files);
            const chunks = await buildChunks(
                directory,
                ["index.ts", "extra.ts"],
                {},
                {
                    plugins: [holdEntryResolution(events), lateEntryDts(directory)],
                },
            );

            expect(events).toStrictEqual(["transformed", "resolved"]);
            expect(exportsOf(chunks, "extra.d.ts")).toStrictEqual(["extra", "missing"]);
        });

        it("keeps the name it has in an object input", async () => {
            expect.assertions(2);

            const events: string[] = [];
            const directory = await createProject(files);
            const chunks = await buildChunks(
                directory,
                [],
                {},
                {
                    input: { main: path.join(directory, "index.ts"), renamed: path.join(directory, "extra.ts") },
                    plugins: [holdEntryResolution(events), lateEntryDts(directory)],
                },
            );

            expect(events).toStrictEqual(["transformed", "resolved"]);
            expect(exportsOf(chunks, "renamed.d.ts")).toStrictEqual(["extra", "missing"]);
        });

        it("does not treat an input of an earlier build as an entry", async () => {
            expect.assertions(1);

            const directory = await createProject(files);
            const plugins = lateEntryDts(directory);

            await buildChunks(directory, ["index.ts", "extra.ts"], {}, { plugins });

            const chunks = await buildChunks(directory, ["index.ts"], {}, { plugins });

            expect([...chunks.keys()]).toStrictEqual(["index.d.ts"]);
        });
    });
});
