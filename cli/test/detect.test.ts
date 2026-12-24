import { describe, expect, it } from "vitest";
import { Monitor, classify, isTrigger, primarySignal, type Signal } from "../src/detect.js";

const root = "/home/dev/app";
const lines = (s: string) => s.replace(/^\n/, "").split("\n");

describe("classify", () => {
  it("parses a Node TypeError with stack frames, skipping node internals and node_modules", () => {
    const sig = classify(
      lines(`
/home/dev/app/src/routes/users.js:42
  const name = user.profile.name;
                            ^

TypeError: Cannot read properties of undefined (reading 'name')
    at getUserName (/home/dev/app/src/routes/users.js:42:29)
    at Layer.handle (/home/dev/app/node_modules/express/lib/router/layer.js:95:5)
    at /home/dev/app/src/server.js:10:3
    at node:internal/process/task_queues:95:5`),
      { root },
    )!;
    expect(sig.kind).toBe("runtime_error");
    expect(sig.language).toBe("node");
    expect(sig.title).toBe("TypeError");
    expect(sig.message).toContain("Cannot read properties of undefined");
    expect(sig.locations[0]).toEqual({ file: "src/routes/users.js", line: 42, column: undefined });
    expect(sig.locations.map((l) => l.file)).toEqual(["src/routes/users.js", "src/server.js"]);
    expect(sig.locations.some((l) => l.file.includes("node_modules"))).toBe(false);
  });

  it("appends the detail line when a Node error message ends with a colon", () => {
    const sig = classify(["AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:", "", "-1 !== 5", "", "    at Object.<anonymous> (/home/dev/app/test.js:3:8)"], { root })!;
    expect(sig.message).toBe("AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: -1 !== 5");
    expect(sig.locations[0]?.file).toBe("test.js");
  });

  it("parses a Python traceback with the innermost project frame first", () => {
    const sig = classify(
      lines(`
Traceback (most recent call last):
  File "/home/dev/app/main.py", line 20, in <module>
    run()
  File "/home/dev/app/app/service.py", line 8, in run
    return config["timeout"]
  File "/home/dev/app/.venv/lib/python3.12/site-packages/x.py", line 1, in f
KeyError: 'timeout'`),
      { root },
    )!;
    expect(sig.kind).toBe("runtime_error");
    expect(sig.language).toBe("python");
    expect(sig.title).toBe("KeyError");
    expect(sig.message).toBe("KeyError: 'timeout'");
    expect(sig.locations[0]).toEqual({ file: "app/service.py", line: 8 });
    expect(sig.locations[1]).toEqual({ file: "main.py", line: 20 });
  });

  it("detects a missing Python module and extracts the top-level package", () => {
    const sig = classify(lines(`Traceback (most recent call last):\n  File "/home/dev/app/a.py", line 1, in <module>\n    import yaml.loader\nModuleNotFoundError: No module named 'yaml.loader'`), { root })!;
    expect(sig.kind).toBe("missing_module");
    expect(sig.module).toBe("yaml");
    expect(sig.language).toBe("python");
  });

  it("detects missing Node packages but treats bad relative imports as code errors", () => {
    const pkg = classify(["Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@acme/sdk' imported from /home/dev/app/src/index.js"], { root })!;
    expect(pkg.kind).toBe("missing_module");
    expect(pkg.module).toBe("@acme/sdk");

    const sub = classify(["Error: Cannot find module 'lodash/fp'"], { root })!;
    expect(sub.module).toBe("lodash");

    const rel = classify(["Error: Cannot find module './utils/helpr'", "    at Object.<anonymous> (/home/dev/app/src/index.js:3:15)"], { root })!;
    expect(rel.kind).toBe("runtime_error");
    expect(rel.locations[0]?.file).toBe("src/index.js");
  });

  it("detects port conflicts for Node and Python servers", () => {
    const node = classify(["Error: listen EADDRINUSE: address already in use :::3000"], { root })!;
    expect(node.kind).toBe("port_in_use");
    expect(node.port).toBe(3000);
    const py = classify(["ERROR:    [Errno 48] error while attempting to bind on address ('127.0.0.1', 8000): address already in use"], { root })!;
    expect(py.kind).toBe("port_in_use");
    expect(py.port).toBe(8000);
  });

  it("parses TypeScript compiler errors in both formats", () => {
    const a = classify(["src/api.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'."], { root })!;
    expect(a.kind).toBe("build_error");
    expect(a.language).toBe("typescript");
    expect(a.locations[0]).toEqual({ file: "src/api.ts", line: 12, column: 5 });
    const b = classify(["src/a.ts:3:7 - error TS2304: Cannot find name 'foo'.", "src/b.ts:9:1 - error TS1005: ';' expected."], { root })!;
    expect(b.title).toBe("2 TypeScript errors");
    expect(b.message).toContain("TS2304");
  });

  it("parses pytest failures", () => {
    const sig = classify(
      lines(`
=================================== FAILURES ===================================
_________________________________ test_total ___________________________________

    def test_total():
>       assert total([1, 2]) == 3
E       assert 2 == 3

tests/test_cart.py:5: AssertionError
=========================== short test summary info ============================
FAILED tests/test_cart.py::test_total - assert 2 == 3
============================== 1 failed in 0.02s ===============================`),
      { root },
    )!;
    expect(sig.kind).toBe("test_failure");
    expect(sig.language).toBe("python");
    expect(sig.title).toBe("pytest: test_total failed");
    expect(sig.message).toBe("assert 2 == 3");
    expect(sig.locations[0]).toEqual({ file: "tests/test_cart.py", line: 5 });
  });

  it("parses Jest failures", () => {
    const sig = classify(
      lines(`
 FAIL  src/sum.test.js
  ● sum › adds two numbers

    expect(received).toBe(expected) // Object.is equality

    Expected: 4
    Received: 5

      at Object.<anonymous> (src/sum.test.js:4:21)`),
      { root },
    )!;
    expect(sig.kind).toBe("test_failure");
    expect(sig.title).toBe("Test failed: sum › adds two numbers");
    expect(sig.locations[0]).toEqual({ file: "src/sum.test.js", line: 4, column: 21 });
  });

  it("parses Vitest failures", () => {
    const sig = classify(
      lines(`
 FAIL  src/math.test.ts > math > multiplies
AssertionError: expected 6 to be 8 // Object.is equality
 ❯ src/math.test.ts:7:24`),
      { root },
    )!;
    expect(sig.kind).toBe("test_failure");
    expect(sig.title).toBe("Test failed: math > multiplies");
    expect(sig.message).toContain("expected 6 to be 8");
    expect(sig.locations[0]).toEqual({ file: "src/math.test.ts", line: 7, column: 24 });
  });

  it("parses node --test failures", () => {
    const sig = classify(
      lines(`
✖ total adds tax (1.690292ms)
ℹ tests 1
ℹ fail 1

✖ failing tests:

test at cart.test.js:5:1
✖ total adds tax (1.690292ms)
  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:

  NaN !== 27.5

      at TestContext.<anonymous> (/home/dev/app/cart.test.js:6:10)`),
      { root },
    )!;
    expect(sig.kind).toBe("test_failure");
    expect(sig.title).toBe("Test failed: total adds tax");
    expect(sig.message).toBe("AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: NaN !== 27.5");
    expect(sig.locations.map((l) => l.file)).toContain("cart.test.js");
  });

  it("falls back to a crash signal on a non-zero exit with unrecognised output", () => {
    expect(classify(["building...", "something odd happened"], { root })).toBeNull();
    const sig = classify(["building...", "something odd happened"], { root, exitCode: 3 })!;
    expect(sig.kind).toBe("crash");
    expect(sig.title).toBe("Process exited with code 3");
  });

  it("gives the same fingerprint when only line numbers change", () => {
    const a = classify(["TypeError: x is not a function", "    at f (/home/dev/app/a.js:10:3)"], { root })!;
    const b = classify(["TypeError: x is not a function", "    at f (/home/dev/app/a.js:14:3)"], { root })!;
    const other = classify(["TypeError: y is not a function", "    at f (/home/dev/app/a.js:10:3)"], { root })!;
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.fingerprint).not.toBe(other.fingerprint);
  });

  it("does not trigger on ordinary log lines", () => {
    for (const l of ["Server listening on :3000", "✓ adds numbers (2 ms)", "GET /users 200 12ms", "⚠ Port 3000 is in use, trying 3001 instead."]) {
      expect(isTrigger(l)).toBe(false);
    }
  });

  it("orders signals by how fundamental they are", () => {
    const mk = (kind: Signal["kind"]) => ({ kind }) as Signal;
    expect(primarySignal([mk("test_failure"), mk("missing_module"), mk("crash")])?.kind).toBe("missing_module");
  });
});

