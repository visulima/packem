import { mkdirSync, readdirSync, renameSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { readFileSync, writeFileSync } from "@visulima/fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createPackageJson, createPackemConfig, createTsConfig, execPackem, installPackage } from "../helpers";
import type { PackemConfigProperties } from "../helpers/create-packem-config";
import temporaryDirectory from "../helpers/temporary-directory";

describe("packem build cache", () => {
    let temporaryDirectoryPath: string;

    beforeEach(async () => {
        temporaryDirectoryPath = temporaryDirectory();

        await createPackemConfig(temporaryDirectoryPath);
    });

    afterEach(async () => {
        await rm(temporaryDirectoryPath, { recursive: true });
    });

    it("should rebuild after a module moves from a file to a directory with an index", async () => {
        expect.assertions(6);

        writeFileSync(`${temporaryDirectoryPath}/src/hash.ts`, `export const hash = () => "first-shape";`);
        writeFileSync(
            `${temporaryDirectoryPath}/src/index.ts`,
            `import { hash } from "./hash";

export const value = hash();`,
        );

        await installPackage(temporaryDirectoryPath, "typescript");
        await createTsConfig(temporaryDirectoryPath);
        await createPackageJson(temporaryDirectoryPath, {
            devDependencies: {
                typescript: "*",
            },
            main: "./dist/index.cjs",
            module: "./dist/index.mjs",
        });

        // Warm the cache.
        let binProcess = await execPackem("build", [], {
            cwd: temporaryDirectoryPath,
            reject: false,
        });

        expect(binProcess.exitCode).toBe(0);
        expect(readFileSync(`${temporaryDirectoryPath}/dist/index.mjs`)).toContain("first-shape");

        // `src/hash.ts` becomes `src/hash/index.ts`. The importer keeps saying "./hash"
        // and its source never changes, so the cached resolution stays keyed the same
        // while the file it names is gone.
        mkdirSync(`${temporaryDirectoryPath}/src/hash`);
        renameSync(`${temporaryDirectoryPath}/src/hash.ts`, `${temporaryDirectoryPath}/src/hash/index.ts`);
        writeFileSync(`${temporaryDirectoryPath}/src/hash/index.ts`, `export const hash = () => "second-shape";`);

        binProcess = await execPackem("build", [], {
            cwd: temporaryDirectoryPath,
            reject: false,
        });

        expect(binProcess.stderr).not.toContain("Could not load");
        expect(binProcess.exitCode).toBe(0);

        expect(readFileSync(`${temporaryDirectoryPath}/dist/index.mjs`)).toContain("second-shape");
        expect(readFileSync(`${temporaryDirectoryPath}/dist/index.cjs`)).toContain("second-shape");
        // Two full builds plus a package install run well past the 15s default under CI load.
    }, 60_000);

    describe("when something else than a module changed since the last build", () => {
        const write = (files: Record<string, string>): void => {
            for (const [file, content] of Object.entries(files)) {
                writeFileSync(join(temporaryDirectoryPath, file), content, { overwrite: true, recursive: true });
            }
        };

        /** Builds and returns the content of all emitted files, by name. */
        const build = async (): Promise<Record<string, string>> => {
            const { exitCode, stderr } = await execPackem("build", [], { cwd: temporaryDirectoryPath, reject: false });

            if (exitCode !== 0) {
                throw new Error(String(stderr));
            }

            return Object.fromEntries(
                readdirSync(join(temporaryDirectoryPath, "dist"), { recursive: true, withFileTypes: true })
                    .filter((entry) => entry.isFile())
                    .map((entry) => [entry.name, readFileSync(join(entry.parentPath, entry.name))]),
            );
        };

        const contentOf = (output: Record<string, string>): string => Object.values(output).join("\n");

        const postcssConfig = (color: string): string => `const plugin = () => ({
    Declaration(declaration) {
        if (declaration.value === "red") declaration.value = "${color}";
    },
    postcssPlugin: "test-color",
});

plugin.postcss = true;

export default { plugins: [plugin()] };
`;

        beforeEach(async () => {
            await installPackage(temporaryDirectoryPath, "typescript");
            await createTsConfig(temporaryDirectoryPath, { compilerOptions: { jsx: "react-jsx", paths: { "@/*": ["./src/*"] } } });
            await createPackageJson(temporaryDirectoryPath, {
                devDependencies: { typescript: "*" },
                exports: { ".": "./dist/index.js" },
                peerDependencies: { preact: "*", react: "*" },
                type: "module",
            });
        });

        const css = (options: Partial<PackemConfigProperties>): PackemConfigProperties => {
            return { cssOptions: 'mode: "extract",', runtime: "browser", ...options };
        };

        it.each<[string, PackemConfigProperties, Record<string, string>, Record<string, string>, string, string]>([
            [
                "a Sass partial",
                css({ cssLoader: ["postcss", "sass"], cssOptions: 'mode: "extract", sass: { implementation: "sass" },' }),
                {
                    "src/_tokens.scss": "$color: red;",
                    "src/index.ts": 'import "./main.scss";\nexport const value = 1;',
                    "src/main.scss": '@use "./tokens";\n.a { color: tokens.$color; }',
                },
                { "src/_tokens.scss": "$color: blue;" },
                "red",
                "blue",
            ],
            [
                "an imported stylesheet",
                css({ cssLoader: ["postcss"] }),
                {
                    "src/base.css": ".b { color: red; }",
                    "src/index.ts": 'import "./main.css";\nexport const value = 1;',
                    "src/main.css": '@import "./base.css";\n.a { margin: 0; }',
                },
                { "src/base.css": ".b { color: blue; }" },
                "red",
                "blue",
            ],
            [
                "the PostCSS config",
                css({ cssLoader: ["postcss"] }),
                {
                    "postcss.config.mjs": postcssConfig("green"),
                    "src/index.ts": 'import "./main.css";\nexport const value = 1;',
                    "src/main.css": ".a { color: red; }",
                },
                { "postcss.config.mjs": postcssConfig("blue") },
                "green",
                "blue",
            ],
            [
                "a component with Tailwind classes",
                css({ cssLoader: ["tailwindcss"] }),
                {
                    "src/box.tsx": 'export const Box = () => <p className="underline" />;',
                    "src/index.ts": 'import "./main.css";\nexport { Box } from "./box";',
                    "src/main.css": '@import "tailwindcss";',
                },
                { "src/box.tsx": 'export const Box = () => <p className="line-through" />;' },
                ".underline",
                ".line-through",
            ],
        ])(
            "should use the new version of %s",
            async (_name, config, files, edit, before, after) => {
                expect.assertions(3);

                await createPackemConfig(temporaryDirectoryPath, config);
                write(files);

                expect(contentOf(await build())).toContain(before);

                write(edit);

                const output = contentOf(await build());

                expect(output).toContain(after);
                expect(output).not.toContain(before);
            },
            60_000,
        );

        it("should use the new version of a plugin in the packem config", async () => {
            expect.assertions(2);

            const configure = async (word: string): Promise<void> => {
                await createPackemConfig(temporaryDirectoryPath, {
                    plugins: [{ code: `{ name: "words", transform: (code) => ({ code: code.replace("WORD", "${word}"), map: null }) }`, when: "before" }],
                });
            };

            write({ "src/index.ts": 'export const value = "WORD";' });
            await configure("first");

            expect(contentOf(await build())).toContain("first");

            await configure("second");

            expect(contentOf(await build())).toContain("second");
        }, 60_000);

        it("should use a changed tsconfig", async () => {
            expect.assertions(2);

            await createPackemConfig(temporaryDirectoryPath);
            write({ "src/index.tsx": "export const Box = () => <p />;" });

            expect(contentOf(await build())).toContain("react/jsx");

            await createTsConfig(temporaryDirectoryPath, { compilerOptions: { jsx: "react-jsx", jsxImportSource: "preact" } });

            expect(contentOf(await build())).toContain("preact/jsx");
        }, 60_000);

        it("should resolve an import again whose file got another extension", async () => {
            expect.assertions(2);

            await createPackemConfig(temporaryDirectoryPath);
            write({ "src/index.ts": 'export { word } from "@/word";', "src/word.ts": 'export const word = "first";' });

            expect(contentOf(await build())).toContain("first");

            await rm(join(temporaryDirectoryPath, "src/word.ts"));
            write({ "src/word.tsx": 'export const word = "second";' });

            expect(contentOf(await build())).toContain("second");
        }, 60_000);

        it("should emit the assets of a stylesheet that did not change", async () => {
            expect.assertions(2);

            await createPackemConfig(
                temporaryDirectoryPath,
                css({ cssLoader: ["postcss"], cssOptions: 'mode: "extract", postcss: { url: { inline: false } },' }),
            );
            write({
                "src/icon.svg": '<svg xmlns="http://www.w3.org/2000/svg"/>',
                "src/index.ts": 'import "./main.css";\nexport const value = 1;',
                "src/main.css": '.a { background: url("./icon.svg"); }',
            });

            const first = await build();

            expect(Object.keys(first).filter((name) => name.endsWith(".svg"))).toHaveLength(1);

            await expect(build()).resolves.toStrictEqual(first);
        }, 60_000);
    });
});
