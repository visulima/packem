import { describe, expect, it } from "vitest";

import resolveOutputDirectory, { isUncPath } from "../../../src/utils/resolve-output-directory";

describe(resolveOutputDirectory, () => {
    it.each(["//server/share/dist", String.raw`\\server\share\dist`])("keeps the network-share path %s untouched", (directory) => {
        expect.assertions(1);

        expect(resolveOutputDirectory("/app", directory)).toBe(directory);
    });

    it("resolves a relative directory against a network-share base", () => {
        expect.assertions(1);

        expect(resolveOutputDirectory("//server/share/app", "../dist")).toBe("//server/share/dist");
    });

    it.each([
        ["dist", "/app/dist"],
        ["../lib", "/lib"],
        ["/abs/out", "/abs/out"],
    ])("resolves %s against the base like resolve()", (directory, expected) => {
        expect.assertions(1);

        expect(resolveOutputDirectory("/app", directory)).toBe(expected);
    });
});

describe(isUncPath, () => {
    it.each([
        ["//server/share", true],
        [String.raw`\\server\share`, true],
        ["/server/share", false],
        ["///server", false],
        ["C:/app", false],
        ["dist", false],
    ])("%s -> %s", (path, expected) => {
        expect.assertions(1);

        expect(isUncPath(path)).toBe(expected);
    });
});
