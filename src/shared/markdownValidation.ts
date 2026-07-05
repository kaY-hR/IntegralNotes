export type MarkdownValidationSeverity = "error" | "warning";

export interface MarkdownValidationIssue {
  code: string;
  column: number;
  line: number;
  message: string;
  severity: MarkdownValidationSeverity;
}

export interface MarkdownValidationResult {
  issues: MarkdownValidationIssue[];
  ok: boolean;
}

export interface MarkdownValidationContext {
  /** 現在の note が所有する note フォルダの workspace relative path（例: .storage/notes/FL-XXXX）。 */
  ownNoteFolderPath?: string | null;
}

interface ScalarReference {
  column: number;
  line: number;
  value: string;
}

interface ParsedIntegralBlock {
  blockIndex: number;
  id: ScalarReference | null;
  startLine: number;
}

const INTEGRAL_BLOCK_LANGUAGE = "itg-notes";
const NOTE_FOLDER_TARGET_PATTERN = /\[[^\]\r\n]*\]\((\/?\.storage\/notes\/[^)\r\n]+)\)/gu;

export function validateMarkdownDocument(
  markdown: string,
  context: MarkdownValidationContext = {}
): MarkdownValidationResult {
  const blocks = parseIntegralBlocks(markdown);
  const issues = [
    ...validateDuplicateBlockIds(blocks),
    ...validateForeignNoteFolderReferences(markdown, context.ownNoteFolderPath)
  ];

  return {
    issues,
    ok: !issues.some((issue) => issue.severity === "error")
  };
}

export function formatMarkdownValidationIssues(
  issues: readonly MarkdownValidationIssue[]
): string {
  if (issues.length === 0) {
    return "";
  }

  return issues
    .map((issue) => {
      const location = issue.line > 0 ? `${issue.line}:${issue.column}` : "unknown";
      return `${location}: ${issue.message}`;
    })
    .join("\n");
}

function validateDuplicateBlockIds(
  blocks: readonly ParsedIntegralBlock[]
): MarkdownValidationIssue[] {
  const issues: MarkdownValidationIssue[] = [];
  const firstById = new Map<string, ScalarReference>();

  for (const block of blocks) {
    if (!block.id) {
      continue;
    }

    const normalizedId = block.id.value.trim();

    if (normalizedId.length === 0) {
      continue;
    }

    const first = firstById.get(normalizedId);

    if (first) {
      issues.push({
        code: "duplicate-integral-block-id",
        column: block.id.column,
        line: block.id.line,
        message: [
          `解析ブロックの識別情報が重複しています: ${normalizedId}`,
          `最初の出現は ${first.line}:${first.column} です。`,
          "ブロックをコピーして使う場合は、コピー側の `id:` 行を削除してください。保存時に新しいIDが補完されます。"
        ].join(" "),
        severity: "error"
      });
      continue;
    }

    firstById.set(normalizedId, block.id);
  }

  return issues;
}

function validateForeignNoteFolderReferences(
  markdown: string,
  ownNoteFolderPath: string | null | undefined
): MarkdownValidationIssue[] {
  const normalizedOwnFolder = normalizeNoteFolderPath(ownNoteFolderPath);

  if (!normalizedOwnFolder) {
    // 自ノートの note フォルダが特定できない文脈では判定しない（誤検出防止）。
    return [];
  }

  const issues: MarkdownValidationIssue[] = [];
  const lines = markdown.replace(/\r\n?/gu, "\n").split("\n");

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";

    for (const match of line.matchAll(NOTE_FOLDER_TARGET_PATTERN)) {
      const rawTarget = match[1] ?? "";
      const targetFolder = extractNoteFolderPath(rawTarget);

      if (!targetFolder) {
        continue;
      }

      if (targetFolder === normalizedOwnFolder) {
        continue;
      }

      issues.push({
        code: "foreign-note-folder-reference",
        column: (match.index ?? 0) + 1,
        line: index + 1,
        message: [
          `他のノートの note フォルダ内ファイルを参照しています: ${rawTarget}`,
          "note フォルダは所有ノートだけが参照できます。使いたい場合は、自分のノートのトレイへコピーしてから参照してください。"
        ].join(" "),
        severity: "error"
      });
    }
  }

  return issues;
}

function normalizeNoteFolderPath(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim().replace(/^\/+/u, "").replace(/\/+$/u, "");
  return trimmed.length > 0 ? trimmed.toLowerCase() : null;
}

