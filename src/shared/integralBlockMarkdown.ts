import type { ExecuteIntegralBlockResult, IntegralBlockDocument } from "./integral";
import {
  parseSimpleYamlDocument,
  serializeSimpleYamlDocument,
  type SimpleYamlObject,
  type SimpleYamlValue
} from "./simpleYaml";

export const INTEGRAL_BLOCK_LANGUAGE = "itg-notes";
export const GENERAL_ANALYSIS_PLUGIN_ID = "general-analysis";

export interface ParsedIntegralBlockSource {
  block: IntegralBlockDocument;
}

export interface IntegralBlockMarkdownMatch {
  block: IntegralBlockDocument;
  blockSource: string;
  endIndex: number;
  fullMarkdown: string;
  startIndex: number;
}

const INTEGRAL_FENCED_BLOCK_PATTERN = /```([^\r\n`]*)\r?\n([\s\S]*?)\r?\n```/gu;
const FOLLOWING_PROJECTION_PATTERN =
  /^(?:(?:\r?\n){2}(?:(?:!\[\]\([^\r\n)]*\))|(?:```(?:integral-error|integral-log)\r?\n[\s\S]*?\r?\n```)))+/u;

export function parseIntegralBlockSource(
  language: string,
  content: string
): ParsedIntegralBlockSource | null {
  if (language.trim().toLowerCase() !== INTEGRAL_BLOCK_LANGUAGE) {
    return null;
  }

  try {
    const parsed = parseSimpleYamlDocument(content);

    if (!isRecord(parsed)) {
      return null;
    }

    const run = readOptionalString(parsed.run);
    const use = readOptionalString(parsed.use);
    let plugin = readOptionalString(parsed.plugin);
    let blockType = readOptionalString(parsed["block-type"]);

    if (run) {
      plugin = GENERAL_ANALYSIS_PLUGIN_ID;
      blockType = run;
    } else if (use) {
      const normalizedUse = splitPluginUse(use);

      if (!normalizedUse) {
        return null;
      }

      plugin = normalizedUse.pluginId;
      blockType = normalizedUse.blockType;
    }

    if (!plugin || !blockType) {
      return null;
    }

    return {
      block: {
        "block-type": blockType,
        id: readOptionalString(parsed.id) ?? undefined,
        inputs: normalizeSlotReferenceMap(parsed.in ?? parsed.inputs),
        outputs: normalizeSlotReferenceMap(parsed.out ?? parsed.outputs),
        params: isRecord(parsed.params) ? (parsed.params as Record<string, unknown>) : {},
        plugin
      }
    };
  } catch {
    return null;
  }
}

export function serializeIntegralBlockContent(block: IntegralBlockDocument): string {
  const document: SimpleYamlObject = {
    id: block.id ?? createIntegralBlockId()
  };

  if (block.plugin === GENERAL_ANALYSIS_PLUGIN_ID) {
    document.run = block["block-type"];
  } else {
    document.use = `${block.plugin}/${block["block-type"]}`;
  }

  document.in = toSimpleYamlObject(block.inputs);

  if (Object.keys(block.params).length > 0) {
    document.params = toSimpleYamlObject(block.params);
  }

  document.out = toSimpleYamlObject(block.outputs);

  return serializeSimpleYamlDocument(document);
}

export function toIntegralCodeBlock(content: string): string {
  return [`\`\`\`${INTEGRAL_BLOCK_LANGUAGE}`, content, "```"].join("\n");
}

