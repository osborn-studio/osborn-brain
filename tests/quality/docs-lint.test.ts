import { describe, expect, it } from "bun:test";

import { lintJsonSchemas, lintMarkdownDocuments } from "../../src/quality/docs-lint.ts";

describe("lintMarkdownDocuments", () => {
  it("accepts valid frontmatter and resolvable wikilinks", () => {
    const issues = lintMarkdownDocuments([
      {
        path: "notes/Source.md",
        content: "---\ntype: source\nstatus: reviewed\n---\n# Source\n",
      },
      {
        path: "notes/Consumer.md",
        content: "---\ntype: project_doc\n---\n# Consumer\n\n- [[Source]]\n",
      },
    ]);

    expect(issues).toEqual([]);
  });

  it("reports invalid YAML frontmatter", () => {
    const issues = lintMarkdownDocuments([
      {
        path: "notes/Broken.md",
        content: "---\ntags: [broken\n---\n# Broken\n",
      },
    ]);

    expect(issues.some((issue) => issue.code === "invalid_frontmatter")).toBe(true);
  });

  it("reports unbalanced fenced code blocks", () => {
    const issues = lintMarkdownDocuments([
      { path: "notes/Broken.md", content: "# Broken\n\n```ts\nconst value = 1;\n" },
    ]);

    expect(issues).toContainEqual({
      code: "unbalanced_fence",
      path: "notes/Broken.md",
      detail: "Fenced code block is not closed",
    });
  });

  it("reports duplicate task IDs across documents", () => {
    const issues = lintMarkdownDocuments([
      { path: "one.md", content: "## Task A-01: First\n" },
      { path: "two.md", content: "## Task A-01: Duplicate\n" },
    ]);

    expect(issues.some((issue) => issue.code === "duplicate_task_id")).toBe(true);
  });

  it("reports broken wikilinks outside code fences", () => {
    const issues = lintMarkdownDocuments([
      { path: "notes/Consumer.md", content: "# Consumer\n\n- [[Missing Note]]\n" },
    ]);

    expect(issues).toContainEqual({
      code: "broken_wikilink",
      path: "notes/Consumer.md",
      detail: "Missing Note",
    });
  });

  it("ignores example wikilinks inside fenced code blocks", () => {
    const issues = lintMarkdownDocuments([
      {
        path: "notes/Examples.md",
        content: "# Examples\n\n```yaml\nrelated:\n  - '[[Future Note]]'\n```\n",
      },
    ]);

    expect(issues).toEqual([]);
  });
});

describe("lintJsonSchemas", () => {
  it("reports JSON Schemas that cannot be compiled", () => {
    expect(
      lintJsonSchemas([
        {
          path: "config/broken.schema.json",
          schema: { type: "definitely-not-a-json-schema-type" },
        },
      ]),
    ).toContainEqual({
      code: "invalid_json_schema",
      path: "config/broken.schema.json",
      detail: expect.any(String),
    });
  });
});
