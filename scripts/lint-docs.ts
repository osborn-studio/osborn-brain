import {
  type LintIssue,
  lintJsonSchemas,
  lintMarkdownDocuments,
} from "../src/quality/docs-lint.ts";

const ignoredPrefixes = [".git/", "dist/", "node_modules/", "vendor/"];

async function scanFiles(pattern: string): Promise<string[]> {
  const files: string[] = [];
  for await (const file of new Bun.Glob(pattern).scan({ cwd: ".", onlyFiles: true })) {
    if (!ignoredPrefixes.some((prefix) => file.startsWith(prefix))) {
      files.push(file);
    }
  }
  return files.sort();
}

const markdownPaths = await scanFiles("**/*.md");
const markdownDocuments = await Promise.all(
  markdownPaths.map(async (file) => ({ path: file, content: await Bun.file(file).text() })),
);

const schemaPaths = await scanFiles("**/*.schema.json");
const schemaIssues: LintIssue[] = [];
const schemaDocuments = [];
for (const file of schemaPaths) {
  try {
    schemaDocuments.push({ path: file, schema: await Bun.file(file).json() });
  } catch (error) {
    schemaIssues.push({
      code: "invalid_json_schema",
      path: file,
      detail: error instanceof Error ? error.message : String(error),
    });
  }
}

const issues = [
  ...lintMarkdownDocuments(markdownDocuments),
  ...schemaIssues,
  ...lintJsonSchemas(schemaDocuments),
];

if (issues.length > 0) {
  for (const issue of issues) {
    console.error(`${issue.path}: ${issue.code}: ${issue.detail}`);
  }
  process.exitCode = 1;
} else {
  console.log(
    `Documentation checks passed: ${markdownPaths.length} Markdown files, ${schemaPaths.length} JSON Schemas.`,
  );
}
