"use strict";

// A module may use its own files and src/shared, never another module's files. Modules reach each other through the
// gateways in src/shared/modules.

const path = require("path");

const ISOLATED_MODULES = ["attendance", "content", "doing", "giving", "membership", "messaging"];

function moduleOf(file) {
  const match = /(?:^|\/)src\/modules\/([^/]+)\//.exec(file.replace(/\\/g, "/"));
  return match && match[1];
}

const noCrossModuleImport = {
  meta: { type: "problem", schema: [] },
  create(context) {
    const from = moduleOf(context.filename);
    if (!ISOLATED_MODULES.includes(from)) return {};

    function check(source) {
      if (!source || typeof source.value !== "string") return;
      const alias = /^@modules\/(.*)$/.exec(source.value);
      if (!alias && !source.value.startsWith(".")) return;
      const target = alias ? `src/modules/${alias[1]}/` : path.resolve(path.dirname(context.filename), source.value);
      const to = moduleOf(target);
      if (to && to !== from) {
        context.report({
          node: source,
          message: `The ${from} module should not import directly from the ${to} module ("${source.value}"). Use shared interfaces or a module gateway.`
        });
      }
    }

    return {
      ImportDeclaration: (node) => check(node.source),
      ExportNamedDeclaration: (node) => check(node.source),
      ExportAllDeclaration: (node) => check(node.source)
    };
  }
};

module.exports = {
  rules: {
    "no-cross-module-import": noCrossModuleImport
  }
};
