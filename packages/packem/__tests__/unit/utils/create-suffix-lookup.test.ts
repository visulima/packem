import { describe, expect, it } from "vitest";

import createSuffixLookup from "../../../src/packem/utils/create-suffix-lookup";

const entries = [
    { path: "index.js" },
    { path: "nested/index.js" },
    { path: "packem_shared/a-1.js" },
    { path: "/project/dist/packem_shared/a-1.js" },
    { path: "/project/dist/other_packem_shared/b-2.js" },
    { path: "my-index.js" },
];

describe("createSuffixLookup", () => {
    it.each([
        "index.js",
        "nested/index.js",
        "/index.js",
        "packem_shared/a-1.js",
        "dist/packem_shared/a-1.js",
        "packem_shared/b-2.js",
        "x.js",
        "missing.js",
        "nested/missing.js",
        "",
    ])("should find what a search through all entries finds for %j", (suffix) => {
        expect.assertions(1);

        expect(createSuffixLookup(entries)(suffix)).toBe(entries.find((entry) => entry.path.endsWith(suffix)));
    });
});
