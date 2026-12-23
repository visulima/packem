import { writeFileSync } from "node:fs";
import path from "node:path";

import type { RollupCache } from "rollup";
import { rollup } from "rollup";
import { afterAll, describe, expect, it } from "vitest";

import { dts } from "../src/index.js";
import { build, createProject, removeProjects } from "./declaration-output-utils";

afterAll(removeProjects);

const FOO = "export interface Foo { outer: 1 }";

describe("a qualified reference the bundler shortens to a bare name", () => {
    // The bundler turns `o.Foo` into `Foo`, which every kind of name in scope can then hide.
    it.each(["tsc", "oxc"] as const)("is not hidden by a member or type parameter of that name (%s)", async (generator) => {
        expect.assertions(1);

        const { typeCheck } = await build(
            {
                "index.ts": [
                    "import * as types from './types';",
                    "export namespace Api { export interface Options { inner: 1 } export interface Req { raw: types.Options; own: Options } }",
                    "export class Store<Options> { constructor(public o: Options, public t: types.Options) {} }",
                ].join("\n"),
                "types.ts": "export interface Options { outer: 1 }",
            },
            { plugin: { generator } },
        );

        expect(
            typeCheck({
                "consumer.ts": [
                    "import { Api, Store } from './index';",
                    "export const req: Api.Req = { raw: { outer: 1 }, own: { inner: 1 } };",
                    "export const store = new Store<2>(2, { outer: 1 });",
                ].join("\n"),
            }),
        ).toStrictEqual([]);
    });

    it.each([
        ["an `infer` name", "export type R<T> = T extends { s: infer Foo } ? [Foo, o.Foo] : never;", "export const r: R<{ s: 2 }> = [2, { outer: 1 }];", "R"],
        ["a mapped type key", "export type R<T> = { [Foo in keyof T]: o.Foo };", "export const r: R<{ a: 2 }> = { a: { outer: 1 } };", "R"],
        ["an interface type parameter", "export interface R<Foo> { f: o.Foo; g: Foo }", "export const r: R<2> = { f: { outer: 1 }, g: 2 };", "R"],
        ["a method type parameter", "export interface R { m<Foo>(x: Foo): o.Foo }", "declare const m: R;\nexport const r: 1 = m.m(2).outer;", "R"],
        [
            "a namespace member, in heritage",
            "export declare namespace M { interface Foo { inner: 1 } interface R extends o.Foo {} class C implements o.Foo { outer: 1 } }",
            "export const r: M.R = { outer: 1 };",
            "M",
        ],
    ])("is not hidden by %s", async (_, declaration, use, name) => {
        expect.assertions(1);

        const { typeCheck } = await build({ "index.d.ts": `import * as o from './o';\n${declaration}`, "o.d.ts": FOO });

        expect(typeCheck({ "consumer.ts": `import type { ${name} } from './index';\n${use}` })).toStrictEqual([]);
    });

    it.each([
        [
            "the file itself",
            { "index.d.ts": "import * as o from './index.js';\nexport interface Foo { outer: 1 }\nexport interface R<Foo> { f: o.Foo; g: Foo }" },
        ],
        [
            "a namespace re-export",
            {
                "barrel.d.ts": "export * as o from './o';",
                "index.d.ts": "import { o } from './barrel';\nexport interface R<Foo> { f: o.Foo; g: Foo }",
                "o.d.ts": FOO,
            },
        ],
    ])("is not hidden when the namespace is %s", async (_, files) => {
        expect.assertions(1);

        const { typeCheck } = await build(files);

        expect(typeCheck({ "consumer.ts": "import type { R } from './index';\nexport const r: R<2> = { f: { outer: 1 }, g: 2 };" })).toStrictEqual([]);
    });

    it("is not hidden when the target sits in a shared chunk", async () => {
        expect.assertions(1);

        const { typeCheck } = await build(
            {
                "a.d.ts": "import * as o from './o';\nexport interface A<Foo> { f: o.Foo; g: Foo }",
                "b.d.ts": "import * as o from './o';\nexport interface B<Foo> { f: o.Foo; g: Foo }",
                "o.d.ts": FOO,
            },
            { entries: ["a.d.ts", "b.d.ts"] },
        );

        expect(
            typeCheck({
                "consumer.ts": [
                    "import type { A } from './a';",
                    "import type { B } from './b';",
                    "export const a: A<2> = { f: { outer: 1 }, g: 2 };",
                    "export const b: B<2> = { f: { outer: 1 }, g: 2 };",
                ].join("\n"),
            }),
        ).toStrictEqual([]);
    });
});

