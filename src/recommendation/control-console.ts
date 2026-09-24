/// <reference lib="dom" />
import { ApiError, apiFailure, apiJson } from "../local-console/api.ts";
import type { ConsoleExtension } from "../local-console/server.ts";

async function boundedJSON(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
): Promise<unknown> {
  if (!body) throw new ApiError(400, "invalid_body");
  const reader = body.getReader();
  let bytes = 0;
  const chunks: Uint8Array[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ApiError(504, "body_timeout")), 5000);
  });
  try {
    for (;;) {
      const r = await Promise.race([reader.read(), timeout]);
      if (r.done) break;
      bytes += r.value.length;
      if (bytes > limit) throw new ApiError(413, "body_too_large");
      chunks.push(r.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
/** The endpoint and dedicated bearer are server configuration, never browser input. */
export function createPolicyTransport(
  endpoint: string,
  token: string,
  fetcher: typeof fetch = fetch,
) {
  const url = new URL(endpoint);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/api/brain-policy-control" ||
    token.length < 32 ||
    token.length > 1000
  )
    throw new Error("invalid_policy_control_config");
  return async (input: unknown) => {
    const r = await fetcher(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(input),
      redirect: "error",
      signal: AbortSignal.timeout(25000),
    });
    const value = (await boundedJSON(r.body, 65536)) as Record<string, unknown>;
    if (!r.ok || value?.ok !== true)
      throw new ApiError(
        503,
        typeof value?.code === "string" && /^[A-Z_]+$/.test(value.code)
          ? value.code
          : "control_unavailable",
      );
    return value;
  };
}
export function createPolicyConsole(call: (input: unknown) => Promise<unknown>): ConsoleExtension {
  let busy = false;
  return {
    html: "",
    script: "",
    async handle(request, url, sessions) {
      if (
        !["/reading-policy", "/assets/reading-policy.js", "/api/reading-policy"].includes(
          url.pathname,
        )
      )
        return null;
      try {
        const write = url.pathname === "/api/reading-policy";
        if (url.search || url.hash) throw new ApiError(404, "not_found");
        if (request.method !== (write ? "POST" : "GET"))
          throw new ApiError(405, "method_not_allowed");
        if (
          (write && request.headers.get("origin") !== url.origin) ||
          (request.headers.has("origin") && request.headers.get("origin") !== url.origin)
        )
          throw new ApiError(403, "invalid_origin");
        if (url.pathname === "/assets/reading-policy.js")
          return new Response(SCRIPT, {
            headers: { "Content-Type": "text/javascript; charset=utf-8" },
          });
        if (!write) {
          const session = sessions.issue(url.origin);
          return new Response(page(session.csrf), {
            headers: { "Content-Type": "text/html; charset=utf-8", "Set-Cookie": session.cookie },
          });
        }
        sessions.authenticate(request, url.origin, true);
        if (
          !/^application\/json(?:;\s*charset=utf-8)?$/i.test(
            request.headers.get("content-type") ?? "",
          ) ||
          request.headers.has("content-encoding")
        )
          throw new ApiError(415, "json_required");
        const input = (await boundedJSON(request.body, 4096)) as Record<string, unknown>;
        if (
          !input ||
          typeof input !== "object" ||
          Array.isArray(input) ||
          !["status", "shadow", "activate", "rollback", "pause"].includes(String(input.action))
        )
          throw new ApiError(400, "invalid_input");
        if (busy) throw new ApiError(429, "control_busy");
        busy = true;
        try {
          return apiJson(await call(input));
        } finally {
          busy = false;
        }
      } catch (e) {
        return apiFailure(e);
      }
    },
  };
}
function page(csrf: string) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="csrf-token" content="${csrf}"><title>Brain · 阅读策略</title><style>*{box-sizing:border-box}body{margin:0;background:#f4f6f8;color:#20303b;font:16px/1.65 system-ui}main{max-width:55rem;margin:auto;padding:1.5rem}section{background:white;border:1px solid #ccd5dc;border-radius:8px;padding:1rem;margin:1rem 0}button,select{font:inherit;padding:.65rem;margin:.3rem;max-width:100%}button{cursor:pointer}button:disabled{cursor:default;opacity:.5}pre{white-space:pre-wrap;overflow-wrap:anywhere;font:inherit}label{display:block}h1{font-size:1.6rem}:focus-visible{outline:3px solid #137080}</style></head><body><main><h1>阅读策略控制台</h1><p>Brain 管理策略，PA 保存生效状态。影子比较只统计两个版本的选文差异，不证明推荐更好，不修改正式选文与偏好。</p><section><h2>当前状态</h2><button id="refresh">刷新状态</button><pre id="state">尚未连接</pre></section><section><h2>同一批材料比较</h2><label>阅读预算 <select id="budget"><option>60</option><option selected>90</option><option>120</option></select> 分钟</label><button id="shadow" disabled>运行影子比较</button><pre id="metrics">尚无比较结果</pre></section><section><h2>版本控制</h2><label><input id="confirm" type="checkbox"> 我已查看版本和比较结果，确认手动切换</label><button id="activate" disabled>切换到候选版本</button><button id="rollback" disabled>回滚到固定基线</button><button id="pause">暂停推荐</button><p>切换和回滚均不解除暂停。恢复运行需完成部署验收；紧急暂停也可直接在 PA 执行。</p></section><p id="message" role="status" aria-live="polite"></p><button id="retry" hidden>重试同一请求</button></main><script src="/assets/reading-policy.js" defer></script></body></html>`;
}
const SCRIPT = `(()=>{
 const $=id=>document.getElementById(id);let state=null,busy=false,pending=null;
 const update=()=>{for(const id of ['refresh','pause','retry'])$(id).disabled=busy;for(const id of ['shadow','activate','rollback'])$(id).disabled=busy||!state||!state.compatible||(id!=='shadow'&&!$('confirm').checked);};
 async function send(v){busy=true;update();$('message').textContent='处理中…';try{const r=await fetch('/api/reading-policy',{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':document.querySelector('meta[name="csrf-token"]').content},body:JSON.stringify(v)});const d=await r.json();if(!r.ok||!d.ok)throw new Error(d.error?.code||d.code||'连接失败');pending=null;$('retry').hidden=true;
 if(v.action==='status'){state=d;$('state').textContent=(d.enabled?'运行中':'已暂停')+' · generation '+d.generation+' / runtime '+d.runtime_generation+'\\n当前包 '+d.active+'\\n固定基线 '+d.last_good+'\\n数据类别 '+d.traffic_class+' · 部署兼容 '+d.compatible;$('metrics').textContent=JSON.stringify(d.shadows,null,2);}
 else{if(d.metrics)$('metrics').textContent=JSON.stringify(d.metrics,null,2);state=null;$('state').textContent='操作已返回回执，请刷新状态';$('confirm').checked=false;}
 $('message').textContent=v.action==='status'?'状态已更新':'操作成功，回执 '+(d.request_id||d.id||'');
 }catch(e){state=null;$('state').textContent='状态未知，请刷新；不得沿用旧版本状态';$('message').textContent=e.message;if(v.action!=='status'){pending=v;$('retry').hidden=false;}}
 finally{busy=false;update();}}
 $('confirm').onchange=update;$('refresh').onclick=()=>send({action:'status'});$('retry').onclick=()=>pending&&send(pending);
 $('pause').onclick=()=>send({action:'pause',request_id:crypto.randomUUID(),reason:'owner_emergency'});
 for(const action of ['shadow','activate','rollback'])$(action).onclick=()=>{if(!state)return;const v={action,request_id:crypto.randomUUID(),generation:state.generation,runtime_generation:state.runtime_generation};if(action==='shadow'){v.epoch=state.epoch;v.budget_minutes=Number($('budget').value);}else{v.reason=action==='activate'?'owner_reviewed':'baseline_recovery';if(action==='activate')v.target=state.candidate;}send(v);};update();
})();`;
