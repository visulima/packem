import { afterAll, describe, expect, it } from "vitest";

import { build, removeProjects } from "./declaration-output-utils";

afterAll(removeProjects);

const THING_CONSUMER = [
    "import { Thing } from './resource';",
    "const thing: Thing = Thing.make('a');",
    "export const id: string = thing.id;",
].join("\n");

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
            "index.d.ts": [
                "import { create } from './impl';",
                "export type List = number[];",
                "export { create, create as List };",
            ].join("\n"),
        });

        expect(
            typeCheck({
                "consumer.ts": "import { create, List } from './index';\nexport const lists: List[] = [List(1), create(2)];",
            }),
        ).toStrictEqual([]);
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

        expect(typeCheck({ "consumer.ts": "import { box, total } from './index';\nexport const values: [string, number] = [box.value.id, total];" })).toStrictEqual([]);
    });

    it("come through `export * from`", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({ "index.d.ts": "export * from './model';", "model.d.ts": MODEL });

        expect(typeCheck({ "consumer.ts": "import type { Box, Item } from './index';\nexport let box: Box<Item>;" })).toStrictEqual([]);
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

        expect(code).not.toMatch(/export \{[^}]*\bItem\b/u);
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

        expect(code.trim()).toMatch(/^export type \* from ["']some-package["'];$/u);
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
