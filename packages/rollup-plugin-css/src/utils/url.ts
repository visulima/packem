import { isAbsolute, normalize, parse } from "@visulima/path";
import { isRelative } from "@visulima/path/utils";

const MODULE_SPECIFIER_REGEXP = /^~[\d@A-Z]/i;

/** Normalizes a path, but keeps the `./` in front, without which a resolver takes the path for the name of a package. */
const normalizeRelative = (path: string): string => {
    const normalized = normalize(path);

    return isRelative(path) && !isRelative(normalized) ? `./${normalized}` : normalized;
};

/**
 * Checks if the URL starts with a tilde followed by a digit, '@', or a letter (case-insensitive).
 * @param url URL string to inspect.
 * @returns `true` when the URL starts with a module-specifier-style tilde prefix.
 */
export const hasModuleSpecifier = (url: string): boolean => MODULE_SPECIFIER_REGEXP.test(url);

// handle importing Sass partials in node_modules
// @import ~foo/bar/partial where "partial" has the filename "_partial.scss".
export const getUrlOfPartial = (url: string): string => {
    const { base, dir } = parse(url);

    return dir ? `${normalizeRelative(dir)}/_${base}` : `_${base}`;
};

export const normalizeUrl = (url: string): string => {
    if (hasModuleSpecifier(url)) {
        return normalize(url.slice(1));
    }

    if (isAbsolute(url) || isRelative(url)) {
        return normalizeRelative(url);
    }

    return `./${normalize(url)}`;
};
