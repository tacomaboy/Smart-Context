// Fake codex.exe: records argv/stdin/env to $FAKE_OUT, writes -o file, edits a file in -C dir if asked.
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
if (argv.length === 0) process.exit(0); // node --test also loads this file as a test; do nothing then
let stdin = "";
process.stdin.setEncoding('utf8');
for await (const c of process.stdin) stdin += c;
const out = process.env.FAKE_OUT;
if (out) fs.writeFileSync(out, JSON.stringify({ argv, stdin, depth: process.env.ENSEMBLE_DEPTH, parent: process.env.ENSEMBLE_PARENT_JOB, pid: process.pid }), 'utf8');
if (process.env.FAKE_SLEEP_MS) await new Promise((r) => setTimeout(r, Number(process.env.FAKE_SLEEP_MS)));
const o = argv[argv.indexOf('-o') + 1];
const cd = argv[argv.indexOf('-C') + 1];
if (process.env.FAKE_EDIT) fs.writeFileSync(path.join(cd, process.env.FAKE_EDIT), 'edited\n');
if (o) fs.writeFileSync(o, `answer from fake codex\n`, 'utf8');
console.log('noise on stdout');
