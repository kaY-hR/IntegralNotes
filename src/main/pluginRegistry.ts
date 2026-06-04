import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import type {
  ExecuteIntegralActionRequest,
  ExecuteIntegralActionResult,
  InstallPluginFromZipResult,
  UninstallPluginResult
} from "../shared/workspace";
import {
  PLUGIN_HOST_MODULE_EXPORT,
  PLUGIN_MANIFEST_FILENAME,
  parsePluginManifestText,
  toInstalledPluginDefinition,
  type InstalledPluginDefinition,
  type InstalledPluginOrigin,
  type PluginHostModule,
  type PluginManifest
} from "../shared/plugins";
import { listExportedPackageRuntimePluginRoots } from "./packageService";
import { getIntegralRuntimePluginRootPath } from "./pathTokens";

interface PluginRegistryOptions {
  installRootPath: string;
  packageRootPath?: string | null;
}

interface ResolvedInstalledPlugin {
  definition: InstalledPluginDefinition;
  hostEntryPath: string | null;
  manifest: PluginManifest;
  packageId: string | null;
  rendererEntryPath: string | null;
  rootPath: string;
  sidebarViewEntryPaths: Map<string, string>;
  viewerEntryPaths: Map<string, string>;
}

export class PluginRegistry {
  private readonly installRootPath: string;
  private readonly packageRootPath: string | null;

  constructor(options: PluginRegistryOptions) {
    this.installRootPath = path.resolve(options.installRootPath);
    this.packageRootPath = options.packageRootPath ? path.resolve(options.packageRootPath) : null;
  }

  getInstallRootPath(): string {
    return this.installRootPath;
  }

  async listInstalledPlugins(): Promise<InstalledPluginDefinition[]> {
    const plugins = await this.getResolvedPlugins();

    return plugins
      .map((plugin) => plugin.definition)
      .sort((left, right) => left.displayName.localeCompare(right.displayName, "ja"));
  }

  async resolvePluginRootPath(pluginId: string): Promise<string | null> {
    const plugin = await this.findPluginById(pluginId);
    return plugin?.rootPath ?? null;
  }

  async loadRendererDocument(pluginId: string): Promise<string> {
    const plugin = await this.findPluginById(pluginId);

    if (!plugin || !plugin.rendererEntryPath) {
      throw new Error(`plugin renderer が見つかりません: ${pluginId}`);
    }

    return await prepareRendererDocument(
      await fs.readFile(plugin.rendererEntryPath, "utf8"),
      path.dirname(plugin.rendererEntryPath),
      plugin.rootPath
    );
  }

  async loadViewerDocument(pluginId: string, viewerId: string): Promise<string> {
    const plugin = await this.findPluginById(pluginId);
    const viewerEntryPath = plugin?.viewerEntryPaths.get(viewerId);

    if (!plugin || !viewerEntryPath) {
      throw new Error(`plugin viewer が見つかりません: ${pluginId}/${viewerId}`);
    }

    return await prepareRendererDocument(
      await fs.readFile(viewerEntryPath, "utf8"),
      path.dirname(viewerEntryPath),
      plugin.rootPath
    );
  }

  async loadSidebarViewDocument(pluginId: string, sidebarViewId: string): Promise<string> {
    const plugin = await this.findPluginById(pluginId);
    const sidebarViewEntryPath = plugin?.sidebarViewEntryPaths.get(sidebarViewId);

    if (!plugin || !sidebarViewEntryPath) {
      throw new Error(`plugin sidebar view が見つかりません: ${pluginId}/${sidebarViewId}`);
    }

    return await prepareRendererDocument(
      await fs.readFile(sidebarViewEntryPath, "utf8"),
      path.dirname(sidebarViewEntryPath),
      plugin.rootPath
    );
  }

  async executeAction(
    request: ExecuteIntegralActionRequest
  ): Promise<ExecuteIntegralActionResult> {
    const plugin = await this.findPluginByBlockType(request.blockType);

    if (!plugin) {
      throw new Error(`block type に対応する plugin が見つかりません: ${request.blockType}`);
    }

    if (!plugin.hostEntryPath) {
      throw new Error(`plugin host が未定義です: ${plugin.definition.id}`);
    }

    const startedAt = new Date().toISOString();
    const runIntegralPluginAction = this.loadPluginHostRunner(plugin.hostEntryPath);
    const result = await Promise.resolve(
      runIntegralPluginAction({
        actionId: request.actionId,
        blockType: request.blockType,
        params: request.params,
        payload: request.payload,
        plugin: plugin.definition
      })
    );

    return {
      actionId: request.actionId,
      blockType: request.blockType,
      finishedAt: new Date().toISOString(),
      logLines: result.logLines,
      startedAt,
      status: "success",
      summary: result.summary
    };
  }

