import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const LOCATED_DIAGNOSTIC_RE = /index\.ts\(1,\d+\): error TS\d+/u;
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

// Runs the real compiler from the workspace's `@typescript/native-preview`, without type-checking.
describe("runTsgo output", () => {
    const logger = { error: vi.fn(), info: vi.fn(), warn: vi.fn() };
    const outputDirectories: string[] = [];

    beforeEach(() => {
        // Drop the binary path the tests above memoized.
        vi.resetModules();
    });

    afterEach(() => {
        vi.restoreAllMocks();

        for (const directory of [...temporaryDirectories, ...outputDirectories]) {
            rmSync(directory, { force: true, recursive: true });
        }

        temporaryDirectories.length = 0;
        outputDirectories.length = 0;
    });

    const createProject = (source: string, compilerOptions: { listFiles?: boolean } = {}): { root: string; tsconfig: string } => {
        const root = createTemporaryDirectory();
        const tsconfig = join(root, "tsconfig.json");

        writeFileSync(tsconfig, JSON.stringify({ compilerOptions, files: ["index.ts"] }));
        writeFileSync(join(root, "index.ts"), source);

        return { root, tsconfig };
    };

    it("puts the diagnostics in the thrown error when type-checking is off", async () => {
        expect.assertions(1);

        const { root, tsconfig } = createProject("export const broken = (;\n");
        const { runTsgo } = await import("../src/tsgo.js");

        await expect(runTsgo(root, tsconfig, false, undefined, undefined, logger)).rejects.toThrow(LOCATED_DIAGNOSTIC_RE);
    });

    it("still prints what the compiler writes during a successful run", async () => {
        expect.assertions(1);

        const { root, tsconfig } = createProject("export const value: number = 1;\n", { listFiles: true });
        const { runTsgo } = await import("../src/tsgo.js");
        const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);

        outputDirectories.push(await runTsgo(root, tsconfig, false, undefined, undefined, logger));

        expect(write.mock.calls.map(([chunk]) => String(chunk)).join("")).toContain(join(root, "index.ts"));
    });
});
