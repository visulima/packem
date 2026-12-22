import path from "node:path";

import type { OutputOptions } from "rolldown";
import { rolldown } from "rolldown";
import { afterAll, describe, expect, it } from "vitest";

import { dts } from "../src/index.js";
import { createProject, removeProjects } from "./declaration-output-utils";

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
