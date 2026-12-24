import { isRelative } from "@visulima/path/utils";
import type { Node } from "postcss";

import { resolve, STYLE_PACKAGE_OPTIONS } from "../../../utils/resolve";

export type ImportResolve = (url: string, basedir: string, extensions: string[], atRule: Node) => Promise<string> | string;

export const importResolve: ImportResolve = (inputUrl: string, basedir: string, extensions: string[]): string => {
    const options = { baseDirs: [basedir], caller: "@import resolver", extensions, ...STYLE_PACKAGE_OPTIONS };
    const urlObject = new URL(inputUrl, "file://");
    const url = urlObject.pathname;

    const paths = [url];

    if (isRelative(url) || url.startsWith("/")) {
        paths.push(`.${url}`);
    }

    if (url.startsWith("/")) {
        paths.push(url.slice(1));
    }

    return resolve(paths, options);
};
