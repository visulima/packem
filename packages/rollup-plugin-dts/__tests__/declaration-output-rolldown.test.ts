import path from "node:path";

import type { OutputOptions } from "rolldown";
import { rolldown } from "rolldown";
import { afterAll, describe, expect, it } from "vitest";

import { dts } from "../src/index.js";
import { createProject, removeProjects, typeCheckOutput } from "./declaration-output-utils";

const RE_DECLARATION = /\.d\.ts$/u;
const RE_HELPER = /__(?:exportAll|name|reExport)\b/u;
const RE_RUNTIME = /rolldown[-/_]runtime|_rolldown\/runtime/u;

afterAll(removeProjects);

const buildWithRolldown = async (files: Record<string, string>, output: OutputOptions = {}, entries: string[] = ["index.ts"]) => {
    const directory = createProject(files);
    const dtsInput = entries.every((entry) => RE_DECLARATION.test(entry));
    const warnings: string[] = [];
    const bundle = await rolldown({
        external: ["external-package"],
        input: entries.map((entry) => path.join(directory, entry)),
        onwarn: (warning) => {
            warnings.push(warning.message);
        },
        plugins: [dts({ cwd: directory, tsconfig: path.join(directory, "tsconfig.json"), ...(dtsInput ? { dtsInput: true } : { generator: "tsc" }) }) as never],
    });
    const result = await bundle.generate({ format: "es", ...output });
    const chunks = result.output.filter((entry) => entry.type === "chunk");

    return {
        declarations: chunks.filter((chunk) => RE_DECLARATION.test(chunk.fileName)),
        fileNames: result.output.map((entry) => entry.fileName),
        typeCheck: (consumers: Record<string, string>) =>
            typeCheckOutput(
                path.join(directory, "out"),
                Object.fromEntries(chunks.filter((chunk) => RE_DECLARATION.test(chunk.fileName)).map((chunk) => [chunk.fileName, chunk.code])),
                consumers,
            ),
        warnings,
    };
};

describe("rolldown runtime helpers", () => {
    it.each([
        ["a namespace re-export", { "index.ts": "export * as ns from './lib';", "lib.ts": "export const a: number = 1;" }, {}],
        [
            "keepNames",
            { "index.ts": "export function f(): void {}\nexport class C {}\nexport * as ns from './lib';", "lib.ts": "export const g = (): void => {};" },
            { keepNames: true },
        ],
        [
            "preserveModules",
            { "index.ts": "export type K = keyof typeof import('./worker');", "worker.ts": "export function foo(): void {}" },
            { preserveModules: true },
        ],
    ] as const)("are not imported by declaration chunks with %s", async (_, files, output) => {
        expect.hasAssertions();

        const { declarations } = await buildWithRolldown(files, output);

        expect(declarations.length).toBeGreaterThan(0);

        for (const chunk of declarations) {
            expect(chunk.code).not.toMatch(RE_RUNTIME);
            expect(chunk.code).not.toMatch(RE_HELPER);
            expect(chunk.imports.filter((fileName) => RE_RUNTIME.test(fileName))).toStrictEqual([]);
        }
    });

    it("drops the runtime chunk when only declarations asked for it", async () => {
        expect.assertions(1);

        const { fileNames } = await buildWithRolldown(
            { "index.ts": "export type K = keyof typeof import('./worker');", "worker.ts": "export function foo(): void {}" },
            { preserveModules: true },
        );

        expect(fileNames.filter((fileName) => RE_RUNTIME.test(fileName))).toStrictEqual([]);
    });

    it("keeps the runtime chunk the JavaScript output imports", async () => {
        expect.assertions(1);

        const { fileNames } = await buildWithRolldown({ "index.ts": "export * as ns from './lib';", "lib.ts": "export const a: number = 1;" });

        expect(fileNames.filter((fileName) => RE_RUNTIME.test(fileName))).toHaveLength(1);
    });
});

describe("names declared inside a namespace, under rolldown", () => {
    it("do not capture outer bindings, self imports or aliases", async () => {
        expect.assertions(1);

        const { typeCheck } = await buildWithRolldown({
            "dep.ts": "export interface Reply { code: number }\nexport const value = 1;\nexport class Dispatcher { kind: 'outer' = 'outer' }",
            "index.ts": [
                "import type { Reply as ReplyData } from './dep';",
                "import { Dispatcher, value } from './dep';",
                "export declare namespace CreateOne { interface Reply { data: ReplyData } }",
                "export declare namespace Undici { const Dispatcher: typeof import('./dep').Dispatcher; }",
                "export declare namespace N { export import copy = value; const y: typeof value; }",
                "export { Dispatcher };",
            ].join("\n"),
        });

        expect(
            typeCheck({
                "consumer.ts": [
                    "import { CreateOne, Dispatcher, N, Undici } from './index';",
                    "export const reply: CreateOne.Reply = { data: { code: 1 } };",
                    "export const same: typeof Dispatcher = Undici.Dispatcher;",
                    "export const values: [1, 1] = [N.copy, N.y];",
                ].join("\n"),
            }),
        ).toStrictEqual([]);
    });
});

