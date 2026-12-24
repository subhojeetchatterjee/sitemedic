/**
 * Deterministic fixes for breakages that need no reasoning. These run
 * without a model, so they work even before a Gemini key is configured.
 */
import type { Signal } from "./detect.js";
import type { FixPlan } from "./plan.js";
import { pidsOnPort, processCommand } from "./remediate.js";
import { detectNodeManager, nodeDependencyDeclared, pythonRequirementFor } from "./workspace.js";

export function quickFix(signal: Signal, root: string): FixPlan | null {
  if (signal.kind === "port_in_use" && signal.port) {
    const pids = pidsOnPort(signal.port);
    if (!pids.length) {
      // The holder already exited (e.g. a previous run of this same server): just restart.
      return {
        summary: `Port ${signal.port} was busy but has since been released; restart the command.`,
        rootCause: `Another process was listening on port ${signal.port} when the command started.`,
        confidence: 0.8,
        actions: [{ type: "restart", reason: "the port is free now" }],
        source: "builtin",
      };
    }
    const holders = pids.map((p) => `${p} (${processCommand(p) ?? "unknown command"})`).join(", ");
    return {
      summary: `Stop the process holding port ${signal.port} and restart.`,
      rootCause: `Port ${signal.port} is held by pid ${holders} — often a previous dev server that did not shut down.`,
      confidence: 0.9,
      actions: [
        { type: "free_port", port: signal.port, reason: `pid ${holders} is listening on ${signal.port}` },
        { type: "restart", reason: "start the command again on the freed port" },
      ],
      source: "builtin",
    };
  }

  if (signal.kind === "missing_module" && signal.module) {
    if (signal.language === "node" && nodeDependencyDeclared(root, signal.module)) {
      const pm = detectNodeManager(root);
      return {
        summary: `'${signal.module}' is declared in package.json but not installed; run ${pm} install.`,
        rootCause: `node_modules is out of date with package.json (dependency added or switched branches without reinstalling).`,
        confidence: 0.9,
        actions: [
          { type: "install_dependency", ecosystem: "node", packages: [], reason: "install the declared dependencies" },
          { type: "restart", reason: "reload with the installed package" },
        ],
        source: "builtin",
      };
    }
    if (signal.language === "python") {
      const req = pythonRequirementFor(root, signal.module);
      if (req) {
        return {
          summary: `'${signal.module}' is a declared requirement (${req}) but is not installed in this environment.`,
          rootCause: "The active Python environment is missing a declared dependency.",
          confidence: 0.85,
          actions: [
            { type: "install_dependency", ecosystem: "python", packages: [req.replace(/\s+/g, "")], reason: "install the declared requirement" },
            { type: "restart", reason: "reload with the installed package" },
          ],
          source: "builtin",
        };
      }
    }
  }
  return null;
}