describe("a use of an alias declared in a namespace", () => {
    const INNER = "namespace Inner { interface Foo { inner: 1 } interface U { a: Alias; b: Foo } }";

    it.each([
        [
            "a type parameter",
            "export declare namespace N { export import Alias = o.Foo; interface Box<Foo> { a: Alias; b: Foo } }",
            "import type { N } from './index';\nexport const b: N.Box<2> = { a: { outer: 1 }, b: 2 };",
        ],
        [
            "a type parameter in another block",
            "export declare namespace N { export import Alias = o.Foo; }\nexport declare namespace N { interface Box<Foo> { a: Alias; b: Foo } }",
            "import type { N } from './index';\nexport const b: N.Box<2> = { a: { outer: 1 }, b: 2 };",
        ],
        [
            "a member",
            "export declare namespace N { export import Alias = o.Foo; interface Foo { inner: 1 } interface U { a: Alias; b: Foo } }",
            "import type { N } from './index';\nexport const u: N.U = { a: { outer: 1 }, b: { inner: 1 } };\nexport const a: N.Alias = { outer: 1 };",
        ],
        [
            "a member of a nested namespace",
            `export declare namespace N { export import Alias = o.Foo; ${INNER} }`,
            "import type { N } from './index';\nexport const u: N.Inner.U = { a: { outer: 1 }, b: { inner: 1 } };\nexport const a: N.Alias = { outer: 1 };",
        ],
        [
            "a type parameter, through a chain of private aliases",
            "export declare namespace N { import First = o.Foo; import Second = First; export interface Box<Foo> { a: Second; b: Foo } }",
            "import type { N } from './index';\nexport const b: N.Box<2> = { a: { outer: 1 }, b: 2 };",
        ],
        [
            "a type parameter, with the alias qualified further",
            "export declare namespace N { import D = o.Deep; export interface Box<Deep> { a: D.Inner; b: Deep } }",
            "import type { N } from './index';\nexport const b: N.Box<2> = { a: { deep: 1 }, b: 2 };",
        ],
    ])("is not hidden by %s", async (_, declaration, consumer) => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "index.d.ts": `import * as o from './o';\n${declaration}`,
            "o.d.ts": `${FOO}\nexport declare namespace Deep { interface Inner { deep: 1 } }`,
        });

        expect(typeCheck({ "consumer.ts": consumer })).toStrictEqual([]);
    });
});

describe("a private alias that an export list names", () => {
    it("is exported as what it stands for", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "index.d.ts": "import * as o from './o';\nexport declare namespace N { import w = o.value; export { w as listed }; }",
            "o.d.ts": "export declare const value: 2;",
        });

        expect(typeCheck({ "consumer.ts": "import { N } from './index';\nexport const listed: 2 = N.listed;" })).toStrictEqual([]);
    });
});

describe("a member of `declare global`", () => {
    it.each([
        [
            "in heritage",
            {
                "index.d.ts": "import type { Foo as MyFoo } from './o';\nexport type { MyFoo };\ndeclare global { interface Foo extends MyFoo { glob: 1 } }",
                "o.d.ts": FOO,
            },
            "import './index';\nexport const value: Foo = { outer: 1, glob: 1 };",
        ],
        [
            "under `typeof`",
            {
                "index.d.ts": "import { app as myApp } from './o';\nexport { myApp };\ndeclare global { var app: typeof myApp; }",
                "o.d.ts": "export declare const app: 1;",
            },
            "import './index';\nexport const value: 1 = app;",
        ],
        [
            "from another file's block",
            {
                "a.d.ts": "export {};\ndeclare global { interface Foo { glob: 1 } }",
                "index.d.ts":
                    "import type { Foo as MyFoo } from './o';\nexport type { MyFoo };\nexport * from './a';\ndeclare global { interface Bar extends MyFoo { bar: 1 } }",
                "o.d.ts": FOO,
            },
            "import './index';\nexport const value: Bar = { outer: 1, bar: 1 };",
        ],
    ])("hides an outer declaration of the same name %s", async (_, files, consumer) => {
        expect.assertions(1);

        const { typeCheck } = await build(files);

        expect(typeCheck({ "consumer.ts": consumer })).toStrictEqual([]);
    });
});

