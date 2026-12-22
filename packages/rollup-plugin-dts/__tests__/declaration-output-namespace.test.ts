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
