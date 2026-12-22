import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

import { afterEach, describe, expect, it, vi } from "vitest";

const temporaryDirectories: string[] = [];

const createTemporaryDirectory = (): string => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "dts-native-compiler-")));

    temporaryDirectories.push(directory);

    return directory;
};

describe("getTsgoPathFromNodeModules", () => {
    afterEach(() => {
        vi.restoreAllMocks();

        for (const directory of temporaryDirectories) {
            rmSync(directory, { force: true, recursive: true });
        }

        temporaryDirectories.length = 0;
    });

    const installFakeTypescript = (version: string, getExePathSource: string): string => {
        const root = createTemporaryDirectory();
        const packageDirectory = join(root, "node_modules", "typescript");
        const versionMajorMinor = version.split(".").slice(0, 2).join(".");

        mkdirSync(join(packageDirectory, "lib"), { recursive: true });
        writeFileSync(join(packageDirectory, "package.json"), JSON.stringify({ main: "index.cjs", name: "typescript", type: "module", version }));
        writeFileSync(join(packageDirectory, "index.cjs"), `module.exports = { versionMajorMinor: "${versionMajorMinor}" };`);
        writeFileSync(join(packageDirectory, "lib", "getExePath.js"), getExePathSource);

        return root;
    };

    const resolveFrom = async (root: string): Promise<string> => {
        vi.spyOn(process, "cwd").mockReturnValue(root);
        // The resolved path is memoized per module instance.
        vi.resetModules();

        const { getTsgoPathFromNodeModules } = await import("../src/tsgo.js");

        return getTsgoPathFromNodeModules({ error: vi.fn(), info: vi.fn(), warn: vi.fn() });
    };

    it("hands the Node builtins to a getExePath that expects them (TypeScript 7.1)", async () => {
        expect.assertions(1);

        const root = installFakeTypescript(
            "7.1.0",
            `export default function getExePath({ fs, module, path, url }) {
                const require = module.createRequire(import.meta.url);
                const manifest = path.join(path.dirname(url.fileURLToPath(import.meta.url)), "..", "package.json");
                const { name } = JSON.parse(fs.readFileSync(manifest, "utf8"));

                return require.resolve("../index.cjs") + "#" + name;
            }`,
        );

        await expect(resolveFrom(root)).resolves.toBe(`${join(root, "node_modules", "typescript", "index.cjs")}#typescript`);
    });

    it("still resolves through a getExePath that takes no arguments (TypeScript 7.0)", async () => {
        expect.assertions(1);

        const root = installFakeTypescript("7.0.0", `export default function getExePath() { return "/fake/tsc"; }`);

        await expect(resolveFrom(root)).resolves.toBe("/fake/tsc");
    });
});