describe("generating the same bundle with other names", () => {
    it("takes nothing over from the generation before", async () => {
        expect.assertions(3);

        const consumers = { "consumer.ts": "import { N } from './index';\nexport const values: [1, 1] = [N.x, N.Alias];" };
        const { regenerate, typeCheck } = await build({
            "index.d.ts": [
                "import * as o from './o';",
                "export { value as other } from './other';",
                "export declare namespace N { export import Alias = o.value; export const x: typeof Alias; }",
            ].join("\n"),
            "o.d.ts": "export declare const value: 1;",
            // Bundled together, one of the two `value`s is renamed; with preserved modules neither is.
            "other.d.ts": "export declare const value: 2;",
        });

        expect(typeCheck(consumers)).toStrictEqual([]);

        const preserved = await regenerate({ preserveModules: true });

        expect(preserved.typeCheck(consumers)).toStrictEqual([]);

        const bundled = await regenerate();

        expect(bundled.typeCheck(consumers)).toStrictEqual([]);
    });
});

describe("an exported alias whose target ends up imported", () => {
    it("is re-exported, as an import of a constant cannot be aliased with `import =`", async () => {
        expect.assertions(1);

        const entry = "import * as o from './o';\nexport declare namespace N { export import Alias = o.value; export const x: typeof Alias; }";
        // Both entries use `o.d.ts`, so it gets a chunk of its own.
        const { typeCheck } = await build({ "a.d.ts": entry, "b.d.ts": entry, "o.d.ts": "export declare const value: 1;" }, { entries: ["a.d.ts", "b.d.ts"] });

        expect(typeCheck({ "consumer.ts": "import { N } from './a';\nexport const values: [1, 1] = [N.x, N.Alias];" })).toStrictEqual([]);
    });
});

describe("`infer` in a conditional type nested in an `extends` clause", () => {
    it("does not bind the name in the outer true branch", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "index.d.ts": "import type { U } from './o';\nexport type R<T> = T extends (T extends infer U ? U : never) ? U : never;",
            "o.d.ts": "export interface U { outer: 1 }",
        });

        expect(typeCheck({ "consumer.ts": "import type { R } from './index';\nexport const value: R<2> = { outer: 1 };" })).toStrictEqual([]);
    });
});

describe("references in an enum member initializer", () => {
    it("are followed through any expression, past siblings of the same name", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "a.d.ts": [
                "declare enum Flag { X = 1, Y = 2 }",
                "declare const Z = 3;",
                "export declare enum Both { A = Flag.X | Flag.Y, B = Z }",
                "export declare enum Own { Z = 4, H = Z << 1 }",
                "export {};",
            ].join("\n"),
            "index.d.ts": "export { Both, Own } from './a';",
        });

        expect(
            typeCheck({
                "consumer.ts": "import { Both, Own } from './index';\nexport const values: [Both.A, Both.B, Own.H] = [3, 3, 8];",
            }),
        ).toStrictEqual([]);
    });

    it("are not hidden by a member of the enum", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "c.d.ts": "export declare enum Color { Red = 7 }",
            "index.d.ts": "import { Color as C } from './c';\nexport { C };\nexport declare enum E { Color = 1, X = C.Red }",
        });

        expect(typeCheck({ "consumer.ts": "import { E } from './index';\nexport const value: 7 = E.X;" })).toStrictEqual([]);
    });
});