describe("type-only exports in a shared chunk, under rolldown", () => {
    // The shared chunk exports its bindings under short aliases, and one of them equals the name of the type.
    it.each(["i", "t"])("do not mark the value whose alias is `%s`", async (type) => {
        expect.assertions(2);

        const entry = [`export { fn, other, third } from './shared';`, `export type { ${type} } from './shared';`];
        const { declarations, typeCheck } = await buildWithRolldown(
            {
                "a.ts": [...entry, "export const onlyA = 1;"].join("\n"),
                "b.ts": [...entry, "export const onlyB = 2;"].join("\n"),
                "shared.ts": `export const fn = (): string => '';\nexport const other = 1;\nexport const third = true;\ntype ${type} = string;\nexport type { ${type} };`,
            },
            {},
            ["a.ts", "b.ts"],
        );

        // Without such an alias there is nothing to mark, and the check below would pass whatever the plugin does.
        expect(declarations.map((chunk) => chunk.code).join("\n")).toMatch(new RegExp(String.raw`\b(?:fn|other|third) as ${type}\b`, "u"));

        expect(
            typeCheck({
                "consumer.ts": [
                    "import { fn, other, third } from './a';",
                    `import type { ${type} } from './b';`,
                    `export const values: [${type}, 1, true] = [fn(), other, third];`,
                ].join("\n"),
            }),
        ).toStrictEqual([]);
    });
});

describe("implicit exports next to a sibling's export, under rolldown", () => {
    it("do not collide", async () => {
        expect.assertions(2);

        const { typeCheck, warnings } = await buildWithRolldown(
            {
                "a.d.ts": "export type Options = { a: 1 };",
                "b.d.ts": "type Options = { b: 2 };\nexport declare function f(options: Options): void;",
                "index.d.ts": "export * from './a';\nexport * from './b';",
            },
            {},
            ["index.d.ts"],
        );

        expect(warnings).toStrictEqual([]);
        expect(typeCheck({ "consumer.ts": "import type { Options } from './index';\nexport const options: Options = { a: 1 };" })).toStrictEqual([]);
    });
});

describe("names a type binds itself, under rolldown", () => {
    it("are not renamed with an outer declaration of the same name", async () => {
        expect.assertions(1);

        const { typeCheck } = await buildWithRolldown(
            {
                "binders.d.ts": [
                    "type Key = 1;",
                    "declare const options: 1;",
                    "export type Copy<T> = { [Key in keyof T]: T[Key] };",
                    "export type Wrapped<T> = T extends infer Key ? Array<Key> : never;",
                    "export declare function read(options: boolean): typeof options;",
                    "export declare const keep: [Key, typeof options];",
                    "export {};",
                ].join("\n"),
                "index.d.ts": "export * from './other';\nexport * from './binders';",
                "other.d.ts": "export type Key = 'other';\nexport declare const options: 'other';",
            },
            {},
            ["index.d.ts"],
        );

        expect(
            typeCheck({
                "consumer.ts": [
                    "import type { Copy, Wrapped } from './index';",
                    "import { read } from './index';",
                    "export const copy: Copy<{ a: 1 }> = { a: 1 };",
                    "export const wrapped: Wrapped<2> = [2];",
                    "export const flag: boolean = read(true);",
                ].join("\n"),
            }),
        ).toStrictEqual([]);
    });
});

describe("a star re-export of a file with implicit exports, under rolldown", () => {
    it.each([
        ["a local declaration", "export interface Foo { local: 1 }"],
        ["a named re-export", "export { Foo } from './b';"],
    ])("is shadowed by %s of the same name", async (_, own) => {
        expect.assertions(2);

        const { typeCheck, warnings } = await buildWithRolldown(
            {
                "a.d.ts": "type Priv = 1;\nexport type Foo = 'star';\nexport type A = Priv;",
                "b.d.ts": "export interface Foo { local: 1 }",
                "index.d.ts": `${own}\nexport * from './a';`,
            },
            {},
            ["index.d.ts"],
        );

        expect(warnings).toStrictEqual([]);
        expect(typeCheck({ "consumer.ts": "import type { A, Foo } from './index';\nexport const values: [Foo, A] = [{ local: 1 }, 1];" })).toStrictEqual([]);
    });
});

describe("a member of `declare global`, under rolldown", () => {
    it("is what a reference inside the block means, whatever the module's own declaration is called", async () => {
        expect.assertions(1);

        const { typeCheck } = await buildWithRolldown(
            {
                // The `Foo` of `g.d.ts` is renamed for the one of the entry, the reference in its block must not be.
                "g.d.ts": [
                    "interface Foo { other: 1 }",
                    "export declare const other: Foo;",
                    "declare global { interface Foo { glob: 1 } interface Bar { f: Foo } }",
                ].join("\n"),
                "index.d.ts": "export * from './g';\nexport interface Foo { local: 1 }\nexport declare const own: Foo;",
            },
            {},
            ["index.d.ts"],
        );

        expect(typeCheck({ "consumer.ts": "import './index';\nexport const bar: Bar = { f: { glob: 1 } };" })).toStrictEqual([]);
    });
});
