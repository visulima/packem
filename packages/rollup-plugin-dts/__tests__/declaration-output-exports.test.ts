import type { Plugin } from "rollup";
import { afterAll, describe, expect, it } from "vitest";

import { build, removeProjects } from "./declaration-output-utils";

const RE_FOO_EXPORTED = /export \{[^}]*\bFoo\b/u;
const RE_ITEM_EXPORTED = /export \{[^}]*\bItem\b/u;
const RE_ONLY_TYPE_STAR = /^export type \* from ["']some-package["'];$/u;
const RE_REAL_PACKAGE_IMPORT = /import ["']real-package["'];/u;
const RE_TYPE_ONLY_VALUE_USE = /^TS136[12] /u;
const RE_HTTP_IMPORT = /import ["']node:http["'];/u;
const RE_NODE_BUILTIN = /^node:/u;
const RE_HIDDEN_EXPORTED = /export \{[^}]*\bhidden\b/u;

afterAll(removeProjects);

const THING_CONSUMER = ["import { Thing } from './resource';", "const thing: Thing = Thing.make('a');", "export const id: string = thing.id;"].join("\n");

describe("a value exported under the name of an exported type", () => {
    it.each([
        ["a .d.ts input", "resource.d.ts", "declare const ThingResource: { make: (id: string) => Thing };", undefined],
        ["oxc", "resource.ts", "const ThingResource: { make: (id: string) => Thing } = { make: (id: string): Thing => ({ id }) };", "oxc"],
    ] as const)("keeps both meanings (%s)", async (_, file, value, generator) => {
        expect.assertions(1);

        const { typeCheck } = await build(
            { [file]: ["export interface Thing { readonly id: string }", value, "export { ThingResource as Thing };"].join("\n") },
            { entries: [file], plugin: { generator } },
        );

        expect(typeCheck({ "consumer.ts": THING_CONSUMER })).toStrictEqual([]);
    });

    it("works when the value is imported and keeps its own export", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "impl.d.ts": "export declare function create(size: number): number[];",
            "index.d.ts": ["import { create } from './impl';", "export type List = number[];", "export { create, create as List };"].join("\n"),
        });

        expect(
            typeCheck({
                "consumer.ts": "import { create, List } from './index';\nexport const lists: List[] = [List(1), create(2)];",
            }),
        ).toStrictEqual([]);
    });
});

describe("two files that each declare an interface and a const of one name", () => {
    it.each([
        ["interface first", "interface Stuff { id: string }\nexport declare const Stuff: Stuff;"],
        ["const first", "export declare const Stuff: Stuff;\ninterface Stuff { id: string }"],
        ["destructured const", "interface Stuff { id: string }\nexport declare const { Stuff }: { Stuff: Stuff };"],
        ["destructured const first", "export declare const { Stuff }: { Stuff: Stuff };\ninterface Stuff { id: string }"],
    ])("keep both pairs apart (%s)", async (_, declarations) => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "a.d.ts": declarations,
            "b.d.ts": declarations.replace("id: string", "size: number"),
            "index.d.ts": "export { Stuff } from './a';\nexport { Stuff as Other } from './b';",
        });

        expect(
            typeCheck({
                "consumer.ts": [
                    "import { Stuff, Other } from './index';",
                    "const first: Stuff = Stuff;",
                    "const second: Other = Other;",
                    "export const values: [string, number] = [first.id, second.size];",
                ].join("\n"),
            }),
        ).toStrictEqual([]);
    });
});

describe("a default export of a type-only import", () => {
    it.each([
        ["a local class", "import type { Shape } from './shape';"],
        ["a local class imported with an inline `type`", "import { type Shape } from './shape';"],
    ])("stays type-only for %s", async (_, statement) => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "index.d.ts": `${statement}\nexport default Shape;`,
            "shape.d.ts": "export declare class Shape {}",
        });

        expect(typeCheck({ "consumer.ts": "import Shape from './index';\nexport const shape = new Shape();" })).toStrictEqual([
            expect.stringMatching(RE_TYPE_ONLY_VALUE_USE),
        ]);
    });
});

