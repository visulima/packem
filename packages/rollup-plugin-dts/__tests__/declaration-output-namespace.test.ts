import { afterAll, describe, expect, it } from "vitest";

import { build, removeProjects } from "./declaration-output-utils";

const RE_DOC_BEFORE_EXPORT = /\/\*\* Documented\. \*\/\s*export const y/u;
const RESPONSE = "export interface Response { status: number }";

/** `Equal<A, B>` only holds when both types are the same, so a silently wrong reference fails the check. */
const EQUAL = "type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;\n";

afterAll(removeProjects);

describe("names declared inside a namespace", () => {
    it("do not capture an outer import of the same name", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "dep.d.ts": RESPONSE,
            "index.d.ts": [
                "import type { Response as ResponseData } from './dep';",
                "export declare namespace CreateOne { interface Response { data: ResponseData } }",
                "export declare namespace A { namespace B { interface Response { data: ResponseData } } }",
                "export declare namespace C.Inner { interface Response { data: ResponseData } }",
                "export declare namespace D { export type Response = ResponseData }",
            ].join("\n"),
        });

        expect(
            typeCheck({
                "consumer.ts": [
                    "import type { A, C, CreateOne, D } from './index';",
                    EQUAL,
                    "type Status = { status: number };",
                    "export const checks: [",
                    "    Equal<CreateOne.Response['data']['status'], number>,",
                    "    Equal<A.B.Response['data']['status'], number>,",
                    "    Equal<C.Inner.Response['data']['status'], number>,",
                    "    Equal<keyof D.Response, keyof Status>,",
                    "] = [true, true, true, true];",
                ].join("\n"),
            }),
        ).toStrictEqual([]);
    });

    it("keep referring to the namespace member, not to a top-level declaration of the same name", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "index.d.ts": [
                "export interface Response { outer: 1 }",
                "export declare namespace N { interface Response { inner: 2 } type Picked = Response; }",
                // A value member does not shadow the outer type.
                "export declare namespace M { const Response: number; type Picked = Response; }",
            ].join("\n"),
        });

        expect(
            typeCheck({
                "consumer.ts": [
                    "import type { M, N } from './index';",
                    EQUAL,
                    "export const checks: [Equal<keyof N.Picked, 'inner'>, Equal<keyof M.Picked, 'outer'>] = [true, true];",
                ].join("\n"),
            }),
        ).toStrictEqual([]);
    });

    it("do not let a type parameter capture an outer import", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "dep.d.ts": RESPONSE,
            "index.d.ts": [
                "import type { Response as ResponseData } from './dep';",
                "export declare function read<Response>(data: ResponseData, value: Response): [ResponseData, Response];",
            ].join("\n"),
        });

        expect(
            typeCheck({
                "consumer.ts": ["import { read } from './index';", "export const result: [{ status: number }, boolean] = read({ status: 1 }, true);"].join(
                    "\n",
                ),
            }),
        ).toStrictEqual([]);
    });

    it("limit a type parameter to the declaration that introduces it", async () => {
        expect.assertions(1);

        // Not a global type, so a lost import cannot pass by falling back to one.
        const { typeCheck } = await build({
            "dep.d.ts": "export interface Reply { code: number }",
            "index.d.ts": [
                "import type { Reply } from './dep';",
                "export declare namespace N { interface Box<Reply> { value: Reply } interface Result { data: Reply } }",
            ].join("\n"),
        });

        expect(
            typeCheck({
                "consumer.ts": [
                    "import type { N } from './index';",
                    EQUAL,
                    "export const checks: [Equal<N.Box<1>['value'], 1>, Equal<N.Result['data']['code'], number>] = [true, true];",
                ].join("\n"),
            }),
        ).toStrictEqual([]);
    });
});

