import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import loader from "../../../../src/loaders/less";
import type { LoaderContext } from "../../../../src/loaders/types";

describe("less loader", () => {
    let directory: string;

    const compile = async (code: string): Promise<{ code: string; deps: string[] }> => {
        const context = { alias: {}, deps: new Set<string>(), id: join(directory, "main.less"), options: {} } as unknown as LoaderContext;
        const result = await loader.process.call(context, { code });

        return { code: result.code, deps: [...context.deps] };
    };

    beforeEach(async () => {
        directory = await realpath(await mkdtemp(join(tmpdir(), "packem-less-")));

        await mkdir(join(directory, "sub"));
        await writeFile(join(directory, "vars.less"), "@color: red;");
        await writeFile(join(directory, "sub/_vars.less"), "@color: blue;");
    });

    afterEach(async () => {
        await rm(directory, { recursive: true });
    });

    it.each([
        ["vars", "red", "vars.less"],
        ["vars.less", "red", "vars.less"],
        ["./vars", "red", "vars.less"],
        ["./vars.less", "red", "vars.less"],
        ["./sub/vars", "blue", "sub/_vars.less"],
        ["./sub/_vars.less", "blue", "sub/_vars.less"],
    ])("should import %s", async (url, color, file) => {
        expect.assertions(2);

        const { code, deps } = await compile(`@import "${url}";\n.a { color: @color; }`);

        expect(code).toContain(`color: ${color}`);
        expect(deps).toStrictEqual([join(directory, file)]);
    });

    it("should report an import that cannot be found", async () => {
        expect.assertions(1);

        await expect(compile('@import "./missing.less";')).rejects.toThrow("missing.less");
    });
});
