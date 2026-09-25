import type { ConsoleHealth, PathCheck, PathState } from "./health.ts";

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

const labels: Record<PathState, string> = {
  unconfigured: "尚未配置",
  invalid_path: "路径无效",
  missing: "目录缺失",
  not_directory: "不是目录",
  inaccessible: "权限不足",
  error: "检查失败",
  available: "目录可访问",
};

function directorySection(title: string, check: PathCheck): string {
  return `<section>
    <h2>${escapeHtml(title)} <span class="state">${escapeHtml(labels[check.state])}</span></h2>
    <p>${escapeHtml(check.message)}</p>
    <dl>
      <dt>配置路径</dt><dd><code>${escapeHtml(check.path ?? "未设置")}</code></dd>
      <dt>实际路径</dt><dd><code>${escapeHtml(check.resolved_path ?? "未取得")}</code></dd>
      <dt>检查时间</dt><dd><time>${escapeHtml(check.checked_at)}</time></dd>
      <dt>证据来源</dt><dd>${escapeHtml(check.evidence)}</dd>
    </dl>
  </section>`;
}

export function renderPage(health: ConsoleHealth): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>OSBORN Brain · 本地控制台</title>
  <link rel="icon" href="data:,">
  <style>
    :root { color-scheme: light; --ink: #202b32; --muted: #4b5b64; --line: #ced6da; --accent: #075b70; }
    * { box-sizing: border-box; }
    body { margin: 0; background: #f5f7f8; color: var(--ink); font: 1rem/1.65 system-ui, sans-serif; }
    main { max-width: 56rem; margin: 0 auto; padding: 2rem 1rem; }
    header { margin-bottom: 1.5rem; }
    h1 { font-size: 1.75rem; line-height: 1.3; margin: .5rem 0; }
    h2 { font-size: 1.125rem; margin: 0 0 .75rem; }
    p { margin: .5rem 0; }
    .mode { color: var(--accent); font-weight: 650; }
    .meta { color: var(--muted); font-size: .875rem; overflow-wrap: anywhere; }
    a { display: inline-block; color: var(--accent); padding: .5rem .75rem; margin-top: .75rem; border: 1px solid var(--accent); border-radius: .25rem; }
    a:focus-visible { outline: 3px solid var(--accent); outline-offset: 3px; }
    section { background: white; padding: 1.25rem; border: 1px solid var(--line); margin-bottom: 1rem; }
    .state { display: inline-block; margin-left: .5rem; font-size: .875rem; color: var(--muted); }
    dl { display: grid; grid-template-columns: 5rem minmax(0, 1fr); gap: .5rem 1rem; margin: 1rem 0 0; font-size: .875rem; }
    dt { color: var(--muted); }
    dd { margin: 0; overflow-wrap: anywhere; }
    code { font-family: ui-monospace, monospace; }
    li { margin: .5rem 0; }
    ul { padding-left: 1.25rem; margin-bottom: 0; }
    @media (max-width: 28rem) { main { padding: 1rem .75rem; } section { padding: 1rem; } dl { grid-template-columns: 1fr; gap: .25rem; } dd { margin-bottom: .5rem; } }
  </style>
</head>
<body>
<main>
  <header>
    <p class="mode">${escapeHtml(health.mode)} · ${escapeHtml(health.slice)} / 只读</p>
    <h1>OSBORN Brain 本地控制台</h1>
    <p>本页显示本机目录检查结果。文章处理尚未启用，任务数量与处理记录尚未接入。</p>
    <p class="meta">本次检查 checked_at：<time>${escapeHtml(health.checked_at)}</time>（UTC）</p>
    <a href="/">刷新状态</a>
  </header>
  ${directorySection("运行数据目录", health.runtime)}
  ${directorySection("原文来源目录", health.source)}
  <section>
    <h2>Provider <span class="state">未检查</span></h2>
    <p>${escapeHtml(health.provider.message)}</p>
    <p class="meta">${escapeHtml(health.provider.evidence)} · ${escapeHtml(health.provider.checked_at)}</p>
    <p>本地健康检查不依赖 GBrain；本页不检查 GBrain 或后台任务运行情况。</p>
  </section>
  <section>
    <h2>配置说明</h2>
    <p>启动前设置 <code>OSBORN_CONSOLE_RUNTIME_DIR</code> 和 <code>OSBORN_CONSOLE_SOURCE_DIR</code> 为绝对路径。未设置时保持“尚未配置”。</p>
    <p>运行目录建议位置：<code>~/Library/Application Support/OSBORN Brain/local-v0/</code>（请展开为绝对路径）。GET 仅检查目录元数据，不创建目录或数据库，不读取原文或凭证。</p>
    <p>端口由 <code>OSBORN_CONSOLE_PORT</code> 配置，默认 43127；仅监听 127.0.0.1。</p>
  </section>
  <section>
    <h2>后续功能 · 尚不可用</h2>
    <ul>
      <li>材料登记、版本、任务队列与恢复（T02）</li>
      <li>自动评分、模型调用、Curator 与引用阅读（T03–T04）</li>
      <li>运行批次、重试、暂停/恢复、用户判断与综合修订（T05）</li>
      <li>备份恢复、Dock 入口、登录启动与真人使用验收（T06–T08）</li>
    </ul>
  </section>
</main>
</body>
</html>`;
}

/** The operational shell contains only fixed copy; all domain records arrive after authentication. */
export function renderConsolePage(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>OSBORN Brain · 知识工作台</title>
<link rel="icon" href="data:,">
<style>
:root { color-scheme: light; --paper: #fff; --canvas: #f5f5f2; --ink: #222c30; --muted: #526065; --line: #b6bfbe; --accent: #145b50; --wash: #edf3ef; --warning: #70430b; }
* { box-sizing: border-box; }
body { margin: 0; background: var(--canvas); color: var(--ink); font: 1rem/1.65 system-ui, -apple-system, sans-serif; overflow-wrap: anywhere; }
header, main, footer { max-width: 88rem; margin: auto; padding: 1rem .75rem; }
header { border-bottom: 1px solid var(--line); }
h1 { font-size: 1.5rem; line-height: 1.3; margin: .25rem 0 .75rem; }
h2 { font-size: 1.25rem; line-height: 1.4; margin: 0 0 .75rem; }
h3 { font-size: 1rem; margin: 1.25rem 0 .5rem; }
p { margin: .5rem 0; }
#article-content p { white-space: pre-wrap; }
a { color: var(--accent); }
.kicker, .meta { font-size: .875rem; color: var(--muted); }
.kicker { letter-spacing: .125rem; }
.workspace { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1.5rem; }
.workspace > *, section, article, form, fieldset { min-width: 0; }
section { margin-bottom: 1.5rem; }
.reading { background: var(--paper); padding: 1rem; border-top: 3px solid var(--accent); }
.tools { border-top: 1px solid var(--line); padding-top: 1rem; }
.status-line, .actions { display: flex; align-items: center; flex-wrap: wrap; gap: .5rem 1rem; }
.notice { border-left: .25rem solid var(--accent); padding: .5rem .75rem; background: var(--wash); }
.caution { border-left-color: var(--warning); }
label, legend { font-weight: 600; }
label { display: block; margin: .75rem 0 .25rem; }
input, textarea, select, button { font: inherit; border: 1px solid var(--line); border-radius: .25rem; }
input, textarea, select { width: 100%; min-width: 0; max-width: 100%; padding: .5rem .75rem; color: var(--ink); background: var(--paper); }
textarea { resize: vertical; min-height: 6rem; }
input[type="checkbox"] { width: 1.25rem; height: 1.25rem; vertical-align: middle; margin: 0 .5rem 0 0; }
button { padding: .5rem .75rem; min-height: 2.75rem; color: var(--accent); background: var(--paper); cursor: pointer; }
button[type="submit"] { margin-top: .75rem; background: var(--accent); color: white; border-color: var(--accent); }
button:disabled { cursor: not-allowed; background: #e7eae7; color: #55605c; border-color: var(--line); }
:focus-visible { outline: 3px solid var(--accent); outline-offset: 3px; }
fieldset { margin: 1rem 0; padding: 0; border: 0; }
pre { white-space: pre-wrap; overflow-wrap: anywhere; max-width: 100%; padding: .75rem; background: var(--canvas); font: .875rem/1.75 ui-monospace, monospace; }
blockquote { margin: .5rem 0; border-left: 2px solid var(--line); padding-left: .75rem; white-space: pre-wrap; }
dl { margin: .5rem 0; display: grid; grid-template-columns: minmax(0, 1fr); gap: .25rem .75rem; }
dt { color: var(--muted); font-size: .875rem; } dd { margin: 0 0 .5rem; white-space: pre-wrap; }
ul, ol { padding-left: 1.25rem; }
.job-list, .inbox-list, .reading-list { list-style: none; padding: 0; }
.daily-reading, .inbox { background: var(--paper); padding: 1rem; border-top: 3px solid var(--accent); }
.inbox-list { max-height: 34rem; overflow-y: auto; padding-right: .5rem; }
.reading-list > li { border-top: 1px solid var(--line); padding: .75rem 0; }
.reading-list h3 { margin: 0 0 .25rem; }
.reading-list .actions { margin: .75rem 0; }
.reading-options { display: grid; grid-template-columns: 1fr; gap: 0 1rem; }
@media (min-width: 48rem) { .reading-options { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
.inbox-list > li { border-top: 1px solid var(--line); padding: .75rem 0; }
.inbox-list h3 { margin: 0 0 .25rem; font-size: 1.0625rem; }
.inbox-list label { display: flex; align-items: flex-start; gap: .5rem; margin: 0; }
.inbox-list input { flex: 0 0 1.25rem; margin-top: .375rem; }
.inbox-list .actions { margin-top: .5rem; }
.inbox-preview { border-top: 1px solid var(--line); margin-top: 1rem; padding-top: 1rem; }
.job-row { border-bottom: 1px solid var(--line); padding: .75rem 0; }
.job-row p { margin: .25rem 0; }
.job-row code { font-size: .75rem; }
summary { cursor: pointer; padding: .5rem 0; font-weight: 600; }
.records { border-top: 1px solid var(--line); margin-top: 1rem; }
[hidden] { display: none !important; }
.skip { position: absolute; left: .75rem; top: -5rem; background: var(--paper); padding: .75rem; z-index: 1; }
.skip:focus { top: .5rem; }
footer { border-top: 1px solid var(--line); color: var(--muted); font-size: .875rem; }
@media (min-width: 48rem) { header, main, footer { padding: 1.5rem; } .reading { padding: 1.5rem; } dl { grid-template-columns: 8rem minmax(0, 1fr); } .editors { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 1.5rem; } }
@media (min-width: 64rem) { .workspace { grid-template-columns: minmax(0, 1fr) 20rem; gap: 2rem; } .tools { border-top: 0; border-left: 1px solid var(--line); padding: 0 0 0 1.5rem; } }
@media (min-width: 90rem) { header, main, footer { padding: 1.5rem 2rem; } .workspace { grid-template-columns: minmax(0, 1fr) 24rem; } }
</style>
<script src="/assets/console.js" defer></script>
</head>
<body>
<a class="skip" href="#work">跳到阅读与判断</a>
<header>
<p class="kicker">OSBORN BRAIN / MAC MINI</p>
<h1>知识工作台</h1>
<div class="status-line"><span id="service-status">服务：正在加载</span><span id="pause-status">暂停状态：待检查</span><span id="work-status">当前工作：待检查</span></div>
<p id="checked-status" class="meta">首版开发中 · 仅显示已接入的任务状态</p>
<div class="actions"><button id="refresh" type="button">刷新状态</button><button id="pause" type="button" disabled>暂停自动处理</button><button id="resume" type="button" disabled>恢复自动处理</button><button id="machine-emergency-pause" type="button" hidden disabled>紧急暂停云端加工</button></div>
<p id="poll-status" role="status" aria-live="polite">正在加载任务与服务状态…</p>
<p id="action-status" role="status" aria-live="polite" aria-atomic="true">填写材料或打开已有成果后开始工作。</p>
<p id="session-status" role="alert" hidden>会话已过期。请先复制未保存文字，再重新打开控制台。</p>
<a id="reconnect" href="/" hidden>重新打开控制台</a>
<noscript><p>需要启用 JavaScript 才能读取任务和保存判断。未启用时不会发送操作。</p></noscript>
</header>
<main id="work" tabindex="-1">
<section class="daily-reading" aria-labelledby="reading-heading">
<h2 id="reading-heading">今天读什么</h2>
<p>围绕一个实际问题，安排 60–120 分钟的阅读。计划从最近收件中选文，保留未入选材料供你复核。</p>
<p class="meta">关键词与适用的已有模型建议用于初筛；规则分单独展示。计划保存后保持不变，生成计划不调用模型；选文准确率尚未校准。</p>
<form id="reading-form" aria-labelledby="reading-heading">
<label for="reading-question">今天想解决什么问题？</label><textarea id="reading-question" required maxlength="4096"></textarea>
<label for="reading-keywords">重点关键词（最多 12 个，用逗号分隔）</label><input id="reading-keywords" required maxlength="1200" aria-describedby="reading-keywords-help">
<p id="reading-keywords-help" class="meta">每个词最多 64 字。请明确写出你关注的词，例如“知识库，自动采集，检索”。系统只匹配你填写的关键词。</p>
<div class="reading-options"><div><label for="reading-domain">阅读领域</label><select id="reading-domain" required><option value="">请选择</option><option value="finance">财经与投资</option><option value="biopharma">生物医药</option><option value="technology">科技与工程</option><option value="socio-political">社会与政治</option><option value="linguistics">语言与表达</option><option value="mindset">思维与成长</option></select></div><div><label for="reading-minutes">本次阅读时间</label><select id="reading-minutes" required><option value="60">60 分钟</option><option value="90" selected>90 分钟</option><option value="120">120 分钟</option></select></div></div>
<div class="actions"><button id="reading-submit" type="submit" disabled>生成阅读计划</button><button id="reading-refresh" type="button">读取最近计划</button></div>
</form>
<p id="reading-status" role="status" aria-live="polite">正在读取最近保存的计划…</p>
<div id="reading-plan" hidden><div id="reading-summary" class="notice"></div>
<h3>本次选读</h3><ol id="reading-selected" class="reading-list" aria-label="本次选读"></ol>
<details id="reading-other"><summary id="reading-other-summary">未入选材料</summary><ul id="reading-candidates" class="reading-list" aria-label="未入选材料"></ul></details>
<div id="reading-evaluation" class="notice caution" aria-label="选文反馈统计"></div>
</div>
<p id="reading-preview-status" role="status" aria-live="polite"></p><article id="reading-preview" aria-label="计划原文预览" hidden></article>
<section id="reading-feedback" aria-labelledby="reading-feedback-heading" hidden>
<h3 id="reading-feedback-heading" tabindex="-1">我的选文反馈</h3>
<p id="reading-feedback-binding" class="meta"></p>
<form id="reading-feedback-form" aria-labelledby="reading-feedback-heading">
<label for="reading-feedback-phase">反馈阶段</label><select id="reading-feedback-phase" required><option value="">请选择</option><option value="before_reading">阅读前：对选文的预期</option><option value="after_reading">阅读后：实际阅读感受</option></select>
<label for="reading-feedback-decision">这篇文章对你是否值得读？</label><select id="reading-feedback-decision" required><option value="">请选择</option><option value="worth_reading">值得读</option><option value="defer">暂缓</option><option value="not_relevant">与当前问题无关</option></select>
<label for="reading-feedback-reason">你的实际理由</label><textarea id="reading-feedback-reason" required maxlength="1024"></textarea>
<p class="meta">请填写自己的判断。打开文章、停留时间或 AI 建议不会自动成为你的反馈。</p>
<button id="reading-feedback-submit" type="submit" disabled>保存选文反馈</button>
</form>
<p id="reading-feedback-status" role="status" aria-live="polite"></p><div id="reading-feedback-records" aria-label="已保存的选文反馈"></div>
</section>
</section>
<section class="inbox" aria-labelledby="inbox-heading">
<h2 id="inbox-heading">IMA 收件箱</h2>
<p class="meta">新材料从已配置的 IMA 同步目录自动收件。先预览原文，再选择最多 5 篇进行评分与提炼；收件和预览本身不调用模型。</p>
<div class="actions"><button id="inbox-scan" type="button" disabled>检查新收件</button><a href="#batch-heading">查看所选并运行</a></div>
<p id="inbox-status" role="status" aria-live="polite">正在读取收件状态…</p>
<div id="inbox-issues" class="notice caution" aria-label="本次收件异常" hidden></div>
<p id="inbox-selection" role="status" aria-live="polite">已选 0 / 5 篇。</p>
<ul id="inbox-items" class="inbox-list" aria-label="最近收件"></ul>
<div class="inbox-preview">
<p id="inbox-preview-status" role="status" aria-live="polite">点击“预览原文”核对已保存的内容，不会改变下方的阅读成果或判断草稿。</p>
<article id="inbox-preview" aria-label="收件原文预览" hidden></article>
</div>
</section>
<div class="workspace">
<div>
<section class="reading" aria-labelledby="reader-heading">
<h2 id="reader-heading" tabindex="-1">阅读与证据</h2>
<details id="advanced-artifact"><summary>高级：通过成果 ID 打开</summary>
<form id="artifact-form" aria-labelledby="reader-heading">
<label for="artifact-id">成果 ID</label><input id="artifact-id" required autocomplete="off" spellcheck="false" aria-describedby="artifact-help" placeholder="art_…">
<p id="artifact-help" class="meta">粘贴已登记的 art_ ID。原文与来源地址仅作文字展示。</p>
<button id="artifact-submit" type="submit" disabled>打开文章</button>
</form>
</details>
<p id="reader-status" role="status" aria-live="polite">尚未打开文章成果。收件完成加工后，点击“打开阅读”查看摘要、引用与原文。</p>
<article id="article-content" aria-label="文章成果" hidden></article>
</section>
<div class="editors">
<section aria-labelledby="judgment-heading">
<h2 id="judgment-heading">我的判断</h2>
<p class="meta">以 owner 身份保存你的实际文字。AI 建议保留在阅读区，不会自动成为你的意见。</p>
<p id="judgment-binding" class="meta">请先打开文章；判断将绑定当前来源版本。</p>
<form id="judgment-form" aria-labelledby="judgment-heading">
<label for="judgment-question">研究问题</label><textarea id="judgment-question" required maxlength="16384"></textarea>
<label for="judgment-text">我的判断正文</label><textarea id="judgment-text" required maxlength="16384"></textarea>
<label for="judgment-decision">我的决定</label><input id="judgment-decision" required maxlength="128">
<label for="judgment-reason">判断依据</label><textarea id="judgment-reason" required maxlength="16384"></textarea>
<button id="judgment-submit" type="submit" disabled>保存我的判断</button>
</form>
</section>
<section aria-labelledby="wiki-heading">
<h2 id="wiki-heading">Wiki 综合修订</h2>
<p class="meta">保存实际正文，引用当前文章的主张与来源版本。前版必须明确选择；并发修订冲突不会覆盖。</p>
<form id="wiki-form" aria-labelledby="wiki-heading">
<label for="wiki-question">综合问题</label><textarea id="wiki-question" required maxlength="16384"></textarea>
<label for="wiki-text">综合正文</label><textarea id="wiki-text" required maxlength="65536"></textarea>
<label for="wiki-mode">修订方式</label><select id="wiki-mode" required><option value="">请选择</option><option value="first">首版（没有前版）</option><option value="next">下一版（指定前版）</option></select>
<label for="wiki-previous">前版 WikiRevision ID</label><input id="wiki-previous" autocomplete="off" spellcheck="false" aria-describedby="wiki-previous-help" disabled>
<p id="wiki-previous-help" class="meta">下一版需粘贴 wiki_ ID；可从下方已保存记录复制。</p>
<label for="wiki-reason">变更原因</label><textarea id="wiki-reason" required maxlength="16384"></textarea>
<label for="wiki-dispute">争议范围（无争议也需说明）</label><textarea id="wiki-dispute" required maxlength="16384"></textarea>
<fieldset><legend>引用当前文章的主张</legend><p class="meta">按实际正文选择引用；没有引用时仍保存当前来源版本。</p><div id="wiki-claims">请先打开文章。</div></fieldset>
<button id="wiki-submit" type="submit" disabled>保存 Wiki 修订</button>
</form>
</section>
</div>
<section class="records" aria-labelledby="records-heading">
<h2 id="records-heading">已保存的判断与修订</h2>
<button id="load-records" type="button">读取最近记录</button>
<p id="records-status" role="status" aria-live="polite">尚未加载。重开页面后可读取最近 50 条判断和 50 条修订。</p>
<div id="records-content"></div>
</section>
</div>
<aside class="tools" aria-label="任务与批次">
<section aria-labelledby="jobs-heading"><h2 id="jobs-heading">任务队列</h2><p class="meta">最近 50 个阶段，按更新时间核对进度。成功阶段不因重试而重新执行。</p><p id="jobs-status">正在加载任务…</p><ul id="jobs" class="job-list"></ul></section>
<section aria-labelledby="batch-heading">
<h2 id="batch-heading" tabindex="-1">运行所选文章</h2>
<p id="batch-selection" class="notice">尚未选文。请在收件箱选择 1–5 篇，或展开高级设置输入已登记版本。</p>
<form id="batch-form" aria-labelledby="batch-heading">
<details id="advanced-batch"><summary>高级：手动指定来源版本</summary>
<label for="batch-versions">来源版本 ID（1–5 个）</label><textarea id="batch-versions" required spellcheck="false" aria-describedby="batch-help" placeholder="ver_…&#10;ver_…"></textarea>
<p id="batch-help" class="meta">每行一个，或以逗号分隔。只接受已登记版本 ID，不接受文件路径。</p>
</details>
<label for="batch-question">这批文章要帮助你回答什么问题？</label><textarea id="batch-question" required maxlength="16384"></textarea>
<label for="batch-revision">明确处理修订号</label><input id="batch-revision" required maxlength="128" pattern="[A-Za-z0-9_-]{1,128}" aria-describedby="revision-help" spellcheck="false" autocomplete="off">
<p id="revision-help" class="meta">仅字母、数字、下划线或连字符。相同输入与修订复用成功阶段；新修订可能产生新费用。</p>
<label for="batch-public"><input id="batch-public" type="checkbox" required>我确认这些材料公开，且获准交给已配置的云 Provider 处理</label>
<p class="meta">运行本批会恢复自动处理。费用以服务端预算为准；无可靠账单回执时金额未知，不能视为硬账单封顶。</p>
<button id="batch-submit" type="submit" disabled>运行本批</button>
</form>
</section>
<section aria-labelledby="backup-heading" aria-describedby="backup-help">
<h2 id="backup-heading">备份与恢复 <span class="meta">Backup &amp; Recovery</span></h2>
<p id="backup-help" class="meta">内置盘副本用于软件回滚。跨盘保护依赖启动时已核实的独立磁盘配置与完整校验；不代表真实坏机恢复演练已通过。</p>
<h3 id="backup-internal-heading">内置盘备份</h3>
<p id="backup-internal-status" role="status" aria-live="polite">尚未检查</p>
<div class="actions" role="group" aria-labelledby="backup-internal-heading">
<button id="backup-internal-create" type="button" disabled>创建内置盘备份</button>
<button id="backup-internal-verify" type="button" disabled>校验最新内置盘备份</button>
<button id="backup-internal-restore-candidate" type="button" disabled>从内置盘备份创建离线恢复候选</button>
</div>
<h3 id="backup-independent-heading">独立磁盘备份</h3>
<p id="backup-independent-status" role="status" aria-live="polite">尚未检查</p>
<div class="actions" role="group" aria-labelledby="backup-independent-heading">
<button id="backup-independent-create" type="button" disabled>创建独立磁盘备份</button>
<button id="backup-independent-verify" type="button" disabled>校验最新独立磁盘备份</button>
<button id="backup-independent-restore-candidate" type="button" disabled>从独立磁盘备份创建离线恢复候选</button>
</div>
<p id="backup-recovery-status" role="status" aria-live="polite">离线恢复候选：尚未创建</p>
<p class="notice caution">恢复仅创建离线候选，不替换或启动当前服务。候选目录必须为空；切换运行库、重新授权与来源映射需另行核对。服务重启后请先校验最新备份。</p>
</section>
<section aria-labelledby="help-heading"><h2 id="help-heading">操作与恢复</h2>
<p>关闭窗口只关闭界面，后台任务继续。暂停会停止领取新阶段；当前调用仍会完成并保存回执。</p>
<p>重试仅针对符合条件的失败、受阻、中断或结果未知阶段。outcome_unknown 表示调用可能已经计费，重试可能重复计费；必须确认后执行。</p>
<p>遇到 conflict 请核对原回执与修订身份，不应反复重跑。源卷缺失、授权或额度异常需先恢复对应依赖，再明确重试。</p>
<p>错误显示稳定代码。安装与登录启动需后续任务验收；本页不会自动修复整机服务。</p>
</section>
</aside>
</div>
</main>
<footer>原文定位通过不代表外部事实已核实。语义支持待复核；真人阅读判断与技术闭环分别验收。</footer>
</body>
</html>`;
}
