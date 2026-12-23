import { readdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, resolve } from "node:path";

import type { Plugin } from "rollup";

/**
 * Resolves an absolute path that names an existing file to itself.
 *
 * The bundler's built-in fallback does the same, but reads the whole parent directory for every
 * import, to check the case of the file name. Here each directory is read once per build. Everything
 * else is left to the fallback: symlinks, names whose case differs, paths without an extension, and
 * files created since the directory was read. So this has to be the last plugin that resolves.
 */
const resolveFile = (): Plugin => {
    const filesByDirectory = new Map<string, Promise<Set<string>>>();

    const listFiles = (directory: string): Promise<Set<string>> => {
        let files = filesByDirectory.get(directory);

        if (files === undefined) {
            files = readdir(directory, { withFileTypes: true })
                .then((entries) => new Set(entries.filter((entry) => entry.isFile()).map((entry) => entry.name)))
                .catch(() => new Set<string>());
            filesByDirectory.set(directory, files);
        }

        return files;
    };

    return {
        buildStart() {
            filesByDirectory.clear();
        },
        name: "packem:resolve-file",
        resolveId: {
            async handler(id) {
                if (!isAbsolute(id) || resolve(id) !== id) {
                    return undefined;
                }

                const files = await listFiles(dirname(id));

                return files.has(basename(id)) ? id : undefined;
            },
            order: "post",
        },
    };
};

export default resolveFile;