describe("Monitor", () => {
  it("captures a multi-line error block after output goes quiet, including the code frame before it", async () => {
    const m = new Monitor({ root, quietMs: 30 });
    const got: Signal[] = [];
    m.on("signal", (s) => got.push(s));
    for (const l of ["server started", "/home/dev/app/src/a.js:3", "  foo.bar()", "      ^", "", "TypeError: foo.bar is not a function", "    at main (/home/dev/app/src/a.js:3:7)"]) m.push(l);
    expect(got).toHaveLength(0);
    await new Promise((r) => setTimeout(r, 80));
    expect(got).toHaveLength(1);
    expect(got[0]!.excerpt[0]).toBe("server started");
    expect(got[0]!.locations[0]?.file).toBe("src/a.js");
  });

  it("reports a crash on non-zero exit without a recognised error, but not on clean exit", () => {
    const m = new Monitor({ root });
    const got: Signal[] = [];
    m.on("signal", (s) => got.push(s));
    m.push("doing work");
    m.processExited(0);
    expect(got).toHaveLength(0);
    m.processExited(1);
    expect(got.map((s) => s.kind)).toEqual(["crash"]);
  });

  it("does not report a second crash signal right after an error was captured", () => {
    const m = new Monitor({ root, quietMs: 1000 });
    const got: Signal[] = [];
    m.on("signal", (s) => got.push(s));
    m.push("ReferenceError: x is not defined");
    m.processExited(1);
    expect(got.map((s) => s.kind)).toEqual(["runtime_error"]);
  });

  it("respects ignore patterns", () => {
    const m = new Monitor({ root, quietMs: 1, ignore: [/DeprecationError/] });
    const got: Signal[] = [];
    m.on("signal", (s) => got.push(s));
    m.push("DeprecationError: old api");
    m.flush();
    expect(got).toHaveLength(0);
  });
});