describe("self imports inside a namespace", () => {
    it("reach the top-level declaration a member of the same name hides", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "index.d.ts": [
                "declare class Dispatcher { dispatch(): 1 }",
                "declare class Details { readonly value: number }",
                "declare function make<T>(value: T): T;",
                "declare namespace Undici { const Dispatcher: typeof import('./index').Dispatcher; }",
                "declare function deserialize(): unknown;",
                "declare namespace deserialize { var Details: typeof import('./index').Details; }",
                "declare namespace api { const Factory: typeof import('./index').Details; }",
                "declare namespace api { const Details: string; }",
                "declare namespace generic { type Concrete = typeof import('./index').make<string>; function make<T>(value: T): unknown; }",
                "export { api, deserialize, Details, Dispatcher, generic, make, Undici };",
            ].join("\n"),
        });

        expect(
            typeCheck({
                "consumer.ts": [
                    "import { api, deserialize, Details, Dispatcher, generic, Undici } from './index';",
                    EQUAL,
                    "export const dispatched: 1 = new Undici.Dispatcher().dispatch();",
                    "export const checks: [",
                    "    Equal<typeof Undici.Dispatcher, typeof Dispatcher>,",
                    "    Equal<typeof deserialize.Details, typeof Details>,",
                    "    Equal<typeof api.Factory, typeof Details>,",
                    "    Equal<ReturnType<generic.Concrete>, string>,",
                    "] = [true, true, true, true];",
                ].join("\n"),
            }),
        ).toStrictEqual([]);
    });

    it("reach an imported declaration a member of the same name hides", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "dep.d.ts": "export declare class Dispatcher { dispatch(): 1 }",
            "index.d.ts": [
                "import { Dispatcher } from './dep';",
                "declare namespace Undici { const Dispatcher: typeof import('./dep').Dispatcher; }",
                "export { Dispatcher, Undici };",
            ].join("\n"),
        });

        expect(
            typeCheck({
                "consumer.ts": [
                    "import { Dispatcher, Undici } from './index';",
                    EQUAL,
                    "export const check: Equal<typeof Undici.Dispatcher, typeof Dispatcher> = true;",
                ].join("\n"),
            }),
        ).toStrictEqual([]);
    });
});

describe("self imports of inline exports", () => {
    it("keeps the exported name when the declaration has to be renamed", async () => {
        expect.assertions(2);

        const { code, typeCheck } = await build({
            "index.d.ts": [
                "/** Sends things. */",
                "export declare class Dispatcher { dispatch(): 1 }",
                "export declare namespace Undici { const Dispatcher: typeof import('./index').Dispatcher; }",
            ].join("\n"),
        });

        expect(code).toContain("/** Sends things. */");
        expect(
            typeCheck({
                "consumer.ts": [
                    "import { Dispatcher, Undici } from './index';",
                    "export const dispatched: 1 = new Undici.Dispatcher().dispatch();",
                    "export const same: typeof Dispatcher = Undici.Dispatcher;",
                ].join("\n"),
            }),
        ).toStrictEqual([]);
    });
});

describe("import aliases inside a namespace", () => {
    it("keeps the declaration a qualified alias points at", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "dep.d.ts": "export declare namespace Deep { interface X { a: 1 } }",
            "index.d.ts": "import { Deep } from './dep';\nexport declare namespace N { import X = Deep.X; export const x: X; }",
        });

        expect(typeCheck({ "consumer.ts": "import { N } from './index';\nexport const a: 1 = N.x.a;" })).toStrictEqual([]);
    });

    it("keeps the import behind an exported alias", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "dep.d.ts": "export declare const value: 1;\nexport declare const Refs: { Item: 2 };",
            "index.d.ts": [
                "import { value } from './dep';",
                "import * as dep from './dep';",
                "export declare namespace N { export import value2 = value; const y: typeof value; }",
                "export declare namespace M { namespace Internal { export import Refs_ = dep; } }",
                "export declare namespace O { export import Item = dep.Refs; }",
            ].join("\n"),
        });

        expect(
            typeCheck({
                "consumer.ts": [
                    "import { M, N, O } from './index';",
                    "export const values: [1, 1, 1, 2] = [N.value2, N.y, M.Internal.Refs_.value, O.Item.Item];",
                ].join("\n"),
            }),
        ).toStrictEqual([]);
    });

    it("resolves an alias to the member of the namespace before the outer declaration", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "index.d.ts": [
                "export declare enum Refs { Object = 0 }",
                "export declare namespace N { enum Refs { Local = 2 } export import Alias = Refs; }",
            ].join("\n"),
        });

        expect(typeCheck({ "consumer.ts": "import { N } from './index';\nexport const local: N.Alias = N.Alias.Local;" })).toStrictEqual([]);
    });
});

