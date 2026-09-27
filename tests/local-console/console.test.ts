import { afterEach, describe, expect, it } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ConsoleHealth, collectHealth } from "../../src/local-console/health.ts";
import { renderPage } from "../../src/local-console/page.ts";
import {
  CLOUD_CONSOLE_HOSTNAME,
  handleConsoleRequest,
  readConsoleOptions,
  startConsole,
} from "../../src/local-console/server.ts";

const directories: string[] = [];
const servers: ReturnType<typeof startConsole>[] = [];

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "brain-console-"));
  directories.push(root);
  return root;
}

function start(options: Parameters<typeof startConsole>[0] = {}) {
  const server = startConsole({ ...options, port: options.port ?? 0 });
  servers.push(server);
  return server;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.stop(true)));
  await Promise.all(
    directories.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("T01 local health", () => {
  it("reports unconfigured paths and an unchecked Provider without GBrain", async () => {
    const before = Date.now();
    const health = await collectHealth({});
    expect(Date.parse(health.checked_at)).toBeGreaterThanOrEqual(before);
    expect(health.mode).toBe("首版开发中");
    expect(health.read_only).toBe(true);
    expect(health.runtime).toMatchObject({ state: "unconfigured", path: null });
    expect(health.source).toMatchObject({ state: "unconfigured", path: null });
    expect(health.provider.state).toBe("not_checked");
    for (const check of [health.runtime, health.source, health.provider]) {
      expect(check.checked_at).toBe(health.checked_at);
      expect(check.evidence.length).toBeGreaterThan(0);
    }
    expect(health).not.toHaveProperty("jobs");
  });

  it("distinguishes available, missing, non-directory and invalid paths", async () => {
    const root = await fixture();
    const file = join(root, "file");
    await writeFile(file, "fixture only");
    const available = await collectHealth({ runtimeDir: root, sourceDir: join(root, "missing") });
    expect(available.runtime.state).toBe("available");
    expect(available.runtime.resolved_path).toBe(await realpath(root));
    expect(available.source.state).toBe("missing");
    const invalid = await collectHealth({ runtimeDir: file, sourceDir: "relative/path" });
    expect(invalid.runtime.state).toBe("not_directory");
    expect(invalid.source.state).toBe("invalid_path");
    expect((await collectHealth({ sourceDir: `${root}\0bad` })).source.state).toBe("invalid_path");
  });

  it("explains inaccessible directories without leaking OS error text", async () => {
    const root = await fixture();
    const locked = join(root, "locked");
    await mkdir(locked);
    await chmod(locked, 0);
    try {
      const health = await collectHealth({ sourceDir: locked });
      expect(health.source.state).toBe("inaccessible");
      expect(health.source.message).toContain("权限");
    } finally {
      await chmod(locked, 0o700);
    }
  });

  it("uses explicit environment configuration and validates the port", () => {
    expect(readConsoleOptions({})).toEqual({ port: 43127 });
    expect(
      readConsoleOptions({ OSBORN_CONSOLE_PORT: "0", OSBORN_CONSOLE_SOURCE_DIR: "/fixture" }),
    ).toEqual({ port: 0, sourceDir: "/fixture" });
    for (const port of ["", "-1", "65536", "1.5", "43127junk", "NaN"]) {
      expect(() => readConsoleOptions({ OSBORN_CONSOLE_PORT: port })).toThrow(
        "OSBORN_CONSOLE_PORT",
      );
    }
    for (const port of [-1, 65536, 0.5, Number.NaN]) {
      expect(() => startConsole({ port })).toThrow("端口");
    }
  });
});

describe("T01 request handler", () => {
  const port = 43127;
  const host = `127.0.0.1:${port}`;

  it("rejects missing/duplicate Host, mismatched authority, methods, paths and cross-site reads", async () => {
    const cases = [
      { headers: {}, status: 403 },
      { headers: { Host: `${host}, evil.example` }, status: 403 },
      { headers: { Host: "evil.example" }, status: 403 },
      { headers: { Host: host }, url: "http://evil.example/", status: 403 },
      { headers: { Host: host }, method: "POST", status: 405 },
      { headers: { Host: host }, method: "HEAD", status: 405 },
      { headers: { Host: host }, path: "/api/files/etc/passwd", status: 404 },
      { headers: { Host: host }, path: "/api/health?path=/etc/passwd", status: 404 },
      { headers: { Host: host, Origin: "https://evil.example" }, status: 403 },
      { headers: { Host: host, "Sec-Fetch-Site": "cross-site" }, status: 403 },
    ];
    for (const entry of cases) {
      const response = await handleConsoleRequest(
        new Request(entry.url ?? `http://${host}${entry.path ?? "/"}`, {
          headers: entry.headers,
          method: entry.method ?? "GET",
        }),
        port,
        {},
      );
      expect(response.status).toBe(entry.status);
      expect(response.headers.get("access-control-allow-origin")).toBeNull();
      expect(await response.text()).not.toContain("checked_at");
    }
  });

  it("serves fresh health and escaped HTML without creating missing runtime or source", async () => {
    const root = await fixture();
    const options = { runtimeDir: join(root, "runtime"), sourceDir: join(root, `<source>&"'`) };
    for (const path of ["/api/health", "/", "/api/health"]) {
      const response = await handleConsoleRequest(
        new Request(`http://${host}${path}`, {
          headers: { Host: host, Origin: `http://${host}` },
        }),
        port,
        options,
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const body = await response.text();
      if (path === "/") {
        expect(body).not.toContain("<source>");
        expect(body).toContain("&lt;source&gt;&amp;&quot;&#39;");
        expect(body).toContain("尚不可用");
        expect(body.match(/<a /g)).toHaveLength(1);
      } else {
        const health = JSON.parse(body) as ConsoleHealth;
        expect(health.runtime.state).toBe("missing");
        expect(health.source.state).toBe("missing");
        expect(health.provider.state).toBe("not_checked");
        expect(Number.isFinite(Date.parse(health.checked_at))).toBe(true);
      }
    }
    expect(await readdir(root)).toEqual([]);
  });

  it("keeps the local and cloud consoles on distinct hostnames so a misrouted request fails closed", async () => {
    const request = (authority: string) =>
      new Request(`http://${authority}/api/health`, { headers: { Host: authority } });
    const cloudHost = `${CLOUD_CONSOLE_HOSTNAME}:${port}`;
    expect(CLOUD_CONSOLE_HOSTNAME).toBe("brain-cloud.localhost");
    expect((await handleConsoleRequest(request(cloudHost), port, {})).status).toBe(403);
    expect((await handleConsoleRequest(request(host), port, {})).status).toBe(200);
    const cloud = { cloudConsole: true };
    expect((await handleConsoleRequest(request(cloudHost), port, cloud)).status).toBe(200);
    expect((await handleConsoleRequest(request(`localhost:${port}`), port, cloud)).status).toBe(
      403,
    );
    expect((await handleConsoleRequest(request(`127.0.0.1:${port}`), port, cloud)).status).toBe(
      200,
    );
  });

  it("rejects raw malformed Host before reading URL and rejects malformed URLs safely", async () => {
    const invalidHost = new Request(`http://${host}/`, {
      headers: { Host: `localhost:${port},evil.example` },
    });
    Object.defineProperty(invalidHost, "url", {
      get() {
        throw new Error("URL must not be read for an invalid Host");
      },
    });
    expect((await handleConsoleRequest(invalidHost, port, {})).status).toBe(403);

    for (const url of [
      "http://localhost:43127,evil.example/",
      "not a URL",
      `http://user@${host}/`,
      `https://${host}/`,
    ]) {
      const request = new Request(`http://${host}/`, { headers: { Host: host } });
      Object.defineProperty(request, "url", { value: url });
      const response = await handleConsoleRequest(request, port, {});
      expect(response.status).toBe(403);
      expect(await response.text()).not.toContain("checked_at");
    }
  });
});

describe("T01 HTTP boundary and lifecycle", () => {
  it("serves Chinese HTML and current health with no filesystem writes on GET", async () => {
    const root = await fixture();
    const source = join(root, "source");
    await mkdir(source);
    const article = join(source, "fixture.md");
    await writeFile(article, "PRIVATE FIXTURE CONTENT");
    const before = await stat(article);
    const directoryBefore = await stat(source);
    const server = start({ sourceDir: source, runtimeDir: join(root, "runtime", "new") });
    expect(server.hostname).toBe("127.0.0.1");
    for (const path of ["/", "/api/health", "/", "/api/health"]) {
      const response = await fetch(new URL(path, server.url));
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("access-control-allow-origin")).toBeNull();
      const body = await response.text();
      expect(body).not.toContain("PRIVATE FIXTURE CONTENT");
      if (path === "/") {
        expect(response.headers.get("content-type")).toContain("text/html");
        expect(body).toContain('lang="zh-CN"');
        expect(body).toContain("首版开发中");
        expect(body).toContain("刷新状态");
        expect(body).toContain("T01");
      } else {
        expect(JSON.parse(body).runtime.state).toBe("missing");
        expect(JSON.parse(body).source.state).toBe("available");
      }
    }
    expect(await readdir(root)).toEqual(["source"]);
    expect(await readdir(source)).toEqual(["fixture.md"]);
    expect(await readFile(article, "utf8")).toBe("PRIVATE FIXTURE CONTENT");
    expect((await stat(article)).mtimeMs).toBe(before.mtimeMs);
    expect((await stat(source)).mtimeMs).toBe(directoryBefore.mtimeMs);
    await rm(source, { recursive: true });
    const refreshed = await fetch(new URL("/api/health", server.url));
    expect(((await refreshed.json()) as ConsoleHealth).source.state).toBe("missing");
    expect(await readdir(root)).toEqual([]);
  });

  it("accepts only exact local Host names and the actual bound port", async () => {
    const server = start();
    for (const host of [`127.0.0.1:${server.port}`, `localhost:${server.port}`]) {
      const response = await fetch(server.url, { headers: { Host: host } });
      expect(response.status).toBe(200);
      await response.text();
    }
    for (const host of [
      "evil.example",
      `evil.example:${server.port}`,
      `127.0.0.1.evil.example:${server.port}`,
      `localhost.evil.example:${server.port}`,
      "127.0.0.1",
      "localhost",
      "127.0.0.1:0",
      `127.1:${server.port}`,
      `[::1]:${server.port}`,
      `localhost.:${server.port}`,
      `localhost:${server.port},evil.example`,
      `user@localhost:${server.port}`,
      "",
    ]) {
      const response = await fetch(server.url, { headers: { Host: host } });
      expect(response.status).toBe(403);
      expect(await response.text()).not.toContain("checked_at");
    }
  });

  it("rejects non-GET, cross-site origins and paths outside the two routes", async () => {
    const server = start();
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"]) {
      const response = await fetch(server.url, { method });
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("GET");
      expect(response.headers.get("access-control-allow-origin")).toBeNull();
      await response.text();
    }
    for (const path of [
      "/missing",
      "/api/shell",
      "/api/files/etc/passwd",
      "/%2e%2e/%2fetc/passwd",
      "/api/health?path=/etc/passwd",
    ]) {
      const response = await fetch(new URL(path, server.url));
      expect(response.status).toBe(404);
      await response.text();
    }
    expect((await fetch(new URL("/api/jobs", server.url))).status).toBe(401);
    for (const headers of [
      { Origin: "https://evil.example" },
      { Origin: "null" },
      { "Sec-Fetch-Site": "cross-site" },
    ]) {
      const response = await fetch(server.url, { headers });
      expect(response.status).toBe(403);
      expect(response.headers.get("access-control-allow-origin")).toBeNull();
      await response.text();
    }
  });

  it("escapes dynamic page text and exposes refresh as the only action", async () => {
    const payload = `/fixture/<img src=x onerror='alert(1)'>&"`;
    const health = await collectHealth({ sourceDir: payload });
    const html = renderPage(health);
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
    expect(html).toContain("&#39;");
    expect(html).toContain("&amp;&quot;");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<button");
    expect(html.match(/<a /g)).toHaveLength(1);
    expect(html).toContain('href="/"');
    expect(html).toContain("未检查");
    expect(html).toContain("尚不可用");
    const response = await fetch(start({ sourceDir: payload }).url);
    expect(await response.text()).not.toContain("<img");
    expect(response.headers.get("content-security-policy")).toContain("script-src 'self'");
  });

  it("reports occupied ports and releases its socket on stop", async () => {
    const server = start();
    const port = server.port;
    if (port === undefined) throw new Error("Expected a TCP port");
    // Track any incorrectly returned server so assertion failures cannot leak it.
    expect(() => start({ port })).toThrow(`OSBORN_CONSOLE_PORT`);
    const response = await fetch(server.url);
    expect(response.status).toBe(200);
    await response.text();
    await server.stop(true);
    const replacement = start({ port });
    expect(replacement.port).toBe(port);
    await replacement.stop(true);
  });

  it("rejects occupied ports across processes without replacing the original server", async () => {
    const server = start();
    const moduleUrl = new URL("../../src/local-console/server.ts", import.meta.url).href;
    const child = Bun.spawn(
      [
        process.execPath,
        "--eval",
        `import { startConsole } from ${JSON.stringify(moduleUrl)};
        const probe = startConsole({ port: 0 });
        await probe.stop(true);
        console.log("independent listener verified");
        let unexpected;
        try {
          unexpected = startConsole({ port: ${server.port} });
        } catch (error) {
          console.error(error.message);
          process.exitCode = 1;
        } finally {
          if (unexpected) await unexpected.stop(true);
        }`,
      ],
      { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
    const timeout = setTimeout(() => child.kill(), 3000);
    try {
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(stdout).toContain("independent listener verified");
      expect(exitCode).toBe(1);
      expect(stderr).toContain("OSBORN_CONSOLE_PORT");
      const response = await fetch(server.url);
      expect(response.status).toBe(200);
      await response.text();
    } finally {
      clearTimeout(timeout);
      if (child.exitCode === null) child.kill();
      await child.exited;
    }
  });
});

describe("T05a authenticated HTTP control", () => {
  it("issues host-bound credentials and rejects writes after session expiry over real HTTP", async () => {
    let time = 1000;
    let mutations = 0;
    const { SessionManager } = await import("../../src/local-console/api.ts");
    const server = start({
      sessions: new SessionManager({ now: () => time, ttlMs: 1000 }),
      control: {
        pause() {
          mutations++;
          return { paused: true };
        },
        jobs() {
          return [];
        },
      } as unknown as import("../../src/local-console/control.ts").ConsoleControl,
    });
    const page = await fetch(server.url);
    const cookie = page.headers.get("set-cookie")!.split(";")[0]!;
    const csrf = page.headers.get("x-csrf-token")!;
    await page.text();
    const headers = {
      Cookie: cookie,
      "X-CSRF-Token": csrf,
      Origin: server.url.origin,
      "Content-Type": "application/json",
    };
    const response = await fetch(new URL("/api/control/pause", server.url), {
      method: "POST",
      headers,
      body: "{}",
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ paused: true });
    expect(response.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
    time += 1001;
    expect((await fetch(new URL("/api/jobs", server.url), { headers })).status).toBe(401);
    expect(
      (
        await fetch(new URL("/api/control/pause", server.url), {
          method: "POST",
          headers,
          body: "{}",
        })
      ).status,
    ).toBe(401);
    expect(mutations).toBe(1);
  });
});
