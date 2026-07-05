import type {
  IntegralAssetCatalog,
  IntegralBlockDocument,
  IntegralBlockTypeDefinition,
  IntegralDatasetSummary,
  IntegralManagedFileSummary
} from "../shared/integral";
import {
  createDefaultIntegralParams,
  createNoteLocalIntegralBlockId,
  normalizeIntegralParams
} from "../shared/integral";

import { getInstalledIntegralBlockDefinition } from "./integralPluginRuntime";
import {
  resolveWorkspaceMarkdownTarget,
  toCanonicalWorkspaceTarget
} from "../shared/workspaceLinks";
import {
  parseSimpleYamlDocument,
  serializeSimpleYamlDocument,
  type SimpleYamlObject
} from "../shared/simpleYaml";

export const INTEGRAL_BLOCK_LANGUAGE = "itg-notes";
export const GENERAL_ANALYSIS_PLUGIN_ID = "general-analysis";

export interface IntegralJsonBlock extends IntegralBlockDocument {}

export interface ParsedIntegralBlockSource {
  block: IntegralJsonBlock;
}

export type IntegralBlockDefinition = IntegralBlockTypeDefinition;

export function getIntegralBlockDefinition(
  pluginId: string,
  blockType: string
): IntegralBlockDefinition | null {
  const exactMatch = getInstalledIntegralBlockDefinition(pluginId, blockType);

  if (exactMatch !== null) {
    return exactMatch;
  }

  return null;
}

export function isIntegralBlockLanguage(language: string): boolean {
  return language.trim().toLowerCase() === INTEGRAL_BLOCK_LANGUAGE;
}

export function parseIntegralBlockSource(
  language: string,
  content: string
): ParsedIntegralBlockSource | null {
  if (!isIntegralBlockLanguage(language)) {
    return null;
  }

  return parseIntegralYamlSource(content);
}

export function createInitialIntegralBlock(
  definition: IntegralBlockDefinition,
  existingBlockIds: Iterable<string> = []
): IntegralJsonBlock {
  return {
    "block-type": definition.blockType,
    id: createNoteLocalIntegralBlockId(existingBlockIds),
    inputs: Object.fromEntries(definition.inputSlots.map((slot) => [slot.name, null])),
    params: createDefaultIntegralParams(definition.paramsSchema),
    plugin: definition.pluginId
  };
}

export function createIntegralBlockMarkdown(
  definition: IntegralBlockDefinition,
  existingBlockIds: Iterable<string> = []
): string {
  return toIntegralCodeBlock(
    serializeIntegralBlockContent(createInitialIntegralBlock(definition, existingBlockIds))
  );
}

export function createPythonIntegralBlockMarkdown(
  blockType: string,
  existingBlockIds: Iterable<string> = []
): string {
  const definition = getIntegralBlockDefinition(GENERAL_ANALYSIS_PLUGIN_ID, blockType);

  if (definition) {
    return createIntegralBlockMarkdown(definition, existingBlockIds);
  }

  return toIntegralCodeBlock(
    serializeIntegralBlockContent({
      "block-type": blockType,
      id: createNoteLocalIntegralBlockId(existingBlockIds),
      inputs: {},
      params: {},
      plugin: GENERAL_ANALYSIS_PLUGIN_ID
    })
  );
}

export function serializeIntegralBlockContent(block: IntegralBlockDocument): string {
  return serializeSimpleYamlDocument(buildIntegralYamlDocument(block));
}

export function normalizeIntegralBlockInputReferencesWithCatalog(
  block: IntegralBlockDocument,
  assetCatalog: IntegralAssetCatalog
): IntegralBlockDocument {
  const resolveReference = createManagedDataReferenceResolver(assetCatalog);
  let changed = false;
  const normalizedInputs: Record<string, string | null> = {};

  for (const [slotName, reference] of Object.entries(block.inputs)) {
    if (typeof reference !== "string") {
      normalizedInputs[slotName] = reference;
      continue;
    }

    const normalizedReference = resolveReference(reference) ?? reference;
    normalizedInputs[slotName] = normalizedReference;
    changed ||= normalizedReference !== reference;
  }

  return changed
    ? {
        ...block,
        inputs: normalizedInputs
      }
    : block;
}

export function normalizeIntegralBlockInputReferencesInMarkdown(
  markdown: string,
  assetCatalog: IntegralAssetCatalog
): string {
  if (markdown.length === 0) {
    return markdown;
  }

  const usedBlockIds = new Set<string>();

  for (const match of markdown.matchAll(/```itg-notes\r?\n([\s\S]*?)\r?\n```/gu)) {
    const parsed = parseIntegralBlockSource(INTEGRAL_BLOCK_LANGUAGE, match[1] ?? "");
    const id = parsed?.block.id?.trim();

    if (id && id.length > 0) {
      usedBlockIds.add(id);
    }
  }

  return markdown.replace(/```itg-notes\r?\n([\s\S]*?)\r?\n```/gu, (fullMatch, blockSource) => {
    const rawBlockSource = typeof blockSource === "string" ? blockSource : "";
    const parsed = parseIntegralBlockSource(INTEGRAL_BLOCK_LANGUAGE, rawBlockSource);

    if (!parsed) {
      return fullMatch;
    }

    let normalizedBlock = normalizeIntegralBlockInputReferencesWithCatalog(
      parsed.block,
      assetCatalog
    );

    const currentId = normalizedBlock.id?.trim() ?? "";

    if (currentId.length === 0) {
      const assignedId = createNoteLocalIntegralBlockId(usedBlockIds);
      usedBlockIds.add(assignedId);
      normalizedBlock = {
        ...normalizedBlock,
        id: assignedId
      };
    }

    if (normalizedBlock === parsed.block) {
      return fullMatch;
    }

    return toIntegralCodeBlock(serializeIntegralBlockContent(normalizedBlock));
  });
}