// Mapped keys, `infer` names and parameters belong to the type that binds them, whatever the bundler renames around it.
const BINDERS = [
    "type Key = 1;",
    "declare const options: 1;",
    "export type Copy<T> = { [Key in keyof T]: T[Key] };",
    "export type Wrapped<T> = T extends infer Key ? Array<Key> : never;",
    "export declare function read(options: boolean): typeof options;",
    "export declare const keep: [Key, typeof options];",
    "export {};",
].join("\n");

const OTHER = "export type Key = 'other';\nexport declare const options: 'other';";

const BINDER_CONSUMER = [
    "import type { Copy, Wrapped } from './index';",
    "import { keep, read } from './index';",
    "export const copy: Copy<{ a: 1 }> = { a: 1 };",
    "export const wrapped: Wrapped<2> = [2];",
    "export const flag: boolean = read(true);",
    "export const kept: [1, 1] = keep;",
].join("\n");

describe("names a type binds itself", () => {
    it.each([
        ["first", "export * from './binders';\nexport * from './other';"],
        ["last", "export * from './other';\nexport * from './binders';"],
    ])("are not renamed with an outer declaration of the same name, bundled %s", async (_, index) => {
        expect.assertions(1);

        const { typeCheck } = await build({ "binders.d.ts": BINDERS, "index.d.ts": `${index}\nexport { keep } from './binders';`, "other.d.ts": OTHER });

        expect(typeCheck({ "consumer.ts": BINDER_CONSUMER })).toStrictEqual([]);
    });
});

describe("values referenced by an initializer", () => {
    const consumer = "import { DEFAULT, Flags } from './index';\nexport const values: [0, 0] = [DEFAULT, Flags.A];";
    const source = [
        "declare enum Color { Red = 0 }",
        "export declare const DEFAULT = Color.Red;",
        "export declare enum Flags { A = Color.Red }",
        "export {};",
    ].join("\n");

    it("are kept", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({ "a.d.ts": source, "index.d.ts": "export { DEFAULT, Flags } from './a';" });

        expect(typeCheck({ "consumer.ts": consumer })).toStrictEqual([]);
    });

    it("follow the rename of what they refer to", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "a.d.ts": source,
            "b.d.ts": "export declare enum Color { Blue = 1 }",
            "index.d.ts": "export { DEFAULT, Flags } from './a';\nexport { Color } from './b';",
        });

        expect(typeCheck({ "consumer.ts": consumer })).toStrictEqual([]);
    });
});

describe("outer declarations that nothing hides", () => {
    it("keep their names when a namespace or type parameter elsewhere uses them", async () => {
        expect.assertions(2);

        const { code, typeCheck } = await build({
            "a.d.ts": "export declare enum Color { Red = 0 }\nexport declare const DEFAULT = Color.Red;\nexport interface Size { a: 1 }",
            "b.d.ts": [
                "export interface Outer { a: 1 }",
                "export interface Paint<Color> { color: Color; other: Outer }",
                "export declare namespace Box { interface Size { b: Outer } }",
            ].join("\n"),
            "index.d.ts": "export * from './a';\nexport * from './b';",
        });

        expect(code).not.toContain("$1");
        expect(typeCheck({ "consumer.ts": "import { Color, DEFAULT } from './index';\nexport const value: Color.Red = DEFAULT;" })).toStrictEqual([]);
    });

    it("are not retained for a type parameter of the same name", async () => {
        expect.assertions(2);

        const { code } = await build(
            {
                "dep.d.ts": "export interface Dep { a: 1 }",
                "index.d.ts": [
                    "import type { External } from 'external-package';",
                    "import type { Dep } from './dep';",
                    "interface Unused { x: External }",
                    "export declare function f<Unused>(a: Dep, b: Unused): void;",
                    "export {};",
                ].join("\n"),
            },
            { external: ["external-package"] },
        );

        expect(code).not.toContain("interface Unused");
        expect(code).not.toContain("external-package");
    });
});

