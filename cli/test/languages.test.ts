/**
 * Go, Rust and Java detection, against output captured from the real tools
 * (test/fixtures/*.txt, recorded in a project at /home/dev/app). Each test
 * recreates that project's layout so locations resolve to real files.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Monitor, classify, isTrigger, primarySignal, type Signal } from "../src/detect.js";
import { preparePlan, type Action, type FixPlan } from "../src/plan.js";
import { quickFix } from "../src/quickfix.js";
import { Workspace, goRequirementFor, installCommand, packageDirFor } from "../src/workspace.js";
import { tempProject } from "./helpers.js";

const GO_MOD = "module example.com/shop\n\ngo 1.25\n";

/** Stream a fixture through Monitor, the way `sitemedic run` sees it, in a project with these files. */
function detect(fixture: string, files: Record<string, string>, exitCode = 1): { signal: Signal; root: string; count: number } {
  const root = tempProject(files);
  const text = fs.readFileSync(path.join(__dirname, "fixtures", `${fixture}.txt`), "utf8").replaceAll("/home/dev/app", root);
  const signals: Signal[] = [];
  const monitor = new Monitor({ root, quietMs: 20 });
  monitor.on("signal", (s) => signals.push(s));
  for (const line of text.split(/\r?\n/)) monitor.push(line);
  monitor.processExited(exitCode);
  const signal = primarySignal(signals);
  if (!signal) throw new Error(`no signal for ${fixture}`);
  return { signal, root, count: signals.length };
}

const at = (s: Signal) => s.locations.map((l) => `${l.file}:${l.line}${l.column ? `:${l.column}` : ""}`);

describe("Go", () => {
  it("compile errors: every location, first message", () => {
    const { signal, count } = detect("go-build", { "go.mod": GO_MOD, "main.go": "", "cart/cart.go": "" });
    expect(count).toBe(1);
    expect(signal).toMatchObject({ kind: "build_error", language: "go", title: "2 Go build errors" });
    expect(signal.message).toBe("invalid operation: it.Price * it.Qty (mismatched types float64 and int)");
    expect(at(signal)).toEqual(["cart/cart.go:12:10", "cart/cart.go:14:15"]);
  });

  it("a test that does not compile, with Go's have/want detail", () => {
    const { signal } = detect("go-testbuild", { "go.mod": GO_MOD, "a.go": "", "a_test.go": "" });
    expect(signal).toMatchObject({ kind: "build_error", language: "go" });
    expect(signal.message).toBe("too many arguments in call to Sum (have ([]int, number), want ([]int))");
    expect(at(signal)).toEqual(["a_test.go:6:22"]);
  });

  it("go test failures, plain and -v", () => {
    for (const fixture of ["go-testfail", "go-testfail-v"]) {
      const { signal } = detect(fixture, { "go.mod": GO_MOD, "discount.go": "", "discount_test.go": "" });
      expect(signal).toMatchObject({ kind: "test_failure", language: "go", title: "go test: TestDiscount failed" });
      expect(signal.message).toBe("Discount(200, 15) = 200, want 170");
      expect(at(signal)).toEqual(["discount_test.go:8"]);
    }
  });

  it("names the failing subtest, and ignores t.Log output of tests that passed (-v)", () => {
    for (const fixture of ["go-subtest", "go-subtest-v"]) {
      const { signal } = detect(fixture, { "go.mod": GO_MOD, "price_test.go": "" });
      expect(signal).toMatchObject({ kind: "test_failure", title: "go test: TestPrice/zero failed", message: "got -1" });
      expect(at(signal)).toEqual(["price_test.go:12"]);
    }
  });

  it("resolves t.Error locations against the failing package's directory", () => {
    const { signal } = detect("go-subpkg", { "go.mod": GO_MOD, "pricing/discount.go": "", "pricing/discount_test.go": "" });
    expect(at(signal)).toEqual(["pricing/discount_test.go:8"]);
  });

  it("a panic in a test: project frames innermost first, Go's own frames dropped", () => {
    const { signal } = detect("go-testpanic", { "go.mod": GO_MOD, "page.go": "", "page_test.go": "" });
    expect(signal).toMatchObject({ kind: "test_failure", title: "go test: TestLastPage panicked" });
    expect(signal.message).toBe("panic: runtime error: slice bounds out of range [:4] with capacity 3");
    expect(at(signal)).toEqual(["page.go:4", "page_test.go:6"]);
  });

  it("a panic in a program", () => {
    const { signal } = detect("go-runpanic", { "go.mod": GO_MOD, "main.go": "" });
    expect(signal).toMatchObject({ kind: "runtime_error", language: "go", title: "Go panic", message: "panic: assignment to entry in nil map" });
    expect(at(signal)).toEqual(["main.go:7", "main.go:11"]);
  });

  it("go vet and golangci-lint are lint errors", () => {
    const vet = detect("go-vet", { "go.mod": GO_MOD, "main.go": "" }).signal;
    expect(vet).toMatchObject({ kind: "lint_error", title: "go vet issue", message: "fmt.Printf format %d has arg name of wrong type string" });
    const lint = detect("go-lint", { "go.mod": GO_MOD, "main.go": "" }).signal;
    expect(lint).toMatchObject({ kind: "lint_error", language: "go", title: "4 golangci-lint issues" });
    expect(lint.message).toBe("printf: fmt.Printf format %d has arg name of wrong type string (govet)");
    expect(at(lint)).toEqual(["main.go:7:19", "main.go:16:2", "main.go:10:6", "main.go:12:6"]);
  });

  it("a package no module provides is a missing dependency, left to the model", () => {
    const { signal, root } = detect("go-missing", { "go.mod": GO_MOD, "main.go": "" });
    expect(signal).toMatchObject({ kind: "missing_module", language: "go", module: "github.com/google/uuid" });
    expect(at(signal)).toEqual(["main.go:6:2"]);
    expect(quickFix(signal, root)).toBeNull();
  });

  it("a missing go.sum entry gets a built-in fix that keeps the required version", () => {
    const goMod = "module example.com/shop\n\ngo 1.25\n\nrequire (\n\tgithub.com/google/uuid v1.6.0\n\tgolang.org/x/text v0.21.0 // indirect\n)\n";
    const { signal, root } = detect("go-gosum", { "go.mod": goMod, "main.go": "" });
    expect(signal).toMatchObject({ kind: "missing_module", module: "github.com/google/uuid" });
    const plan = quickFix(signal, root)!;
    expect(plan.source).toBe("builtin");
    const install = plan.actions[0] as Extract<Action, { type: "install_dependency" }>;
    expect(install).toMatchObject({ ecosystem: "go", packages: ["github.com/google/uuid@v1.6.0"] });
    expect(installCommand(root, "go", install.packages)).toEqual(["go", "get", "github.com/google/uuid@v1.6.0"]);
  });

  it("a busy port, with the port number", () => {
    const { signal } = detect("go-port", { "go.mod": GO_MOD, "main.go": "" });
    expect(signal).toMatchObject({ kind: "port_in_use", language: "go", port: 8080 });
  });
});

