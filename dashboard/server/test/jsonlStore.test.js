import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { append, readJson, readLast, writeJson } from "../src/store/jsonlStore.js";

describe("jsonlStore safety, chunked tailing, and atomic JSON", () => {
  let tmpDir;
  let prevDir;

  beforeEach(() => {
    prevDir = process.env.DASHBOARD_DATA_DIR;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dash-store-test-"));
    process.env.DASHBOARD_DATA_DIR = tmpDir;
  });

  afterEach(() => {
    if (prevDir === undefined) delete process.env.DASHBOARD_DATA_DIR;
    else process.env.DASHBOARD_DATA_DIR = prevDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("blocks path traversal in jsonl and json store names", () => {
    for (const bad of ["../secret", "..\\secret", "a/b", "bad.name", ""]) {
      assert.throws(() => append(bad, { a: 1 }), /invalid store name/);
      assert.throws(() => readLast(bad, 10), /invalid store name/);
      assert.throws(() => writeJson(bad, { a: 1 }), /invalid store name/);
    }
  });

  it("handles multi-chunk tail reads (>64KB) with multi-byte UTF-8 and malformed lines", () => {
    const padding = "é✓🚀 ".repeat(150);
    for (let i = 0; i < 120; i++) {
      append("series-test", { i, text: padding });
    }
    fs.appendFileSync(path.join(tmpDir, "series-test.jsonl"), '{"broken": \n', "utf8");

    const last5 = readLast("series-test", 5);
    assert.equal(last5.length, 4); // 5 tail lines minus 1 broken line
    assert.equal(last5[0].i, 116);
    assert.equal(last5[3].i, 119);
    assert.equal(last5[3].text, padding);

    assert.deepEqual(readLast("series-test", Number.POSITIVE_INFINITY), []);
    assert.deepEqual(readLast("series-test", -1), []);
  });

  it("performs atomic JSON writes cleanly without leaving .tmp files behind", () => {
    writeJson("layout", { version: 6, ok: true }, { pretty: true });
    assert.deepEqual(readJson("layout", null), { version: 6, ok: true });
    const left = fs.readdirSync(tmpDir).filter((f) => f.endsWith(".tmp"));
    assert.equal(left.length, 0);
  });
});
