/// <reference lib="dom" />
import { ApiError, apiFailure, apiJson } from "../local-console/api.ts";
import type { ConsoleExtension } from "../local-console/server.ts";
import { canonicalize, parseStrict, type SourceRef } from "./contracts.ts";
import type { ShadowPeriod, ShadowStore } from "./shadow.ts";

const MAX_BYTES = 4096;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export interface ShadowConsoleOptions extends ShadowPeriod {
  shadow: ShadowStore;
  /** Host-controlled current source checks; browser data can never authorize a scope or source. */
  authorizeSourceRefs(refs: SourceRef[]): void;
}
async function displayBody(
  request: Request,
): Promise<{ run_id: string; acknowledge_evaluation_only: true }> {
  if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(request.headers.get("content-type") ?? ""))
    throw new ApiError(415, "json_required");
  if (request.headers.has("content-encoding")) throw new ApiError(415, "encoding_not_supported");
  const length = request.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_BYTES))
    throw new ApiError(413, "body_too_large");
  if (!request.body) throw new ApiError(400, "invalid_input");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ApiError(408, "body_timeout")), 5000);
  });
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), timeout]);
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > MAX_BYTES) throw new ApiError(413, "body_too_large");
      chunks.push(next.value);
    }
    if (length !== null && Number(length) !== bytes) throw new ApiError(400, "invalid_input");
    const value = parseStrict(Buffer.concat(chunks));
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new ApiError(400, "invalid_input");
    const record = value as Record<string, unknown>;
    if (
      Object.keys(record).length !== 2 ||
      typeof record.run_id !== "string" ||
      !UUID.test(record.run_id) ||
      record.acknowledge_evaluation_only !== true
    )
      throw new ApiError(400, "invalid_input");
    return { run_id: record.run_id, acknowledge_evaluation_only: true };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(400, "invalid_input");
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function createShadowConsole(options: ShadowConsoleOptions): ConsoleExtension {
  return {
    html: "",
    script: "",
    async handle(request, url, sessions) {
      if (
        !["/bridge-shadow", "/assets/shadow.js", "/api/bridge-shadow/display"].includes(
          url.pathname,
        )
      ) {
        return url.pathname.startsWith("/api/bridge-shadow/")
          ? apiJson({ error: { code: "not_found" } }, 404)
          : null;
      }
      try {
        if (url.search || url.hash) throw new ApiError(404, "not_found");
        const write = url.pathname === "/api/bridge-shadow/display";
        const method = write ? "POST" : "GET";
        if (request.method !== method) {
          const response = apiJson({ error: { code: "method_not_allowed" } }, 405);
          response.headers.set("Allow", method);
          return response;
        }
        const origin = request.headers.get("origin");
        if (
          (origin !== null && origin !== url.origin) ||
          (write && origin !== url.origin) ||
          (request.headers.has("sec-fetch-site") &&
            !["none", "same-origin"].includes(request.headers.get("sec-fetch-site") ?? ""))
        )
          throw new ApiError(403, "invalid_origin");
        if (url.pathname === "/assets/shadow.js")
          return new Response(SHADOW_SCRIPT, {
            headers: {
              "Content-Type": "text/javascript; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        if (!write) {
          const session = sessions.issue(url.origin);
          const ids = options.shadow.listRunIds(options.owner_scope, options.evaluation_period_id);
          const html = renderEntry(ids, session.csrf);
          return new Response(html, {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
              "Set-Cookie": session.cookie,
              "X-CSRF-Token": session.csrf,
            },
          });
        }
        sessions.authenticate(request, url.origin, true);
        const data = await displayBody(request);
        const snapshot = options.shadow.snapshot(data.run_id, options);
        if (
          canonicalize(snapshot.owner_scope) !== canonicalize(options.owner_scope) ||
          snapshot.evaluation_period_id !== options.evaluation_period_id
        )
          throw new ApiError(403, "scope_denied");
        options.authorizeSourceRefs(snapshot.source_refs);
        const shown = options.shadow.displayRun({
          run_id: data.run_id,
          actor_ref: options.actor_ref,
          owner_scope: options.owner_scope,
          evaluation_period_id: options.evaluation_period_id,
        });
        return apiJson({
          run_id: shown.run.run_id,
          status: shown.run.status,
          evaluation_mode: shown.run.evaluation_mode,
          actual_model: shown.run.actual_model,
          output: shown.output,
          receipt: shown.receipt,
        });
      } catch (error) {
        const code = error instanceof Error ? error.message : "";
        const known: Record<string, number> = {
          policy_blocked: 403,
          scope_denied: 403,
          source_access_blocked: 403,
          exposure_persistence_failed: 503,
          hash_mismatch: 409,
        };
        return Object.hasOwn(known, code)
          ? apiJson({ error: { code } }, known[code])
          : apiFailure(error);
      }
    },
  };
}

function renderEntry(ids: string[], csrf: string): string {
  const choices = ids
    .filter((id) => UUID.test(id))
    .map((id) => `<option value="${id}">${id}</option>`)
    .join("");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="csrf-token" content="${csrf}"><title>Brain · 隔离影子评测</title><style>:root{--text:#202b32;--muted:#52616b;--line:#bbc7cb;--accent:#125b62;--paper:#fff}*{box-sizing:border-box}body{margin:0;background:#f5f7f8;color:var(--text);font:1rem/1.65 system-ui,sans-serif}main{max-width:48rem;margin:0 auto;padding:1.5rem 1rem}h1{font-size:1.65rem}a{color:var(--accent)}form,section{padding:1rem;border:1px solid var(--line);background:var(--paper);margin:1.5rem 0}select,button{font:inherit;padding:.65rem;max-width:100%;color:inherit}select{display:block;width:100%;margin:.5rem 0 1rem}button{background:var(--accent);color:white;border:0;margin-top:1rem;cursor:pointer}button:disabled{opacity:.5;cursor:default}:focus-visible{outline:3px solid var(--accent);outline-offset:3px}label{display:block}p,pre{overflow-wrap:anywhere}pre{white-space:pre-wrap;max-width:100%;font:inherit}.muted{color:var(--muted)}</style></head><body><main><a href="/">返回日常工作台</a><h1>隔离影子评测</h1><p><strong>先冻结正常决定，再查看本期评测结果。</strong>本入口仅用于离线 fixture 与独立评测，不调用真实 Jev，不影响日常选文或 Wiki 候选生成。</p><p>每次明确查看都会先保存曝光记录和服务端回执；此后同一期相关的人工接受会隔离保存，不能输出为独立基线。</p><form id="shadow-form"><label for="shadow-run">选择已有评测运行</label><select id="shadow-run" required><option value="">${choices ? "请选择运行" : "暂无运行，请先完成离线 fixture"}</option>${choices}</select><label><input id="shadow-confirm" type="checkbox" required> 我已冻结本期正常决定，确认仅作隔离评测</label><button id="shadow-show" type="submit" disabled>明确查看评测结果</button></form><p id="shadow-status" role="status" aria-live="polite" class="muted">结果尚未读取。本页不会预加载评测输出。</p><section id="shadow-result" hidden aria-labelledby="shadow-result-title"><h2 id="shadow-result-title">隔离评测结果</h2><pre id="shadow-output"></pre><p id="shadow-receipt"></p></section></main><script src="/assets/shadow.js" defer></script></body></html>`;
}

export function mountShadowConsole(document: Document, fetcher: typeof fetch = fetch): void {
  const form = document.getElementById("shadow-form") as HTMLFormElement;
  const chooser = document.getElementById("shadow-run") as HTMLSelectElement;
  const confirmed = document.getElementById("shadow-confirm") as HTMLInputElement;
  const button = document.getElementById("shadow-show") as HTMLButtonElement;
  const status = document.getElementById("shadow-status") as HTMLElement;
  const section = document.getElementById("shadow-result") as HTMLElement;
  const output = document.getElementById("shadow-output") as HTMLElement;
  const receipt = document.getElementById("shadow-receipt") as HTMLElement;
  let busy = false;
  const update = () => {
    button.disabled = busy || !chooser.value || !confirmed.checked;
  };
  chooser.addEventListener("change", update);
  confirmed.addEventListener("change", update);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (busy || !chooser.value || !confirmed.checked) return;
    busy = true;
    update();
    section.hidden = true;
    output.textContent = "";
    receipt.textContent = "";
    status.textContent = "正在核对来源权限并保存曝光回执…";
    try {
      const csrf =
        document.querySelector<HTMLMetaElement>('meta[name="csrf-token"]')?.content ?? "";
      const response = await fetcher("/api/bridge-shadow/display", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "content-type": "application/json", "x-csrf-token": csrf },
        body: JSON.stringify({ run_id: chooser.value, acknowledge_evaluation_only: true }),
      });
      const data = await response.json();
      if (!response.ok) {
        const messages: Record<string, string> = {
          invalid_session: "会话已过期，请刷新本页。",
          invalid_csrf: "会话已变化，请刷新本页。",
          policy_blocked: "来源权限已撤回或过期，结果不能展示。",
          source_access_blocked: "来源权限已撤回或过期，结果不能展示。",
          exposure_persistence_failed: "曝光记录保存失败，结果未展示。请修复本地评测存储后重试。",
        };
        throw new Error(messages[data.error?.code] ?? "评测结果暂不可展示，请核对运行和来源权限。");
      }
      output.textContent = JSON.stringify(
        {
          状态: data.status,
          模式: data.evaluation_mode,
          实际执行: data.actual_model,
          离线样例结果: data.output,
        },
        null,
        2,
      );
      receipt.textContent = `曝光已保存 · ${data.receipt.committed_at} · 回执 ${data.receipt.receipt_id}`;
      section.hidden = false;
      status.textContent = "已展示隔离评测结果。相关接受将带曝光状态保存。";
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : "读取失败，结果未展示。";
    } finally {
      busy = false;
      update();
    }
  });
  update();
}
const SHADOW_SCRIPT = `(${mountShadowConsole.toString()})(document);`;
