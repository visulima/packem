import path from "node:path";

import type { OutputOptions } from "rolldown";
import { rolldown } from "rolldown";
import { afterAll, describe, expect, it } from "vitest";

import { dts } from "../src/index.js";
import { createProject, removeProjects, typeCheckOutput } from "./declaration-output-utils";

const RE_DECLARATION = /\.d\.ts$/u;
const RE_RUNTIME = /rolldown[-/_]runtime|_rolldown\/runtime/u;

afterAll(removeProjects);

const buildWithRolldown = async (files: Record<string, string>, output: OutputOptions = {}) => {
    const directory = createProject(files);
    const bundle = await rolldown({
        external: ["external-package"],
        input: path.join(directory, "index.ts"),
        plugins: [dts({ cwd: directory, generator: "tsc", tsconfig: path.join(directory, "tsconfig.json") }) as never],
    });
    const result = await bundle.generate({ format: "es", ...output });
    const chunks = result.output.filter((entry) => entry.type === "chunk");

    return {
        declarations: chunks.filter((chunk) => RE_DECLARATION.test(chunk.fileName)),
        typeCheck: (consumers: Record<string, string>) =>
            typeCheckOutput(
                path.join(directory, "out"),
                Object.fromEntries(chunks.filter((chunk) => RE_DECLARATION.test(chunk.fileName)).map((chunk) => [chunk.fileName, chunk.code])),
                consumers,
            ),
        fileNames: result.output.map((entry) => entry.fileName),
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
            expect(chunk.code).not.toMatch(/__(?:exportAll|name|reExport)\b/u);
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
