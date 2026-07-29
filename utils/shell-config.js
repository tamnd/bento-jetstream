/*
 * Copyright (C) 2018-2025 Apple Inc. All rights reserved.
 *
 * Redistribution and use in source and binary forms, with or without
 * modification, are permitted provided that the following conditions
 * are met:
 * 1. Redistributions of source code must retain the above copyright
 *    notice, this list of conditions and the following disclaimer.
 * 2. Redistributions in binary form must reproduce the above copyright
 *    notice, this list of conditions and the following disclaimer in the
 *    documentation and/or other materials provided with the distribution.
 *
 * THIS SOFTWARE IS PROVIDED BY APPLE INC. AND ITS CONTRIBUTORS ``AS IS''
 * AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO,
 * THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR
 * PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL APPLE INC. OR ITS CONTRIBUTORS
 * BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR
 * CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF
 * SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
 * INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
 * CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE)
 * ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF
 * THE POSSIBILITY OF SUCH DAMAGE.
*/

const isInBrowser = false;

// The third host flag, alongside isD8 and isSpiderMonkey below. The driver reads
// it unguarded in nine places, so it has to be declared everywhere rather than
// only where it is true, and an undeclared read is a ReferenceError that takes
// the whole run down before the first benchmark.
//
// bento's entry point joins this file, cli.js and the driver into one program and
// injects its own `var isBento = true` between them. That var hoists above this
// line, so this assignment writes the same binding bento's line then overwrites,
// which is the order that leaves both hosts correct.
globalThis.isBento ??= false;

// The fourth, set the same way and for the same reason. utils/quickjs-shim.js is
// passed to qjs with --include, so it runs before this file and its assignment is
// the one that survives the ??=. QuickJS cannot be told apart by a host function
// the way d8 and SpiderMonkey can, because it has none; the shim that gives it one
// is the only thing that knows.
globalThis.isQuickJS ??= false;

if (typeof console == "undefined")
    console = {};

console.debug ??= (...args) => printErr("Debug: " + args.join(" "));
console.log ??= (...args) => print(args.join(" "));
console.warn ??= (...args) => printErr("Warn: " + args.join(" "));
console.error ??= (...args) => printErr("Error: " + args.join(" "));
console.assert ??=  (condition, message) => {
    if (!condition)
        throw new Error(`Assertion failed: ${message}`);
};
console.trace ??= () => {
    const targetObject = {};
    Error.captureStackTrace(targetObject);
    console.log(targetObject.stack);
};

const isD8 = typeof Realm !== "undefined";
if (isD8)
    globalThis.readFile = read;
const isSpiderMonkey = typeof newGlobal !== "undefined";
if (isSpiderMonkey) {
    globalThis.readFile = readRelativeToScript;
    globalThis.arguments = scriptArgs;
}

// A capability rather than a host. The driver decompresses the three .z resources
// with a WebAssembly build of zlib, and two hosts here cannot load it: bento has no
// WebAssembly at all, and neither does QuickJS. Both read the uncompressed sibling
// that `npm run decompress` leaves behind instead. Asking the question this way
// keeps the two of them on one path and means the next host without WebAssembly
// needs no branch of its own.
const hasWebAssembly = typeof WebAssembly !== "undefined";

if (typeof performance == "undefined")
    performance = {};

performance.mark ??= function(){};
performance.measure ??= function(){};