describe("a dotted namespace that continues an earlier one", () => {
    it("keeps its whole name", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "index.d.ts": "export declare namespace A { const a: 1 }\nexport declare namespace A.B { const b: 2 }",
        });

        expect(typeCheck({ "consumer.ts": "import { A } from './index';\nexport const values: [1, 2] = [A.a, A.B.b];" })).toStrictEqual([]);
    });
});

describe("private members of a namespace with a rewritten alias", () => {
    it("stay private", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "index.d.ts": [
                "import * as o from './o';",
                "export declare namespace Listed { import w = o.value; export { w as listed }; interface Hidden { h: 1 } }",
                "export declare namespace Marked { export {}; export import A = o.value; interface Hidden { h: 1 } }",
            ].join("\n"),
            "o.d.ts": "export declare const value: 2;",
        });

        expect(
            typeCheck({
                "consumer.ts": [
                    "import { Listed, Marked } from './index';",
                    "export const values: [2, 2] = [Listed.listed, Marked.A];",
                    "// @ts-expect-error",
                    "export let listed: Listed.Hidden;",
                    "// @ts-expect-error",
                    "export let marked: Marked.Hidden;",
                ].join("\n"),
            }),
        ).toStrictEqual([]);
    });
});

describe("an alias whose target is declared by an enclosing namespace", () => {
    const INNER = "namespace Models { interface User { inner: 1 } }";

    it.each([
        ["private", "import User = Models.User;"],
        ["exported", "export import User = Models.User;"],
    ])("keeps meaning that one, not the outer of the same name (%s)", async (_, alias) => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "index.d.ts": [
                "export declare namespace Models { interface User { outer: 1 } }",
                `export declare namespace Api { ${INNER} namespace Routes { ${alias} interface R { u: User } } }`,
            ].join("\n"),
        });

        expect(typeCheck({ "consumer.ts": "import { Api } from './index';\nexport const r: Api.Routes.R = { u: { inner: 1 } };" })).toStrictEqual([]);
    });

    it("can be reached through an alias of the enclosing namespace", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "index.d.ts": [
                "export declare namespace L { namespace Ns { interface Foo { ns: 1 } } }",
                "export declare namespace N { import A = L.Ns; namespace In { import B = A.Foo; interface U { a: B } } }",
            ].join("\n"),
        });

        expect(typeCheck({ "consumer.ts": "import { N } from './index';\nexport const u: N.In.U = { a: { ns: 1 } };" })).toStrictEqual([]);
    });
});

describe("a private alias", () => {
    it("is not seen by the other blocks of its namespace", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "index.d.ts": [
                "export declare namespace L { interface Bar { bar: 1 } }",
                "export interface Foo { top: 1 }",
                "export declare namespace N { import Foo = L.Bar; interface A { a: Foo } }",
                "export declare namespace N { interface B { b: Foo } }",
            ].join("\n"),
        });

        expect(
            typeCheck({
                "consumer.ts": "import { N } from './index';\nexport const a: N.A = { a: { bar: 1 } };\nexport const b: N.B = { b: { top: 1 } };",
            }),
        ).toStrictEqual([]);
    });
});

describe("an alias of a global", () => {
    it("is not expanded where a namespace of that name hides the global", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "index.d.ts":
                "export declare namespace N { import F = Intl.NumberFormat; namespace In { namespace Intl { type NumberFormat = 0 } interface A { a: F } } }",
        });

        expect(
            typeCheck({ "consumer.ts": "import { N } from './index';\ndeclare const a: N.In.A;\nexport const text: string = a.a.format(1);" }),
        ).toStrictEqual([]);
    });
});

