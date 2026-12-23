import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { OutputOptions, Plugin, RollupOptions } from "rollup";
import { rollup } from "rollup";
import ts from "typescript";

import { dts } from "../src/index.js";
import type { Options } from "../src/options.js";

interface BuildOptions {
    /** Entry files, relative to the project. Defaults to `index.ts`, else `index.d.ts`. */
    entries?: string[];
    external?: RollupOptions["external"];
    plugin?: Options;
    /** Plugins that run before the declaration plugins. */
    plugins?: Plugin[];
}

interface BuildResult {
    /** Emitted assets (declaration maps), keyed by output file name. */
    assets: Record<string, string>;
    /** Every emitted declaration chunk, concatenated. */
    code: string;
    /** Generates from the same bundle again. */
    regenerate: (output?: OutputOptions) => Promise<{ chunks: string[]; typeCheck: (consumers: Record<string, string>) => string[] }>;

    /**
     * Type-checks the emitted declarations, together with the given consumer files (paths relative to the
     * output directory), and returns the diagnostics.
     */
    typeCheck: (consumers?: Record<string, string>, compilerOptions?: ts.CompilerOptions) => string[];
    warnings: string[];
}

const TSCONFIG = JSON.stringify({
    compilerOptions: { declaration: true, module: "esnext", moduleResolution: "bundler", strict: true, target: "esnext" },
});

const directories: string[] = [];

const removeProjects = (): void => {
    for (const directory of directories) rmSync(directory, { force: true, recursive: true });

    directories.length = 0;
};

const writeFiles = (root: string, files: Record<string, string>): string[] =>
    Object.entries(files).map(([file, code]) => {
        const target = path.join(root, file);

        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, code);

        return target;
    });

const createProject = (files: Record<string, string>): string => {
    const directory = realpathSync(mkdtempSync(path.join(tmpdir(), "dts-output-")));

    directories.push(directory);
    writeFiles(directory, { "tsconfig.json": TSCONFIG, ...files });

    return directory;
};

const typeCheckFiles = (roots: string[], compilerOptions?: ts.CompilerOptions): string[] => {
    const program = ts.createProgram(roots, {
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        noEmit: true,
        strict: true,
        target: ts.ScriptTarget.ESNext,
        types: [],
        ...compilerOptions,
    });

    return ts
        .getPreEmitDiagnostics(program)
        .map((diagnostic) => `TS${String(diagnostic.code)} ${ts.flattenDiagnosticMessageText(diagnostic.messageText, " ")}`);
};

/** Writes the chunks and the consumer files under `outputDirectory` and type-checks them together. */
const typeCheckOutput = (
    outputDirectory: string,
    chunks: Record<string, string>,
    consumers: Record<string, string> = {},
    compilerOptions?: ts.CompilerOptions,
): string[] => typeCheckFiles([...writeFiles(outputDirectory, chunks), ...writeFiles(outputDirectory, consumers)], compilerOptions);

const build = async (files: Record<string, string>, options: BuildOptions = {}): Promise<BuildResult> => {
    const directory = createProject(files);
    const entries = options.entries ?? ["index.ts" in files ? "index.ts" : "index.d.ts"];
    const dtsInput = entries.every((entry) => entry.endsWith(".d.ts"));
    const warnings: string[] = [];
    let generations = 0;

    const bundle = await rollup({
        external: options.external,
        input: entries.map((entry) => path.join(directory, entry)),
        onwarn: (warning) => {
            warnings.push(warning.message);
        },
        plugins: [
            ...(options.plugins ?? []),
            dts({
                cwd: directory,
                tsconfig: path.join(directory, "tsconfig.json"),
                ...(dtsInput ? { dtsInput: true } : { emitDtsOnly: true, generator: "tsc" }),
                ...options.plugin,
            }),
        ],
    });

    const outputDirectory = path.join(directory, "out");
    const { output } = await bundle.generate({ dir: outputDirectory });
    const assets: Record<string, string> = {};
    const chunks: Record<string, string> = {};

    for (const chunk of output) {
        if (chunk.type === "chunk") chunks[chunk.fileName] = chunk.code;
        else assets[chunk.fileName] = String(chunk.source);
    }

    return {
        assets,
        code: Object.values(chunks).join("\n"),
        regenerate: async (overrides) => {
            generations += 1;

            const againDirectory = path.join(directory, `out-${String(generations)}`);
            const again = await bundle.generate({ dir: againDirectory, ...overrides });
            const emitted = Object.fromEntries(again.output.flatMap((chunk) => (chunk.type === "chunk" ? [[chunk.fileName, chunk.code]] : [])));

            return {
                chunks: Object.values(emitted),
                typeCheck: (consumers) => typeCheckOutput(againDirectory, emitted, consumers),
            };
        },
        typeCheck: (consumers, compilerOptions) => typeCheckOutput(outputDirectory, chunks, consumers, compilerOptions),
        warnings,
    };
};

export { build, createProject, removeProjects, typeCheckOutput };
