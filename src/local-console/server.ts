import { apiFailure, apiJson, handleControlApi, SessionManager } from "./api.ts";
import type { FixedBackupControl } from "./backup-control.ts";
import { CONSOLE_SCRIPT } from "./client.ts";
import type { ConsoleControl } from "./control.ts";
import { collectHealth, type HealthOptions } from "./health.ts";
import { renderConsolePage, renderPage } from "./page.ts";

/** Optional local-only surface; the installed console has no bridge dependency. */
export interface ConsoleExtension {
  html: string;
  script: string;
  handle(request: Request, url: URL, sessions: SessionManager): Promise<Response | null>;
}

/**
 * The cloud console's own loopback hostname. Browsers resolve *.localhost to loopback; the local
 * console never accepts it and the cloud console never accepts plain `localhost`, so a request
 * that reaches the wrong instance (e.g. a closed tunnel falling back to IPv4) fails closed.
 */
export const CLOUD_CONSOLE_HOSTNAME = "brain-cloud.localhost";

export interface ConsoleOptions extends HealthOptions {
  port?: number;
  /** Serve as the cloud console: accept 127.0.0.1 and CLOUD_CONSOLE_HOSTNAME, never `localhost`. */
  cloudConsole?: boolean;
  control?: ConsoleControl;
  backupControl?: FixedBackupControl;
  sessions?: SessionManager;
  extension?: ConsoleExtension;
}

function validatePort(port: number): number {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("端口无效：OSBORN_CONSOLE_PORT 必须为 0–65535 的整数（0 用于临时测试端口）。");
  }
  return port;
}

export function readConsoleOptions(env: Record<string, string | undefined>): ConsoleOptions {
  const rawPort = env.OSBORN_CONSOLE_PORT;
  if (rawPort !== undefined && !/^\d+$/.test(rawPort)) {
    throw new Error("OSBORN_CONSOLE_PORT 无效，请设置整数端口，例如 43127。");
  }
  return {
    port: validatePort(rawPort === undefined ? 43127 : Number(rawPort)),
    ...(env.OSBORN_CONSOLE_RUNTIME_DIR !== undefined
      ? { runtimeDir: env.OSBORN_CONSOLE_RUNTIME_DIR }
      : {}),
    ...(env.OSBORN_CONSOLE_SOURCE_DIR !== undefined
      ? { sourceDir: env.OSBORN_CONSOLE_SOURCE_DIR }
      : {}),
  };
}

function validHost(host: string | null, port: number | undefined, cloud = false): boolean {
  const name = cloud ? CLOUD_CONSOLE_HOSTNAME : "localhost";
  return (
    host === `127.0.0.1:${port}` ||
    host === `${name}:${port}` ||
    (port === 80 && (host === "127.0.0.1" || host === name))
  );
}

const securityHeaders = {
  "Cache-Control": "no-store",
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; script-src-attr 'none'; connect-src 'self'; style-src 'unsafe-inline'; img-src data:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Resource-Policy": "same-origin",
};

function reply(body: string, status: number, contentType = "text/plain; charset=utf-8") {
  return new Response(body, {
    status,
    headers: {
      ...securityHeaders,
      "Content-Type": contentType,
      ...(status === 405 ? { Allow: "GET" } : {}),
    },
  });
}

const defaultSessions = new SessionManager();
function secured(response: Response): Response {
  for (const [key, value] of Object.entries(securityHeaders)) response.headers.set(key, value);
  return response;
}

