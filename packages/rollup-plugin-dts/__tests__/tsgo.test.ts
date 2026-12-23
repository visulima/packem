import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

import { afterEach, describe, expect, it, vi } from "vitest";

import { buildTsgoArgs, isTS70Installed, runTsgo, spawnAsync } from "../src/tsgo.js";

const exitCode1Error = /code 1/;
const spawnError = /ENOENT|spawn/;
const TS2322_RE = /TS2322/u;
const LOCATED_DIAGNOSTIC_RE = /index\.ts\(1,\d+\): error TS\d+/u;

describe("buildTsgoArgs", () => {
    it("includes -p with the project and --declarationMap when sourcemap is on", () => {
        expect.assertions(3);

        const args = buildTsgoArgs("/project/tsconfig.json", "/dist", "/root", true);

        expect(args).toContain("-p");
        expect(args[args.indexOf("-p") + 1]).toBe("/project/tsconfig.json");
        expect(args).toContain("--declarationMap");
    });

    it("omits -p when no project and --declarationMap when sourcemap is off", () => {
        expect.assertions(2);

        const args = buildTsgoArgs(undefined, "/dist", "/root", false);

        expect(args).not.toContain("-p");
        expect(args).not.toContain("--declarationMap");
    });

    it("passes --noCheck unless check is requested", () => {
        expect.assertions(2);

        expect(buildTsgoArgs("/project/tsconfig.json", "/dist", "/root")).toContain("--noCheck");
        expect(buildTsgoArgs("/project/tsconfig.json", "/dist", "/root", false, true)).not.toContain("--noCheck");
    });

    it("passes --runExternalCode only when content mappers are opted in", () => {
        expect.assertions(2);

        expect(buildTsgoArgs("/project/tsconfig.json", "/dist", "/root")).not.toContain("--runExternalCode");
        expect(buildTsgoArgs("/project/tsconfig.json", "/dist", "/root", false, false, true)).toContain("--runExternalCode");
    });
});

describe("spawnAsync", () => {
    it("includes stdout in the rejection, since tsgo prints its diagnostics there", async () => {
        expect.assertions(1);

        const script = `process.stdout.write("index.ts(1,7): error TS2322: diagnostic"); process.exit(2);`;

        await expect(spawnAsync(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "pipe"] })).rejects.toThrow(TS2322_RE);
    });

    it("keeps a character that is split across two output chunks", async () => {
        expect.assertions(1);

        // More than one read of a pipe returns (64 KiB at most), which is not a multiple of the three bytes of "✓".
        const script = `process.stdout.write("✓".repeat(100_000));`;
        const output = await spawnAsync(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "pipe"] });

        // A character that was cut in two shows up as replacement characters.
        expect(new Set(output?.stdout)).toStrictEqual(new Set(["✓"]));
    });

    it("resolves when the process exits with code 0", async () => {
        expect.assertions(1);

        await expect(spawnAsync(process.execPath, ["-e", "process.exit(0)"], {})).resolves.toBeUndefined();
    });

    it("rejects with an error message containing the exit code when the process exits with a non-zero code", async () => {
        expect.assertions(1);

        await expect(spawnAsync(process.execPath, ["-e", "process.exit(1)"], {})).rejects.toThrow(exitCode1Error);
    });

    it("rejects when the binary cannot be spawned", async () => {
        expect.assertions(1);

        await expect(spawnAsync("/nonexistent-binary-xyz", [], {})).rejects.toThrow(spawnError);
    });
});

