import { expect, test } from "bun:test";
import { CONSOLE_SCRIPT } from "../../src/local-console/client.ts";
import { renderConsolePage } from "../../src/local-console/page.ts";

test("operational shell is content-free, semantic, labelled and mobile-first", () => {
  const html = renderConsolePage();
  expect(html.match(/<h1[ >]/g)).toHaveLength(1);
  for (const landmark of ["header", "main", "aside", "footer"])
    expect(html).toContain(`<${landmark}`);
  for (const id of ["batch", "artifact", "judgment", "wiki"])
    expect(html).toContain(`<form id="${id}-form"`);
  for (const match of html.matchAll(/<(?:input|textarea|select)\b[^>]*id="([^"]+)"/g))
    expect(html).toContain(`for="${match[1]}"`);
  expect(html).toContain('aria-live="polite"');
  expect(html).toContain(":focus-visible");
  for (const width of ["48rem", "64rem", "90rem"]) expect(html).toContain(`min-width: ${width}`);
  expect(html).toContain("minmax(0, 1fr)");
  expect(html).toContain("overflow-wrap: anywhere");
  expect(html).toContain("white-space: pre-wrap");
  expect(html).not.toMatch(/<table|on(?:click|load|error)=|<script>(?!<\/script>)/);
  expect(html).toContain('<script src="/assets/console.js" defer></script>');
  expect(html).not.toContain("csrf-token");
  for (const copy of ["正在加载", "尚未打开文章", "我的判断", "Wiki", "关闭窗口", "重复计费"])
    expect(html).toContain(copy);
});

test("fixed client script has no HTML sinks, storage access, inline compilation or remote imports", async () => {
  const source = await Bun.file(
    new URL("../../src/local-console/client.ts", import.meta.url),
  ).text();
  expect(CONSOLE_SCRIPT).not.toMatch(
    /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\s*\(|new Function|localStorage|sessionStorage|\.cookie\b|https?:\/\/|import\s*\(/,
  );
  expect(CONSOLE_SCRIPT).toContain("textContent");
  expect(CONSOLE_SCRIPT).toContain('credentials: "same-origin"');
  expect(CONSOLE_SCRIPT).toContain('mode: "same-origin"');
  for (const copy of ["暂无任务", "会话已过期", "加载失败", "正在加载", "重复计费"])
    expect(source).toContain(copy);
});

test("backup section has labelled fixed mobile actions, live status and explicit offline limitations", () => {
  const html = renderConsolePage();
  expect(html).toContain('aria-labelledby="backup-heading" aria-describedby="backup-help"');
  for (const target of ["internal", "independent"]) {
    expect(html).toContain(`id="backup-${target}-status" role="status" aria-live="polite"`);
    for (const operation of ["create", "verify", "restore-candidate"])
      expect(html).toContain(`id="backup-${target}-${operation}" type="button" disabled`);
  }
  for (const copy of [
    "离线候选",
    "不替换或启动当前服务",
    "候选目录必须为空",
    "跨盘保护",
    "不代表真实坏机恢复演练已通过",
  ])
    expect(html).toContain(copy);
  expect(html).not.toMatch(
    /id="backup-[^"]*"[^>]*<(?:input|textarea)|备份恢复、安装与登录启动尚不可用/,
  );
  expect(CONSOLE_SCRIPT).not.toMatch(/\/prune|\/uninstall|manifestPath|backupRoot|fault_domain/);
});
