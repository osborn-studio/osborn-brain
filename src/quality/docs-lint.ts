import path from "node:path";

import Ajv, { type AnySchema } from "ajv";
import { parseDocument } from "yaml";

export interface MarkdownDocument {
  path: string;
  content: string;
}

export interface JsonSchemaDocument {
  path: string;
  schema: unknown;
}

export interface LintIssue {
  code:
    | "broken_wikilink"
    | "duplicate_task_id"
    | "invalid_frontmatter"
    | "invalid_json_schema"
    | "unbalanced_fence";
  path: string;
  detail: string;
}

interface VisibleMarkdown {
  content: string;
  balanced: boolean;
}

function normalizeNotePath(value: string): string {
  return value.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\.md$/i, "");
}

function visibleMarkdown(content: string): VisibleMarkdown {
  const visible: string[] = [];
  let activeFence: "```" | "~~~" | null = null;

  for (const line of content.split("\n")) {
    const fence = line.match(/^\s*(```|~~~)/)?.[1] as "```" | "~~~" | undefined;
    if (fence !== undefined) {
      if (activeFence === null) {
        activeFence = fence;
      } else if (activeFence === fence) {
        activeFence = null;
      }
      continue;
    }

    if (activeFence === null) {
      visible.push(line);
    }
  }

  return { content: visible.join("\n"), balanced: activeFence === null };
}

function lintFrontmatter(document: MarkdownDocument): LintIssue[] {
  if (!document.content.startsWith("---\n")) {
    return [];
  }

  const closingIndex = document.content.indexOf("\n---\n", 4);
  if (closingIndex === -1) {
    return [
      {
        code: "invalid_frontmatter",
        path: document.path,
        detail: "Frontmatter closing delimiter is missing",
      },
    ];
  }

  const frontmatter = document.content.slice(4, closingIndex);
  const parsed = parseDocument(frontmatter);
  if (parsed.errors.length === 0) {
    return [];
  }

  return [
    {
      code: "invalid_frontmatter",
      path: document.path,
      detail: parsed.errors.map((error) => error.message).join("; "),
    },
  ];
}

export function lintMarkdownDocuments(documents: MarkdownDocument[]): LintIssue[] {
  const issues: LintIssue[] = [];
  const taskOwners = new Map<string, string>();
  const normalizedPaths = new Set(documents.map((document) => normalizeNotePath(document.path)));
  const basenames = new Set(
    documents.map((document) => path.posix.basename(normalizeNotePath(document.path))),
  );

  for (const document of documents) {
    issues.push(...lintFrontmatter(document));

    const visible = visibleMarkdown(document.content);
    if (!visible.balanced) {
      issues.push({
        code: "unbalanced_fence",
        path: document.path,
        detail: "Fenced code block is not closed",
      });
    }

    for (const match of visible.content.matchAll(/^## Task ([A-Z][A-Z0-9]*-\d+):/gm)) {
      const taskId = match[1];
      if (taskId === undefined) {
        continue;
      }
      const firstOwner = taskOwners.get(taskId);
      if (firstOwner !== undefined) {
        issues.push({
          code: "duplicate_task_id",
          path: document.path,
          detail: `${taskId} already appears in ${firstOwner}`,
        });
      } else {
        taskOwners.set(taskId, document.path);
      }
    }

    for (const match of visible.content.matchAll(/\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]/g)) {
      const target = match[1]?.trim();
      if (target === undefined || target.length === 0) {
        continue;
      }
      const normalizedTarget = normalizeNotePath(target);
      const targetBasename = path.posix.basename(normalizedTarget);
      if (!normalizedPaths.has(normalizedTarget) && !basenames.has(targetBasename)) {
        issues.push({ code: "broken_wikilink", path: document.path, detail: target });
      }
    }
  }

  return issues;
}

export function lintJsonSchemas(documents: JsonSchemaDocument[]): LintIssue[] {
  const issues: LintIssue[] = [];

  for (const document of documents) {
    try {
      const ajv = new Ajv({ allErrors: true, strict: true });
      ajv.compile(document.schema as AnySchema);
    } catch (error) {
      issues.push({
        code: "invalid_json_schema",
        path: document.path,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return issues;
}
