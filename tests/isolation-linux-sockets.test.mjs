import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { AgentIsolation, probeBubblewrap } from "../src/main/services/isolation/AgentIsolation.ts";
import { bubblewrapArguments } from "../src/main/services/isolation/bubblewrap.ts";

// Contract fixtures only: neither the namespace tests nor the native smoke contact a host service.
const project = "/work/project";
const paths = { writable: [project], writableFiles: [], creatableFolders: [], protectedWrites: [], unreadable: [],
  readableAgain: [], gitHooks: [], projectRoots: [project], socketFolders: ["/run", "/var/run", "/runtime"] };
function plan({ alias = true, sockets = {}, extra = [], aliases = [] } = {}) {
  const known = new Map([["/run", "directory"], ["/var/run", "directory"], [project, "directory"], ["/runtime", "directory"],
    ["/etc/resolv.conf", "file"], ["/run/app/client.sock", "socket"], ...extra]);
  const real = new Map([["/etc/resolv.conf", "/run/resolver/active.conf"], ...aliases]);
  const args = bubblewrapArguments(paths, { command: "/bin/true", cwd: project, args: [], sockets },
    (path) => known.get(path) ?? null, (path) => real.get(path) ?? (alias ? path.replace(/^\/var\/run(?=\/|$)/u, "/run") : path));
  return args.slice(0, args.indexOf("--chdir"));
}
const has = (args, ...seq) => args.some((_, i) => seq.every((v, j) => args[i + j] === v));

test("the final masks cover both spellings and future children; no gateway directory is rebound", () => {
  for (const alias of [true, false]) {
    const args = plan({ alias, sockets: { hostEnv: { XDG_RUNTIME_DIR: "/runtime" },
      launchEnv: { XDG_RUNTIME_DIR: "/run", CANVASTTY_UNKNOWN_ADDRESS: "/run/fake.sock" }, gatewaySockets: ["/run/app/client.sock"] } });
    assert.ok(has(args, "--tmpfs", "/run"));
    assert.equal(has(args, "--tmpfs", "/var/run"), !alias);
    assert.ok(has(args, "--tmpfs", "/runtime"));
    assert.ok(args.indexOf("/run") > args.indexOf(project));
    assert.ok(has(args, "--ro-bind", "/run/app/client.sock", "/run/app/client.sock"));
    assert.ok(has(args, "--ro-bind", "/run/resolver/active.conf", "/run/resolver/active.conf"));
    for (const dir of paths.socketFolders) for (const flag of ["--bind", "--ro-bind"]) assert.ok(!has(args, flag, dir, dir));
    assert.ok(!args.includes("/run/fake.sock"));
  }
});
test("custom daemon sockets are blocked after binds; an invalid exception fails closed", () => {
  const path = "/private/service.sock";
  const opts = { extra: [[path, "socket"], ["/runtime/ssh.sock", "socket"]], aliases: [["/runtime/ssh.sock", path]] };
  for (const env of [{ SSH_AUTH_SOCK: path }, { DOCKER_HOST: `unix://${path}` }, { CONTAINER_HOST: `unix://${path}` },
    { XDG_RUNTIME_DIR: "/runtime", SSH_AUTH_SOCK: "/runtime/ssh.sock" }]) {
    assert.ok(has(plan({ ...opts, sockets: { hostEnv: env } }), "--ro-bind", "/dev/null", path));
    assert.throws(() => plan({ ...opts, sockets: { launchEnv: env, gatewaySockets: [path] } }), /conflicts/u);
  }
  assert.throws(() => plan({ sockets: { gatewaySockets: ["/run"] } }), /not a Unix socket/u);
  assert.throws(() => plan({ sockets: { hostEnv: { SSH_AUTH_SOCK: "/missing/external.sock" } } }), /cannot be safely masked/u);
  assert.throws(() => plan({ extra: [["/", "directory"]], sockets: { hostEnv: { XDG_RUNTIME_DIR: "/" } } }), /root/u);
  assert.throws(() => plan({ extra: [["/var/run", null]], sockets: { requireSystemRuntime: true } }), /invalid runtime directory/u);
  assert.throws(() => plan({ sockets: { hostEnv: { SSH_AUTH_SOCK: "/runtime/link/../service.sock" } } }), /unambiguous/u);
});