  async installPluginFromArchive(archivePath: string): Promise<InstallPluginFromZipResult> {
    const resolvedArchivePath = path.resolve(archivePath);
    const tempRootPath = await this.createTempInstallDirectory();

    try {
      await extractZipArchive(resolvedArchivePath, tempRootPath);

      const pluginSourceRootPath = await resolveExtractedPluginRootPath(tempRootPath);
      const manifestPath = path.join(pluginSourceRootPath, PLUGIN_MANIFEST_FILENAME);
      const manifest = parsePluginManifestText(await fs.readFile(manifestPath, "utf8"));

      if (manifest === null) {
        throw new Error(`plugin manifest が不正です: ${manifestPath}`);
      }

      await fs.mkdir(this.installRootPath, { recursive: true });

      const targetDirectoryName = sanitizePluginDirectoryName(manifest.id);
      const installedPluginPath = path.join(this.installRootPath, targetDirectoryName);

      assertPathInsideRoot(this.installRootPath, installedPluginPath);
      await fs.rm(installedPluginPath, { force: true, recursive: true });
      await fs.cp(pluginSourceRootPath, installedPluginPath, { force: true, recursive: true });

      const installedPlugin = await this.readPluginDirectory(installedPluginPath);

      if (!installedPlugin) {
        throw new Error(`plugin install 後の読込に失敗しました: ${manifest.id}`);
      }

      return {
        archivePath: resolvedArchivePath,
        installRootPath: this.installRootPath,
        plugin: installedPlugin.definition,
        targetDirectoryName
      };
    } finally {
      await fs.rm(tempRootPath, { force: true, recursive: true });
    }
  }

  async uninstallPlugin(pluginId: string): Promise<UninstallPluginResult> {
    const installedPlugin = await this.findPluginById(pluginId);

    if (installedPlugin?.definition.origin === "package") {
      const packageSuffix = installedPlugin.definition.packageId
        ? ` (${installedPlugin.definition.packageId})`
        : "";
      throw new Error(`package 由来 plugin は package 単位で管理してください: ${pluginId}${packageSuffix}`);
    }

    const installedPluginPath =
      installedPlugin?.rootPath ?? path.join(this.installRootPath, sanitizePluginDirectoryName(pluginId));

    assertPathInsideRoot(this.installRootPath, installedPluginPath);

    if (!(await pathExists(installedPluginPath))) {
      return {
        installRootPath: this.installRootPath,
        installedPluginPath,
        pluginId,
        removed: false
      };
    }

    await fs.rm(installedPluginPath, { force: true, recursive: true });

    return {
      installRootPath: this.installRootPath,
      installedPluginPath,
      pluginId,
      removed: true
    };
  }

  private async getResolvedPlugins(): Promise<ResolvedInstalledPlugin[]> {
    const [externalPlugins, packagePlugins] = await Promise.all([
      this.readPluginsFromRoot(this.installRootPath),
      this.readPackageRuntimePlugins()
    ]);
    return this.mergeResolvedPlugins([...externalPlugins, ...packagePlugins]);
  }

  private async readPackageRuntimePlugins(): Promise<ResolvedInstalledPlugin[]> {
    const roots = await listExportedPackageRuntimePluginRoots(this.packageRootPath);
    const plugins = await Promise.all(
      roots.map((root) =>
        this.readPluginDirectory(root.rootPath, {
          origin: "package",
          packageId: root.packageId
        })
      )
    );

    return plugins.filter((plugin): plugin is ResolvedInstalledPlugin => plugin !== null);
  }

  private async readPluginsFromRoot(rootPath: string): Promise<ResolvedInstalledPlugin[]> {
    let entries;

    try {
      entries = await fs.readdir(rootPath, { withFileTypes: true });
    } catch (error) {
      if (isMissingPathError(error)) {
        return [];
      }

      throw error;
    }

    const plugins = await Promise.all(
      entries
        .filter((entry) => entry.isDirectory())
        .sort((left, right) => left.name.localeCompare(right.name, "ja"))
        .map((entry) => this.readPluginDirectory(path.join(rootPath, entry.name)))
    );

    return plugins.filter((plugin): plugin is ResolvedInstalledPlugin => plugin !== null);
  }

