import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { TscContext } from "../src/tsc/context.js";
import { createContext } from "../src/tsc/context.js";
import { tscEmit } from "../src/tsc/index.js";

describe("source files shared by the programs of a build", () => {
    let directory: string;
    let context: TscContext;

    const write = async (file: string, code: string): Promise<void> => {
        await mkdir(path.dirname(path.join(directory, file)), { recursive: true });
        await writeFile(path.join(directory, file), code);
    };

    const emit = (file: string, options: { vue?: boolean } = {}): string | undefined => {
        const { code, error } = tscEmit({
            ...options,
            build: false,
            context,
            cwd: directory,
            id: path.join(directory, file),
            incremental: false,
            sourcemap: false,
            tsconfigRaw: { compilerOptions: { module: "ESNext", moduleResolution: "Bundler", strict: true, target: "ESNext", types: [] } },
        });

        expect(error).toBeUndefined();

        return code;
    };

    const sourceFiles = (file: string): unknown[] => context.programs.map((program) => program.getSourceFile(path.join(directory, file)));

    beforeEach(async () => {
        directory = await realpath(await mkdtemp(path.join(tmpdir(), "rollup-plugin-dts-reuse-")));
        context = createContext();

        await write("shared.ts", "export const shared = 1 as number;\n");
        await write("a.ts", 'import { shared } from "./shared";\nexport const a = shared;\n');
        await write("b.ts", 'import { shared } from "./shared";\nexport const b = [shared];\n');
    });

    afterEach(async () => {
        await rm(directory, { recursive: true });
    });

    it("should parse a file that two entries import once, and the default library too", () => {
        expect.assertions(8);

        expect(emit("a.ts")).toContain("a: number");
        expect(emit("b.ts")).toContain("b: number[]");

        const [first, second] = context.programs;
        const library = first.getSourceFiles().find(({ fileName }) => fileName.endsWith("lib.es5.d.ts"));

        expect(library).toBeDefined();
        expect(second.getSourceFile(library?.fileName ?? "")).toBe(library);
        expect(new Set(sourceFiles("shared.ts")).size).toBe(1);
        expect(context.programs).toHaveLength(2);
    });

    it("should parse a file again that changed since the first program, without being told", async () => {
        expect.assertions(5);

        expect(emit("a.ts")).toContain("a: number");

        await write("shared.ts", "export const shared = 1 as unknown as string;\n");

        expect(emit("b.ts")).toContain("b: string[]");
        expect(new Set(sourceFiles("shared.ts")).size).toBe(2);
    });

    it("should not take the stand-in for a second copy of a package from another program", async () => {
        expect.assertions(6);

        const manifest = JSON.stringify({ name: "pkg", types: "index.d.ts", version: "1.0.0" });

        await Promise.all(
            ["x", "y"].flatMap((parent) => [
                write(`${parent}/node_modules/pkg/package.json`, manifest),
                write(`${parent}/node_modules/pkg/index.d.ts`, "export interface Pkg { value: number }\n"),
                write(`${parent}/index.ts`, `import type { Pkg } from "pkg";\nexport const ${parent} = (pkg: Pkg) => pkg.value;\n`),
            ]),
        );
        await write("one.ts", 'export { x } from "./x/index";\nexport { y } from "./y/index";\n');
        await write("two.ts", 'export { y } from "./y/index";\nexport { x } from "./x/index";\n');

        emit("one.ts");
        emit("two.ts");

        // TypeScript keeps the copy it meets first and puts an object with `redirectInfo` in the place of the other.
        const [first, second] = sourceFiles("y/node_modules/pkg/index.d.ts");

        expect(first).toHaveProperty("redirectInfo");
        expect(second).toBeDefined();
        expect(second).not.toHaveProperty("redirectInfo");
        expect(sourceFiles("x/node_modules/pkg/index.d.ts")[1]).toHaveProperty("redirectInfo");
    });

    it("should parse the generated code of a Vue component for each program, and share the rest", async () => {
        expect.assertions(9);

        const component = (type: string): string =>
            `<script setup lang="ts">\nimport { shared } from "./shared";\ndefineProps<{ value: ${type} }>();\ndefineExpose({ shared });\n</script>\n<template><p /></template>\n`;

        await mkdir(path.join(directory, "node_modules"));
        await symlink(path.resolve(import.meta.dirname, "../node_modules/vue"), path.join(directory, "node_modules/vue"), "junction");
        await write("Component.vue", component("number"));
        await Promise.all(
            ["one", "two", "three"].map((name) =>
                write(
                    `${name}.ts`,
                    `import Component from "./Component.vue";\ndeclare const props: InstanceType<typeof Component>["$props"];\nexport const ${name} = [props.value];\n`,
                ),
            ),
        );

        expect(emit("one.ts", { vue: true })).toContain("one: number[]");
        expect(emit("two.ts", { vue: true })).toContain("two: number[]");
        expect(new Set(sourceFiles("shared.ts")).size).toBe(1);
        expect(new Set(sourceFiles("Component.vue")).size).toBe(2);

        await write("Component.vue", component("string"));

        expect(emit("three.ts", { vue: true })).toContain("three: string[]");
        expect(new Set(sourceFiles("shared.ts")).size).toBe(1);
    });
});