describe("generating a bundle twice", () => {
    it("renames a hidden declaration the same way both times", async () => {
        expect.assertions(1);

        const { code, regenerate } = await build({
            "dep.d.ts": "export interface Reply { code: number }",
            "index.d.ts": "import type { Reply as Data } from './dep';\nexport declare namespace N { interface Reply { data: Data } }",
        });

        const again = await regenerate();

        expect(again.chunks.join("\n")).toBe(code);
    });
});

describe("blocks of one namespace", () => {
    // `export {}`, which tsc writes itself, keeps the unmarked members of a block to that block.
    const PRIVATE =
        "export declare namespace N { export {}; interface Options { hidden: 1 } export interface Shared { s: 1 } export interface A { o: Options } }";

    it("see the exported members of each other, not the private ones", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "dep.d.ts": "export interface Options { outer: 1 }\nexport interface Shared { outer: 1 }",
            "index.d.ts": [
                "import type { Options, Shared } from './dep';",
                PRIVATE,
                "export declare namespace N { export interface B { o: Options; s: Shared } }",
            ].join("\n"),
        });

        expect(
            typeCheck({
                "consumer.ts": [
                    "import type { N } from './index';",
                    "export const a: N.A = { o: { hidden: 1 } };",
                    "export const b: N.B = { o: { outer: 1 }, s: { s: 1 } };",
                ].join("\n"),
            }),
        ).toStrictEqual([]);
    });
});

describe("an alias of a declaration inside a namespace", () => {
    const consumer = [
        "import { N } from './index';",
        "export const y: N.Y = { y: { a: 1 }, z: 1 };",
        "export const later: [N.Later, 1, 1] = [{ a: 1 }, N.z, N.K2];",
    ].join("\n");

    it("stays usable by name in every block that sees it", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "index.d.ts": [
                "import type { K } from './k';",
                "import { value } from './k';",
                "import * as O from './k';",
                "export declare namespace N { export import T = K; export import K2 = value; export interface Y { y: T; z: typeof K2 } }",
                "export declare namespace N { export type Later = T; import Private = O.value; export const z: typeof Private; }",
            ].join("\n"),
            "k.d.ts": "export interface K { a: 1 }\nexport declare const value: 1;",
        });

        expect(typeCheck({ "consumer.ts": consumer })).toStrictEqual([]);
    });
});

describe("documentation of members next to a rewritten alias", () => {
    it("stays in front of the `export` they gain", async () => {
        expect.assertions(1);

        const { code } = await build({
            "index.d.ts": "import { value } from './k';\nexport declare namespace N { export import K2 = value; /** Documented. */ const y: 1; }",
            "k.d.ts": "export declare const value: 1;",
        });

        expect(code).toMatch(RE_DOC_BEFORE_EXPORT);
    });
});

describe("a namespace object the bundler generates", () => {
    it("is renamed when a member hides the name it was given", async () => {
        expect.assertions(2);

        // The bundler names the namespace object of `lib.d.ts` after the entry's alias, which `a.d.ts` declares inside `N`.
        const { code, typeCheck } = await build({
            "a.d.ts": "import * as other from './lib';\nexport declare namespace N { namespace source { const own: 1 } export const whole: typeof other; }",
            "index.d.ts": "import * as source from './lib';\nexport * from './a';\nexport declare const direct: typeof source;",
            "lib.d.ts": "export declare const value: 2;",
        });

        expect(code).toContain("declare namespace source$1");
        expect(
            typeCheck({ "consumer.ts": "import { direct, N } from './index';\nexport const values: [2, 2] = [N.whole.value, direct.value];" }),
        ).toStrictEqual([]);
    });
});

describe("a namespace holding only types and unexported imports", () => {
    it.each([
        ["an `import =`", "import T = Dep.Type; interface U { t: T }"],
        ["an `import =` alone", "import T = Dep.Type;"],
        ["an empty export list", "interface U {} export {};"],
    ])("hides no value of its name (%s)", async (_, body) => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "dep.d.ts": "export declare const Value: 7;",
            "index.d.ts": [
                "import { Value as Outer } from './dep';",
                "declare namespace Dep { type Type = 1 }",
                `export declare namespace N { namespace Outer { ${body} } const q: typeof Outer; }`,
            ].join("\n"),
        });

        expect(typeCheck({ "consumer.ts": "import { N } from './index';\nexport const q: 7 = N.q;" })).toStrictEqual([]);
    });
});
