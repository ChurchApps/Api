// Review unscoped tenant access and mixed joins whenever repositories change.
// This is a static tripwire. It cannot prove the semantics of dynamic SQL.
import { readFileSync, readdirSync } from "node:fs";
import { resolve, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { directoryNames } from "../../src/shared/infrastructure/demo/directoryTables.js";
import { sharedTable, modules } from "../../src/shared/infrastructure/demo/ChurchStore.js";

const root = fileURLToPath(new URL("../../src/modules", import.meta.url));
const inventory = new Set<string>();
let files = 0,
  queries = 0;
for (const entry of readdirSync(root, { recursive: true, encoding: "utf8" })) {
  const file = resolve(root, entry);
  const [module, dir] = relative(root, file).split("/");
  if (dir !== "repositories" || !entry.endsWith(".ts") || entry.includes("__tests__")) continue;
  files++;
  const source = ts.createSourceFile(entry, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node) && /mysql2|KyselyConnection|node:sqlite/.test(node.moduleSpecifier.getText()))
      inventory.add(entry + " driver bypass");
    if (ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node)) {
      const body = (node.body?.getText() || "")
        .replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "")
        .replace(/\$\{directoryTables\.(\w+)\}/g, (_, name: string) => {
          if (!Object.hasOwn(directoryNames, name)) throw Error("Unknown directory table in " + entry);
          return directoryNames[name as keyof typeof directoryNames];
        })
        .replace(/ON DUPLICATE KEY UPDATE/gi, "");
      const tables = new Set(
        Array.from(
          body.matchAll(
            /(?:\.(?:selectFrom|deleteFrom|insertInto|updateTable|\w*Join)\(["']|\b(?:FROM|JOIN|INTO|UPDATE)\s+`?)(\w+)/gi,
          ),
          (m) => m[1].toLowerCase(),
        ),
      );
      if (!tables.size && !body.includes("CompiledQuery.")) return;
      queries++;
      if (!modules.includes(module) && module !== "reporting") return;
      const tenant = [...tables].filter((t) => !sharedTable(module, t));
      const global = [...tables].filter((t) => sharedTable(module, t));
      const reason = body.includes("CompiledQuery.")
        ? "dynamic"
        : tenant.length && global.length
          ? "mixed"
          : tenant.length && !/churchId/i.test(body)
            ? "unscoped"
            : tenant.length && /["']churchId["'],\s*["'](?:<>|in)["']/.test(body)
              ? "multi"
              : null;
      if (reason)
        inventory.add(
          entry.split("/repositories/").join("/").replace(".ts", "") +
            "." +
            node.name?.getText() +
            " " +
            reason +
            " " +
            ([...tables].sort().join(",") || "runtime"),
        );
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}
if ([...inventory].some((s) => s.endsWith("driver bypass"))) throw Error("Repository uses a direct driver");
const rows = [...inventory].sort().join("\n") + "\n";
console.log(files, "repository files,", queries, "query methods,", inventory.size, "review entries");
if (process.argv.includes("--list")) process.stdout.write(rows);
else if (rows !== readFileSync(new URL("./reviewed-queries.txt", import.meta.url), "utf8")) {
  console.error("Review ownership changes with audit-repos.ts --list and update reviewed-queries.txt");
  process.exitCode = 1;
}