export function findIntegralBlockById(
  markdown: string,
  blockId: string
): IntegralBlockMarkdownMatch | null {
  const normalizedBlockId = blockId.trim();

  if (normalizedBlockId.length === 0) {
    return null;
  }

  for (const match of markdown.matchAll(INTEGRAL_FENCED_BLOCK_PATTERN)) {
    const info = typeof match[1] === "string" ? match[1] : "";
    const language = info.trim().split(/\s+/u)[0]?.toLowerCase() ?? "";

    if (language !== INTEGRAL_BLOCK_LANGUAGE) {
      continue;
    }

    const blockSource = typeof match[2] === "string" ? match[2] : "";
    const parsed = parseIntegralBlockSource(language, blockSource);

    if (!parsed || parsed.block.id?.trim() !== normalizedBlockId) {
      continue;
    }

    const startIndex = match.index ?? -1;

    if (startIndex < 0) {
      continue;
    }

    const fullMarkdown = match[0];

    return {
      block: parsed.block,
      blockSource,
      endIndex: startIndex + fullMarkdown.length,
      fullMarkdown,
      startIndex
    };
  }

  return null;
}

export function applyIntegralExecutionResultToMarkdown(
  markdown: string,
  match: IntegralBlockMarkdownMatch,
  result: ExecuteIntegralBlockResult
): string {
  const nextBlockMarkdown = toIntegralCodeBlock(serializeIntegralBlockContent(result.block));
  const executionLogMarkdown = result.executionLogMarkdownTarget?.trim()
    ? `![](${result.executionLogMarkdownTarget.trim()})`
    : "";
  const appendMarkdown = result.workNoteMarkdownToAppend?.trim() ?? "";
  const markdownToAppend = [executionLogMarkdown, appendMarkdown].filter(Boolean).join("\n\n");
  const replacement =
    markdownToAppend.length > 0 ? `${nextBlockMarkdown}\n\n${markdownToAppend}` : nextBlockMarkdown;
  const replacementEndIndex = findIntegralBlockReplacementEndIndex(markdown, match.endIndex);

  return `${markdown.slice(0, match.startIndex)}${replacement}${markdown.slice(replacementEndIndex)}`;
}

export function extractMarkdownImageTargets(markdown: string | null | undefined): string[] {
  if (!markdown) {
    return [];
  }

  const targets: string[] = [];
  const pattern = /!\[\]\(([^)\r\n]+)\)/gu;

  for (const match of markdown.matchAll(pattern)) {
    const target = typeof match[1] === "string" ? match[1].trim() : "";

    if (target.length > 0) {
      targets.push(target);
    }
  }

  return Array.from(new Set(targets));
}

function findIntegralBlockReplacementEndIndex(markdown: string, blockEndIndex: number): number {
  const afterBlock = markdown.slice(blockEndIndex);
  const projectionMatch = FOLLOWING_PROJECTION_PATTERN.exec(afterBlock);

  if (!projectionMatch) {
    return blockEndIndex;
  }

  return blockEndIndex + projectionMatch[0].length;
}

function splitPluginUse(
  value: string
): {
  blockType: string;
  pluginId: string;
} | null {
  const separatorIndex = value.indexOf("/");

  if (separatorIndex <= 0 || separatorIndex >= value.length - 1) {
    return null;
  }

  return {
    blockType: value.slice(separatorIndex + 1).trim(),
    pluginId: value.slice(0, separatorIndex).trim()
  };
}

function normalizeSlotReferenceMap(value: unknown): Record<string, string | null> {
  if (!isRecord(value)) {
    return {};
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, candidate]) => [
      key,
      typeof candidate === "string" && candidate.trim().length > 0
        ? candidate.trim()
        : candidate === null
          ? null
          : null
    ])
  );
}

function readOptionalString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function toSimpleYamlObject(value: Record<string, unknown>): SimpleYamlObject {
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, entryValue]) => entryValue !== undefined)
      .map(([key, entryValue]) => [key, toSimpleYamlValue(entryValue)])
  );
}

function toSimpleYamlValue(value: unknown): SimpleYamlValue {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((entry) => toSimpleYamlValue(entry));
  }

  if (isRecord(value)) {
    return toSimpleYamlObject(value);
  }

  return JSON.stringify(value);
}

function createIntegralBlockId(): string {
  const random =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;

  return `BLK-${random.replaceAll("-", "").slice(0, 8).toUpperCase()}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