describe("an alias that lacks a meaning", () => {
    const L = "declare namespace L { interface Foo { l: 1 } const val: 9 }";

    it.each([
        ["a type", "export declare const Foo: 7;", "import Foo = L.Foo; const q: typeof Foo; const p: Foo;", "const a: 7 = N.q;\nexport const b: 1 = N.p.l;"],
        ["a value", "export interface val { t: 1 }", "import val = L.val; const q: typeof val; const p: val;", "const a: 9 = N.q;\nexport const b: 1 = N.p.t;"],
    ])("leaves the other meaning of its name to the outer declaration (only %s)", async (_, outer, body, check) => {
        expect.assertions(1);

        const { typeCheck } = await build({ "index.d.ts": `${L}\n${outer}\nexport declare namespace N { ${body} }` });

        expect(typeCheck({ "consumer.ts": `import { N } from './index';\nexport ${check}` })).toStrictEqual([]);
    });

    it.each([
        ["first", "export { Foo as Other } from './other';", ""],
        ["last", "", "export { Foo as Other } from './other';"],
    ])("lets a rename of that outer declaration reach the reference, bundled %s", async (_, before, after) => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "index.d.ts": [before, L, "export declare const Foo: 7;", "export declare namespace N { import Foo = L.Foo; const q: typeof Foo; }", after].join(
                "\n",
            ),
            "other.d.ts": "export declare const Foo: 'other';",
        });

        expect(typeCheck({ "consumer.ts": "import { N } from './index';\nexport const q: 7 = N.q;" })).toStrictEqual([]);
    });
});

