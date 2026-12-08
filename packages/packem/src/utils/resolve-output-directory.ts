import { isAbsolute, join, resolve } from "@visulima/path";

// A network-share (UNC) path: `//server/share` or `\\server\share`.
const UNC_PATH_REGEX = /^[/\\]{2}[^/\\]/;

/**
 * Whether `path` is a network-share (UNC) path such as `//server/share/dist`.
 * @param path The path to check
 * @returns `true` for a UNC path
 */
const isUncPath = (path: string): boolean => UNC_PATH_REGEX.test(path);

/**
 * `resolve(base, directory)` that keeps network-share paths intact.
 *
 * `@visulima/path`'s `resolve` drops the leading `//` of a UNC path, which turns
 * `//server/share/dist` into the local `/server/share/dist` (fixed upstream on
 * visulima/visulima `fix/path-unc-resolve`). A UNC directory is returned
 * untouched, and a relative one is joined onto a UNC base.
 * @param base Absolute directory to resolve against
 * @param directory Directory to resolve
 * @returns The absolute directory
 */
const resolveOutputDirectory = (base: string, directory: string): string => {
    if (isUncPath(directory)) {
        return directory;
    }

    if (isUncPath(base) && !isAbsolute(directory)) {
        return join(base, directory);
    }

    return resolve(base, directory);
};

export { isUncPath };

export default resolveOutputDirectory;
