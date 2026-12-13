// Host-local maintenance only. No REST route, arbitrary path, SQL or network host.
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { idPattern } = require("./lifecycle.cjs");

function validate(church, name) {
  if (typeof church !== "string" || !idPattern.test(church)) throw Error("Invalid church");
  if (
    typeof name !== "string" ||
    !/^\d{8}T\d{6}\.\d{3}Z-(periodic|pre-upgrade|pre-restore)-[a-f0-9-]{36}\.sqlite$/.test(name)
  ) {
    throw Error("Provide a backup filename from this church's backup directory");
  }
}

function listen(socket, backups, restore) {
  if (!path.isAbsolute(socket)) throw Error("STORE_CONTROL requires an absolute Unix socket path");
  const parent = fs.lstatSync(path.dirname(socket));
  if (!parent.isDirectory() || parent.uid !== process.getuid() || parent.mode & 0o077) {
    throw Error("Use a private socket directory owned by the worker");
  }
  const stale = fs.lstatSync(socket, { throwIfNoEntry: false });
  if (stale) {
    if (!stale.isSocket() || stale.uid !== process.getuid()) throw Error("Refusing to replace a non-worker socket");
    fs.unlinkSync(socket);
  }
  const server = net.createServer({ allowHalfOpen: true }, (stream) => {
    let raw = "";
    stream.setTimeout(5000, () => stream.destroy());
    stream.on("error", () => stream.destroy());
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 512) stream.destroy();
    });
    stream.on("end", async () => {
      if (stream.destroyed) return;
      stream.setTimeout(0);
      try {
        const { church, name } = JSON.parse(raw);
        validate(church, name);
        const dir = path.join(backups, church);
        if (!fs.lstatSync(dir).isDirectory()) throw Error("Invalid backup directory");
        const previous = await restore(church, path.join(dir, name));
        stream.end(JSON.stringify({ ok: true, previous: previous && path.basename(previous) }));
      } catch (err) {
        console.error("Restore refused:", err.message);
        stream.end(JSON.stringify({ ok: false }));
      }
    });
  });
  server.listen(socket, () => fs.chmodSync(socket, 0o600));
  return server;
}

async function request(socket, church, name) {
  validate(church, name);
  if (!path.isAbsolute(socket) || !fs.lstatSync(socket).isSocket()) throw Error("Missing worker control socket");
  const connection = net.createConnection(socket);
  connection.end(JSON.stringify({ church, name }));
  let raw = "";
  for await (const chunk of connection) raw += chunk;
  const reply = JSON.parse(raw);
  if (!reply.ok) throw Error("Restore refused. Check for active transactions or backups and inspect the worker log.");
  return reply;
}

if (require.main === module) {
  const [op, church, name, extra] = process.argv.slice(2);
  if (!process.env.STORE_CONTROL || op !== "restore" || extra)
    throw Error("Usage: STORE_CONTROL=/path/to/socket node control.cjs restore CHURCH BACKUP_FILENAME");
  request(process.env.STORE_CONTROL, church, name).then(
    (reply) => console.log("Restored", church, "previous snapshot:", reply.previous || "none"),
    (err) => {
      console.error(err.message);
      process.exitCode = 1;
    },
  );
}
module.exports = { listen, request };
