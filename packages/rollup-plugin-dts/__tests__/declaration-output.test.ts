import type { EncodedSourceMap } from "@jridgewell/source-map";
import { SourceMapConsumer } from "@jridgewell/source-map";
import { afterAll, describe, expect, it } from "vitest";

import createFakeJsPlugin from "../src/fake-js.js";
import { build, removeProjects } from "./declaration-output-utils";

const RE_DOM_DIRECTIVE = /<reference [^>]*lib="dom"/gu;

afterAll(removeProjects);

describe("destructured declarations", () => {
    it("exports every name a binding pattern declares", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "index.d.ts": "export declare const [a, b]: [1, 2];\nexport declare const { c, d: e, ...f }: { c: 3; d: 4; g: 5 };",
        });

        expect(
            typeCheck({
                "consumer.ts": "import { a, b, c, e, f } from './index';\nexport const values: [1, 2, 3, 4, { g: 5 }] = [a, b, c, e, f];",
            }),
        ).toStrictEqual([]);
    });

    it("keeps the property name when a shorthand binding has to be renamed", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "first.d.ts": "export declare const { c }: { c: 1 };",
            "index.d.ts": "export { c as first } from './first';\nexport { c as second } from './second';",
            "second.d.ts": "export declare const { c }: { c: 2 };",
        });

        expect(
            typeCheck({
                "consumer.ts": "import { first, second } from './index';\nexport const values: [1, 2] = [first, second];",
            }),
        ).toStrictEqual([]);
    });
});

describe("reference lib directives", () => {
    it.each([
        ["an entry that only re-exports", ""],
        ["an entry that also declares something", "export interface B {}"],
    ])("hoists the directive of %s", async (_, declaration) => {
        expect.assertions(2);

        const { code } = await build({
            "a.d.ts": "export interface A {}",
            "index.d.ts": `/// <reference lib="dom" />\nexport * from './a';\n${declaration}`,
        });

        expect(code.startsWith('/// <reference lib="dom" />\n')).toBe(true);
        expect(code.match(/<reference lib="dom"/gu)).toHaveLength(1);
    });

    it("hoists a directive whose attribute follows another one, once per library", async () => {
        expect.assertions(2);

        const directive = '/// <reference preserve="true" lib="dom" />';
        const { code, typeCheck } = await build({
            "a.d.ts": `${directive}\nexport interface A { element: HTMLElement }`,
            "b.d.ts": `${directive}\nexport interface B { element: HTMLElement }`,
            "index.d.ts": "export * from './a';\nexport * from './b';",
        });

        expect(code.match(RE_DOM_DIRECTIVE)).toHaveLength(1);
        // Without `dom` among the default libraries, only the directive makes `HTMLElement` known.
        expect(typeCheck({}, { lib: ["lib.esnext.d.ts"] })).toStrictEqual([]);
    });
});

describe("namespace helper calls", () => {
    it("turns a helper call that passes flags into a namespace", () => {
        expect.assertions(1);

        // Newer rolldown versions pass a second argument for a module with an external `export *`.
        const plugin = createFakeJsPlugin({ cjsDefault: false, sideEffects: false, sourcemap: false });
        const renderChunk = plugin.renderChunk as unknown as (code: string, chunk: unknown, options: unknown, meta: unknown) => { code: string };

        const { code } = renderChunk.call(
            {},
            "var lib_exports = __exportAll({ a: () => a }, 1);\nexport { lib_exports as ns };",
            { facadeModuleId: null, fileName: "index.d.ts", imports: [], moduleIds: [] },
            { dir: "out" },
            { chunks: {} },
        );

        expect(code).toContain("declare namespace lib_exports");
    });
});

