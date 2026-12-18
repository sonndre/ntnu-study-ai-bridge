const [major, minor] = process.versions.node.split(".").map(Number);

// The schema requires SQLite FTS5, enabled in official Node 22.x builds from 22.16.
if (major < 22 || (major === 22 && minor < 16) || major === 23) {
  process.stderr.write(
    `NTNU Study AI Bridge needs SQLite FTS5. Use Node.js 22.16+ on 22.x or Node.js 24+. The host started Node.js ${process.versions.node}.\n`,
  );
  process.exitCode = 1;
} else {
  import("./mcp-entry.js").catch((error) => {
    const message = error instanceof Error ? error.stack ?? error.message : String(error);
    process.stderr.write(`NTNU Study AI Bridge failed while loading:\n${message}\n`);
    process.exitCode = 1;
  });
}