test("runtime aliases cover absent descendants and persistent work cannot silently become ephemeral", () => {
  const args = plan({ sockets: { hostEnv: { SSH_AUTH_SOCK: "/var/run/new-service/not-started.sock" },
    launchEnv: { XDG_RUNTIME_DIR: "/runtime" }, sessionTemp: "/runtime/launch/tmp" } });
  assert.ok(has(args, "--tmpfs", "/run"));
  assert.ok(has(args, "--perms", "0700", "--tmpfs", "/runtime/launch/tmp"));
  assert.throws(() => plan({ sockets: { persistentPaths: ["/var/run/new-service/project"] } }), /hidden runtime directory/u);
});

test("normal launch preserves workspace access and separates a private gateway from its sibling", { skip: process.platform === "win32" }, async (t) => {
  // Short, private Unix paths (including on macOS). Only test-created endpoints are used.
  const base = await realpath(await mkdtemp("/tmp/ctty-sock-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const [home, cwd, tmp, runtime, userData] = ["h", "p", "t", "r", "u"].map((s) => join(base, s));
  for (const dir of [home, cwd, tmp, runtime, userData]) await mkdir(dir);
  const gateway = join(runtime, "app.sock"), sibling = join(runtime, "unrelated.sock");
  for (const path of [gateway, sibling]) {
    const server = createServer((client) => {
      if (path !== gateway) { client.end(); return; }
      // A host child created after the agent has connected must remain hidden.
      void writeFile(join(runtime, "later"), "late host child").then(() => client.end("fixture"), () => client.destroy());
    });
    await new Promise((ok, no) => { server.once("error", no); server.listen(path, ok); });
    t.after(() => new Promise((ok) => server.close(ok)));
  }
  const env = { HOME: home, PATH: "/usr/bin:/bin", XDG_RUNTIME_DIR: runtime, CANVASTTY_FAKE_ADDRESS: sibling };
  const bwrap = "/usr/bin/bwrap";
  const layer = new AgentIsolation({ enabled: () => true, platform: "linux", userDataPath: userData, hostEnvironment: env, tempRoot: tmp,
    bubblewrapPath: bwrap, bubblewrapProbe: () => null });
  const smoke = `import assert from 'node:assert/strict'; import net from 'node:net'; import fs from 'node:fs';
    const [gateway, sibling, late] = process.argv.slice(1);
    const client = net.createConnection(gateway); client.setEncoding('utf8'); let reply = '';
    for await (const chunk of client) reply += chunk;
    assert.equal(reply, 'fixture'); assert.equal(fs.existsSync(sibling), false); assert.equal(fs.existsSync(late), false);
    fs.writeFileSync('result', 'fixture'); fs.writeFileSync(process.env.TMPDIR + '/probe', 'fixture');`;
  const wrapped = layer.wrap({ provider: "codex", sessionId: "fixture", cwd, env, gatewaySockets: [gateway], command: process.execPath,
    args: ["--input-type=module", "-e", smoke, gateway, sibling, join(runtime, "later")] });
  t.after(wrapped.cleanup);
  assert.ok(has(wrapped.args, "--tmpfs", runtime));
  assert.ok(has(wrapped.args, "--ro-bind", gateway, gateway));
  assert.ok(!has(wrapped.args, "--bind", runtime, runtime));
  assert.ok(!has(wrapped.args, "--ro-bind", sibling, sibling));
  assert.ok(has(wrapped.args, "--bind", cwd, cwd));
  const capable = process.platform === "linux" && existsSync(bwrap) && probeBubblewrap(bwrap) === null;
  if (process.platform === "linux" && process.env.CANVASTTY_REQUIRE_BWRAP === "1") assert.ok(capable, "Linux CI requires native enforcement");
  await t.test("Linux kernel enforces runtime masks", { skip: !capable && "requires Linux with usable bubblewrap" }, async () => {
    await promisify(execFile)(wrapped.command, wrapped.args, { cwd, env: wrapped.env, timeout: 8000 });
    assert.ok(existsSync(join(runtime, "later")), "the host created the child during the session");
    assert.ok(existsSync(join(cwd, "result")));
  });
});