describe("Rust", () => {
  const CARGO = '[package]\nname = "shop"\nversion = "0.1.0"\nedition = "2021"\n';

  it("rustc errors: code, message and the project location of each (std paths dropped)", () => {
    const { signal } = detect("rs-build", { "Cargo.toml": CARGO, "src/main.rs": "", "src/cart.rs": "" });
    expect(signal).toMatchObject({ kind: "build_error", language: "rust", title: "2 Rust compile errors" });
    expect(signal.message).toBe("E0425: cannot find value `tax` in this scope");
    expect(at(signal)).toEqual(["src/cart.rs:12:11", "src/cart.rs:10:25"]);
  });

  it("paths in a workspace are relative to its root", () => {
    const { signal } = detect("rs-workspace", { "Cargo.toml": "[workspace]\n", "crates/shop/Cargo.toml": CARGO, "crates/shop/src/lib.rs": "" });
    expect(signal).toMatchObject({ title: "Rust error E0425" });
    expect(at(signal)).toEqual(["crates/shop/src/lib.rs:20:26"]);
  });

  it("clippy errors are lint errors named by their lint", () => {
    const { signal } = detect("rs-clippy", { "Cargo.toml": CARGO, "src/main.rs": "" });
    expect(signal).toMatchObject({ kind: "lint_error", language: "rust", title: "2 clippy errors" });
    expect(signal.message).toBe("the loop variable `i` is only used to index `names` (clippy::needless_range_loop)");
    expect(at(signal)).toEqual(["src/main.rs:7:14", "src/main.rs:2:17"]);
  });

  it("a failing cargo test, with left and right", () => {
    const { signal } = detect("rs-testfail", { "Cargo.toml": CARGO, "src/lib.rs": "" }, 101);
    expect(signal).toMatchObject({ kind: "test_failure", language: "rust", title: "cargo test: tests::applies_percent failed" });
    expect(signal.message).toBe("assertion `left == right` failed (left: 200.0, right: 170.0)");
    expect(at(signal)).toEqual(["src/lib.rs:11:9"]);
  });

  it("panics, with and without a backtrace", () => {
    const slice = detect("rs-runpanic", { "Cargo.toml": CARGO, "src/main.rs": "" }, 101).signal;
    expect(slice).toMatchObject({ kind: "runtime_error", title: "Rust panic", message: "range end index 4 out of range for slice of length 3" });
    expect(at(slice)).toEqual(["src/main.rs:2:10"]);
    const unwrap = detect("rs-unwrap", { "Cargo.toml": CARGO, "src/main.rs": "" }, 101).signal;
    expect(unwrap.message).toBe("called `Option::unwrap()` on a `None` value");
    expect(at(unwrap)).toEqual(["src/main.rs:5:31"]);
  });

  it("the panic format before Rust 1.73", () => {
    const { signal } = detect("rs-panic-1.72", { "Cargo.toml": CARGO, "src/main.rs": "" }, 101);
    expect(signal).toMatchObject({ kind: "runtime_error", message: "index out of bounds: the len is 3 but the index is 5" });
    expect(at(signal)).toEqual(["src/main.rs:4:20"]);
  });

  it("an unlinked crate is a missing dependency (current and older rustc wording)", () => {
    for (const fixture of ["rs-missing", "rs-missing-1.80"]) {
      const { signal, root } = detect(fixture, { "Cargo.toml": CARGO, "src/main.rs": "" }, 101);
      expect(signal).toMatchObject({ kind: "missing_module", language: "rust", module: "serde", message: "error[E0432]: unresolved import `serde`" });
      expect(at(signal)).toEqual(["src/main.rs:1:5"]);
      expect(quickFix(signal, root)).toBeNull();
    }
  });
});