function extractNoteFolderPath(target: string): string | null {
  const normalized = target.trim().replace(/^\/+/u, "");
  const match = /^(\.storage\/notes\/[^/\r\n]+)/iu.exec(normalized);
  return match?.[1]?.toLowerCase() ?? null;
}

function parseIntegralBlocks(markdown: string): ParsedIntegralBlock[] {
  const lines = markdown.replace(/\r\n?/gu, "\n").split("\n");
  const blocks: ParsedIntegralBlock[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    const opening = parseFenceOpening(lines[index] ?? "");

    if (!opening) {
      continue;
    }

    const closingIndex = findFenceClosing(lines, index + 1, opening);
    const language = opening.info.trim().split(/\s+/u)[0]?.toLowerCase() ?? "";

    if (language === INTEGRAL_BLOCK_LANGUAGE) {
      const sourceLines = lines.slice(index + 1, closingIndex < 0 ? lines.length : closingIndex);
      const sourceStartLine = index + 2;
      const block = parseIntegralBlockSource(
        sourceLines,
        sourceStartLine,
        blocks.length
      );
      blocks.push(block);
    }

    if (closingIndex >= 0) {
      index = closingIndex;
    }
  }

  return blocks;
}

function parseIntegralBlockSource(
  sourceLines: readonly string[],
  sourceStartLine: number,
  blockIndex: number
): ParsedIntegralBlock {
  const id = readTopLevelScalar(sourceLines, sourceStartLine, "id");

  return {
    blockIndex,
    id,
    startLine: sourceStartLine
  };
}

function readTopLevelScalar(
  lines: readonly string[],
  sourceStartLine: number,
  key: string
): ScalarReference | null {
  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index] ?? "";

    if (isIgnorableYamlLine(rawLine) || countIndent(rawLine) !== 0) {
      continue;
    }

    const entry = parseYamlKeyValue(rawLine);

    if (!entry || entry.key !== key) {
      continue;
    }

    const value = parseYamlScalarString(entry.rawValue);

    if (value === null) {
      return null;
    }

    return {
      column: entry.valueColumn,
      line: sourceStartLine + index,
      value
    };
  }

  return null;
}

function parseFenceOpening(line: string): { char: string; info: string; length: number } | null {
  const match = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/u.exec(line);

  if (!match) {
    return null;
  }

  const marker = match[1] ?? "";

  return {
    char: marker[0] ?? "`",
    info: match[2] ?? "",
    length: marker.length
  };
}

function findFenceClosing(
  lines: readonly string[],
  startIndex: number,
  opening: { char: string; length: number }
): number {
  for (let index = startIndex; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const trimmed = line.trim();

    if (
      trimmed.length >= opening.length &&
      trimmed.split("").every((char) => char === opening.char)
    ) {
      return index;
    }
  }

  return -1;
}

function parseYamlKeyValue(
  line: string
): { key: string; rawValue: string; valueColumn: number } | null {
  const separatorIndex = line.indexOf(":");

  if (separatorIndex <= 0) {
    return null;
  }

  const key = line.slice(0, separatorIndex).trim();

  if (key.length === 0 || key.startsWith("#")) {
    return null;
  }

  return {
    key,
    rawValue: line.slice(separatorIndex + 1),
    valueColumn: separatorIndex + 2
  };
}

function parseYamlScalarString(rawValue: string): string | null {
  const value = stripYamlComment(rawValue).trim();
  const normalizedValue = value.toLowerCase();

  if (
    value.length === 0 ||
    normalizedValue === "null" ||
    normalizedValue === "~" ||
    normalizedValue === "undefined"
  ) {
    return null;
  }

  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    const unquoted = value.slice(1, -1).trim();
    return unquoted.length > 0 ? unquoted : null;
  }

  return value;
}

function stripYamlComment(value: string): string {
  let quote: '"' | "'" | null = null;

  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];

    if ((char === '"' || char === "'") && (index === 0 || value[index - 1] !== "\\")) {
      quote = quote === char ? null : quote ?? char;
      continue;
    }

    if (char === "#" && quote === null && (index === 0 || /\s/u.test(value[index - 1] ?? ""))) {
      return value.slice(0, index);
    }
  }

  return value;
}

function isIgnorableYamlLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.length === 0 || trimmed.startsWith("#");
}

function countIndent(line: string): number {
  return line.length - line.trimStart().length;
}