describe("declarations a .d.ts exports without saying so", () => {
    const MODEL = "type Item = { id: string };\ndeclare const count: number;\nexport type Box<T extends Item> = { value: T };";

    it("can be imported from another file", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "index.d.ts": "import type { Box, count, Item } from './model';\nexport declare const box: Box<Item>;\nexport declare const total: typeof count;",
            "model.d.ts": MODEL,
        });

        expect(
            typeCheck({ "consumer.ts": "import { box, total } from './index';\nexport const values: [string, number] = [box.value.id, total];" }),
        ).toStrictEqual([]);
    });

    // TypeScript passes them on, but they could then collide with a sibling's explicit export and drop it.
    it("are not passed on by `export * from`", async () => {
        expect.assertions(2);

        const { code, typeCheck } = await build({ "index.d.ts": "export * from './model';", "model.d.ts": MODEL });

        expect(code).not.toMatch(RE_ITEM_EXPORTED);
        expect(typeCheck({ "consumer.ts": "import type { Box } from './index';\nexport let box: Box<{ id: string }>;" })).toStrictEqual([]);
    });

    it.each([
        [
            "an explicit export of the same name",
            "export type Options = { a: 1 };",
            "import type { Options } from './index';\nexport const options: Options = { a: 1 };",
        ],
        [
            "a private declaration of the same name",
            "type Options = { a: 1 };\nexport declare function g(options: Options): void;",
            "import { f, g } from './index';\ng({ a: 1 });\nf({ b: 2 });",
        ],
    ])("do not collide with %s in a sibling file", async (_, sibling, consumer) => {
        expect.assertions(2);

        const { typeCheck, warnings } = await build({
            "a.d.ts": sibling,
            "b.d.ts": "type Options = { b: 2 };\nexport declare function f(options: Options): void;",
            "index.d.ts": "export * from './a';\nexport * from './b';",
        });

        expect(warnings).toStrictEqual([]);
        expect(typeCheck({ "consumer.ts": consumer })).toStrictEqual([]);
    });

    it.each([
        ["an `export {}` marker", "export {};"],
        ["an export list", "declare const other: 1;\nexport { other };"],
        ["a default export of a binding", "declare const other: 1;\nexport default other;"],
        // Generators leave the marker out next to these, without meaning to publish private declarations.
        ["a default-exported declaration", "export default function run(): void;"],
    ])("stay private in a file with %s", async (_, statement) => {
        expect.assertions(1);

        const { code } = await build({
            "index.d.ts": `type Item = { id: string };\nexport type Box = { value: Item };\n${statement}`,
        });

        expect(code).not.toMatch(RE_ITEM_EXPORTED);
    });
});

describe("type-only star re-exports of an external module", () => {
    const external = ["some-package"];

    it.each([
        ["written in the re-exported file", "export * from './types';", "export type * from 'some-package';"],
        ["written on the local re-export", "export type * from './types';", "export * from 'some-package';"],
    ])("stay type-only when `type` is %s", async (_, index, types) => {
        expect.assertions(1);

        const { code } = await build({ "index.d.ts": index, "types.d.ts": types }, { external });

        expect(code.trim()).toMatch(RE_ONLY_TYPE_STAR);
    });

    it("export values when one path to the module does", async () => {
        expect.assertions(1);

        const { code } = await build(
            { "index.d.ts": "export * from './types';\nexport * from 'some-package';", "types.d.ts": "export type * from 'some-package';" },
            { external },
        );

        expect(code).not.toContain("export type *");
    });
});

