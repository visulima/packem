import { rm } from "node:fs/promises";

import { readFileSync, writeFileSync } from "@visulima/fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createPackageJson, createPackemConfig, createTsConfig, execPackem, installPackage, isTypeScript7 } from "../helpers";
import temporaryDirectory from "../helpers/temporary-directory";

const TYPESCRIPT_EXTENSION_REGEX = /^\.[cm]?tsx?$/;

describe("packem import-attributes", () => {
    let temporaryDirectoryPath: string;

    beforeEach(async () => {
        temporaryDirectoryPath = temporaryDirectory();

        await createPackemConfig(temporaryDirectoryPath);
    });

    afterEach(async () => {
        await rm(temporaryDirectoryPath, { recursive: true });
    });

    describe('type: "text"', () => {
        it("should inline file content as string in ESM output", async () => {
            expect.assertions(3);

            writeFileSync(`${temporaryDirectoryPath}/src/page.html`, `<h1>Hello World</h1>`);
            writeFileSync(
                `${temporaryDirectoryPath}/src/index.ts`,
                `import html from "./page.html" with { type: "text" };

export const content = html;`,
            );

            await installPackage(temporaryDirectoryPath, "typescript");
            await createTsConfig(temporaryDirectoryPath);
            await createPackageJson(temporaryDirectoryPath, {
                devDependencies: {
                    typescript: "*",
                },
                module: "./dist/index.mjs",
            });

            const binProcess = await execPackem("build", [], {
                cwd: temporaryDirectoryPath,
                reject: false,
            });

            expect(binProcess.stderr).toBe("");
            expect(binProcess.exitCode).toBe(0);

            const mjsContent = readFileSync(`${temporaryDirectoryPath}/dist/index.mjs`);

            expect(mjsContent).toContain("<h1>Hello World</h1>");
        });

        it("should inline file content as string in CJS output", async () => {
            expect.assertions(3);

            writeFileSync(`${temporaryDirectoryPath}/src/page.html`, `<h1>Hello World</h1>`);
            writeFileSync(
                `${temporaryDirectoryPath}/src/index.ts`,
                `import html from "./page.html" with { type: "text" };

export const content = html;`,
            );

            await installPackage(temporaryDirectoryPath, "typescript");
            await createTsConfig(temporaryDirectoryPath);
            await createPackageJson(temporaryDirectoryPath, {
                devDependencies: {
                    typescript: "*",
                },
                main: "./dist/index.cjs",
            });

            const binProcess = await execPackem("build", [], {
                cwd: temporaryDirectoryPath,
                reject: false,
            });

            expect(binProcess.stderr).toBe("");
            expect(binProcess.exitCode).toBe(0);

            const cjsContent = readFileSync(`${temporaryDirectoryPath}/dist/index.cjs`);

            expect(cjsContent).toContain("<h1>Hello World</h1>");
        });

        it("should handle empty text files", async () => {
            expect.assertions(3);

            writeFileSync(`${temporaryDirectoryPath}/src/empty.txt`, ``);
            writeFileSync(
                `${temporaryDirectoryPath}/src/index.ts`,
                `import text from "./empty.txt" with { type: "text" };

export const content = text;`,
            );

            await installPackage(temporaryDirectoryPath, "typescript");
            await createTsConfig(temporaryDirectoryPath);
            await createPackageJson(temporaryDirectoryPath, {
                devDependencies: {
                    typescript: "*",
                },
                module: "./dist/index.mjs",
            });

            const binProcess = await execPackem("build", [], {
                cwd: temporaryDirectoryPath,
                reject: false,
            });

            expect(binProcess.stderr).toBe("");
            expect(binProcess.exitCode).toBe(0);

            const mjsContent = readFileSync(`${temporaryDirectoryPath}/dist/index.mjs`);

            expect(mjsContent).toContain('""');
        });
    });

    describe("build cache", () => {
        it("should survive a second build served from the file cache", async () => {
            expect.assertions(5);

            writeFileSync(`${temporaryDirectoryPath}/src/page.html`, `<h1>Hello World</h1>`);
            writeFileSync(
                `${temporaryDirectoryPath}/src/index.ts`,
                `import html from "./page.html" with { type: "text" };

export const content = html;`,
            );

            await installPackage(temporaryDirectoryPath, "typescript");
            await createTsConfig(temporaryDirectoryPath);
            await createPackageJson(temporaryDirectoryPath, {
                devDependencies: {
                    typescript: "*",
                },
                module: "./dist/index.mjs",
            });

            const first = await execPackem("build", [], { cwd: temporaryDirectoryPath, reject: false });

            expect(first.stderr).toBe("");
            expect(first.exitCode).toBe(0);

            // The attribute import is rewritten to a virtual module id. That id has to be
            // a pure function of the file it stands for: the second build replays this
            // module's transform from the cache, so nothing re-registers it, and an id
            // carrying per-build state would name a module the process never created.
            const second = await execPackem("build", [], { cwd: temporaryDirectoryPath, reject: false });

            expect(second.stderr).toBe("");
            expect(second.exitCode).toBe(0);

            expect(readFileSync(`${temporaryDirectoryPath}/dist/index.mjs`)).toContain("<h1>Hello World</h1>");
        });
    });

    describe('type: "bytes"', () => {
        it("should inline file content as Uint8Array in ESM output", async () => {
            expect.assertions(3);

            writeFileSync(`${temporaryDirectoryPath}/src/data.bin`, Buffer.from([0x00, 0x01, 0x02, 0xff]));
            writeFileSync(
                `${temporaryDirectoryPath}/src/index.ts`,
                `import bytes from "./data.bin" with { type: "bytes" };

export const data = bytes;`,
            );

            await installPackage(temporaryDirectoryPath, "typescript");
            await createTsConfig(temporaryDirectoryPath);
            await createPackageJson(temporaryDirectoryPath, {
                devDependencies: {
                    typescript: "*",
                },
                module: "./dist/index.mjs",
            });

            const binProcess = await execPackem("build", [], {
                cwd: temporaryDirectoryPath,
                reject: false,
            });

            expect(binProcess.stderr).toBe("");
            expect(binProcess.exitCode).toBe(0);

            const mjsContent = readFileSync(`${temporaryDirectoryPath}/dist/index.mjs`);

            expect(mjsContent).toContain("Uint8Array");
        });

        it("should inline file content as Uint8Array in CJS output", async () => {
            expect.assertions(3);

            writeFileSync(`${temporaryDirectoryPath}/src/data.bin`, Buffer.from([0x00, 0x01, 0x02, 0xff]));
            writeFileSync(
                `${temporaryDirectoryPath}/src/index.ts`,
                `import bytes from "./data.bin" with { type: "bytes" };

export const data = bytes;`,
            );

            await installPackage(temporaryDirectoryPath, "typescript");
            await createTsConfig(temporaryDirectoryPath);
            await createPackageJson(temporaryDirectoryPath, {
                devDependencies: {
                    typescript: "*",
                },
                main: "./dist/index.cjs",
            });

            const binProcess = await execPackem("build", [], {
                cwd: temporaryDirectoryPath,
                reject: false,
            });

            expect(binProcess.stderr).toBe("");
            expect(binProcess.exitCode).toBe(0);

            const cjsContent = readFileSync(`${temporaryDirectoryPath}/dist/index.cjs`);

            expect(cjsContent).toContain("Uint8Array");
        });

        it("should handle empty binary files", async () => {
            expect.assertions(3);

            writeFileSync(`${temporaryDirectoryPath}/src/empty.bin`, Buffer.alloc(0));
            writeFileSync(
                `${temporaryDirectoryPath}/src/index.ts`,
                `import bytes from "./empty.bin" with { type: "bytes" };

export const data = bytes;`,
            );

            await installPackage(temporaryDirectoryPath, "typescript");
            await createTsConfig(temporaryDirectoryPath);
            await createPackageJson(temporaryDirectoryPath, {
                devDependencies: {
                    typescript: "*",
                },
                module: "./dist/index.mjs",
            });

            const binProcess = await execPackem("build", [], {
                cwd: temporaryDirectoryPath,
                reject: false,
            });

            expect(binProcess.stderr).toBe("");
            expect(binProcess.exitCode).toBe(0);

            const mjsContent = readFileSync(`${temporaryDirectoryPath}/dist/index.mjs`);

            expect(mjsContent).toContain("Uint8Array([])");
        });
    });

    // Per spec, file extensions are irrelevant for import attributes:
    // - proposal-import-text: host-defined, no extension restrictions
    // - proposal-import-bytes: "The file extension will be ignored."
    describe("any file extension", () => {
        const extensions = [".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".tsx", ".jsx", ".txt", ".html", ".bin", ".wasm"];

        describe.each(extensions)("%s", (extension) => {
            // tsgo parses the imported `data.ts` (the text "file content") and reports syntax errors;
            // the classic compiler never opens a file imported with a `type` attribute.
            const skipTypeScriptSource = isTypeScript7 && TYPESCRIPT_EXTENSION_REGEX.test(extension);

            it.skipIf(skipTypeScriptSource)(`type: "text" with ${extension}`, async () => {
                expect.assertions(3);

                const fileName = `data${extension}`;

                writeFileSync(`${temporaryDirectoryPath}/src/${fileName}`, `file content`);
                writeFileSync(
                    `${temporaryDirectoryPath}/src/index.ts`,
                    `import text from "./${fileName}" with { type: "text" };

export const content = text;`,
                );

                await installPackage(temporaryDirectoryPath, "typescript");
                await createTsConfig(temporaryDirectoryPath);
                await createPackageJson(temporaryDirectoryPath, {
                    devDependencies: {
                        typescript: "*",
                    },
                    module: "./dist/index.mjs",
                });

                const binProcess = await execPackem("build", [], {
                    cwd: temporaryDirectoryPath,
                    reject: false,
                });

                expect(binProcess.stderr).toBe("");
                expect(binProcess.exitCode).toBe(0);

                const mjsContent = readFileSync(`${temporaryDirectoryPath}/dist/index.mjs`);

                expect(mjsContent).toContain("file content");
            });

            it.skipIf(skipTypeScriptSource)(`type: "bytes" with ${extension}`, async () => {
                expect.assertions(3);

                const fileName = `data${extension}`;

                writeFileSync(`${temporaryDirectoryPath}/src/${fileName}`, Buffer.from([0xca, 0xfe]));
                writeFileSync(
                    `${temporaryDirectoryPath}/src/index.ts`,
                    `import bytes from "./${fileName}" with { type: "bytes" };

export const data = bytes;`,
                );

                await installPackage(temporaryDirectoryPath, "typescript");
                await createTsConfig(temporaryDirectoryPath);
                await createPackageJson(temporaryDirectoryPath, {
                    devDependencies: {
                        typescript: "*",
                    },
                    module: "./dist/index.mjs",
                });

                const binProcess = await execPackem("build", [], {
                    cwd: temporaryDirectoryPath,
                    reject: false,
                });

                expect(binProcess.stderr).toBe("");
                expect(binProcess.exitCode).toBe(0);

                const mjsContent = readFileSync(`${temporaryDirectoryPath}/dist/index.mjs`);

                expect(mjsContent).toContain("Uint8Array");
            });
        });
    });

    describe("both ESM and CJS outputs", () => {
        it("should generate both outputs with inlined text content", async () => {
            expect.assertions(4);

            writeFileSync(`${temporaryDirectoryPath}/src/template.html`, `<div>Template</div>`);
            writeFileSync(
                `${temporaryDirectoryPath}/src/index.ts`,
                `import html from "./template.html" with { type: "text" };

export const template = html;`,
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

            const binProcess = await execPackem("build", [], {
                cwd: temporaryDirectoryPath,
                reject: false,
            });

            expect(binProcess.stderr).toBe("");
            expect(binProcess.exitCode).toBe(0);

            const mjsContent = readFileSync(`${temporaryDirectoryPath}/dist/index.mjs`);

            expect(mjsContent).toContain("<div>Template</div>");

            const cjsContent = readFileSync(`${temporaryDirectoryPath}/dist/index.cjs`);

            expect(cjsContent).toContain("<div>Template</div>");
        });
    });

    // Rollup 5 puts import attributes into the module ID, which would hide the
    // extension from the JSON plugin unless they are dropped for bundled modules.
    it('should bundle a local module imported with { type: "json" }', async () => {
        expect.assertions(3);

        writeFileSync(`${temporaryDirectoryPath}/src/data.json`, `{ "name": "from-json" }`);
        writeFileSync(
            `${temporaryDirectoryPath}/src/index.ts`,
            `import data from "./data.json" with { type: "json" };

export const name = data.name;`,
        );

        await installPackage(temporaryDirectoryPath, "typescript");
        await createTsConfig(temporaryDirectoryPath);
        await createPackageJson(temporaryDirectoryPath, {
            devDependencies: {
                typescript: "*",
            },
            module: "./dist/index.mjs",
        });

        const binProcess = await execPackem("build", [], {
            cwd: temporaryDirectoryPath,
            reject: false,
        });

        expect(binProcess.stderr).toBe("");
        expect(binProcess.exitCode).toBe(0);
        expect(readFileSync(`${temporaryDirectoryPath}/dist/index.mjs`)).toContain("from-json");
    });
});
