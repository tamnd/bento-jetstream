/*
 * Inflate the resources that ship compressed, using bento itself.
 *
 * The suite's own utils/compress.mjs is an ES module that reaches for node APIs
 * beyond what bento resolves today, and the driver's in-tree path inflates .z
 * files with a WebAssembly build of zlib that bento cannot load. Both roads are
 * closed, and both were the reason running JetStream on bento needed a second
 * runtime installed just to unpack three files.
 *
 * node:zlib landed in bento (tamnd/bento#774), so this is the third road: plain
 * CommonJS, one require, no WebAssembly.
 *
 *     bento run bento-decompress.js
 *
 * It is idempotent. A resource whose inflated sibling is already there is left
 * alone unless --force is passed.
 */

"use strict";

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const ROOT = __dirname;

// The three the driver looks for. They are listed rather than discovered so that
// a stray .z file somewhere in the tree does not silently become a prerequisite.
const COMPRESSED = [
    "SeaMonster/inspector-json-payload.js.z",
    "RexBench/FlightPlanner/waypoints.js.z",
    "wasm/argon2/build/argon2.wasm.z",
];

const force = process.argv.includes("--force");
const quiet = process.argv.includes("--quiet");

let inflated = 0;
let failed = 0;

for (const relative of COMPRESSED) {
    const source = path.join(ROOT, relative);
    const target = source.replace(/\.z$/, "");

    if (!fs.existsSync(source)) {
        console.error(`missing: ${relative}`);
        failed++;
        continue;
    }
    if (fs.existsSync(target) && !force) {
        if (!quiet)
            console.log(`already inflated: ${path.relative(ROOT, target)}`);
        continue;
    }

    try {
        const out = zlib.inflateSync(fs.readFileSync(source));
        fs.writeFileSync(target, out);
        inflated++;
        if (!quiet)
            console.log(`${path.relative(ROOT, target)}  ${fs.statSync(source).size} -> ${out.length}`);
    } catch (e) {
        console.error(`failed: ${relative}: ${e.message ?? e}`);
        failed++;
    }
}

if (!quiet && !failed)
    console.log(inflated ? `inflated ${inflated}` : "nothing to do");

if (failed)
    process.exit(1);
