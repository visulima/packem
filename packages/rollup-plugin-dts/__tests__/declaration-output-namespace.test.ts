import { afterAll, describe, expect, it } from "vitest";

import { build, removeProjects } from "./declaration-output-utils";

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
                "consumer.ts": [
                    "import { read } from './index';",
                    "export const result: [{ status: number }, boolean] = read({ status: 1 }, true);",
                ].join("\n"),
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