  private async readPluginDirectory(
    pluginRootPath: string,
    options: {
      origin?: InstalledPluginOrigin;
      packageId?: string | null;
    } = {}
  ): Promise<ResolvedInstalledPlugin | null> {
    const manifestPath = path.join(pluginRootPath, PLUGIN_MANIFEST_FILENAME);
    let content: string;

    try {
      content = await fs.readFile(manifestPath, "utf8");
    } catch (error) {
      if (isMissingPathError(error)) {
        return null;
      }

      throw error;
    }

    const manifest = parsePluginManifestText(content);

    if (manifest === null) {
      return null;
    }

    const origin = options.origin ?? "external";
    const packageId = options.packageId ?? null;

    return {
      definition: toInstalledPluginDefinition(manifest, origin, pluginRootPath, packageId),
      hostEntryPath: manifest.host
        ? path.join(pluginRootPath, ...manifest.host.entry.split("/"))
        : null,
      manifest,
      packageId,
      rendererEntryPath: manifest.renderer
        ? path.join(pluginRootPath, ...manifest.renderer.entry.split("/"))
        : null,
      rootPath: pluginRootPath,
      sidebarViewEntryPaths: new Map(
        (manifest.sidebarViews ?? []).map((sidebarView) => [
          sidebarView.id,
          path.join(pluginRootPath, ...sidebarView.renderer.entry.split("/"))
        ])
      ),
      viewerEntryPaths: new Map(
        (manifest.viewers ?? []).map((viewer) => [
          viewer.id,
          path.join(pluginRootPath, ...viewer.renderer.entry.split("/"))
        ])
      )
    };
  }

  private mergeResolvedPlugins(
    plugins: readonly ResolvedInstalledPlugin[]
  ): ResolvedInstalledPlugin[] {
    const merged: ResolvedInstalledPlugin[] = [];
    const seenPluginIds = new Set<string>();
    const seenBlockTypes = new Set<string>();

    for (const plugin of plugins) {
      if (seenPluginIds.has(plugin.definition.id)) {
        continue;
      }

      const filteredBlocks = (plugin.manifest.blocks ?? []).filter(
        (block) => !seenBlockTypes.has(block.type)
      );
      const filteredViewers = plugin.manifest.viewers ?? [];
      const filteredSidebarViews = plugin.manifest.sidebarViews ?? [];

      if (
        filteredBlocks.length === 0 &&
        filteredViewers.length === 0 &&
        filteredSidebarViews.length === 0
      ) {
        continue;
      }

      filteredBlocks.forEach((block) => {
        seenBlockTypes.add(block.type);
      });
      seenPluginIds.add(plugin.definition.id);

      const manifest: PluginManifest = {
        ...plugin.manifest,
        blocks: filteredBlocks,
        sidebarViews: filteredSidebarViews,
        viewers: filteredViewers
      };

      merged.push({
        ...plugin,
        definition: toInstalledPluginDefinition(
          manifest,
          plugin.definition.origin,
          plugin.rootPath,
          plugin.packageId
        ),
        manifest
      });
    }

    return merged;
  }

  private async findPluginByBlockType(blockType: string): Promise<ResolvedInstalledPlugin | null> {
    const plugins = await this.getResolvedPlugins();

    for (const plugin of plugins) {
      if ((plugin.manifest.blocks ?? []).some((block) => block.type === blockType)) {
        return plugin;
      }
    }

    return null;
  }

  private async findPluginById(pluginId: string): Promise<ResolvedInstalledPlugin | null> {
    const plugins = await this.getResolvedPlugins();

    return plugins.find((plugin) => plugin.definition.id === pluginId) ?? null;
  }

  private loadPluginHostRunner(hostEntryPath: string): PluginHostModule["runIntegralPluginAction"] {
    const resolvedHostPath = require.resolve(hostEntryPath);
    delete require.cache[resolvedHostPath];

    const loaded = require(resolvedHostPath) as unknown;
    const loadedRecord =
      typeof loaded === "object" && loaded !== null
        ? (loaded as Record<string, unknown>)
        : null;
    const directExport =
      loadedRecord?.[PLUGIN_HOST_MODULE_EXPORT] as PluginHostModule["runIntegralPluginAction"] | undefined;

    if (isPluginHostRunner(directExport)) {
      return directExport;
    }

    const defaultExport = loadedRecord?.default;

    if (isPluginHostRunner(defaultExport)) {
      return defaultExport;
    }

    if (
      typeof defaultExport === "object" &&
      defaultExport !== null &&
      isPluginHostRunner((defaultExport as Record<string, unknown>).runIntegralPluginAction)
    ) {
      return (defaultExport as Record<string, unknown>)
        .runIntegralPluginAction as PluginHostModule["runIntegralPluginAction"];
    }

    throw new Error(`plugin host export が不正です: ${hostEntryPath}`);
  }

