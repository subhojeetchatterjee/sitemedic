import { describe, expect, it } from "vitest";
import { classify, isTrigger } from "../src/detect.js";

const root = "/proj";
const sig = (text: string, exitCode?: number) => classify(text.split("\n"), { root, exitCode })!;

describe("unittest", () => {
  it("names the failing test and the assertion, with the test frame", () => {
    const s = sig(`.F
======================================================================
FAIL: test_percent (tests.test_pricing.CouponTest.test_percent)
----------------------------------------------------------------------
Traceback (most recent call last):
  File "/proj/tests/test_pricing.py", line 8, in test_percent
    self.assertEqual(apply_coupon(50.0, {"type": "percent", "value": 20}), 40.0)
AssertionError: 30.0 != 40.0

----------------------------------------------------------------------
Ran 2 tests in 0.001s

FAILED (failures=1)`);
    expect(s.kind).toBe("test_failure");
    expect(s.language).toBe("python");
    expect(s.title).toBe("unittest: CouponTest.test_percent failed");
    expect(s.message).toBe("AssertionError: 30.0 != 40.0");
    expect(s.locations[0]).toEqual({ file: "tests/test_pricing.py", line: 8 });
    expect(isTrigger("FAIL: test_percent (tests.test_pricing.CouponTest.test_percent)")).toBe(true);
  });
});

describe("node --test", () => {
  it("points at the frame that threw, not the test declaration", () => {
    const s = sig(`✖ failing tests:

test at start.test.js:5:1
✖ boots on the configured port (0.47ms)
  TypeError: Cannot read properties of undefined (reading 'port')
      at boot (/proj/start.js:4:29)
      at TestContext.<anonymous> (/proj/start.test.js:6:22)`);
    expect(s.locations.map((l) => `${l.file}:${l.line}`)).toEqual(["start.js:4", "start.test.js:6", "start.test.js:5"]);
  });
});

describe("linters and type checkers", () => {
  it("ESLint stylish output", () => {
    const s = sig(`
/proj/src/app.js
  3:7   error  'total' is assigned a value but never used  no-unused-vars
  9:12  error  'fetchUser' is not defined                   no-undef

✖ 2 problems (2 errors, 0 warnings)`);
    expect(s.kind).toBe("lint_error");
    expect(s.title).toBe("2 ESLint errors");
    expect(s.message).toBe("'total' is assigned a value but never used (no-unused-vars)");
    expect(s.locations[0]).toEqual({ file: "src/app.js", line: 3, column: 7 });
    expect(isTrigger("  3:7   error  'total' is assigned a value but never used  no-unused-vars")).toBe(true);
  });

  it("ruff, concise and full formats", () => {
    const concise = sig(`app/main.py:1:8: F401 [*] \`os\` imported but unused
Found 1 error.`);
    expect(concise).toMatchObject({ kind: "lint_error", language: "python", title: "ruff: F401", message: "`os` imported but unused (F401)" });
    expect(concise.locations[0]).toEqual({ file: "app/main.py", line: 1, column: 8 });
    const full = sig(`F821 Undefined name \`total\`
 --> app/cart.py:12:12
   |
12 |     return total
   |            ^^^^^
Found 1 error.`);
    expect(full).toMatchObject({ kind: "lint_error", title: "ruff: F821" });
    expect(full.locations[0]).toEqual({ file: "app/cart.py", line: 12, column: 12 });
  });

  it("mypy is a build (type) error", () => {
    const s = sig(`app/cart.py:12: error: Incompatible return value type (got "str", expected "int")  [return-value]
Found 1 error in 1 file (checked 4 source files)`);
    expect(s).toMatchObject({ kind: "build_error", language: "python", title: "mypy: return-value" });
    expect(s.message).toBe('Incompatible return value type (got "str", expected "int") (return-value)');
    expect(s.locations[0]).toEqual({ file: "app/cart.py", line: 12 });
  });
});

describe("bundlers", () => {
  it("esbuild", () => {
    const s = sig(`✘ [ERROR] Expected ";" but found "b"

    src/main.ts:3:8:
      3 │ const a b = 1
        ╵         ^`);
    expect(s).toMatchObject({ kind: "build_error", title: "esbuild error", message: 'Expected ";" but found "b"' });
    expect(s.locations[0]).toEqual({ file: "src/main.ts", line: 3, column: 8 });
  });

  it("Vite: a missing relative import is a build error in project code", () => {
    const s = sig(`[vite] Internal server error: Failed to resolve import "./components/Buton" from "src/App.tsx". Does the file exist?
  Plugin: vite:import-analysis
  File: /proj/src/App.tsx:2:20`);
    expect(s.kind).toBe("build_error");
    expect(s.title).toBe("Vite error");
    expect(s.locations[0]).toEqual({ file: "src/App.tsx", line: 2, column: 20 });
  });

  it("webpack and Next.js", () => {
    const w = sig(`ERROR in ./src/index.js 3:0-31
Module not found: Error: Can't resolve './utils/formater' in '/proj/src'`);
    expect(w).toMatchObject({ kind: "build_error", title: "webpack error", message: "Module not found: Error: Can't resolve './utils/formater' in '/proj/src'" });
    expect(w.locations[0]).toEqual({ file: "src/index.js", line: 3, column: 0 });
    const n = sig(` ⨯ ./app/page.tsx:3:1
Module not found: Can't resolve '@/lib/prices'`);
    expect(n).toMatchObject({ kind: "build_error", title: "Next.js build error" });
    expect(n.locations[0]).toEqual({ file: "app/page.tsx", line: 3, column: 1 });
  });

  it("a missing third-party package is still a missing dependency", () => {
    const s = sig(`ERROR in ./src/index.js 1:0-24
Module not found: Error: Can't resolve 'lodash' in '/proj/src'`);
    expect(s).toMatchObject({ kind: "missing_module", module: "lodash" });
  });
});
