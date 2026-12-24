import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { resolve, STYLE_PACKAGE_OPTIONS } from "../../../../src/utils/resolve";

describe("resolve", () => {
    let directory: string;

    const createPackage = async (name: string, manifest: object): Promise<void> => {
        const root = join(directory, "node_modules", name);

        await mkdir(root, { recursive: true });
        await writeFile(join(root, "package.json"), JSON.stringify({ name, version: "1.0.0", ...manifest }));
        await writeFile(join(root, "index.js"), "");
        await writeFile(join(root, "index.css"), "");
    };

    const resolveStyle = (id: string): string => resolve([id], { baseDirs: [directory], extensions: [".css"], ...STYLE_PACKAGE_OPTIONS });

    beforeEach(async () => {
        directory = await realpath(await mkdtemp(join(tmpdir(), "packem-resolve-")));
    });

    afterEach(async () => {
        await rm(directory, { recursive: true });
    });

    it.each([
        ["the style condition", { exports: { ".": { import: "./index.js", style: "./index.css" } } }],
        ["the style field", { main: "index.js", style: "index.css" }],
        ["the main field, without another", { main: "index.css" }],
    ])("should find the stylesheet of a package by %s", async (_name, manifest) => {
        expect.assertions(1);

        await createPackage("styles", manifest);

        expect(resolveStyle("styles")).toBe(join(directory, "node_modules/styles/index.css"));
    });

    it("should not reuse the resolver of a call with other options", async () => {
        expect.assertions(2);

        await createPackage("styles", { main: "index.js", style: "index.css" });

        expect(resolve(["styles"], { baseDirs: [directory], extensions: [".css"] })).toBe(join(directory, "node_modules/styles/index.js"));
        expect(resolveStyle("styles")).toBe(join(directory, "node_modules/styles/index.css"));
    });
});