  private async createTempInstallDirectory(): Promise<string> {
    const tempParentPath = path.join(path.dirname(this.installRootPath), ".plugin-install");
    await fs.mkdir(tempParentPath, { recursive: true });
    return fs.mkdtemp(path.join(tempParentPath, "extract-"));
  }
}

export function resolveInstalledPluginRootPath(_userDataPath?: string): string {
  const runtimePluginRootPath = getIntegralRuntimePluginRootPath();

  if (!runtimePluginRootPath) {
    throw new Error("%LocalAppData% を解決できません。");
  }

  return runtimePluginRootPath;
}

async function resolveExtractedPluginRootPath(extractRootPath: string): Promise<string> {
  if (await pathExists(path.join(extractRootPath, PLUGIN_MANIFEST_FILENAME))) {
    return extractRootPath;
  }

  const entries = await fs.readdir(extractRootPath, { withFileTypes: true });
  const candidates = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(extractRootPath, entry.name));
  const pluginRootPaths: string[] = [];

  for (const candidatePath of candidates) {
    if (await pathExists(path.join(candidatePath, PLUGIN_MANIFEST_FILENAME))) {
      pluginRootPaths.push(candidatePath);
    }
  }

  if (pluginRootPaths.length === 1) {
    return pluginRootPaths[0];
  }

  if (pluginRootPaths.length === 0) {
    throw new Error("zip 内に integral-plugin.json が見つかりません。");
  }

  throw new Error("zip 内に複数の plugin root が見つかりました。");
}

async function extractZipArchive(archivePath: string, destinationPath: string): Promise<void> {
  if (path.extname(archivePath).toLowerCase() !== ".zip") {
    throw new Error("plugin install は zip のみ対応しています。");
  }

  if (process.platform !== "win32") {
    throw new Error("zip install は現在 Windows のみ対応しています。");
  }

  await fs.mkdir(destinationPath, { recursive: true });

  await new Promise<void>((resolve, reject) => {
    const command = [
      `Expand-Archive -LiteralPath ${toPowerShellLiteral(archivePath)}`,
      `-DestinationPath ${toPowerShellLiteral(destinationPath)}`,
      "-Force"
    ].join(" ");

    execFile(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        command
      ],
      (error, _stdout, stderr) => {
        if (error) {
          reject(new Error(stderr.trim() || error.message));
          return;
        }

        resolve();
      }
    );
  });
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

