// Print uncaught errors in a readable form (Node otherwise prints Pyodide's one-line minified source)
const show = (kind) => (e) => {
    console.error(`${kind}: ${e?.constructor?.name}: ${e?.message ?? e}\n${(e?.stack ?? "").split("\n").slice(0, 25).join("\n").slice(0, 4000)}`);
    process.exit(2);
};
process.on("uncaughtException", show("UNCAUGHT"));
process.on("unhandledRejection", show("UNHANDLED"));