export function toIntegralCodeBlock(content: string): string {
  return [`\`\`\`${INTEGRAL_BLOCK_LANGUAGE}`, content, "```"].join("\n");
}

export function renderIntegralBlockBody(block: IntegralJsonBlock): JSX.Element {
  const inputEntries = Object.entries(block.inputs);

  return (
    <>
      <div className="integral-json-preview__stats">
        <StatCard label="Plugin" value={block.plugin} />
        <StatCard label="Inputs" value={`${inputEntries.length}`} />
      </div>

      <section className="integral-json-preview__section">
        <div className="integral-json-preview__section-header">
          <span>Input Slots</span>
          <span>{inputEntries.length > 0 ? "input refs" : "empty"}</span>
        </div>

        <div className="integral-json-preview__chips">
          {inputEntries.length > 0 ? (
            inputEntries.map(([slotName, datasetRef]) => (
              <span className="integral-json-preview__chip" key={`input-${slotName}`}>
                {slotName}: {datasetRef ?? "null"}
              </span>
            ))
          ) : (
            <span className="integral-json-preview__empty-chip">input なし</span>
          )}
        </div>
      </section>
    </>
  );
}

function parseIntegralYamlSource(content: string): ParsedIntegralBlockSource | null {
  try {
    const parsed = parseSimpleYamlDocument(content);

    if (!isJsonRecord(parsed)) {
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

    const definition = getIntegralBlockDefinition(plugin, blockType);
    const rawParams = isJsonRecord(parsed.params) ? parsed.params : {};

    return {
      block: {
        "block-type": blockType,
        id: readOptionalString(parsed.id) ?? undefined,
        inputs: normalizeInputMap(parsed.in ?? parsed.inputs),
        params:
          definition?.source === "external-plugin"
            ? rawParams
            : definition
              ? normalizeIntegralParams(rawParams, definition.paramsSchema)
              : rawParams,
        plugin
      }
    };
  } catch {
    return null;
  }
}

function buildIntegralYamlDocument(block: IntegralBlockDocument): SimpleYamlObject {
  const document: SimpleYamlObject = {};
  const id = block.id?.trim();

  if (id && id.length > 0) {
    document.id = id;
  }

  if (block.plugin === GENERAL_ANALYSIS_PLUGIN_ID) {
    document.run = block["block-type"];
  } else {
    document.use = `${block.plugin}/${block["block-type"]}`;
  }

  document.in = Object.fromEntries(
    Object.entries(block.inputs).map(([slotName, datasetRef]) => [slotName, datasetRef])
  );

  if (Object.keys(block.params).length > 0) {
    document.params = block.params as SimpleYamlObject;
  }

  return document;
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

function StatCard({ label, value }: { label: string; value: string }): JSX.Element {
  return (
    <div className="integral-json-preview__stat">
      <span className="integral-json-preview__stat-label">{label}</span>
      <strong className="integral-json-preview__stat-value">{value}</strong>
    </div>
  );
}

function normalizeInputMap(value: unknown): Record<string, string | null> {
  return normalizeSlotReferenceMap(value);
}

function createManagedDataReferenceResolver(
  assetCatalog: IntegralAssetCatalog
): (reference: string) => string | null {
  const idMap = new Map<string, string>();
  const pathMap = new Map<string, string>();

  for (const dataset of assetCatalog.datasets) {
    addDatasetReferenceMaps(idMap, pathMap, dataset);
  }

  for (const managedFile of assetCatalog.managedFiles) {
    addManagedFileReferenceMaps(idMap, pathMap, managedFile);
  }

  return (reference) => {
    const normalizedReference = reference.trim();

    if (normalizedReference.length === 0) {
      return null;
    }

    return (
      idMap.get(normalizedReference) ??
      pathMap.get(normalizeManagedDataReferencePath(normalizedReference)) ??
      null
    );
  };
}

function addDatasetReferenceMaps(
  idMap: Map<string, string>,
  pathMap: Map<string, string>,
  dataset: IntegralDatasetSummary
): void {
  const datasetId = dataset.datasetId.trim();

  if (datasetId.length === 0) {
    return;
  }

  idMap.set(datasetId, datasetId);
  addManagedDataPathReference(pathMap, dataset.path, datasetId);
}

function addManagedFileReferenceMaps(
  idMap: Map<string, string>,
  pathMap: Map<string, string>,
  managedFile: IntegralManagedFileSummary
): void {
  const managedFileId = managedFile.id.trim();

  if (managedFileId.length === 0) {
    return;
  }

  idMap.set(managedFileId, managedFileId);
  addManagedDataPathReference(pathMap, managedFile.path, managedFileId);
}

function addManagedDataPathReference(
  pathMap: Map<string, string>,
  referencePath: string,
  id: string
): void {
  const normalizedPath = normalizeManagedDataReferencePath(referencePath);

  if (normalizedPath.length === 0) {
    return;
  }

  pathMap.set(normalizedPath, id);
  pathMap.set(normalizeManagedDataReferencePath(toCanonicalWorkspaceTarget(normalizedPath)), id);
}

function normalizeManagedDataReferencePath(reference: string): string {
  return (
    resolveWorkspaceMarkdownTarget(reference) ??
    reference
      .trim()
      .replace(/\\/gu, "/")
      .replace(/^\/+/u, "")
      .split("/")
      .filter(Boolean)
      .join("/")
  );
}

function normalizeSlotReferenceMap(value: unknown): Record<string, string | null> {
  if (!isJsonRecord(value)) {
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

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