describe("script-style declaration entries", () => {
    const GLOBALS = "/** The version. */\ndeclare const __VERSION__: string;\ninterface Glob { a: 1 }";
    const USE = "export const version: string = __VERSION__;\nexport const glob: Glob = { a: 1 };";

    it.each<[string, Record<string, string>]>([
        ["a declaration file", { "index.d.ts": GLOBALS }],
        ["a source file", { "index.ts": GLOBALS }],
    ])("keep their globals (%s)", async (_, files) => {
        expect.assertions(4);

        const { code, typeCheck, warnings } = await build(files);

        expect(typeCheck({ "consumer.ts": USE })).toStrictEqual([]);
        expect(code).toContain("/** The version. */");
        expect(code).not.toContain("export");
        expect(warnings.filter((warning) => warning.includes("has no import or export"))).toStrictEqual([]);
    });

    it("keep their globals next to a module entry", async () => {
        expect.assertions(1);

        const { typeCheck } = await build(
            { "globals.d.ts": GLOBALS, "index.d.ts": "export interface Glob { mine: 1 }" },
            { entries: ["globals.d.ts", "index.d.ts"] },
        );

        expect(typeCheck({ "consumer.ts": `import type { Glob as Mine } from './index';\nexport const mine: Mine = { mine: 1 };\n${USE}` })).toStrictEqual([]);
    });

    it("keep the modules they declare, which an added export would turn into augmentations", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({ "index.d.ts": `${GLOBALS}\ndeclare module '*.css' { const css: string; export default css; }` });

        expect(typeCheck({ "consumer.ts": `import css from './a.css';\nexport const text: string = css;\n${USE}` })).toStrictEqual([]);
    });

    it("keep the modules they declare when they declare nothing else", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({ "index.d.ts": "declare module '*.css' { const css: string; export default css; }" });

        expect(typeCheck({ "consumer.ts": "import css from './a.css';\nexport const text: string = css;" })).toStrictEqual([]);
    });

    it("stay modules when they use `declare global`, which a script cannot", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({ "index.d.ts": "declare global { interface Window { added: 1 } }" });

        expect(typeCheck({ "consumer.ts": "import './index';\nexport const added: 1 = window.added;" })).toStrictEqual([]);
    });

    it("keep globals that use types of other files", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "index.d.ts": "interface Glob { a: import('./other').Glob }\ndeclare const glob: Glob;",
            "other.d.ts": "export interface Glob { other: 1 }",
        });

        expect(typeCheck({ "consumer.ts": "import './index';\nexport const g: Glob = { a: { other: 1 } };\nexport const o: 1 = glob.a.other;" })).toStrictEqual(
            [],
        );
    });

    it("write the same output when it is generated again, also with source maps", async () => {
        expect.assertions(2);

        const { code, regenerate } = await build({ "index.d.ts": GLOBALS }, { plugin: { sourcemap: true } });
        const { chunks } = await regenerate();

        expect(code).toContain("interface Glob");
        expect(chunks.join("\n")).toBe(code);
    });

    it("warn about globals that cannot be kept", async () => {
        expect.assertions(2);

        const { warnings } = await build({
            "index.d.ts": "interface Glob { a: import('./other').Other }\ndeclare module '*.css' { const css: string; export default css; }",
            "other.d.ts": "export interface Other { b: 1 }",
        });

        expect(warnings).toContainEqual(expect.stringContaining("index.d.ts has no import or export"));
        expect(warnings).toContainEqual(expect.stringContaining("missing from index.d.ts: Glob."));
    });

    it.each([
        ["a module entry", { "index.d.ts": "declare const hidden: 1;\nexport {};" }],
        [
            "a script that is not an entry",
            { "globals.d.ts": "declare const __VERSION__: string;", "index.ts": "import './globals';\nexport const version: string = __VERSION__;" },
        ],
        ["a script entry that only declares modules", { "index.d.ts": "declare module '*.css' { const css: string; export default css; }" }],
    ])("does not warn about %s", async (_, files) => {
        expect.assertions(1);

        const { warnings } = await build(files);

        expect(warnings.filter((warning) => warning.includes("has no import or export"))).toStrictEqual([]);
    });
});

describe("imports of external modules", () => {
    const external = [RE_NODE_BUILTIN, "some-package"];

    it("are removed with the declarations that used them", async () => {
        expect.assertions(2);

        const { code } = await build(
            {
                "index.ts": "import * as mod from './mod';\nexport type A = mod.A;\nexport const b: typeof mod.b = mod.b;",
                "mod.ts":
                    "import * as http from 'node:http';\nexport function foo(): typeof http { return http }\nexport type A = string;\nexport const b: number = 1;",
            },
            { external },
        );

        expect(code).not.toContain("node:http");
        expect(code).toContain("type A$1 = string;");
    });

    it.each(["import 'node:http';", "export {} from 'node:http';"])("stay when a file writes `%s`", async (statement) => {
        expect.assertions(1);

        const { code } = await build(
            {
                "a.ts": `${statement}\nexport const a = 1;`,
                "index.ts": "export * from './a';\nimport * as http from 'node:http';\nexport function foo(): void {}",
            },
            { external },
        );

        expect(code).toMatch(RE_HTTP_IMPORT);
    });
});

