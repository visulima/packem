import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import postcss from "postcss";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import cssImport from "../../../../../src/loaders/postcss/import";

const EXTERNAL_IMPORT_REGEX = /^@import 'data:text\/css;base64,([^']+)' print; @import "https:\/\/example\.com\/a\.css" print;?$/;

describe("css-import", () => {
    let directory: string;

    const inline = async (code: string): Promise<string> => {
        const { css } = await postcss([cssImport()]).process(code, { from: join(directory, "main.css") });

        return css.replaceAll(/\s+/g, " ").trim();
    };

    beforeEach(async () => {
        directory = await realpath(await mkdtemp(join(tmpdir(), "packem-css-import-")));

        await writeFile(join(directory, "layers.css"), "@layer a, b;\n@layer b { .x { color: red; } }");
        await writeFile(join(directory, "external.css"), '@layer a, b;\n@import "https://example.com/a.css";');
    });

    afterEach(async () => {
        await rm(directory, { recursive: true });
    });

    it.each([
        ["", "@layer a, b; @layer b { .x { color: red; } }"],
        ["print", "@media print{ @layer a, b; } @media print{ @layer b { .x { color: red; } } }"],
        ["layer(c)", "@layer c{ @layer a, b; } @layer c{ @layer b { .x { color: red; } } }"],
        ["prefix(tw)", "@media prefix(tw){ @layer a, b; } @media prefix(tw){ @layer b { .x { color: red; } } }"],
    ])("should keep the layer order of a file that is imported with '%s'", async (condition, expected) => {
        expect.assertions(1);

        await expect(inline(`@import "./layers.css" ${condition};`)).resolves.toBe(expected);
    });

    it("should keep the layer order in front of an external import", async () => {
        expect.assertions(2);

        const css = await inline('@import "./external.css" print;');
        const [, layers] = EXTERNAL_IMPORT_REGEX.exec(css) ?? [];

        expect(css).not.toContain("@media");
        expect(Buffer.from(layers as string, "base64").toString()).toBe("@layer a, b;");
    });
});
