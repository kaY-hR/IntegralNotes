import { useEffect, useMemo, useState } from "react";

import type {
  ExtensionManagementSnapshot,
  ExtensionMutationResult,
  ExtensionPackageSummary,
  ExtensionRuntimeSummary,
  ExtensionScriptSummary,
  ExtensionSkillSummary
} from "../shared/extensions";
import type { WorkspaceToolPluginRenderContext } from "./workspaceToolPlugins";

type ExtensionAction = () => Promise<ExtensionMutationResult | null>;

type StandaloneRow =
  | {
      global: ExtensionSkillSummary | null;
      key: string;
      kind: "skill";
      label: string;
      workspace: ExtensionSkillSummary | null;
    }
  | {
      global: ExtensionScriptSummary | null;
      key: string;
      kind: "script";
      label: string;
      workspace: ExtensionScriptSummary | null;
    };

const EXTENSION_SECTIONS = [
  { key: "skills", label: "Skills" },
  { key: "scripts", label: "Scripts" },
  { key: "runtime", label: "Standalone Runtime" },
  { key: "packages", label: "Packages" }
] as const;

type ExtensionSectionKey = (typeof EXTENSION_SECTIONS)[number]["key"];

export function ExtensionsManagerView(
  context: WorkspaceToolPluginRenderContext
): JSX.Element {
  const [snapshot, setSnapshot] = useState<ExtensionManagementSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [activeSection, setActiveSection] = useState<ExtensionSectionKey>("skills");

  const refreshSnapshot = async (): Promise<void> => {
    setLoading(true);
    setErrorMessage(null);

    try {
      setSnapshot(await window.integralNotes.getExtensionManagementSnapshot());
    } catch (error) {
      setErrorMessage(toErrorMessage(error));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void refreshSnapshot();
  }, [context.workspaceRevision]);

  const skillRows = useMemo(
    () =>
      snapshot
        ? buildStandaloneRows("skill", snapshot.workspaceSkills, snapshot.globalSkills)
        : [],
    [snapshot]
  );
  const scriptRows = useMemo(
    () =>
      snapshot
        ? buildStandaloneRows("script", snapshot.workspaceScripts, snapshot.globalScripts)
        : [],
    [snapshot]
  );
  const busy = pendingAction !== null || loading;

  const runMutation = async (actionKey: string, action: ExtensionAction): Promise<void> => {
    setPendingAction(actionKey);
    setErrorMessage(null);

    try {
      const result = await action();

      if (!result) {
        context.onSetStatusMessage("package install をキャンセルしました。");
        return;
      }

      await handleMutationResult(result, context);
      await refreshSnapshot();
    } catch (error) {
      setErrorMessage(toErrorMessage(error));
      context.onSetStatusMessage(toErrorMessage(error));
    } finally {
      setPendingAction(null);
    }
  };

  const openGlobalItem = async (
    kind: "package" | "runtime" | "script" | "skill",
    request: {
      packageId?: string;
      pluginId?: string;
      relativePath?: string;
    }
  ): Promise<void> => {
    setPendingAction(`open:${kind}:${request.relativePath ?? request.packageId ?? request.pluginId ?? ""}`);
    setErrorMessage(null);

    try {
      await window.integralNotes.openExtensionItem({
        kind,
        location: "global",
        packageId: request.packageId,
        pluginId: request.pluginId,
        relativePath: request.relativePath
      });
      context.onSetStatusMessage("対象をエクスプローラーで開きました。");
    } catch (error) {
      setErrorMessage(toErrorMessage(error));
      context.onSetStatusMessage(toErrorMessage(error));
    } finally {
      setPendingAction(null);
    }
  };

  const openWorkspaceDirectory = async (relativePath: string): Promise<void> => {
    setPendingAction(`open:workspace:${relativePath}`);
    setErrorMessage(null);

    try {
      await window.integralNotes.openExtensionItem({
        kind: "skill",
        location: "workspace",
        relativePath
      });
      context.onSetStatusMessage(`${relativePath} をエクスプローラーで開きました。`);
    } catch (error) {
      setErrorMessage(toErrorMessage(error));
      context.onSetStatusMessage(toErrorMessage(error));
    } finally {
      setPendingAction(null);
    }
  };

  const sectionCounts: Record<ExtensionSectionKey, number> = {
    packages: snapshot?.packages.length ?? 0,
    runtime: snapshot?.standaloneRuntimePlugins.length ?? 0,
    scripts: scriptRows.length,
    skills: skillRows.length
  };
  const activeSectionLabel =
    EXTENSION_SECTIONS.find((section) => section.key === activeSection)?.label ?? "";

  return (
    <section className="extensions-manager">
      <aside className="extensions-manager__nav">
        {EXTENSION_SECTIONS.map((section) => (
          <button
            className={`extensions-manager__nav-item${
              section.key === activeSection ? " extensions-manager__nav-item--active" : ""
            }`}
            key={section.key}
            onClick={() => {
              setActiveSection(section.key);
            }}
            type="button"
          >
            <SectionIcon section={section.key} />
            <span className="extensions-manager__nav-label">{section.label}</span>
            {snapshot ? (
              <span className="extensions-manager__nav-count">{sectionCounts[section.key]}</span>
            ) : null}
          </button>
        ))}
      </aside>

      <div className="extensions-manager__main">
        <header className="extensions-manager__header">
          <h2 className="extensions-manager__title">{activeSectionLabel}</h2>
          <div className="extensions-manager__actions">
            <button
              className="button button--ghost"
              disabled={busy}
              onClick={() => {
                void refreshSnapshot();
              }}
              type="button"
            >
              {loading ? "更新中…" : "更新"}
            </button>
            <button
              className="button button--primary"
              disabled={busy}
              onClick={() => {
                void runMutation("install-package", () => window.integralNotes.installExtensionPackage());
              }}
              type="button"
            >
              {pendingAction === "install-package" ? "インストール中…" : "パッケージをインストール…"}
            </button>
          </div>
        </header>

        {snapshot ? (
          <p className="extensions-manager__roots">
            <span className="extensions-manager__roots-label">Workspace</span>
            {snapshot.workspaceRootName ?? "未オープン"}
            <span className="extensions-manager__roots-label">Global</span>
            {snapshot.globalRootLabel ?? "利用不可"}
          </p>
        ) : null}

        {errorMessage ? <div className="extensions-manager__error">{errorMessage}</div> : null}

        <div className="extensions-manager__body">
          <div className="extensions-grid extensions-grid--header">
            <div>名前</div>
            <div>ワークスペース</div>
            <div>グローバル</div>
          </div>

          {snapshot ? (
            <>
              {activeSection === "skills" ? (
                <ExtensionSection
                  emptyLabel="standalone skill はありません。"
                  rows={skillRows.map((row) =>
                    renderSkillRow(row, {
                      busy,
                      onDeleteWorkspace: (relativePath) =>
                        runMutation(`delete-workspace-skill:${relativePath}`, () =>
                          window.integralNotes.deleteWorkspaceExtensionItem({ relativePath })
                        ),
                      onOpenGlobal: (relativePath) => openGlobalItem("skill", { relativePath }),
                      onOpenWorkspace: openWorkspaceDirectory,
                      onStockWorkspace: (relativePath) =>
                        runMutation(`stock-workspace-skill:${relativePath}`, () =>
                          window.integralNotes.stockWorkspaceSkillOnGlobal({ relativePath })
                        ),
                      onDeleteGlobal: (relativePath) =>
                        runMutation(`delete-global-skill:${relativePath}`, () =>
                          window.integralNotes.deleteGlobalSkill({ relativePath })
                        )
                    })
                  )}
                />
              ) : null}

              {activeSection === "scripts" ? (
                <ExtensionSection
                  emptyLabel="standalone script はありません。"
                  rows={scriptRows.map((row) =>
                    renderScriptRow(row, {
                      busy,
                      onDeleteWorkspace: (relativePath) =>
                        runMutation(`delete-workspace-script:${relativePath}`, () =>
                          window.integralNotes.deleteWorkspaceExtensionItem({ relativePath })
                        ),
                      onImportGlobal: (relativePath) =>
                        runMutation(`import-global-script:${relativePath}`, () =>
                          window.integralNotes.importGlobalScriptToWorkspace({ relativePath })
                        ),
                      onOpenGlobal: (relativePath) => openGlobalItem("script", { relativePath }),
                      onOpenWorkspace: (relativePath) => {
                        context.onOpenWorkspaceFile(relativePath);
                        context.onSetStatusMessage(`${relativePath} を開きました。`);
                      },
                      onStockWorkspace: (relativePath) =>
                        runMutation(`stock-workspace-script:${relativePath}`, () =>
                          window.integralNotes.stockWorkspaceScriptOnGlobal({ relativePath })
                        ),
                      onDeleteGlobal: (relativePath) =>
                        runMutation(`delete-global-script:${relativePath}`, () =>
                          window.integralNotes.deleteGlobalScript({ relativePath })
                        )
                    })
                  )}
                />
              ) : null}

              {activeSection === "runtime" ? (
                <ExtensionSection
                  emptyLabel="standalone runtime plugin はありません。"
                  rows={snapshot.standaloneRuntimePlugins.map((runtime) =>
                    renderRuntimeRow(runtime, {
                      busy,
                      onOpen: (pluginId) => openGlobalItem("runtime", { pluginId }),
                      onUninstall: (pluginId) =>
                        runMutation(`uninstall-runtime:${pluginId}`, () =>
                          window.integralNotes.uninstallStandaloneRuntimePlugin({ pluginId })
                        )
                    })
                  )}
                />
              ) : null}

              {activeSection === "packages" ? (
                <ExtensionSection
                  emptyLabel="package はありません。"
                  rows={snapshot.packages.map((packageItem) =>
                    renderPackageRow(packageItem, {
                      busy,
                      onImport: (packageId) =>
                        runMutation(`import-package:${packageId}`, () =>
                          window.integralNotes.importExtensionPackage({ packageId })
                        ),
                      onInstallRepair: () =>
                        runMutation("install-repair-package", () =>
                          window.integralNotes.installExtensionPackage()
                        ),
                      onOpenGlobal: (packageId) => openGlobalItem("package", { packageId }),
                      onOpenWorkspace: (packageId) =>
                        openWorkspaceDirectory(`.packages/${packageId}`),
                      onRemoveImport: (packageId) =>
                        runMutation(`remove-package-import:${packageId}`, () =>
                          window.integralNotes.removeExtensionPackageImport({ packageId })
                        ),
                      onUninstall: (packageId) =>
                        runMutation(`uninstall-package:${packageId}`, () =>
                          window.integralNotes.uninstallExtensionPackage({ packageId })
                        )
                    })
                  )}
                />
              ) : null}
            </>
          ) : (
            <div className="extensions-grid__empty">
              {loading ? "拡張機能を読み込んでいます。" : "拡張機能情報を読み込めませんでした。"}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

function SectionIcon({ section }: { section: ExtensionSectionKey }): JSX.Element {
  if (section === "skills") {
    return (
      <svg aria-hidden="true" className="extensions-manager__nav-icon" viewBox="0 0 16 16">
        <path d="M8 2.4l1.7 3.4 3.8.6-2.75 2.65.65 3.75L8 11l-3.4 1.8.65-3.75L2.5 6.4l3.8-.6z" />
      </svg>
    );
  }

  if (section === "scripts") {
    return (
      <svg aria-hidden="true" className="extensions-manager__nav-icon" viewBox="0 0 16 16">
        <path d="M5.4 4.2L2.6 8l2.8 3.8" />
        <path d="M10.6 4.2L13.4 8l-2.8 3.8" />
      </svg>
    );
  }

  if (section === "runtime") {
    return (
      <svg aria-hidden="true" className="extensions-manager__nav-icon" viewBox="0 0 16 16">
        <rect height="9" rx="1.5" width="9" x="3.5" y="3.5" />
        <rect height="3.4" rx="0.8" width="3.4" x="6.3" y="6.3" />
      </svg>
    );
  }

  return (
    <svg aria-hidden="true" className="extensions-manager__nav-icon" viewBox="0 0 16 16">
      <path d="M8 2.6l4.9 2.7v5.4L8 13.4 3.1 10.7V5.3z" />
      <path d="M3.1 5.3L8 8l4.9-2.7" />
      <path d="M8 8v5.4" />
    </svg>
  );
}

function ExtensionSection({
  emptyLabel,
  rows
}: {
  emptyLabel: string;
  rows: JSX.Element[];
}): JSX.Element {
  return (
    <section className="extensions-section">
      {rows.length > 0 ? rows : <div className="extensions-grid__empty">{emptyLabel}</div>}
    </section>
  );
}

function renderSkillRow(
  row: Extract<StandaloneRow, { kind: "skill" }>,
  actions: {
    busy: boolean;
    onDeleteGlobal: (relativePath: string) => Promise<void>;
    onDeleteWorkspace: (relativePath: string) => Promise<void>;
    onOpenGlobal: (relativePath: string) => Promise<void>;
    onOpenWorkspace: (relativePath: string) => Promise<void>;
    onStockWorkspace: (relativePath: string) => Promise<void>;
  }
): JSX.Element {
  return (
    <div className="extensions-grid extensions-row" key={row.key}>
      <ItemCell label={row.label} />
      <div className="extensions-cell">
        {row.workspace ? (
          <LocationPanel
            actions={[
              {
                label: "開く",
                onClick: () => actions.onOpenWorkspace(row.workspace?.relativePath ?? "")
              },
              {
                label: "削除",
                onClick: () => actions.onDeleteWorkspace(row.workspace?.relativePath ?? "")
              },
              {
                label: "Global へストック",
                onClick: () => actions.onStockWorkspace(row.workspace?.relativePath ?? "")
              }
            ]}
            disabled={actions.busy}
            item={row.workspace}
          />
        ) : (
          <EmptyCell />
        )}
      </div>
      <div className="extensions-cell">
        {row.global ? (
          <LocationPanel
            actions={[
              {
                label: "開く",
                onClick: () => actions.onOpenGlobal(row.global?.relativePath ?? "")
              },
              {
                label: "削除",
                onClick: () => actions.onDeleteGlobal(row.global?.relativePath ?? "")
              }
            ]}
            disabled={actions.busy}
            item={row.global}
          />
        ) : (
          <EmptyCell />
        )}
      </div>
    </div>
  );
}

function renderScriptRow(
  row: Extract<StandaloneRow, { kind: "script" }>,
  actions: {
    busy: boolean;
    onDeleteGlobal: (relativePath: string) => Promise<void>;
    onDeleteWorkspace: (relativePath: string) => Promise<void>;
    onImportGlobal: (relativePath: string) => Promise<void>;
    onOpenGlobal: (relativePath: string) => Promise<void>;
    onOpenWorkspace: (relativePath: string) => void;
    onStockWorkspace: (relativePath: string) => Promise<void>;
  }
): JSX.Element {
  return (
    <div className="extensions-grid extensions-row" key={row.key}>
      <ItemCell label={row.label} />
      <div className="extensions-cell">
        {row.workspace ? (
          <ScriptPanel
            actions={[
              {
                label: "開く",
                onClick: () => actions.onOpenWorkspace(row.workspace?.relativePath ?? "")
              },
              {
                label: "削除",
                onClick: () => actions.onDeleteWorkspace(row.workspace?.relativePath ?? "")
              },
              {
                label: "Global へストック",
                onClick: () => actions.onStockWorkspace(row.workspace?.relativePath ?? "")
              }
            ]}
            disabled={actions.busy}
            script={row.workspace}
          />
        ) : (
          <EmptyCell />
        )}
      </div>
      <div className="extensions-cell">
        {row.global ? (
          <ScriptPanel
            actions={[
              {
                label: "開く",
                onClick: () => actions.onOpenGlobal(row.global?.relativePath ?? "")
              },
              {
                label: "取り込む",
                onClick: () => actions.onImportGlobal(row.global?.relativePath ?? "")
              },
              {
                label: "削除",
                onClick: () => actions.onDeleteGlobal(row.global?.relativePath ?? "")
              }
            ]}
            disabled={actions.busy}
            script={row.global}
          />
        ) : (
          <EmptyCell />
        )}
      </div>
    </div>
  );
}

function renderRuntimeRow(
  runtime: ExtensionRuntimeSummary,
  actions: {
    busy: boolean;
    onOpen: (pluginId: string) => Promise<void>;
    onUninstall: (pluginId: string) => Promise<void>;
  }
): JSX.Element {
  return (
    <div className="extensions-grid extensions-row" key={runtime.id}>
      <ItemCell label={runtime.displayName} meta={runtime.id} />
      <EmptyCell />
      <div className="extensions-cell">
        <div className="extensions-location">
          <code className="extensions-location__id">v{runtime.version}</code>
          <p className="extensions-location__path">{runtime.rootLabel ?? runtime.id}</p>
          <div className="extensions-location__details">
            <span>{runtime.blocksCount} blocks</span>
            <span>{runtime.viewersCount} viewers</span>
            <span>{runtime.sidebarViewsCount} sidebar</span>
            {runtime.hasHost ? <span>host</span> : null}
            {runtime.hasRenderer ? <span>renderer</span> : null}
          </div>
          <ActionList
            actions={[
              {
                label: "開く",
                onClick: () => actions.onOpen(runtime.id)
              },
              {
                label: "アンインストール",
                onClick: () => actions.onUninstall(runtime.id)
              }
            ]}
            disabled={actions.busy}
          />
        </div>
      </div>
    </div>
  );
}

function renderPackageRow(
  packageItem: ExtensionPackageSummary,
  actions: {
    busy: boolean;
    onImport: (packageId: string) => Promise<void>;
    onInstallRepair: () => Promise<void>;
    onOpenGlobal: (packageId: string) => Promise<void>;
    onOpenWorkspace: (packageId: string) => Promise<void>;
    onRemoveImport: (packageId: string) => Promise<void>;
    onUninstall: (packageId: string) => Promise<void>;
  }
): JSX.Element {
  return (
    <div className="extensions-grid extensions-row" key={packageItem.id}>
      <ItemCell label={packageItem.displayName} meta={packageItem.id} />
      <div className="extensions-cell">
        {packageItem.workspace ? (
          <PackageSidePanel
            actions={[
              {
                label: "開く",
                onClick: () => actions.onOpenWorkspace(packageItem.id)
              },
              ...(packageItem.global
                ? [
                    {
                      label: "再取り込み",
                      onClick: () => actions.onImport(packageItem.id)
                    }
                  ]
                : []),
              {
                label: "取り込み解除",
                onClick: () => actions.onRemoveImport(packageItem.id)
              }
            ]}
            disabled={actions.busy}
            side={packageItem.workspace}
          />
        ) : packageItem.global ? (
          <ActionOnlyPanel
            actions={[
              {
                label: "取り込む",
                onClick: () => actions.onImport(packageItem.id)
              }
            ]}
            disabled={actions.busy}
          />
        ) : (
          <EmptyCell />
        )}
      </div>
      <div className="extensions-cell">
        {packageItem.global ? (
          <PackageSidePanel
            actions={[
              {
                label: "開く",
                onClick: () => actions.onOpenGlobal(packageItem.id)
              },
              {
                label: "アンインストール",
                onClick: () => actions.onUninstall(packageItem.id)
              }
            ]}
            disabled={actions.busy}
            side={packageItem.global}
          />
        ) : (
          <ActionOnlyPanel
            actions={[
              {
                label: "インストール/修復…",
                onClick: actions.onInstallRepair
              }
            ]}
            disabled={actions.busy}
            warningLabel="Global に存在しません"
          />
        )}
      </div>
    </div>
  );
}

function ItemCell({ label, meta }: { label: string; meta?: string }): JSX.Element {
  return (
    <div className="extensions-item-cell">
      <strong>{label}</strong>
      {meta ? <span>{meta}</span> : null}
    </div>
  );
}

function EmptyCell(): JSX.Element {
  return <div className="extensions-cell extensions-cell--empty" />;
}

function LocationPanel({
  actions,
  disabled,
  item
}: {
  actions: Array<{ label: string; onClick: () => void | Promise<void> }>;
  disabled: boolean;
  item: ExtensionSkillSummary;
}): JSX.Element {
  return (
    <div className="extensions-location">
      <code className="extensions-location__id">{item.id}</code>
      <p className="extensions-location__path">{item.relativePath}</p>
      <ActionList actions={actions} disabled={disabled} />
    </div>
  );
}

function ScriptPanel({
  actions,
  disabled,
  script
}: {
  actions: Array<{ label: string; onClick: () => void | Promise<void> }>;
  disabled: boolean;
  script: ExtensionScriptSummary;
}): JSX.Element {
  return (
    <div className="extensions-location">
      <code className="extensions-location__id">{script.relativePath}</code>
      {script.callables.length > 0 ? (
        <div className="extensions-location__details">
          {script.callables.map((callable) => (
            <span key={callable.blockType}>{callable.functionName}()</span>
          ))}
        </div>
      ) : null}
      <ActionList actions={actions} disabled={disabled} />
    </div>
  );
}

function PackageSidePanel({
  actions,
  disabled,
  side
}: {
  actions: Array<{ label: string; onClick: () => void | Promise<void> }>;
  disabled: boolean;
  side: NonNullable<ExtensionPackageSummary["global"]>;
}): JSX.Element {
  return (
    <div className="extensions-location">
      <code className="extensions-location__id">v{side.version}</code>
      <p className="extensions-location__path">{side.rootLabel}</p>
      <PackageDetails side={side} />
      <ActionList actions={actions} disabled={disabled} />
    </div>
  );
}

function ActionOnlyPanel({
  actions,
  disabled,
  warningLabel
}: {
  actions: Array<{ label: string; onClick: () => void | Promise<void> }>;
  disabled: boolean;
  warningLabel?: string;
}): JSX.Element {
  return (
    <div className="extensions-location">
      {warningLabel ? <span className="extensions-warning">{warningLabel}</span> : null}
      <ActionList actions={actions} disabled={disabled} standalone />
    </div>
  );
}

function PackageDetails({
  side
}: {
  side: NonNullable<ExtensionPackageSummary["global"]>;
}): JSX.Element {
  const rows = [
    ["skills", side.skills],
    ["scripts", side.pythonBlocks.map((block) => `${block.scriptPath}:${block.functionName}`)],
    ["runtime", side.runtimePlugins],
    ["shared", side.sharedFiles]
  ] as const;

  return (
    <div className="extensions-package-details">
      {rows.map(([label, values]) => (
        <div className="extensions-package-details__row" key={label}>
          <span>{label}</span>
          <ValueList values={values} />
        </div>
      ))}
    </div>
  );
}

function ValueList({ values }: { values: readonly string[] }): JSX.Element {
  if (values.length === 0) {
    return <code>-</code>;
  }

  return (
    <div className="extensions-value-list">
      {values.map((value) => (
        <code key={value}>{value}</code>
      ))}
    </div>
  );
}

function ActionList({
  actions,
  disabled,
  standalone
}: {
  actions: Array<{ label: string; onClick: () => void | Promise<void> }>;
  disabled: boolean;
  standalone?: boolean;
}): JSX.Element {
  return (
    <div className={`extensions-actions${standalone ? " extensions-actions--standalone" : ""}`}>
      {actions.map((action) => (
        <button
          className="button button--ghost"
          disabled={disabled}
          key={action.label}
          onClick={() => {
            void action.onClick();
          }}
          type="button"
        >
          {action.label}
        </button>
      ))}
    </div>
  );
}

function buildStandaloneRows(
  kind: "skill",
  workspaceItems: ExtensionSkillSummary[],
  globalItems: ExtensionSkillSummary[]
): Extract<StandaloneRow, { kind: "skill" }>[];
function buildStandaloneRows(
  kind: "script",
  workspaceItems: ExtensionScriptSummary[],
  globalItems: ExtensionScriptSummary[]
): Extract<StandaloneRow, { kind: "script" }>[];
function buildStandaloneRows(
  kind: "script" | "skill",
  workspaceItems: Array<ExtensionScriptSummary | ExtensionSkillSummary>,
  globalItems: Array<ExtensionScriptSummary | ExtensionSkillSummary>
): StandaloneRow[] {
  const rows = new Map<string, StandaloneRow>();

  for (const item of workspaceItems) {
    const key = getStandaloneRowKey(kind, item, "workspace");
    const current = rows.get(key);

    rows.set(key, {
      global: current?.global ?? null,
      key,
      kind,
      label: item.displayName,
      workspace: item
    } as StandaloneRow);
  }

  for (const item of globalItems) {
    const key = getStandaloneRowKey(kind, item, "global");
    const current = rows.get(key);

    rows.set(key, {
      global: item,
      key,
      kind,
      label: current?.label ?? item.displayName,
      workspace: current?.workspace ?? null
    } as StandaloneRow);
  }

  return Array.from(rows.values()).sort((left, right) =>
    left.label.localeCompare(right.label, "ja") || left.key.localeCompare(right.key, "ja")
  );
}

function getStandaloneRowKey(
  kind: "script" | "skill",
  item: ExtensionScriptSummary | ExtensionSkillSummary,
  location: "global" | "workspace"
): string {
  if (kind === "skill") {
    return `${kind}:${location}:${item.relativePath}`;
  }

  if (location === "workspace" && item.relativePath.startsWith("scripts/")) {
    return `${kind}:${item.relativePath.slice("scripts/".length)}`;
  }

  return `${kind}:${item.relativePath}`;
}

async function handleMutationResult(
  result: ExtensionMutationResult,
  context: WorkspaceToolPluginRenderContext
): Promise<void> {
  if (result.cancelled) {
    context.onSetStatusMessage(result.message);
    return;
  }

  if (result.workspaceChanged) {
    await context.onRefreshWorkspace(result.message);
  }

  if (result.pluginRuntimeChanged) {
    await context.onPluginRuntimeChanged(result.message);
  }

  if (!result.workspaceChanged && !result.pluginRuntimeChanged) {
    context.onSetStatusMessage(result.message);
  }
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