describe("against a project on disk", () => {
    const logger = { error: vi.fn(), info: vi.fn(), warn: vi.fn() };
    const temporaryDirectories: string[] = [];

    const createTemporaryDirectory = (): string => {
        const directory = realpathSync(mkdtempSync(join(tmpdir(), "dts-tsgo-test-")));

        temporaryDirectories.push(directory);

        return directory;
    };

    const installFakeTypescript = (versionMajorMinor: string, getExePathSource?: string): string => {
        const root = createTemporaryDirectory();
        const packageDirectory = join(root, "node_modules", "typescript");

        mkdirSync(join(packageDirectory, "lib"), { recursive: true });
        writeFileSync(
            join(packageDirectory, "package.json"),
            JSON.stringify({ main: "index.cjs", name: "typescript", type: "module", version: `${versionMajorMinor}.0` }),
        );
        writeFileSync(join(packageDirectory, "index.cjs"), `module.exports = { versionMajorMinor: "${versionMajorMinor}" };`);

        if (getExePathSource) {
            writeFileSync(join(packageDirectory, "lib", "getExePath.js"), getExePathSource);
        }

        return root;
    };

    const createProject = (source: string, compilerOptions: { listFiles?: boolean } = {}): { root: string; tsconfig: string } => {
        const root = createTemporaryDirectory();
        const tsconfig = join(root, "tsconfig.json");

        writeFileSync(tsconfig, JSON.stringify({ compilerOptions, files: ["index.ts"] }));
        writeFileSync(join(root, "index.ts"), source);

        return { root, tsconfig };
    };

    afterEach(() => {
        vi.restoreAllMocks();

        for (const directory of temporaryDirectories) {
            rmSync(directory, { force: true, recursive: true });
        }

        temporaryDirectories.length = 0;
    });

    describe("isTS70Installed", () => {
        it.each([
            ["7.0", true],
            ["7.1", true],
            ["6.0", false],
        ])("resolves typescript %s from the project, not from this package (-> %s)", (version, expected) => {
            expect.assertions(1);

            vi.spyOn(process, "cwd").mockReturnValue(installFakeTypescript(version));

            expect(isTS70Installed()).toBe(expected);
        });
    });

    describe("getTsgoPathFromNodeModules", () => {
        const resolveFrom = async (root: string): Promise<string> => {
            vi.spyOn(process, "cwd").mockReturnValue(root);
            // The resolved path is memoized per module instance.
            vi.resetModules();

            const { getTsgoPathFromNodeModules } = await import("../src/tsgo.js");

            return getTsgoPathFromNodeModules(logger);
        };

        it("hands the Node builtins to a getExePath that expects them (TypeScript 7.1)", async () => {
            expect.assertions(1);

            const root = installFakeTypescript(
                "7.1",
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

            const root = installFakeTypescript("7.0", `export default function getExePath() { return "/fake/tsc"; }`);

            await expect(resolveFrom(root)).resolves.toBe("/fake/tsc");
        });
    });

    // Without a custom `tsgoPath` these run the real compiler from `@typescript/native-preview`.
    describe("runTsgo output", () => {
        it("puts the diagnostics in the thrown error when type-checking is off", async () => {
            expect.assertions(1);

            const { root, tsconfig } = createProject("export const broken = (;\n");

            await expect(runTsgo(root, tsconfig, false, undefined, undefined, logger)).rejects.toThrow(LOCATED_DIAGNOSTIC_RE);
        });

        it("still prints what the compiler writes during a successful run", async () => {
            expect.assertions(1);

            const { root, tsconfig } = createProject("export const value: number = 1;\n", { listFiles: true });
            const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);

            temporaryDirectories.push(await runTsgo(root, tsconfig, false, undefined, undefined, logger));

            expect(write.mock.calls.map(([chunk]) => String(chunk)).join("")).toContain(join(root, "index.ts"));
        });

        it("replays each stream of a successful run on the matching stream", async () => {
            expect.assertions(2);

            const root = createTemporaryDirectory();
            const compiler = join(root, "compiler.mjs");

            writeFileSync(compiler, `#!/usr/bin/env node\nprocess.stdout.write("to stdout");\nprocess.stderr.write("to stderr");\n`, { mode: 0o755 });

            const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
            const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);

            temporaryDirectories.push(await runTsgo(root, undefined, false, compiler, undefined, logger));

            expect(stdout.mock.calls.map(([chunk]) => String(chunk))).toStrictEqual(["to stdout"]);
            expect(stderr.mock.calls.map(([chunk]) => String(chunk))).toStrictEqual(["to stderr"]);
        });
    });
});