function sanitizePluginDirectoryName(pluginId: string): string {
  const sanitized = pluginId.trim().replace(/[<>:"/\\|?*\u0000-\u001f]+/g, "-");

  if (sanitized.length === 0) {
    throw new Error("plugin id から install directory 名を生成できません。");
  }

  return sanitized;
}

function toPowerShellLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

async function prepareRendererDocument(
  document: string,
  rendererDirectoryPath: string,
  pluginRootPath: string
): Promise<string> {
  const inlinedDocument = await inlineLocalAssetReferences(
    injectRendererBaseTag(document, rendererDirectoryPath),
    rendererDirectoryPath,
    pluginRootPath
  );

  return inlinedDocument;
}

function injectRendererBaseTag(document: string, rendererDirectoryPath: string): string {
  if (/<base\s/iu.test(document)) {
    return document;
  }

  const baseHref = escapeHtmlAttribute(pathToFileURL(`${rendererDirectoryPath}${path.sep}`).href);
  const baseTag = `<base href="${baseHref}">`;

  if (/<head(\s[^>]*)?>/iu.test(document)) {
    return document.replace(/<head(\s[^>]*)?>/iu, (match) => `${match}\n    ${baseTag}`);
  }

  if (/<html(\s[^>]*)?>/iu.test(document)) {
    return document.replace(/<html(\s[^>]*)?>/iu, (match) => `${match}\n  <head>${baseTag}</head>`);
  }

  return `${baseTag}\n${document}`;
}

async function inlineLocalAssetReferences(
  document: string,
  rendererDirectoryPath: string,
  pluginRootPath: string
): Promise<string> {
  const assetCache = new Map<string, Promise<string>>();
  let nextDocument = document;

  nextDocument = await replaceAsync(
    nextDocument,
    /\b(src|href|poster)=("([^"]+)"|'([^']+)')/giu,
    async (match, attributeName: string, quotedValue: string, doubleQuotedValue: string, singleQuotedValue: string) => {
      const assetPath = doubleQuotedValue || singleQuotedValue;
      const dataUrl = await tryReadAssetAsDataUrl(
        assetPath,
        rendererDirectoryPath,
        pluginRootPath,
        assetCache
      );

      if (dataUrl === null) {
        return match;
      }

      const quote = quotedValue.startsWith("'") ? "'" : '"';
      return `${attributeName}=${quote}${dataUrl}${quote}`;
    }
  );

  nextDocument = await replaceAsync(
    nextDocument,
    /url\(\s*(['"]?)([^'")]+)\1\s*\)/giu,
    async (match, _quote: string, assetPath: string) => {
      const dataUrl = await tryReadAssetAsDataUrl(
        assetPath,
        rendererDirectoryPath,
        pluginRootPath,
        assetCache
      );

      if (dataUrl === null) {
        return match;
      }

      return `url("${dataUrl}")`;
    }
  );

  return nextDocument;
}

async function tryReadAssetAsDataUrl(
  assetPath: string,
  rendererDirectoryPath: string,
  pluginRootPath: string,
  assetCache: Map<string, Promise<string>>
): Promise<string | null> {
  if (!shouldInlineAssetReference(assetPath)) {
    return null;
  }

  const normalizedAssetPath = assetPath.split(/[?#]/u, 1)[0];

  if (normalizedAssetPath.length === 0) {
    return null;
  }

  const resolvedAssetPath = path.resolve(rendererDirectoryPath, normalizedAssetPath);

  try {
    assertPathInsideRoot(pluginRootPath, resolvedAssetPath);
  } catch {
    return null;
  }

  if (!(await pathExists(resolvedAssetPath))) {
    return null;
  }

  let pendingDataUrl = assetCache.get(resolvedAssetPath);

  if (!pendingDataUrl) {
    pendingDataUrl = fs.readFile(resolvedAssetPath).then((buffer) => {
      const mimeType = inferMimeType(resolvedAssetPath);
      return `data:${mimeType};base64,${buffer.toString("base64")}`;
    });
    assetCache.set(resolvedAssetPath, pendingDataUrl);
  }

  return await pendingDataUrl;
}

function shouldInlineAssetReference(assetPath: string): boolean {
  const trimmed = assetPath.trim();

  if (trimmed.length === 0 || trimmed.startsWith("#") || trimmed.startsWith("//")) {
    return false;
  }

  return !/^(?:[a-z][a-z0-9+\-.]*:|[a-z]:[\\/])/iu.test(trimmed);
}

function inferMimeType(assetPath: string): string {
  switch (path.extname(assetPath).toLowerCase()) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".svg":
      return "image/svg+xml";
    case ".webp":
      return "image/webp";
    case ".bmp":
      return "image/bmp";
    case ".ico":
      return "image/x-icon";
    case ".css":
      return "text/css";
    case ".js":
    case ".mjs":
    case ".cjs":
      return "text/javascript";
    case ".json":
      return "application/json";
    case ".woff":
      return "font/woff";
    case ".woff2":
      return "font/woff2";
    case ".ttf":
      return "font/ttf";
    case ".otf":
      return "font/otf";
    default:
      return "application/octet-stream";
  }
}

async function replaceAsync(
  input: string,
  pattern: RegExp,
  replacer: (...args: string[]) => Promise<string>
): Promise<string> {
  const matches = [...input.matchAll(pattern)];

  if (matches.length === 0) {
    return input;
  }

  let cursor = 0;
  let output = "";

  for (const match of matches) {
    const matchText = match[0];
    const matchIndex = match.index ?? 0;
    output += input.slice(cursor, matchIndex);
    output += await replacer(...(match as unknown as string[]));
    cursor = matchIndex + matchText.length;
  }

  output += input.slice(cursor);
  return output;
}

function assertPathInsideRoot(rootPath: string, targetPath: string): void {
  const resolvedRootPath = path.resolve(rootPath);
  const resolvedTargetPath = path.resolve(targetPath);
  const relativePath = path.relative(resolvedRootPath, resolvedTargetPath);

  if (
    relativePath.length === 0 ||
    relativePath === "." ||
    relativePath.startsWith("..") ||
    path.isAbsolute(relativePath)
  ) {
    throw new Error(`plugin install path が不正です: ${resolvedTargetPath}`);
  }
}

function isMissingPathError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function isPluginHostRunner(
  value: unknown
): value is PluginHostModule["runIntegralPluginAction"] {
  return typeof value === "function";
}

function escapeHtmlAttribute(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
}