describe("an alias of another file's declaration that lacks a meaning", () => {
    const FILES = { "l.d.ts": "export interface Foo { l: 1 }\nexport declare const val: 9;" };
    const STAR = "import * as L from './l';";
    const OUTER = "export declare const Foo: 7;";
    const NAMESPACE = "export declare namespace N { import Foo = L.Foo; const q: typeof Foo; const p: Foo; }";
    const CONSUMER = "import { N } from './index';\nexport const q: 7 = N.q;\nexport const p: 1 = N.p.l;";

    it.each<[string, Record<string, string>]>([
        ["the file's own", { "index.d.ts": [STAR, OUTER, NAMESPACE].join("\n") }],
        ["one next to an alias of a required module", { "index.d.ts": ["import L = require('./l');", OUTER, NAMESPACE].join("\n") }],
        ["an imported one", { "f.d.ts": OUTER, "index.d.ts": [STAR, "import { Foo } from './f';", NAMESPACE].join("\n") }],
        [
            "a renamed one",
            {
                "index.d.ts": [STAR, "declare const Foo: 7;", NAMESPACE, "export { Foo as Mine };\nexport { Foo } from './other';"].join("\n"),
                "other.d.ts": "export declare const Foo: 'other';",
            },
        ],
        ["one next to an exported alias", { "index.d.ts": [STAR, OUTER, NAMESPACE.replace("import Foo", "export import Foo")].join("\n") }],
        ["one next to an alias of an alias", { "index.d.ts": [STAR, OUTER, NAMESPACE.replace("import Foo = L", "import A = L; import Foo = A")].join("\n") }],
        ["a member it merges with", { "index.d.ts": [STAR, "export declare const Foo: 8;", NAMESPACE.replace("L.Foo;", "L.Foo; const Foo: 7;")].join("\n") }],
        [
            "one hidden by an alias that goes through other files",
            {
                "a.d.ts": "export * as ns from './b';",
                "b.d.ts": "import { Foo } from './l';\nexport { Foo };",
                "index.d.ts": ["import { ns } from './a';", OUTER, NAMESPACE.replace("L.Foo", "ns.Foo")].join("\n"),
            },
        ],
        [
            "one in a file the other imports from",
            {
                "index.d.ts": [STAR, OUTER, NAMESPACE].join("\n"),
                "l.d.ts": `import * as I from './index';\n${FILES["l.d.ts"]}\nexport type Back = typeof I.Foo;`,
            },
        ],
    ])("leaves that meaning to the outer declaration (%s)", async (_, files) => {
        expect.assertions(2);

        const { regenerate, typeCheck } = await build({ ...FILES, ...files });

        expect(typeCheck({ "consumer.ts": CONSUMER })).toStrictEqual([]);

        // Kept apart, the alias's target is an import of the chunk.
        const separate = await regenerate({ preserveModules: true });

        expect(separate.typeCheck({ "consumer.ts": CONSUMER })).toStrictEqual([]);
    });

    it.each([
        ["another block of the namespace", "export declare namespace N { const Foo: 7 }\n", "N"],
        ["an enclosing namespace", "", "O.N"],
    ])("leaves it to a declaration of %s before a renamed one of the file", async (_, block, name) => {
        expect.assertions(1);

        const body = `${block}${NAMESPACE}`;
        const { typeCheck } = await build({
            ...FILES,
            "index.d.ts": [
                STAR,
                "declare const Foo: 'mine';",
                name === "N" ? body : `export declare namespace O { const Foo: 7; ${body.replace("export declare ", "")} }`,
                "export { Foo as Mine };\nexport { Foo } from './other';",
            ].join("\n"),
            "other.d.ts": "export declare const Foo: 'other';",
        });

        expect(
            typeCheck({
                "consumer.ts": `import { ${name[0]}, Mine } from './index';\nexport const q: 7 = ${name}.q;\nexport const p: 1 = ${name}.p.l;\nexport const m: 'mine' = Mine;`,
            }),
        ).toStrictEqual([]);
    });

    it.each([
        ["an import", "import * as L from './l';\nexport default L;", "import Ns from './d';", "Ns.Foo"],
        ["an assigned import", "import * as L from './l';\nexport = L;", "import Ns = require('./d');", "Ns.Foo"],
        ["a declaration", "export default interface Foo { l: 1 }", "import * as B from './b';", "B.Foo"],
    ])("leaves it to a renamed declaration when the alias goes through a default export (%s)", async (_, target, statement, reference) => {
        expect.assertions(1);

        const { typeCheck } = await build({
            ...FILES,
            "b.d.ts": "export { default as Foo } from './d';",
            "d.d.ts": target,
            "index.d.ts": [
                statement,
                "declare const Foo: 7;",
                NAMESPACE.replace("L.Foo", reference),
                "export { Foo as Mine };\nexport { Foo } from './other';",
            ].join("\n"),
            "other.d.ts": "export declare const Foo: 'other';",
        });

        expect(typeCheck({ "consumer.ts": CONSUMER })).toStrictEqual([]);
    });

    it("keeps a type of another block next to an exported alias without one", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "index.d.ts": [
                "import * as L from './l';",
                "export interface Foo { top: 1 }",
                "export declare namespace N { export import Foo = L.Foo; }",
                "export declare namespace N { export interface Foo { inner: 1 } export interface A { a: Foo } }",
            ].join("\n"),
            "l.d.ts": "export declare namespace Foo { const deep: 5 }",
        });

        expect(typeCheck({ "consumer.ts": "import { N } from './index';\nexport const a: N.A = { a: { inner: 1 } };" })).toStrictEqual([]);
    });

    it("leaves it to a declaration of an enclosing namespace", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({
            ...FILES,
            "index.d.ts": `${STAR}\nexport declare namespace O { const Foo: 7; ${NAMESPACE.replace("export declare ", "")} }`,
        });

        expect(typeCheck({ "consumer.ts": "import { O } from './index';\nexport const q: 7 = O.N.q;\nexport const p: 1 = O.N.p.l;" })).toStrictEqual([]);
    });

    it("keeps the outer declaration when the alias is of an external module, whose declarations are not known", async () => {
        expect.assertions(1);

        const { typeCheck } = await build(
            {
                "f.d.ts": OUTER,
                "index.d.ts": ["import * as L from 'external-package';", "import { Foo } from './f';", NAMESPACE].join("\n"),
                "node_modules/external-package/index.d.ts": FILES["l.d.ts"],
            },
            { external: ["external-package"] },
        );

        expect(typeCheck({ "consumer.ts": CONSUMER })).toStrictEqual([]);
    });

    it("gets back every meaning when a rebuild makes its target unknown", async () => {
        expect.assertions(2);

        const directory = createProject({ ...FILES, "index.d.ts": [STAR, OUTER, NAMESPACE].join("\n") });
        let plugins = dts({ cwd: directory, dtsInput: true });
        const generate = async (cache?: RollupCache) => {
            const bundle = await rollup({ cache, external: ["external-package"], input: path.join(directory, "index.d.ts"), plugins });
            const { output } = await bundle.generate({});

            return { cache: bundle.cache, code: output[0].code };
        };
        const first = await generate();

        writeFileSync(path.join(directory, "l.d.ts"), "export { Foo, val } from 'external-package';");

        // The importer did not change, so the bundler does not transform it again.
        const rebuilt = await generate(first.cache);

        plugins = dts({ cwd: directory, dtsInput: true });

        const clean = await generate();

        expect(rebuilt.code).not.toBe(first.code);
        expect(rebuilt.code).toBe(clean.code);
    });

    it("still serves the meaning it has", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({
            ...FILES,
            "index.d.ts": `${STAR}\nexport interface Foo { top: 1 }\nexport declare namespace N { import Foo = L.Foo; const p: Foo; }`,
        });

        expect(typeCheck({ "consumer.ts": "import { N } from './index';\nexport const p: 1 = N.p.l;" })).toStrictEqual([]);
    });
});