describe("Java", () => {
  const MAVEN = {
    "pom.xml": "<project/>",
    "src/main/java/com/example/shop/Cart.java": "",
    "src/main/java/com/example/shop/Item.java": "",
    "src/main/java/com/example/shop/Discount.java": "",
    "src/main/java/com/example/shop/Slug.java": "",
    "src/test/java/com/example/shop/DiscountTest.java": "",
  };

  it("javac, Maven and Gradle compile errors (each printed twice by Maven and Gradle)", () => {
    const javac = detect("java-javac", { "src/com/example/shop/Cart.java": "", "src/com/example/shop/Item.java": "" }).signal;
    expect(javac).toMatchObject({ kind: "build_error", language: "java", title: "2 Java compile errors", message: "cannot find symbol: method quantity()" });
    expect(at(javac)).toEqual(["src/com/example/shop/Cart.java:9", "src/com/example/shop/Cart.java:11"]);

    const mvn = detect("java-mvnbuild", MAVEN).signal;
    expect(mvn).toMatchObject({ title: "2 Java compile errors", message: "cannot find symbol: method quantity()" });
    expect(at(mvn)).toEqual(["src/main/java/com/example/shop/Cart.java:9:35", "src/main/java/com/example/shop/Cart.java:11:22"]);

    const gradle = detect("java-gbuild", { "build.gradle.kts": "", ...MAVEN }).signal;
    expect(gradle).toMatchObject({ title: "2 Java compile errors" });
    expect(at(gradle)).toEqual(["src/main/java/com/example/shop/Cart.java:9", "src/main/java/com/example/shop/Cart.java:11"]);
  });

  it("a missing package is a compile error for the model (no install action for Java)", () => {
    const { signal, root } = detect("java-mvnmissing", MAVEN);
    expect(signal).toMatchObject({ kind: "build_error", message: "package org.apache.commons.lang3 does not exist" });
    expect(at(signal)[0]).toBe("src/main/java/com/example/shop/Slug.java:3:32");
    expect(quickFix(signal, root)).toBeNull();
  });

  it("JUnit failures through Maven Surefire: test frames only, mapped to source files", () => {
    const { signal } = detect("java-mvntest", MAVEN);
    expect(signal).toMatchObject({ kind: "test_failure", language: "java", title: "2 Java tests failed" });
    expect(signal.message).toBe('java.lang.NullPointerException: Cannot invoke "String.length()" because "s" is null');
    expect(at(signal)).toEqual(["src/test/java/com/example/shop/DiscountTest.java:21", "src/test/java/com/example/shop/DiscountTest.java:10"]);
  });

  it("JUnit failures through Gradle, which names only the file", () => {
    const { signal } = detect("java-gtest", { "build.gradle.kts": "", ...MAVEN });
    expect(signal).toMatchObject({ kind: "test_failure", title: "2 Java tests failed", message: "java.lang.NullPointerException at DiscountTest.java:21" });
    expect(at(signal)).toEqual(["src/test/java/com/example/shop/DiscountTest.java:21", "src/test/java/com/example/shop/DiscountTest.java:10"]);
  });

  it("Surefire 2 with JUnit 4 and JUnit 5", () => {
    const junit5 = detect("java-surefire2", MAVEN).signal;
    expect(junit5).toMatchObject({ kind: "test_failure", title: "2 Java tests failed" });
    expect(at(junit5)).toEqual(["src/test/java/com/example/shop/DiscountTest.java:21", "src/test/java/com/example/shop/DiscountTest.java:10"]);
    const junit4 = detect("java-junit4", MAVEN).signal;
    expect(junit4).toMatchObject({ title: "JUnit: DiscountTest.appliesPercent failed", message: "java.lang.AssertionError: expected:<170.0> but was:<200.0>" });
    expect(at(junit4)).toEqual(["src/test/java/com/example/shop/DiscountTest.java:10"]);
  });

  it("an uncaught exception reports the root cause, its frames first", () => {
    const { signal } = detect("java-runtime", { "src/com/example/shop/Main.java": "" });
    expect(signal).toMatchObject({ kind: "runtime_error", language: "java", title: "NullPointerException" });
    expect(signal.message).toMatch(/^java\.lang\.NullPointerException: Cannot invoke .* \(wrapped in IllegalStateException: stock lookup failed\)$/);
    expect(at(signal)).toEqual([
      "src/com/example/shop/Main.java:7",
      "src/com/example/shop/Main.java:16",
      "src/com/example/shop/Main.java:18",
      "src/com/example/shop/Main.java:11",
    ]);
  });

  it("frames of classes that are not in the project are not guessed", () => {
    const sig = classify(['Exception in thread "main" java.lang.IllegalStateException: boom', "\tat com.acme.lib.Thing.run(Thing.java:3)"], { root: tempProject({}) })!;
    expect(sig).toMatchObject({ kind: "runtime_error", title: "IllegalStateException", locations: [] });
  });
});