describe("global augmentations", () => {
    const consumer = "import './index';\nexport const values: [1, 2] = [window.first, window.second];";

    it.each(["tsc", "oxc"] as const)("keeps `declare global` from several modules intact (%s)", async (generator) => {
        expect.assertions(2);

        const { code, typeCheck } = await build(
            {
                "a.ts": "export interface A { a: 1 }\ndeclare global { interface Window { first: 1 } }",
                "index.ts": "export * from './a';\nexport interface B { b: 1 }\ndeclare global { interface Window { second: 2 } }",
            },
            { plugin: { generator } },
        );

        expect(code.match(/declare global \{/gu)).toHaveLength(2);
        expect(typeCheck({ "consumer.ts": consumer })).toStrictEqual([]);
    });

    it("keeps the output a module when it holds nothing but global augmentations", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "a.d.ts": "export {};\ndeclare global { interface Window { first: 1 } }",
            "index.d.ts": "export * from './a';\ndeclare global { interface Window { second: 2 } }",
        });

        expect(typeCheck({ "consumer.ts": consumer })).toStrictEqual([]);
    });

    it("keeps several `declare global` blocks of one file apart", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "index.d.ts": "export {};\ndeclare global { interface Window { first: 1 } }\ndeclare global { interface Window { second: 2 } }",
        });

        expect(typeCheck({ "consumer.ts": consumer })).toStrictEqual([]);
    });

    it("keeps `declare global` and `declare module` of one file apart", async () => {
        expect.assertions(1);

        const { typeCheck } = await build(
            {
                "index.d.ts": 'export {};\ndeclare global { interface Window { first: 1 } }\ndeclare module "vue" { interface Props { second: 2 } }',
                "node_modules/vue/index.d.ts": "export interface Props { base: 1 }",
                "node_modules/vue/package.json": '{ "name": "vue", "types": "index.d.ts" }',
            },
            { external: ["vue"] },
        );

        expect(
            typeCheck({
                "consumer.ts":
                    "import './index';\nimport type { Props } from 'vue';\ndeclare const props: Props;\nexport const values: [1, 2] = [window.first, props.second];",
            }),
        ).toStrictEqual([]);
    });

    it("keeps the name of every `declare module` block of one file", async () => {
        expect.assertions(1);

        const { code } = await build({
            "index.d.ts": 'export {};\ndeclare module "first" { export const a: 1 }\ndeclare module "second" { export const b: 2 }',
        });

        expect(code.match(/declare module "[a-z]+"/gu)).toStrictEqual(['declare module "first"', 'declare module "second"']);
    });
});

describe("merged declarations", () => {
    it("exports a name that only the later declaration exports", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "a.d.ts": "interface Stuff { id: string }\nexport declare const Stuff: Stuff;\nexport {};",
            "index.d.ts": "export { Stuff } from './a';",
        });

        expect(
            typeCheck({ "consumer.ts": "import { Stuff } from './index';\nconst typed: Stuff = Stuff;\nexport const id: string = typed.id;" }),
        ).toStrictEqual([]);
    });

    it("keeps the default export of a later declaration", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "index.d.ts": "interface Widget { id: string }\nexport default class Widget { size: number }",
        });

        expect(
            typeCheck({
                "consumer.ts":
                    "import Widget from './index';\nconst widget: Widget = new Widget();\nexport const values: [string, number] = [widget.id, widget.size];",
            }),
        ).toStrictEqual([]);
    });

    it("exports once when every merged declaration is exported", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "index.d.ts":
                "export declare function read(path: string): string;\nexport declare function read(fd: number): number;\nexport declare namespace read { const size: 1 }",
        });

        expect(
            typeCheck({ "consumer.ts": "import { read } from './index';\nexport const values: [string, number, 1] = [read('a'), read(1), read.size];" }),
        ).toStrictEqual([]);
    });
});

describe("declaration maps", () => {
    it.each(["tsc", "oxc"] as const)("map the binding of a default-exported expression back to its source (%s)", async (generator) => {
        expect.assertions(1);

        const { assets, code } = await build(
            { "index.ts": "const value: number = 1\n\n\nexport default (value + 1) as number" },
            { plugin: { generator, sourcemap: true } },
        );

        const lines = code.split("\n");
        const line = lines.findIndex((text) => text.startsWith("declare const _default"));
        const consumer = new SourceMapConsumer(JSON.parse(assets["index.d.ts.map"]) as EncodedSourceMap);

        expect(consumer.originalPositionFor({ column: lines[line].indexOf("_default"), line: line + 1 }).line).toBe(4);
    });
});

describe("an `export =` next to a global augmentation", () => {
    it("adds no `export {}`, as the assignment already makes the file a module", async () => {
        expect.assertions(2);

        const { code } = await build(
            { "index.d.ts": "declare const main: 1;\ndeclare global { interface Window { a: 1 } }\nexport default main;" },
            { plugin: { cjsDefault: true } },
        );

        expect(code).toContain("export = main;");
        expect(code).not.toContain("export {};");
    });
});

describe("reference path directives", () => {
    it.each([
        ["after another attribute", '/// <reference preserve="true" path="./globals.d.ts" />'],
        ["with spaces around `=`", '/// <reference path = "./globals.d.ts" />'],
    ])("inline a global script written %s", async (_, directive) => {
        expect.assertions(2);

        const { code, typeCheck } = await build({
            "globals.d.ts": "declare const __VERSION__: '1';",
            "index.d.ts": `${directive}\nexport declare const version: typeof __VERSION__;`,
        });

        expect(code).not.toContain("globals.d.ts");
        expect(typeCheck()).toStrictEqual([]);
    });
});
