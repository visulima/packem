import { describe, expect, it } from "vitest";

import resolveTsconfigDirectory from "../../../src/utils/resolve-tsconfig-directory";

describe(resolveTsconfigDirectory, () => {
    it.each([
        ["../dist", "dist"],
        ["./", "config"],
        ["..", "."],
        ["../../shared/dist", "../shared/dist"],
        ["out", "config/out"],
    ])("resolves %s from /app/config/tsconfig.json to %s", (value, expected) => {
        expect.assertions(1);

        expect(resolveTsconfigDirectory("/app", "/app/config/tsconfig.json", value)).toBe(expected);
    });

    it("anchors a relative tsconfig path on the project root", () => {
        expect.assertions(1);

        expect(resolveTsconfigDirectory("/app", "config/tsconfig.json", "../dist")).toBe("dist");
    });

    it("returns an absolute path inside the project relative to the project root", () => {
        expect.assertions(1);

        expect(resolveTsconfigDirectory("/app", "/app/config/tsconfig.json", "/app/build")).toBe("build");
    });

    it("keeps a path on another drive absolute", () => {
        expect.assertions(1);

        expect(resolveTsconfigDirectory("C:/app", "C:/app/config/tsconfig.json", "D:/dist")).toBe("D:/dist");
    });

    it.each(["//server/share/dist", String.raw`\\server\share\dist`])("keeps the network-share path %s untouched", (value) => {
        expect.assertions(1);

        expect(resolveTsconfigDirectory("/app", "/app/config/tsconfig.json", value)).toBe(value);
    });

    it("resolves against a tsconfig on a network share without dropping the share prefix", () => {
        expect.assertions(1);

        expect(resolveTsconfigDirectory("/app", "//server/share/app/config/tsconfig.json", "../dist")).toBe("//server/share/app/dist");
    });

    it("reads an absolute path reported as `.//abs/path` as that absolute path", () => {
        expect.assertions(1);

        // @visulima/tsconfig <= 3.2.39 prefixes absolute path options with `./`.
        expect(resolveTsconfigDirectory("/app", "/app/config/tsconfig.json", ".//app/build")).toBe("build");
    });
});
