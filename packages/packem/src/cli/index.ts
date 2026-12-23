import nodeModule from "node:module";

// Static imports are compiled before any code of this file runs, so the CLI is imported
// dynamically: only then does the compile cache cover it and everything it depends on.
// Where Node cannot write a cache, this does nothing.
// eslint-disable-next-line n/no-unsupported-features/node-builtins, @typescript-eslint/no-unnecessary-condition -- experimental, but present, in the supported Node 22; other runtimes may lack it
nodeModule.enableCompileCache?.();

await import("./main");