export async function handleConsoleRequest(
  request: Request,
  port: number | undefined,
  healthOptions: ConsoleOptions,
): Promise<Response> {
  const host = request.headers.get("host");
  // Bun can derive request.url from Host, including malformed authorities.
  const cloud = healthOptions.cloudConsole === true;
  if (port === undefined || !validHost(host, port, cloud)) {
    return secured(apiJson({ error: { code: "invalid_host" } }, 403));
  }
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return secured(apiJson({ error: { code: "invalid_url" } }, 403));
  }
  if (
    url.protocol !== "http:" ||
    url.username ||
    url.password ||
    !validHost(url.host, port, cloud) ||
    url.host !== host
  ) {
    return secured(apiJson({ error: { code: "invalid_url" } }, 403));
  }

  const origin = request.headers.get("origin");
  if (
    (origin !== null && origin !== url.origin) ||
    (request.headers.has("sec-fetch-site") &&
      !["same-origin", "none"].includes(request.headers.get("sec-fetch-site") ?? ""))
  ) {
    return secured(apiJson({ error: { code: "invalid_origin" } }, 403));
  }
  if (url.search || url.hash || url.pathname.includes("%") || url.pathname.includes("\\")) {
    return secured(apiJson({ error: { code: "not_found" } }, 404));
  }
  const sessions = healthOptions.sessions ?? defaultSessions;
  if (healthOptions.extension && url.pathname === "/assets/extension.js") {
    if (request.method !== "GET") return reply("Method not allowed", 405);
    return reply(healthOptions.extension.script, 200, "text/javascript; charset=utf-8");
  }
  if (url.pathname === "/assets/console.js") {
    if (request.method !== "GET")
      return reply(
        JSON.stringify({ error: { code: "method_not_allowed" } }),
        405,
        "application/json; charset=utf-8",
      );
    return reply(CONSOLE_SCRIPT, 200, "text/javascript; charset=utf-8");
  }
  if (url.pathname !== "/" && url.pathname !== "/api/health") {
    if (healthOptions.extension) {
      try {
        const response = await healthOptions.extension.handle(request, url, sessions);
        if (response) return secured(response);
      } catch (error) {
        return secured(apiFailure(error));
      }
    }
    return secured(
      await handleControlApi(
        request,
        url,
        sessions,
        healthOptions.control,
        healthOptions.backupControl,
      ),
    );
  }
  if (request.method !== "GET")
    return reply(
      JSON.stringify({ error: { code: "method_not_allowed" } }),
      405,
      "application/json; charset=utf-8",
    );
  try {
    const health = await collectHealth(healthOptions);
    if (url.pathname === "/api/health")
      return reply(JSON.stringify(health), 200, "application/json; charset=utf-8");
    const session = sessions.issue(url.origin);
    // Random hex is safe in an HTML attribute. T05b can read the navigation bootstrap
    // without issuing another page request that changes its session cookie.
    let html = (healthOptions.control ? renderConsolePage() : renderPage(health)).replace(
      "</head>",
      `<meta name="csrf-token" content="${session.csrf}"></head>`,
    );
    if (healthOptions.extension) {
      html = html
        .replace("</main>", `${healthOptions.extension.html}</main>`)
        .replace("</body>", '<script src="/assets/extension.js" defer></script></body>');
    }
    const response = reply(html, 200, "text/html; charset=utf-8");
    response.headers.set("Set-Cookie", session.cookie);
    // T05b can read this same-origin bootstrap header; no inline script or URL credentials.
    response.headers.set("X-CSRF-Token", session.csrf);
    return response;
  } catch (error) {
    return secured(apiFailure(error));
  }
}

export function startConsole(options: ConsoleOptions = {}) {
  const port = validatePort(options.port ?? 43127);
  // Capture startup configuration: requests cannot supply paths or change settings.
  const healthOptions: ConsoleOptions = {
    ...options,
    sessions: options.sessions ?? new SessionManager(),
  };
  try {
    return Bun.serve({
      hostname: "127.0.0.1",
      port,
      // Do not let Bun reload a server by ID or share its listening socket.
      id: null,
      reusePort: false,
      development: false,
      fetch(request, server) {
        return handleConsoleRequest(request, server.port, healthOptions);
      },
      error() {
        return secured(apiJson({ error: { code: "internal_error" } }, 500));
      },
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") {
      throw new Error(
        `无法监听端口 ${port}：端口已被占用或当前环境禁止监听。请确认现有进程与本机网络权限，或设置 OSBORN_CONSOLE_PORT 为其他端口后运行 bun run console。`,
        { cause: error },
      );
    }
    throw error;
  }
}

if (import.meta.main) {
  try {
    const server = startConsole(readConsoleOptions(process.env));
    const shutdown = async () => {
      process.off("SIGINT", shutdown);
      process.off("SIGTERM", shutdown);
      await server.stop(true);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    console.log(`OSBORN Brain · 首版开发中 · T01 只读：${server.url}`);
    console.log(
      "按 Ctrl+C 停止。目录通过 OSBORN_CONSOLE_RUNTIME_DIR / OSBORN_CONSOLE_SOURCE_DIR 配置。",
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : "控制台启动失败，请检查本机配置。");
    process.exitCode = 1;
  }
}
