import { afterAll, describe, expect, it } from "vitest";

import createFakeJsPlugin from "../src/fake-js.js";
import { build, removeProjects } from "./declaration-output-utils";

afterAll(removeProjects);

describe("destructured declarations", () => {
    it("exports every name a binding pattern declares", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "index.d.ts": "export declare const [a, b]: [1, 2];\nexport declare const { c, d: e, ...f }: { c: 3; d: 4; g: 5 };",
        });

        expect(
            typeCheck({
                "consumer.ts":
                    "import { a, b, c, e, f } from './index';\nexport const values: [1, 2, 3, 4, { g: 5 }] = [a, b, c, e, f];",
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

        const { code, typeCheck } = await build({
            "a.d.ts": '/// <reference preserve="true" lib="dom" />\nexport interface A { element: HTMLElement }',
            "index.d.ts": "export * from './a';",
        });

        expect(code.startsWith('/// <reference preserve="true" lib="dom" />\n')).toBe(true);
        expect(typeCheck()).toStrictEqual([]);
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