describe("a star re-export of a file with implicit exports", () => {
    const IMPLICIT = "type Priv = 1;\nexport type Foo = 'star';\nexport type A = Priv;";

    it.each([
        ["a local declaration", "export interface Foo { local: 1 }"],
        ["a named re-export", "export { Foo } from './b';"],
    ])("is shadowed by %s of the same name", async (_, own) => {
        expect.assertions(2);

        const { typeCheck, warnings } = await build({
            "a.d.ts": IMPLICIT,
            "b.d.ts": "export interface Foo { local: 1 }",
            "index.d.ts": `${own}\nexport * from './a';`,
        });

        expect(warnings).toStrictEqual([]);
        expect(typeCheck({ "consumer.ts": "import type { A, Foo } from './index';\nexport const values: [Foo, A] = [{ local: 1 }, 1];" })).toStrictEqual([]);
    });

    it("is ambiguous like any other when two files export the name", async () => {
        expect.assertions(1);

        const { code } = await build({
            "a.d.ts": IMPLICIT,
            "b.d.ts": "export interface Foo { local: 1 }",
            "index.d.ts": "export * from './a';\nexport * from './b';",
        });

        expect(code).not.toMatch(RE_FOO_EXPORTED);
    });

    it("leaves no trace in declaration maps", async () => {
        expect.assertions(2);

        const { assets } = await build({ "a.d.ts": IMPLICIT, "index.d.ts": "export * from './a';" }, { plugin: { sourcemap: true } });

        expect(Object.keys(assets)).toContain("index.d.ts.map");
        expect(assets["index.d.ts.map"]).not.toContain("dts-explicit");
    });

    it("adds no chunk when modules are preserved", async () => {
        expect.assertions(1);

        const { regenerate } = await build({ "a.d.ts": IMPLICIT, "index.d.ts": "export * from './a';" });
        const { chunks } = await regenerate({ preserveModules: true });

        expect(chunks).toHaveLength(2);
    });
});

describe("a written bare import that another plugin resolves to an external id of its own", () => {
    it("stays", async () => {
        expect.assertions(1);

        const { code } = await build(
            { "index.ts": "import 'alias-package';\nexport const a = 1;" },
            {
                plugins: [
                    {
                        name: "rename-external",
                        resolveId: { handler: (source) => (source === "alias-package" ? { external: true, id: "real-package" } : undefined), order: "pre" },
                    },
                ],
            },
        );

        expect(code).toMatch(RE_REAL_PACKAGE_IMPORT);
    });
});

describe("`export * from` a file whose text another plugin supplies", () => {
    const INDEX = "export * from './a';";
    const IMPLICIT_A = "declare const hidden: 1;\nexport declare const shown: 2;";
    const supply = (hook: "load" | "transform", code: string): Plugin => {
        const handler = (id: string): string | undefined => (id.endsWith("a.d.ts") && !id.startsWith("\0") ? code : undefined);

        return hook === "load" ? { load: handler, name: "supply" } : { name: "supply", transform: (_, id) => handler(id) };
    };

    it.each(["load", "transform"] as const)("passes on the exports the supplied text marks (%s hook)", async (hook) => {
        expect.assertions(2);

        const { code, typeCheck } = await build(
            { "a.d.ts": IMPLICIT_A, "index.d.ts": INDEX },
            { plugins: [supply(hook, `${IMPLICIT_A}\nexport declare const added: 3;`)] },
        );

        expect(code).not.toMatch(RE_HIDDEN_EXPORTED);
        expect(typeCheck({ "consumer.ts": "import { shown, added } from './index';\nexport const values: [2, 3] = [shown, added];" })).toStrictEqual([]);
    });

    it.each(["load", "transform"] as const)("goes by the supplied text for what is implicit (%s hook)", async (hook) => {
        expect.assertions(1);

        const { code } = await build({ "a.d.ts": "export declare const shown: 2;", "index.d.ts": INDEX }, { plugins: [supply(hook, IMPLICIT_A)] });

        expect(code).not.toMatch(RE_HIDDEN_EXPORTED);
    });

    it("bundles the file a resolver chose for the file that stars it", async () => {
        expect.assertions(2);

        const { code, warnings } = await build(
            { "a.d.ts": IMPLICIT_A, "index.d.ts": "export * from './a';" },
            {
                plugins: [
                    {
                        name: "external-unless-from-index",
                        resolveId: (source, importer) => (source.endsWith("a.d.ts") && importer?.startsWith("\0") ? { external: true, id: source } : null),
                    },
                ],
            },
        );

        expect(code).toContain("declare const shown: 2;");
        expect(warnings).toStrictEqual([]);
    });

    it("finishes, without a view, when two files star each other", async () => {
        expect.assertions(2);

        const { typeCheck, warnings } = await build({
            "a.d.ts": "declare const hiddenA: 1;\nexport declare const a: 2;\nexport * from './b';",
            "b.d.ts": "declare const hiddenB: 1;\nexport declare const b: 3;\nexport * from './a';",
            "index.d.ts": "export * from './a';\nexport * from './b';",
        });

        expect(typeCheck({ "consumer.ts": "import { a, b } from './index';\nexport const values: [2, 3] = [a, b];" })).toStrictEqual([]);
        // The bundler names the modules of the circle it warns about.
        expect(warnings.join("\n")).not.toContain("dts-explicit");
    });
});
