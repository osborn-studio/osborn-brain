/** Prompt assembly for wiki pages. The first line `PAGE <kind> <key>` is a machine-readable
 * header; every Source appears as `SOURCE <id>@<version> | ...` followed by its (truncated)
 * text. Only pack material enters the prompt: no vault content, no owner notes.
 */
import { ENTITY_SECTIONS, PROMPT_VERSION, THEME_SECTIONS } from "./pages.ts";
import type { PackCompany, PackSource } from "./source-pack.ts";

const RULES = `规则（${PROMPT_VERSION}）：
1. 只使用下面给出的材料，不引入任何外部知识，不猜测，不补全数字。
2. 每条断言必须附至少一条 quote：quote 是材料正文中逐字连续出现的一段原文（8–400 字符），不得改写、不得拼接。
3. section 只能取给定小节名之一。断言用中文，一句话，不含换行。
4. 材料不足就少写；宁缺毋滥。confidence 反映材料对断言的支撑程度。
5. 输出且只输出一个 JSON 对象：{"assertions":[{"section":"…","text":"…","quotes":[{"source_id":"…","quote":"…"}]}],"confidence":"high|medium|low"}。`;

function sourceHeader(source: PackSource): string {
  return `SOURCE ${source.id}@${source.source_version} | ${source.source_type} | ${source.available_at} | ${source.title.replace(/\s+/g, " ")}`;
}

function truncate(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n[…材料截断…]` : text;
}

export function entityPrompt(input: {
  company: PackCompany;
  sources: readonly PackSource[];
  maxSourceChars: number;
}): string {
  const { company } = input;
  const names = [...company.names_en, ...company.names_zh, ...company.aliases].join(" / ");
  const blocks = input.sources
    .map(
      (source) =>
        `${sourceHeader(source)}\n${truncate(source.raw_text, input.maxSourceChars)}\nEND SOURCE`,
    )
    .join("\n\n");
  return `PAGE entity ${company.entity_id}
任务：为下列公司生成 wiki 公司页的断言。
公司：${names}
代码：${company.tickers.join(", ") || "无"}
可用小节：${ENTITY_SECTIONS.join("、")}
${RULES}

材料：

${blocks}
`;
}

export interface ThemeCompanyInput {
  readonly company: PackCompany;
  readonly assertions: readonly string[];
}
export interface ThemeSnippet {
  readonly source: PackSource;
  readonly snippets: readonly string[];
}

export function themePrompt(input: {
  page_id: string;
  title: string;
  companies: readonly ThemeCompanyInput[];
  snippets: readonly ThemeSnippet[];
}): string {
  const companies = input.companies
    .map(
      (c) =>
        `公司 ${c.company.names_en[0] ?? c.company.entity_id}：\n${c.assertions.map((a) => `- ${a}`).join("\n")}`,
    )
    .join("\n\n");
  const sources = input.snippets
    .map(
      (s) => `${sourceHeader(s.source)}\n${s.snippets.map((q) => `> ${q}`).join("\n")}\nEND SOURCE`,
    )
    .join("\n\n");
  return `PAGE theme ${input.page_id}
任务：为主题页「${input.title}」生成跨公司的判断与证据断言。
可用小节：${THEME_SECTIONS.join("、")}
${RULES}
补充：quote 只能来自下面 SOURCE 段落中给出的原文片段。

各公司页已有断言（仅供综合，不可直接引用）：

${companies}

材料片段：

${sources}
`;
}
