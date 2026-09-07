import os from "node:os";
import path from "node:path";

export function resolveIsolatedGbrainHome(candidate: string): string {
  if (!path.isAbsolute(candidate)) {
    throw new Error("GBRAIN_HOME must be absolute");
  }

  const resolved = path.resolve(candidate);
  const userHome = path.resolve(os.homedir());
  const globalGbrainHome = path.join(userHome, ".gbrain");

  if (resolved === globalGbrainHome || isDescendantOf(resolved, globalGbrainHome)) {
    throw new Error("Refusing global gbrain home");
  }

  if (resolved === userHome || isDescendantOf(resolved, userHome)) {
    throw new Error("Refusing GBRAIN_HOME inside user home");
  }

  if (resolved === path.parse(resolved).root) {
    throw new Error("Refusing broad GBRAIN_HOME");
  }

  return resolved;
}

function isDescendantOf(candidate: string, parent: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative);
}
