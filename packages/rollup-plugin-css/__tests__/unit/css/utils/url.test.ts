import { describe, expect, it } from "vitest";

import { getUrlOfPartial, normalizeUrl } from "../../../../src/utils/url";

describe("normalizeUrl", () => {
    it.each([
        ["vars.less", "./vars.less"],
        ["./vars.less", "./vars.less"],
        ["./a/../vars.less", "./vars.less"],
        ["./sub/vars.less", "./sub/vars.less"],
        ["../vars.less", "../vars.less"],
        ["/root/vars.less", "/root/vars.less"],
        ["~package/vars.less", "package/vars.less"],
    ])("should turn %s into %s", (url, expected) => {
        expect.assertions(1);

        expect(normalizeUrl(url)).toBe(expected);
    });
});

describe("getUrlOfPartial", () => {
    it.each([
        ["./vars.less", "./_vars.less"],
        ["./sub/vars.less", "./sub/_vars.less"],
        ["../sub/vars.less", "../sub/_vars.less"],
        ["package/vars.less", "package/_vars.less"],
        ["vars.less", "./_vars.less"],
    ])("should turn %s into %s", (url, expected) => {
        expect.assertions(1);

        expect(getUrlOfPartial(url)).toBe(expected);
    });
});
