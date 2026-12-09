import { posix } from "node:path";

export type LinuxPathKind = "file" | "directory" | "socket" | "other" | null;
type Environment = Readonly<Record<string, string | undefined>>;
export interface LinuxSocketPolicy {
  /** Required on a native Linux launch; an absent system directory could otherwise appear after startup. */
  requireSystemRuntime?: boolean;
  hostEnv?: Environment;
  launchEnv?: Environment;
  /** Issued by CanvasTTY's own gateways, never taken from the merged process environment. */
  gatewaySockets?: readonly string[];
  sessionTemp?: string;
  /** Persistent workspace and CLI state must not silently become throwaway runtime files. */
  persistentPaths?: readonly string[];
}

const inside = (path: string, dir: string): boolean => path === dir || path.startsWith(`${dir}/`);
function absolute(path: string): string {
  if (!posix.isAbsolute(path) || path.includes("\0") || path.split("/").includes("..")) {
    throw new Error("Runtime socket isolation needs an unambiguous absolute local path.");
  }
  return posix.resolve(path);
}

/** A local Docker/Podman address; remote TCP/SSH services are outside the filesystem policy. */
function daemonPath(value: string | undefined): string | undefined {
  if (!value || !/^unix:/iu.test(value)) return undefined;
  const url = new URL(value);
  if (url.host || url.search || url.hash) throw new Error("Cannot isolate a non-local Unix socket URL.");
  return absolute(decodeURIComponent(url.pathname));
}

/** Final mounts, after all ordinary directory binds. A read-only bind of a socket does not prevent connecting. */
export function linuxRuntimeMounts(policy: LinuxSocketPolicy, kind: (path: string) => LinuxPathKind,
  canonical: (path: string) => string): string[] {
  const dirs = new Set<string>();
  // For a future socket or state path, resolve the longest existing ancestor (including /var/run -> /run).
  const realLocation = (path: string): string => {
    let parent = path;
    while (kind(parent) === null) {
      const next = posix.dirname(parent);
      if (next === parent) break;
      parent = next;
    }
    return posix.join(canonical(parent), posix.relative(parent, path));
  };
  const addDir = (raw: string, required: boolean): void => {
    const path = absolute(raw);
    if (kind(path) === null && !required) return;
    if (kind(path) !== "directory") throw new Error("Cannot isolate a missing or invalid runtime directory.");
    const real = canonical(path);
    if (real === "/") throw new Error("Refusing a runtime directory that resolves to the filesystem root.");
    dirs.add(real);
  };
  addDir("/run", policy.requireSystemRuntime === true);
  addDir("/var/run", policy.requireSystemRuntime === true); // usually a symlink, but not on every installation
  const blocked = new Set<string>();
  for (const env of [policy.hostEnv, policy.launchEnv]) {
    if (env?.XDG_RUNTIME_DIR) addDir(env.XDG_RUNTIME_DIR, true);
    for (const path of [env?.SSH_AUTH_SOCK, daemonPath(env?.DOCKER_HOST), daemonPath(env?.CONTAINER_HOST)]) {
      if (path) blocked.add(absolute(path));
    }
  }
  const roots = [...dirs].filter((path) => ![...dirs].some((other) => path !== other && inside(path, other)));
  const hidden = (path: string): boolean => roots.some((root) => inside(path, root));
  for (const path of policy.persistentPaths ?? []) {
    if (hidden(path) || hidden(realLocation(path))) {
      throw new Error("Project, CLI state or a launch grant is inside a hidden runtime directory; use a different location.");
    }
  }
  const args = roots.flatMap((root) => ["--tmpfs", root]);
  const banned = new Set<string>();
  for (const path of blocked) {
    // Resolve the existing parent too: a configured endpoint need not exist yet inside a hidden tree.
    const type = kind(path);
    if (type === null && (hidden(path) || hidden(realLocation(path)))) continue;
    if (type !== "socket") throw new Error("A configured daemon socket outside a hidden runtime directory cannot be safely masked.");
    const real = canonical(path);
    banned.add(real);
    if (!hidden(real)) args.push("--ro-bind", "/dev/null", real);
  }
  // When resolv.conf is a symlink into /run, mount only its regular target, not the resolver's runtime directory.
  const resolver = "/etc/resolv.conf";
  if (kind(resolver) === "file") {
    const real = canonical(resolver);
    if (hidden(real)) args.push("--ro-bind", real, real);
  }
  if (policy.sessionTemp) {
    const real = canonical(policy.sessionTemp);
    // A fresh empty directory created by this launch: keep it private in the namespace, not a bind of the host tree.
    if (hidden(real)) args.push("--perms", "0700", "--tmpfs", real, "--perms", "0500", "--dir", posix.join(posix.dirname(real), "git-template"));
  }
  for (const path of new Set(policy.gatewaySockets)) {
    const real = canonical(absolute(path));
    if (banned.has(path) || banned.has(real)) throw new Error("A gateway conflicts with a protected daemon socket.");
    if (!hidden(real) && !hidden(path)) continue; // do not broaden access to other hidden application data
    if (kind(real) !== "socket" || kind(path) !== "socket") throw new Error("CanvasTTY gateway is not a Unix socket.");
    args.push("--ro-bind", real, hidden(path) ? path : real);
  }
  return args;
}
