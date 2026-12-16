// Compatibility entrypoint for local browser test suites.
process.argv.splice(2, 0, "--fixture");
await import("../selfhost/dev.mjs");
