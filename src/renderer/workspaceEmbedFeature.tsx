import type { Node as ProseNode } from "@milkdown/kit/prose/model";
import type {
  EditorView,
  NodeView,
  NodeViewConstructor,
  ViewMutationRecord
} from "@milkdown/kit/prose/view";

import { Crepe } from "@milkdown/crepe";

import { imageBlockSchema } from "@milkdown/kit/component/image-block";
import { imageSchema } from "@milkdown/kit/preset/commonmark";
import { $view } from "@milkdown/kit/utils";
import { type PointerEvent as ReactPointerEvent, useEffect, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";

import type { IntegralAssetCatalog } from "../shared/integral";
import type { ResolvedPluginViewer } from "../shared/plugins";
import {
  extractWorkspaceEmbedHeight,
  resolveWorkspaceMarkdownTarget,
  withWorkspaceEmbedHeight
} from "../shared/workspaceLinks";
import { ExternalPluginFileViewer } from "./ExternalPluginFileViewer";
import { CollapseToggleButton } from "./CollapseToggleButton";
import {
  requestOpenManagedDataNote,
  requestOpenWorkspaceFile
} from "./workspaceOpenEvents";
import { ReadonlyMarkdownPreview } from "./ReadonlyMarkdownPreview";

type WorkspaceEmbedMode = "block" | "inline";

interface WorkspaceEmbedFeatureOptions {
  proxyImageUrl?: (url: string) => Promise<string> | string;
  uploadImage: (file: File) => Promise<string>;
}

interface AutoFrameLayout {
  frameHeight: number;
  frameWidth: number;
  scale: number;
  surfaceHeight: number;
}

type WorkspaceEmbedOpenTarget =
  | {
      kind: "managed-data-note";
      targetId: string;
    }
  | {
      kind: "workspace-file";
      relativePath: string;
    };

interface WorkspaceEmbedResolutionBase {
  openTarget: WorkspaceEmbedOpenTarget | null;
}

type WorkspaceEmbedResolution =
  | (WorkspaceEmbedResolutionBase & {
      kind: "error";
      message: string;
    })
  | (WorkspaceEmbedResolutionBase & {
      kind: "frame";
      sandbox?: string;
      src?: string;
      srcDoc?: string;
      title: string;
    })
  | (WorkspaceEmbedResolutionBase & {
      alt: string;
      kind: "image";
      src: string;
    })
  | (WorkspaceEmbedResolutionBase & {
      kind: "loading";
    })
  | (WorkspaceEmbedResolutionBase & {
      kind: "markdown";
      markdown: string;
    })
  | (WorkspaceEmbedResolutionBase & {
      content: string;
      kind: "plugin";
      pluginViewer: ResolvedPluginViewer;
      relativePath: string;
      title: string;
    })
  | (WorkspaceEmbedResolutionBase & {
      kind: "unsupported";
      message: string;
    });

export function installWorkspaceEmbedFeature(
  editor: Crepe,
  options: WorkspaceEmbedFeatureOptions
): void {
  editor.editor.use(createWorkspaceInlineEmbedView(options));
  editor.editor.use(createWorkspaceBlockEmbedView(options));
}

function createWorkspaceInlineEmbedView(options: WorkspaceEmbedFeatureOptions) {
  return $view(
    imageSchema.node,
    (): NodeViewConstructor => (node, view, getPos) =>
      new WorkspaceEmbedBridgeNodeView("inline", node, view, getPos, options)
  );
}

function createWorkspaceBlockEmbedView(options: WorkspaceEmbedFeatureOptions) {
  return $view(
    imageBlockSchema.node,
    (): NodeViewConstructor => (node, view, getPos) =>
      new WorkspaceEmbedBridgeNodeView("block", node, view, getPos, options)
  );
}

class WorkspaceEmbedBridgeNodeView implements NodeView {
  readonly dom: HTMLElement;

  private readonly delegate: NodeView;
  private readonly delegateKind: "custom" | "standard";

  constructor(
    private readonly mode: WorkspaceEmbedMode,
    public node: ProseNode,
    public view: EditorView,
    public getPos: () => number | undefined,
    private readonly options: WorkspaceEmbedFeatureOptions
  ) {
    this.delegateKind = shouldRenderWorkspaceEmbed(readWorkspaceEmbedSource(node))
      ? "custom"
      : "standard";
    this.cleanupLegacyImageEmbedMetadata();
    this.delegate = this.createDelegate(node);
    this.dom = this.delegate.dom;
  }

  update(node: ProseNode): boolean {
    if (node.type !== this.node.type) {
      return false;
    }

    const nextDelegateKind = shouldRenderWorkspaceEmbed(readWorkspaceEmbedSource(node))
      ? "custom"
      : "standard";

    if (nextDelegateKind !== this.delegateKind) {
      return false;
    }

    this.node = node;
    return this.delegate.update?.(node) ?? false;
  }

  selectNode(): void {
    this.delegate.selectNode?.();
  }

  deselectNode(): void {
    this.delegate.deselectNode?.();
  }

  stopEvent(event: Event): boolean {
    return this.delegate.stopEvent?.(event) ?? false;
  }

  ignoreMutation(mutation: ViewMutationRecord): boolean {
    return this.delegate.ignoreMutation?.(mutation) ?? false;
  }

  destroy(): void {
    this.delegate.destroy?.();
  }

  private createDelegate(node: ProseNode): NodeView {
    if (this.delegateKind === "custom") {
      return new WorkspaceEmbedNodeView(this.mode, node, this.view, this.getPos, this.options);
    }

    return new StandardImageNodeView(this.mode, node, this.options);
  }

  private cleanupLegacyImageEmbedMetadata(): void {
    if (this.delegateKind !== "standard") {
      return;
    }

    const source = readWorkspaceEmbedSource(this.node);

    if (extractWorkspaceEmbedHeight(source) === null) {
      return;
    }

    const nextSource = withWorkspaceEmbedHeight(source, null);

    if (nextSource === source.trim()) {
      return;
    }

    queueMicrotask(() => {
      const position = this.getPos();

      if (position === undefined) {
        return;
      }

      const currentNode = this.view.state.doc.nodeAt(position);

      if (!currentNode || `${currentNode.attrs.src ?? ""}` !== source) {
        return;
      }

      this.view.dispatch(this.view.state.tr.setNodeAttribute(position, "src", nextSource));
    });
  }
}

class StandardImageNodeView implements NodeView {
  readonly dom: HTMLElement;

  private readonly captionElement: HTMLElement | null;
  private readonly imageElement: HTMLImageElement;
  private sourceToken = 0;

  constructor(
    private readonly mode: WorkspaceEmbedMode,
    public node: ProseNode,
    private readonly options: WorkspaceEmbedFeatureOptions
  ) {
    this.imageElement = document.createElement("img");

    if (mode === "inline") {
      this.dom = this.imageElement;
      this.captionElement = null;
    } else {
      this.dom = document.createElement("div");
      this.dom.className = "editor-standard-image-block";
      this.imageElement.className = "editor-standard-image-block__image";
      this.captionElement = document.createElement("div");
      this.captionElement.className = "editor-standard-image-block__caption";
      this.dom.append(this.imageElement, this.captionElement);
    }

    this.render();
  }

  update(node: ProseNode): boolean {
    if (node.type !== this.node.type) {
      return false;
    }

    this.node = node;
    this.render();
    return true;
  }

  selectNode(): void {
    if (this.mode === "block") {
      this.dom.classList.add("selected");
    }
  }

  deselectNode(): void {
    if (this.mode === "block") {
      this.dom.classList.remove("selected");
    }
  }

  ignoreMutation(_mutation: ViewMutationRecord): boolean {
    return true;
  }

  private render(): void {
    const source = readWorkspaceEmbedSource(this.node);
    const token = this.sourceToken + 1;
    this.sourceToken = token;
    this.imageElement.alt = readStandardImageAlt(this.node);

    const proxiedSource = this.options.proxyImageUrl?.(source) ?? source;

    if (typeof proxiedSource === "string") {
      this.imageElement.src = proxiedSource;
    } else {
      void proxiedSource
        .then((resolvedSource) => {
          if (this.sourceToken === token) {
            this.imageElement.src = resolvedSource;
          }
        })
        .catch(() => {
          if (this.sourceToken === token) {
            this.imageElement.src = source;
          }
        });
    }

    if (this.captionElement) {
      const caption = readStandardImageCaption(this.node);
      this.captionElement.textContent = caption;
      this.captionElement.hidden = caption.length === 0;
    }
  }
}

class WorkspaceEmbedNodeView implements NodeView {
  readonly dom: HTMLElement;

  private destroyed = false;
  private readonly mode: WorkspaceEmbedMode;
  private readonly options: WorkspaceEmbedFeatureOptions;
  private readonly root: Root;
  private selected = false;

  constructor(
    mode: WorkspaceEmbedMode,
    public node: ProseNode,
    public view: EditorView,
    public getPos: () => number | undefined,
    options: WorkspaceEmbedFeatureOptions
  ) {
    this.mode = mode;
    this.options = options;
    this.dom = document.createElement(mode === "inline" ? "span" : "div");
    this.dom.dataset.workspaceEmbed = mode;
    this.root = createRoot(this.dom);
    this.render();
  }

  update(node: ProseNode): boolean {
    if (node.type !== this.node.type) {
      return false;
    }

    this.node = node;
    this.render();
    return true;
  }

  selectNode(): void {
    this.selected = true;
    this.render();
  }

  deselectNode(): void {
    this.selected = false;
    this.render();
  }

  stopEvent(event: Event): boolean {
    const target = event.target;

    if (!(target instanceof HTMLElement)) {
      return false;
    }

    return Boolean(
      target.closest(
        [
          "button",
          "input",
          "textarea",
          "label",
          "iframe",
          ".editor-workspace-embed__surface",
          ".editor-workspace-embed__resize-handle",
          ".editor-workspace-embed__empty",
          ".integral-renderable-layout",
          ".integral-renderable-card",
          ".flexlayout__layout"
        ].join(", ")
      )
    );
  }

  ignoreMutation(_mutation: ViewMutationRecord): boolean {
    return true;
  }

  destroy(): void {
    this.destroyed = true;
    this.root.unmount();
  }

  private render(): void {
    if (this.destroyed) {
      return;
    }

    const source = readWorkspaceEmbedSource(this.node);

    this.root.render(
      <WorkspaceEmbedPanel
        mode={this.mode}
        onChangeSource={(nextSource) => {
          this.updateSource(nextSource);
        }}
        selected={this.selected}
        source={source}
        uploadImage={this.options.uploadImage}
      />
    );
  }

  private updateSource(nextSource: string): void {
    const position = this.getPos();

    if (position === undefined) {
      return;
    }

    this.view.dispatch(this.view.state.tr.setNodeAttribute(position, "src", nextSource));
  }
}

function WorkspaceEmbedPanel({
  mode,
  onChangeSource,
  selected,
  source,
  uploadImage
}: {
  mode: WorkspaceEmbedMode;
  onChangeSource: (nextSource: string) => void;
  selected: boolean;
  source: string;
  uploadImage: (file: File) => Promise<string>;
}): JSX.Element {
  const cleanupResizeListenersRef = useRef<(() => void) | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const [autoFrameLayout, setAutoFrameLayout] = useState<AutoFrameLayout | null>(null);
  const [draftSource, setDraftSource] = useState(source);
  const [frameLoadRevision, setFrameLoadRevision] = useState(0);
  const [isCollapsed, setIsCollapsed] = useState(false);
  const [resolution, setResolution] = useState<WorkspaceEmbedResolution>(createLoadingResolution());
  const [surfaceHeight, setSurfaceHeight] = useState<number | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const persistedSurfaceHeight = extractWorkspaceEmbedHeight(source);

  useEffect(() => {
    setDraftSource(source);
    cleanupResizeListenersRef.current?.();
    cleanupResizeListenersRef.current = null;
    setAutoFrameLayout(null);
    setSurfaceHeight(extractWorkspaceEmbedHeight(source));
    setFrameLoadRevision(0);
    setUploadError(null);
  }, [source]);

  useEffect(() => {
    if (source.trim().length === 0) {
      setResolution(createLoadingResolution());
      return;
    }

    let cancelled = false;
    const openTarget = getWorkspaceFileOpenTarget(source);

    setResolution(createLoadingResolution(openTarget));

    void resolveWorkspaceEmbed(source).then((nextResolution) => {
      if (!cancelled) {
        setResolution(nextResolution);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [source]);

  const rootClassName = [
    "editor-workspace-embed",
    mode === "inline" ? "editor-workspace-embed--inline" : "editor-workspace-embed--block",
    isCollapsed ? "editor-workspace-embed--collapsed" : "",
    selected ? "editor-workspace-embed--selected" : ""
  ]
    .filter(Boolean)
    .join(" ");
  const defaultSurfaceHeight = getDefaultEmbedHeight(mode, resolution.kind);
  const minimumSurfaceHeight = getMinimumEmbedHeight(mode, resolution.kind);
  const shouldAutoSizeImage =
    resolution.kind === "image" && persistedSurfaceHeight === null && surfaceHeight === null;
  const shouldMeasureFrame = resolution.kind === "frame";
  const shouldUseAutoFrameHeight =
    shouldMeasureFrame && persistedSurfaceHeight === null && surfaceHeight === null;
  const currentSurfaceHeight = shouldAutoSizeImage
    ? null
    : shouldUseAutoFrameHeight && autoFrameLayout
      ? autoFrameLayout.surfaceHeight
      : clampNumber(surfaceHeight ?? defaultSurfaceHeight, minimumSurfaceHeight, MAX_EMBED_SURFACE_HEIGHT);
  const openTarget = resolution.kind === "loading" ? null : resolution.openTarget;
  const frameClassName = [
    "editor-workspace-embed__frame",
    shouldMeasureFrame && autoFrameLayout ? "editor-workspace-embed__frame--scaled" : ""
  ]
    .filter(Boolean)
    .join(" ");
  const frameStyle =
    shouldMeasureFrame && autoFrameLayout
      ? {
          height: `${autoFrameLayout.frameHeight}px`,
          transform: `scale(${autoFrameLayout.scale})`,
          width: `${autoFrameLayout.frameWidth}px`
        }
      : undefined;

  useEffect(() => {
    if (!shouldMeasureFrame || isCollapsed) {
      setAutoFrameLayout(null);
      return;
    }

    const frameElement = frameRef.current;
    const surfaceElement = surfaceRef.current;

    if (!frameElement || !surfaceElement) {
      return;
    }

    let animationFrameId: number | null = null;
    let cleanupDocumentObservers: (() => void) | null = null;
    const cleanupCallbacks: Array<() => void> = [];

    const measure = (): void => {
      if (animationFrameId !== null) {
        window.cancelAnimationFrame(animationFrameId);
      }

      animationFrameId = window.requestAnimationFrame(() => {
        animationFrameId = null;
        const nextLayout = calculateAutoFrameLayout(frameElement, surfaceElement, minimumSurfaceHeight);

        setAutoFrameLayout((currentLayout) =>
          areAutoFrameLayoutsEqual(currentLayout, nextLayout) ? currentLayout : nextLayout
        );
      });
    };

    const installDocumentObservers = (): void => {
      cleanupDocumentObservers?.();
      cleanupDocumentObservers = null;

      const frameDocument = getFrameDocument(frameElement);
      const rootElement = frameDocument?.documentElement ?? null;

      if (!frameDocument || !rootElement) {
        return;
      }

      const documentCleanupCallbacks: Array<() => void> = [];

      if (typeof ResizeObserver !== "undefined") {
        const documentResizeObserver = new ResizeObserver(measure);
        documentResizeObserver.observe(rootElement);

        if (frameDocument.body) {
          documentResizeObserver.observe(frameDocument.body);
        }

        documentCleanupCallbacks.push(() => {
          documentResizeObserver.disconnect();
        });
      }

      const mutationObserver = new MutationObserver(measure);
      mutationObserver.observe(rootElement, {
        attributes: true,
        childList: true,
        characterData: true,
        subtree: true
      });
      documentCleanupCallbacks.push(() => {
        mutationObserver.disconnect();
      });

      cleanupDocumentObservers = (): void => {
        for (const cleanup of documentCleanupCallbacks) {
          cleanup();
        }
      };
    };

    const handleFrameLoad = (): void => {
      installDocumentObservers();
      measure();
    };

    if (typeof ResizeObserver !== "undefined") {
      const surfaceResizeObserver = new ResizeObserver(measure);
      surfaceResizeObserver.observe(surfaceElement);
      cleanupCallbacks.push(() => {
        surfaceResizeObserver.disconnect();
      });
    }

    frameElement.addEventListener("load", handleFrameLoad);
    cleanupCallbacks.push(() => {
      frameElement.removeEventListener("load", handleFrameLoad);
    });

    installDocumentObservers();
    measure();

    const timeoutIds = [80, 250, 1000].map((delay) => window.setTimeout(measure, delay));

    return () => {
      if (animationFrameId !== null) {
        window.cancelAnimationFrame(animationFrameId);
      }

      for (const timeoutId of timeoutIds) {
        window.clearTimeout(timeoutId);
      }

      cleanupDocumentObservers?.();

      for (const cleanup of cleanupCallbacks) {
        cleanup();
      }
    };
  }, [frameLoadRevision, isCollapsed, minimumSurfaceHeight, shouldMeasureFrame, source]);

  const handleResizePointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const surfaceElement = surfaceRef.current;

    if (!surfaceElement) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    cleanupResizeListenersRef.current?.();

    const startHeight = surfaceElement.getBoundingClientRect().height;
    const startY = event.clientY;
    let latestHeight = Math.round(startHeight);
    const canPersistHeight = resolveWorkspaceMarkdownTarget(source) !== null;

    const handleResizePointerMove = (pointerEvent: PointerEvent): void => {
      const nextHeight = Math.round(
        clampNumber(
          startHeight + (pointerEvent.clientY - startY),
          minimumSurfaceHeight,
          MAX_EMBED_SURFACE_HEIGHT
        )
      );

      latestHeight = nextHeight;
      setSurfaceHeight(nextHeight);
    };

    const cleanupResizeListeners = (): void => {
      window.removeEventListener("pointermove", handleResizePointerMove);
      window.removeEventListener("pointerup", handleResizePointerUp);
    };

    const handleResizePointerUp = (): void => {
      cleanupResizeListeners();
      cleanupResizeListenersRef.current = null;

      if (!canPersistHeight) {
        return;
      }

      const nextSource =
        resolution.kind === "image"
          ? withWorkspaceEmbedHeight(
              source,
              persistedSurfaceHeight === null && Math.abs(latestHeight - startHeight) <= 1
                ? null
                : latestHeight
            )
          : withWorkspaceEmbedHeight(
              source,
              normalizePersistedEmbedHeight(latestHeight, defaultSurfaceHeight)
            );

      if (nextSource !== source.trim()) {
        onChangeSource(nextSource);
      }
    };

    cleanupResizeListenersRef.current = cleanupResizeListeners;
    window.addEventListener("pointermove", handleResizePointerMove);
    window.addEventListener("pointerup", handleResizePointerUp);
  };

  useEffect(
    () => () => {
      cleanupResizeListenersRef.current?.();
      cleanupResizeListenersRef.current = null;
    },
    []
  );

  if (source.trim().length === 0) {
    return (
      <div className={rootClassName}>
        <div className="editor-workspace-embed__empty">
          <div className="editor-workspace-embed__empty-title">画像または workspace path を指定</div>
          <div className="editor-workspace-embed__empty-row">
            <input
              className="editor-workspace-embed__input"
              onChange={(event) => {
                setDraftSource(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.key !== "Enter") {
                  return;
                }

                event.preventDefault();
                onChangeSource(draftSource.trim());
              }}
              placeholder="/Data/example.png または /notes/preview.html"
              type="text"
              value={draftSource}
            />
            <button
              className="button button--ghost button--xs"
              onClick={() => {
                onChangeSource(draftSource.trim());
              }}
              type="button"
            >
              反映
            </button>
          </div>
          <div className="editor-workspace-embed__empty-actions">
            <input
              accept="image/*"
              className="editor-workspace-embed__file-input"
              onChange={(event) => {
                const file = event.target.files?.[0];

                if (!file) {
                  return;
                }

                setUploadError(null);
                void uploadImage(file)
                  .then((uploadedTarget) => {
                    onChangeSource(uploadedTarget);
                  })
                  .catch((error) => {
                    setUploadError(toErrorMessage(error));
                  })
                  .finally(() => {
                    if (event.target instanceof HTMLInputElement) {
                      event.target.value = "";
                    }
                  });
              }}
              ref={fileInputRef}
              type="file"
            />
            <button
              className="button button--ghost button--xs"
              onClick={() => {
                fileInputRef.current?.click();
              }}
              type="button"
            >
              画像を選択
            </button>
          </div>
          {uploadError ? (
            <div className="editor-workspace-embed__status editor-workspace-embed__status--error">
              {uploadError}
            </div>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div className={rootClassName}>
      <WorkspaceEmbedToolbar
        collapsed={isCollapsed}
        onToggleCollapsed={() => {
          setIsCollapsed((current) => !current);
        }}
        openTarget={openTarget}
      />
      {isCollapsed ? null : (
        <div
          className="editor-workspace-embed__surface"
          ref={surfaceRef}
          style={{
            height: currentSurfaceHeight === null ? undefined : `${currentSurfaceHeight}px`
          }}
        >
          {resolution.kind === "loading" ? (
            <div className="editor-workspace-embed__status">読み込み中...</div>
          ) : null}

          {resolution.kind === "image" ? (
            <img alt={resolution.alt} className="editor-workspace-embed__image" src={resolution.src} />
          ) : null}

          {resolution.kind === "frame" ? (
            <iframe
              className={frameClassName}
              onLoad={() => {
                setFrameLoadRevision((currentRevision) => currentRevision + 1);
              }}
              ref={frameRef}
              sandbox={resolution.sandbox}
              src={resolution.src}
              srcDoc={resolution.srcDoc}
              style={frameStyle}
              title={resolution.title}
            />
          ) : null}

          {resolution.kind === "markdown" ? (
            <ReadonlyMarkdownPreview
              className="editor-workspace-embed__markdown"
              content={resolution.markdown}
              proxyDomURL={proxyWorkspaceEmbedImageUrl}
            />
          ) : null}

          {resolution.kind === "plugin" ? (
            <div className="editor-workspace-embed__plugin">
              <ExternalPluginFileViewer
                file={{
                  content: resolution.content,
                  name: resolution.title,
                  pluginViewer: resolution.pluginViewer,
                  relativePath: resolution.relativePath
                }}
                presentation="embed"
                source={{
                  kind: "workspace-file"
                }}
              />
            </div>
          ) : null}

          {resolution.kind === "unsupported" ? (
            <div className="editor-workspace-embed__status">{resolution.message}</div>
          ) : null}

          {resolution.kind === "error" ? (
            <div className="editor-workspace-embed__status editor-workspace-embed__status--error">
              {resolution.message}
            </div>
          ) : null}

          <div
            className="editor-workspace-embed__resize-handle"
            onPointerDown={handleResizePointerDown}
            title="縦方向にリサイズ"
          />
        </div>
      )}
    </div>
  );
}

function WorkspaceEmbedToolbar({
  collapsed,
  onToggleCollapsed,
  openTarget
}: {
  collapsed: boolean;
  onToggleCollapsed: () => void;
  openTarget: WorkspaceEmbedOpenTarget | null;
}): JSX.Element {
  return (
    <div className="editor-workspace-embed__toolbar">
      <CollapseToggleButton
        className="editor-workspace-embed__collapse-button"
        collapsed={collapsed}
        onToggle={onToggleCollapsed}
      />
      {openTarget ? (
        <button
          className="button button--ghost button--xs editor-workspace-embed__open-button"
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            openWorkspaceEmbedTarget(openTarget);
          }}
          title={getWorkspaceEmbedOpenActionTitle(openTarget)}
          type="button"
        >
          別タブで開く
        </button>
      ) : null}
    </div>
  );
}

async function resolveWorkspaceEmbed(source: string): Promise<WorkspaceEmbedResolution> {
  const trimmedSource = source.trim();
  const displaySource =
    extractWorkspaceEmbedHeight(trimmedSource) !== null
      ? withWorkspaceEmbedHeight(trimmedSource, null)
      : trimmedSource;
  const relativePath = resolveWorkspaceMarkdownTarget(trimmedSource);
  const workspaceFileOpenTarget = relativePath
    ? {
        kind: "workspace-file",
        relativePath
      }
    : null;

  if (!relativePath) {
    return {
      alt: displaySource || "External image",
      kind: "image",
      openTarget: null,
      src: displaySource,
    };
  }

  try {
    const file = await window.integralNotes.readWorkspaceFile(relativePath);
    const extension = getLowercaseExtension(relativePath);

    if (extension === ".svg") {
      return {
        kind: "frame",
        openTarget: workspaceFileOpenTarget,
        src: file.content ?? "",
        title: file.name
      };
    }

    if (file.kind === "html") {
      return {
        kind: "frame",
        openTarget: workspaceFileOpenTarget,
        sandbox: "allow-same-origin allow-scripts",
        srcDoc: file.content ?? "",
        title: file.name
      };
    }

    if (file.kind === "image") {
      return {
        alt: file.name,
        kind: "image",
        openTarget: workspaceFileOpenTarget,
        src: file.content ?? "",
      };
    }

    if (file.kind === "text") {
      return {
        kind: "frame",
        openTarget: workspaceFileOpenTarget,
        srcDoc: createTextFrameDocument(file.content ?? "", file.name),
        title: file.name
      };
    }

    if (file.kind === "markdown") {
      return {
        kind: "markdown",
        markdown: file.content ?? "",
        openTarget: workspaceFileOpenTarget
      };
    }

    if (file.kind === "plugin" && file.pluginViewer) {
      return {
        content: file.content ?? "",
        kind: "plugin",
        openTarget: workspaceFileOpenTarget ?? {
          kind: "workspace-file",
          relativePath
        },
        pluginViewer: file.pluginViewer,
        relativePath,
        title: file.name
      };
    }

    if (file.kind === "dataset-json") {
      if (file.datasetManifest?.noteTargetId) {
        const note = await window.integralNotes.readWorkspaceFile(
          createManagedDataNoteRelativePath(file.datasetManifest.noteTargetId)
        );

        return {
          kind: "markdown",
          markdown: note.content ?? "",
          openTarget: {
            kind: "managed-data-note",
            targetId: file.datasetManifest.noteTargetId
          }
        };
      }

      return {
        kind: "unsupported",
        message: "`.idts` manifest を読み取れませんでした。",
        openTarget: workspaceFileOpenTarget
      };
    }

    const managedDataNote = await resolveManagedDataNoteFallback(relativePath);

    if (managedDataNote) {
      return managedDataNote;
    }

    return {
      kind: "unsupported",
      message: "この file は埋め込み表示に未対応です。",
      openTarget: workspaceFileOpenTarget
    };
  } catch (error) {
    return {
      kind: "error",
      message: toErrorMessage(error),
      openTarget: workspaceFileOpenTarget
    };
  }
}

async function resolveManagedDataNoteFallback(
  relativePath: string
): Promise<WorkspaceEmbedResolution | null> {
  const catalog = await window.integralNotes.getIntegralAssetCatalog();
  const target = findManagedDataTargetForPath(catalog, relativePath);

  if (!target) {
    return null;
  }

  try {
    const notePath = createManagedDataNoteRelativePath(target.targetId);
    const note = await window.integralNotes.readWorkspaceFile(notePath);

    return {
      kind: "markdown",
      markdown: note.content ?? "",
      openTarget: {
        kind: "managed-data-note",
        targetId: target.targetId
      }
    };
  } catch (error) {
    return {
      kind: "error",
      message: toErrorMessage(error),
      openTarget: {
        kind: "managed-data-note",
        targetId: target.targetId
      }
    };
  }
}

function createLoadingResolution(
  openTarget: WorkspaceEmbedOpenTarget | null = null
): WorkspaceEmbedResolution {
  return {
    kind: "loading",
    openTarget
  };
}

function getWorkspaceFileOpenTarget(source: string): WorkspaceEmbedOpenTarget | null {
  const relativePath = resolveWorkspaceMarkdownTarget(source.trim());

  if (!relativePath) {
    return null;
  }

  return {
    kind: "workspace-file",
    relativePath
  };
}

function openWorkspaceEmbedTarget(openTarget: WorkspaceEmbedOpenTarget): void {
  if (openTarget.kind === "managed-data-note") {
    requestOpenManagedDataNote(openTarget.targetId);
    return;
  }

  requestOpenWorkspaceFile(openTarget.relativePath);
}

function getWorkspaceEmbedOpenActionTitle(openTarget: WorkspaceEmbedOpenTarget): string {
  return openTarget.kind === "managed-data-note"
    ? "対応するノートを別タブで開く"
    : "対応するファイルを別タブで開く";
}

function readWorkspaceEmbedSource(node: ProseNode): string {
  return `${node.attrs.src ?? ""}`;
}

function readStandardImageAlt(node: ProseNode): string {
  return `${node.attrs.alt ?? node.attrs.caption ?? ""}`;
}

function readStandardImageCaption(node: ProseNode): string {
  return `${node.attrs.caption ?? node.attrs.title ?? ""}`;
}

function shouldRenderWorkspaceEmbed(source: string): boolean {
  const relativePath = resolveWorkspaceMarkdownTarget(source.trim());

  if (!relativePath) {
    return false;
  }

  return !STANDARD_IMAGE_EXTENSIONS.has(getLowercaseExtension(relativePath));
}

function getLowercaseExtension(relativePath: string): string {
  const normalized = relativePath.trim().toLowerCase();
  const slashIndex = normalized.lastIndexOf("/");
  const baseName = slashIndex >= 0 ? normalized.slice(slashIndex + 1) : normalized;
  const dotIndex = baseName.lastIndexOf(".");

  return dotIndex >= 0 ? baseName.slice(dotIndex) : "";
}

function getDefaultEmbedHeight(
  mode: WorkspaceEmbedMode,
  resolutionKind: WorkspaceEmbedResolution["kind"]
): number {
  const compact = mode === "inline";

    switch (resolutionKind) {
      case "image":
        return compact ? 220 : 280;
      case "error":
      case "loading":
      case "unsupported":
        return compact ? 140 : 180;
      case "frame":
      case "plugin":
      case "markdown":
        return compact ? 220 : 320;
    default:
      return compact ? 220 : 280;
  }
}

function getMinimumEmbedHeight(
  mode: WorkspaceEmbedMode,
  resolutionKind: WorkspaceEmbedResolution["kind"]
): number {
  if (resolutionKind === "error" || resolutionKind === "loading" || resolutionKind === "unsupported") {
    return mode === "inline" ? 96 : 120;
  }

  return mode === "inline" ? 140 : 180;
}

function calculateAutoFrameLayout(
  frameElement: HTMLIFrameElement,
  surfaceElement: HTMLElement,
  minimumSurfaceHeight: number
): AutoFrameLayout | null {
  const availableWidth = Math.floor(surfaceElement.clientWidth);

  if (!Number.isFinite(availableWidth) || availableWidth <= 0) {
    return null;
  }

  const contentSize = measureFrameContentSize(frameElement);

  if (!contentSize) {
    return null;
  }

  const frameWidth = Math.max(contentSize.width, availableWidth);
  const frameHeight = Math.max(contentSize.height, minimumSurfaceHeight);
  const scale = Math.min(1, availableWidth / frameWidth);

  return {
    frameHeight: Math.ceil(frameHeight),
    frameWidth: Math.ceil(frameWidth),
    scale: Math.round(scale * 1000) / 1000,
    surfaceHeight: Math.ceil(
      clampNumber(frameHeight * scale, minimumSurfaceHeight, MAX_AUTO_FRAME_SURFACE_HEIGHT)
    )
  };
}

function measureFrameContentSize(
  frameElement: HTMLIFrameElement
): { height: number; width: number } | null {
  const frameDocument = getFrameDocument(frameElement);
  const rootElement = frameDocument?.documentElement ?? null;

  if (!frameDocument || !rootElement) {
    return null;
  }

  const bodyElement = frameDocument.body;
  const bodyRect = bodyElement?.getBoundingClientRect();
  const rootRect = rootElement.getBoundingClientRect();
  const width = maxFiniteMeasurement([
    frameElement.clientWidth,
    rootElement.clientWidth,
    rootElement.offsetWidth,
    rootElement.scrollWidth,
    bodyElement?.clientWidth ?? 0,
    bodyElement?.offsetWidth ?? 0,
    bodyElement?.scrollWidth ?? 0,
    rootRect.width,
    bodyRect?.width ?? 0
  ]);
  const height = maxFiniteMeasurement([
    frameElement.clientHeight,
    rootElement.clientHeight,
    rootElement.offsetHeight,
    rootElement.scrollHeight,
    bodyElement?.clientHeight ?? 0,
    bodyElement?.offsetHeight ?? 0,
    bodyElement?.scrollHeight ?? 0,
    rootRect.height,
    bodyRect?.height ?? 0
  ]);

  if (width <= 0 || height <= 0) {
    return null;
  }

  return {
    height: Math.ceil(height),
    width: Math.ceil(width)
  };
}

function maxFiniteMeasurement(values: number[]): number {
  return values.reduce((maximum, value) => {
    if (!Number.isFinite(value) || value <= 0) {
      return maximum;
    }

    return Math.max(maximum, value);
  }, 0);
}

function getFrameDocument(frameElement: HTMLIFrameElement): Document | null {
  try {
    return frameElement.contentDocument;
  } catch {
    return null;
  }
}

function areAutoFrameLayoutsEqual(
  left: AutoFrameLayout | null,
  right: AutoFrameLayout | null
): boolean {
  if (left === right) {
    return true;
  }

  if (!left || !right) {
    return false;
  }

  return (
    Math.abs(left.frameHeight - right.frameHeight) <= 1 &&
    Math.abs(left.frameWidth - right.frameWidth) <= 1 &&
    Math.abs(left.scale - right.scale) <= 0.001 &&
    Math.abs(left.surfaceHeight - right.surfaceHeight) <= 1
  );
}

function clampNumber(value: number, minimum: number, maximum: number): number {
  return Math.min(Math.max(value, minimum), maximum);
}

function normalizePersistedEmbedHeight(height: number, defaultHeight: number): number | null {
  return Math.abs(height - defaultHeight) <= 1 ? null : height;
}

function createTextFrameDocument(content: string, title: string): string {
  return `<!doctype html>
<html lang="ja">
  <head>
    <meta charset="utf-8">
    <title>${escapeHtml(title)}</title>
    <style>
      :root {
        color-scheme: light;
      }

      html,
      body {
        height: 100%;
        margin: 0;
        background: #fbfcfd;
        color: #1f2733;
        font-family: "Consolas", "SFMono-Regular", "Courier New", monospace;
      }

      pre {
        box-sizing: border-box;
        margin: 0;
        min-height: 100vh;
        padding: 12px 14px;
        white-space: pre-wrap;
        word-break: break-word;
        line-height: 1.5;
        font-size: 12px;
      }
    </style>
  </head>
  <body>
    <pre>${escapeHtml(content)}</pre>
  </body>
</html>`;
}

async function proxyWorkspaceEmbedImageUrl(url: string): Promise<string> {
  const relativePath = resolveWorkspaceMarkdownTarget(url);

  if (!relativePath) {
    return url;
  }

  try {
    return await window.integralNotes.resolveWorkspaceFileUrl(relativePath);
  } catch {
    return url;
  }
}

const STANDARD_IMAGE_EXTENSIONS = new Set([
  ".apng",
  ".avif",
  ".bmp",
  ".gif",
  ".heic",
  ".heif",
  ".ico",
  ".jpeg",
  ".jpg",
  ".png",
  ".tif",
  ".tiff",
  ".webp"
]);

const MAX_EMBED_SURFACE_HEIGHT = 1200;
const MAX_AUTO_FRAME_SURFACE_HEIGHT = 4096;

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

interface ManagedDataTarget {
  displayName: string;
  targetId: string;
}

function createManagedDataNoteRelativePath(targetId: string): string {
  return `.store/.integral/data-notes/${targetId.trim()}.md`;
}

function findManagedDataTargetForPath(
  catalog: IntegralAssetCatalog,
  relativePath: string
): ManagedDataTarget | null {
  const normalizedRelativePath = normalizeRelativePath(relativePath);

  if (normalizedRelativePath.length === 0) {
    return null;
  }

  const matches: Array<
    ManagedDataTarget & {
      isExactMatch: boolean;
      matchedPath: string;
    }
  > = [];

  const collectMatch = (
    displayName: string,
    targetId: string,
    managedPath: string,
    representation: "dataset-json" | "directory" | "file"
  ): void => {
    const normalizedManagedPath = normalizeRelativePath(managedPath);

    if (normalizedManagedPath.length === 0) {
      return;
    }

    const isExactMatch = normalizedRelativePath === normalizedManagedPath;
    const isDirectoryMatch =
      representation === "directory" &&
      normalizedRelativePath.startsWith(`${normalizedManagedPath}/`);

    if (!isExactMatch && !isDirectoryMatch) {
      return;
    }

    matches.push({
      displayName,
      isExactMatch,
      matchedPath: normalizedManagedPath,
      targetId
    });
  };

  for (const entry of catalog.managedFiles) {
    if (!entry.canOpenDataNote) {
      continue;
    }

    collectMatch(entry.displayName, entry.noteTargetId ?? entry.id, entry.path, entry.representation);
  }

  for (const entry of catalog.datasets) {
    if (!entry.canOpenDataNote) {
      continue;
    }

    collectMatch(entry.name, entry.noteTargetId ?? entry.datasetId, entry.path, entry.representation);
  }

  matches.sort((left, right) => {
    if (left.isExactMatch !== right.isExactMatch) {
      return left.isExactMatch ? -1 : 1;
    }

    if (left.matchedPath.length !== right.matchedPath.length) {
      return right.matchedPath.length - left.matchedPath.length;
    }

    return left.displayName.localeCompare(right.displayName, "ja");
  });

  const [bestMatch] = matches;

  return bestMatch
    ? {
        displayName: bestMatch.displayName,
        targetId: bestMatch.targetId
      }
    : null;
}

function normalizeRelativePath(relativePath: string): string {
  return relativePath
    .split(/[\\/]+/u)
    .filter(Boolean)
    .join("/");
}

function toErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return "不明なエラーが発生しました。";
}
