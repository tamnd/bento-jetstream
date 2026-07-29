// A JetStream host surface for the QuickJS shell.
//
// qjs is the barest host in the set. It has print and console and nothing else
// the driver reaches for: load, read, readFile and printErr are all missing, and
// what would implement them lives in the std and os modules that --std exposes
// as globals. Every other shell here ships those names itself, so this file is
// the only per-engine adapter in the tree.
//
// It is passed with --include, which evaluates it in the same global as cli.js
// and before it, so the names are in place by the time cli.js runs its first
// load() on the line after its licence header.

(function () {
    // The host flag, set here and not derived in shell-config.js like isD8 and
    // isSpiderMonkey are. Those two are recognised by a function only that host
    // has; QuickJS has no such function, so the only thing that can say the host
    // is QuickJS is the file that is only ever loaded by it.
    globalThis.isQuickJS = true;

    // Relative paths are resolved by the C library against the process's working
    // directory, and bench/run.sh runs every engine from the repository root, so
    // "./utils/shell-config.js" lands where the other shells put it. That is the
    // same contract d8 and jsc are already given; nothing here is special-cased.
    globalThis.readFile = function (path) {
        const text = std.loadFile(path);
        if (text === null)
            throw new Error(`Could not read ${path}`);
        return text;
    };

    // The driver asks for bytes with read(path, "binary") and for text with a
    // single argument, and hands the result of the binary form straight to an
    // Int8Array constructor, so it has to be an ArrayBuffer rather than a string.
    // std has no one-call form for that; the size has to come from a seek to the
    // end, because a FILE read that is short is indistinguishable from one at EOF.
    globalThis.read = function (path, mode) {
        if (mode !== "binary")
            return globalThis.readFile(path);
        const file = std.open(path, "rb");
        if (file === null)
            throw new Error(`Could not read ${path}`);
        try {
            file.seek(0, std.SEEK_END);
            const size = file.tell();
            file.seek(0, std.SEEK_SET);
            const bytes = new ArrayBuffer(size);
            if (size > 0 && file.read(bytes, 0, size) !== size)
                throw new Error(`Short read of ${path}`);
            return bytes;
        } finally {
            file.close();
        }
    };

    // evalScript, not eval: a script evaluated this way shares the global lexical
    // scope, so the const bindings shell-config.js makes are visible to cli.js and
    // to the driver afterwards. Plain eval would give each loaded file a scope of
    // its own and isD8 would be undefined one file later.
    globalThis.load = function (path) {
        return std.evalScript(globalThis.readFile(path));
    };

    globalThis.printErr = function (...args) {
        std.err.puts(args.join(" ") + "\n");
        std.err.flush();
    };

    // The timers are in os, under the names they already have, and only need the
    // web calling convention wrapped around them: os.setTimeout passes nothing to
    // the callback, where the web form forwards any arguments after the delay.
    // Without these, babylonjs-startup-es6 and jsdom-d3-startup report
    // "setTimeout is not defined", which reads like an engine limit and is not
    // one; QuickJS has an event loop and qjs runs it until the timers drain.
    globalThis.setTimeout = function (handler, delay, ...args) {
        return os.setTimeout(() => handler(...args), delay | 0);
    };
    globalThis.setInterval = function (handler, delay, ...args) {
        return os.setInterval(() => handler(...args), delay | 0);
    };
    globalThis.clearTimeout = os.clearTimeout;
    globalThis.clearInterval = os.clearInterval;

    // scriptArgs[0] is cli.js itself. Every other shell hands the driver the
    // arguments only, so drop it here rather than teaching the parser about it.
    globalThis.arguments = scriptArgs.slice(1);
})();