describe("a use of a member through an alias of an outer namespace", () => {
    it.each([
        ["in a type", "interface U { a: A.Foo }", "export const u: N.In.U = { a: { outer: 1 } };"],
        ["in a heritage clause", "interface U extends A.Foo {}", "export const u: N.In.U = { outer: 1 };"],
    ])("is not hidden by a nested namespace of that name (%s)", async (_, use, check) => {
        expect.assertions(1);

        const { regenerate } = await build({
            "index.d.ts": `import { Ns } from './o';\nexport declare namespace N { import A = Ns; namespace In { namespace Ns { interface Foo { inner: 1 } } ${use} } }`,
            "o.d.ts": "export declare namespace Ns { interface Foo { outer: 1 } }",
        });
        // Kept apart, the namespace stays an import of the chunk, which `import x = y` cannot name.
        const { typeCheck } = await regenerate({ preserveModules: true });

        expect(typeCheck({ "consumer.ts": `import { N } from './index';\n${check}` })).toStrictEqual([]);
    });
});

describe("a renamed type and value of one name", () => {
    const HIDING = "export declare namespace N { interface Foo { inner: 1 } interface R { a: import('./index').Foo } }";
    const CONSUMER =
        "import { Foo, N } from './index';\nexport const t: Foo = { outer: 1 };\nexport const v: 7 = Foo;\nexport const r: N.R = { a: { outer: 1 } };";

    it.each([
        ["a constant after the interface", "export interface Foo { outer: 1 }\nexport declare const Foo: 7;"],
        ["a constant before the interface", "export declare const Foo: 7;\nexport interface Foo { outer: 1 }"],
        ["a value exported under the type's name", "export interface Foo { outer: 1 }\ndeclare const impl: 7;\nexport { impl as Foo };"],
    ])("keeps both (%s)", async (_, declarations) => {
        expect.assertions(1);

        const { typeCheck } = await build({ "index.d.ts": `${declarations}\n${HIDING}` });

        expect(typeCheck({ "consumer.ts": CONSUMER })).toStrictEqual([]);
    });
});

describe("`typeof` of a global next to an imported type of its name", () => {
    const TYPES = "export interface console { mine: 1 }";
    const HIDING = "export declare namespace N { interface console { inner: 1 } interface R { a: types.console } }";
    const CONSUMER = "import { a, N } from './index';\nexport const log: (message: string) => void = a.log;\nexport const r: N.R = { a: { mine: 1 } };";

    it.each([
        ["a constant", "export declare const a: typeof console;"],
        ["a merged declaration", "export interface a { extra?: 1 }\nexport declare const a: typeof console;"],
    ])("keeps naming the global when the import is renamed (%s)", async (_, declaration) => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "index.d.ts": `import type { console } from './types';\nimport * as types from './types';\n${declaration}\nexport declare const b: console;\n${HIDING}`,
            "types.d.ts": TYPES,
        });

        expect(typeCheck({ "consumer.ts": CONSUMER })).toStrictEqual([]);
    });
});