describe("other languages are unaffected", () => {
  it("a qualified Python exception name without Java frames is not a Java exception", () => {
    expect(isTrigger("requests.exceptions.ConnectionError: refused")).toBe(true);
    expect(classify(["requests.exceptions.ConnectionError: refused"], { root: "/home/dev/app" })).toBeNull();
  });

  it("`error: ...` from other tools without a Rust location is not a Rust error", () => {
    expect(classify(["error: unknown option '--fast'"], { root: "/home/dev/app" })).toBeNull();
  });
});

describe("Go and Rust installs", () => {
  const ws = new Workspace(tempProject({ "go.mod": GO_MOD }));
  const plan = (actions: Action[]): FixPlan => ({ summary: "s", rootCause: "r", confidence: 0.9, actions, source: "model" });
  const install = (ecosystem: "go" | "rust", packages: string[]) => () => preparePlan(plan([{ type: "install_dependency", ecosystem, packages, reason: "" }]), ws);

  it("accepts module paths and crate names", () => {
    expect(install("go", ["github.com/google/uuid", "golang.org/x/text@v0.21.0"])).not.toThrow();
    expect(install("rust", ["serde", "tokio@1.40"])).not.toThrow();
  });

  it("rejects anything that is not one", () => {
    for (const bad of ["../evil", "github.com/x/../y", "-modfile=x", "github.com/x/y@none", "uuid", "a b"]) expect(install("go", [bad])).toThrow(/valid package/);
    for (const bad of ["serde; rm -rf /", "--path", "../x"]) expect(install("rust", [bad])).toThrow(/valid package/);
  });

  it("builds argv for go and cargo", () => {
    expect(installCommand(".", "go", [])).toEqual(["go", "mod", "tidy"]);
    expect(installCommand(".", "rust", ["serde"], true)).toEqual(["cargo", "add", "--dev", "serde"]);
    expect(installCommand(".", "rust", [])).toEqual(["cargo", "fetch"]);
  });

  it("finds the Go module or Rust crate that owns a file, and go.mod requirements", () => {
    const root = tempProject({ "go.mod": GO_MOD, "svc/go.mod": "module example.com/svc\n\nrequire github.com/google/uuid v1.6.0\n", "svc/main.go": "", "crates/a/Cargo.toml": "", "crates/a/src/lib.rs": "" });
    expect(packageDirFor(root, "svc/main.go", "go")).toBe("svc");
    expect(packageDirFor(root, "crates/a/src/lib.rs", "rust")).toBe("crates/a");
    expect(goRequirementFor(root, "github.com/google/uuid", "svc")).toBe("github.com/google/uuid@v1.6.0");
    expect(goRequirementFor(root, "github.com/google/uuid")).toBeNull();
  });
});
