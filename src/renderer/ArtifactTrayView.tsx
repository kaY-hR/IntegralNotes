import { useEffect, useMemo, useState } from "react";

import type { IntegralBlockRunRecord } from "../shared/integral";
import type { WorkspaceEntry } from "../shared/workspace";

const NOTE_RUNS_DIRECTORY = "runs";
const STORAGE_NOTES_PREFIX = ".storage/notes";

export const TRAY_ARTIFACT_DRAG_MIME = "application/x-integralnotes-tray-artifact";

const TRAY_IMAGE_EXTENSIONS = new Set([
  ".bmp",
  ".gif",
  ".jpeg",
  ".jpg",
  ".png",
  ".svg",
  ".webp"
]);

interface ArtifactTrayViewProps {
  noteId: string | null;
  notePath: string | null;
  onOpenFile: (relativePath: string) => void;
  onRevealInFileManager: (relativePath: string) => void;
  workspaceEntries: WorkspaceEntry[];
}

interface TrayFileItem {
  name: string;
  relativePath: string;
  trayRelativePath: string;
}

export interface NoteTrayFileRef {
  relativePath: string;
  trayRelativePath: string;
}

const TRAY_PICKER_EXCLUDED_FILE_NAMES = new Set([
  "analysis-args.json",
  "execution.log",
  "run.json",
  "stderr.log",
  "stdout.log"
]);

/** picker 候補用に、note フォルダ内の全ファイル（実行メタファイルを除く）を集める。 */
export function collectNoteTrayFiles(
  entries: WorkspaceEntry[],
  noteFolderPath: string
): NoteTrayFileRef[] {
  const folderEntry = findEntryByRelativePath(entries, noteFolderPath);

  if (!folderEntry) {
    return [];
  }

  return collectFilesRecursively(folderEntry, noteFolderPath)
    .filter((item) => !TRAY_PICKER_EXCLUDED_FILE_NAMES.has(item.name))
    .map((item) => ({
      relativePath: item.relativePath,
      trayRelativePath: item.trayRelativePath
    }));
}

interface TrayRunSection {
  directories: TrayFileItem[];
  files: TrayFileItem[];
  record: IntegralBlockRunRecord | null;
  runDirectoryPath: string;
  runId: string;
}

interface TrayPromoteState {
  destinationDirectoryPath: string;
  name: string;
  sourceRelativePath: string;
}

export function ArtifactTrayView({
  noteId,
  notePath,
  onOpenFile,
  onRevealInFileManager,
  workspaceEntries
}: ArtifactTrayViewProps): JSX.Element {
  const [runRecords, setRunRecords] = useState<IntegralBlockRunRecord[]>([]);
  const [expandedRunIds, setExpandedRunIds] = useState<Set<string>>(new Set());
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const [promoteState, setPromoteState] = useState<TrayPromoteState | null>(null);
  const [promoteBusy, setPromoteBusy] = useState(false);
  const [promoteMessage, setPromoteMessage] = useState<string | null>(null);

  const noteFolderPath = noteId ? `${STORAGE_NOTES_PREFIX}/${noteId}` : null;

  useEffect(() => {
    let cancelled = false;

    if (!notePath) {
      setRunRecords([]);
      return;
    }

    window.integralNotes
      .listIntegralNoteRuns({ notePath })
      .then((result) => {
        if (!cancelled) {
          setRunRecords(result.runs);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setRunRecords([]);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [notePath, workspaceEntries]);

  const noteFolderEntry = useMemo(
    () => (noteFolderPath ? findEntryByRelativePath(workspaceEntries, noteFolderPath) : null),
    [noteFolderPath, workspaceEntries]
  );

  const rootFiles = useMemo<TrayFileItem[]>(() => {
    if (!noteFolderEntry?.children || !noteFolderPath) {
      return [];
    }

    return noteFolderEntry.children
      .filter((entry) => entry.kind === "file")
      .map((entry) => toTrayFileItem(entry, noteFolderPath))
      .sort((left, right) => left.name.localeCompare(right.name, "ja"));
  }, [noteFolderEntry, noteFolderPath]);

  const runSections = useMemo<TrayRunSection[]>(() => {
    if (!noteFolderPath) {
      return [];
    }

    const recordByRunId = new Map(runRecords.map((record) => [record.runId, record]));
    const runsEntry = noteFolderEntry?.children?.find(
      (entry) => entry.kind === "directory" && entry.name === NOTE_RUNS_DIRECTORY
    );
    const sections = new Map<string, TrayRunSection>();

    for (const runEntry of runsEntry?.children ?? []) {
      if (runEntry.kind !== "directory") {
        continue;
      }

      sections.set(runEntry.name, {
        directories: (runEntry.children ?? [])
          .filter((entry) => entry.kind === "directory")
          .map((entry) => toTrayFileItem(entry, noteFolderPath)),
        files: collectFilesRecursively(runEntry, noteFolderPath),
        record: recordByRunId.get(runEntry.name) ?? null,
        runDirectoryPath: runEntry.relativePath,
        runId: runEntry.name
      });
    }

    for (const record of runRecords) {
      if (!sections.has(record.runId)) {
        sections.set(record.runId, {
          directories: [],
          files: [],
          record,
          runDirectoryPath: record.runDirectoryPath,
          runId: record.runId
        });
      }
    }

    return [...sections.values()].sort((left, right) => right.runId.localeCompare(left.runId));
  }, [noteFolderEntry, noteFolderPath, runRecords]);

  const latestRunId = runSections[0]?.runId ?? null;

  const copyEmbedMarkdown = (item: TrayFileItem): void => {
    const markdown = `![${item.trayRelativePath}](/${item.relativePath})`;
    void navigator.clipboard
      .writeText(markdown)
      .then(() => {
        setCopiedPath(item.relativePath);
        window.setTimeout(() => {
          setCopiedPath((current) => (current === item.relativePath ? null : current));
        }, 1500);
      })
      .catch(() => {});
  };

  const startPromote = async (item: TrayFileItem): Promise<void> => {
    setPromoteMessage(null);
    const initialDirectory = item.name.toLowerCase().endsWith(".py") ? "scripts" : null;
    const directory = await window.integralNotes
      .selectWorkspaceDirectory(initialDirectory)
      .catch(() => null);

    if (!directory) {
      return;
    }

    setPromoteState({
      destinationDirectoryPath: directory,
      name: item.name,
      sourceRelativePath: item.relativePath
    });
  };

  const confirmPromote = async (): Promise<void> => {
    if (!promoteState || !notePath || promoteBusy) {
      return;
    }

    setPromoteBusy(true);
    setPromoteMessage(null);

    try {
      const result = await window.integralNotes.promoteIntegralNoteArtifact({
        destinationDirectoryPath: promoteState.destinationDirectoryPath,
        destinationName: promoteState.name.trim() || null,
        sourceNotePath: notePath,
        sourceRelativePath: promoteState.sourceRelativePath
      });
      setPromoteMessage(`✓ /${result.promotedRelativePath} へ昇格しました`);
      setPromoteState(null);
    } catch (error) {
      setPromoteMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setPromoteBusy(false);
    }
  };

  if (!notePath) {
    return (
      <div className="artifact-tray artifact-tray--empty">
        <p className="artifact-tray__placeholder">ノートを開くと、そのノートの作業トレイを表示します。</p>
      </div>
    );
  }

  if (!noteId || !noteFolderPath) {
    return (
      <div className="artifact-tray artifact-tray--empty">
        <p className="artifact-tray__placeholder">
          このノートはまだ管理対象になっていません。ブロックを実行するとトレイが作成されます。
        </p>
      </div>
    );
  }

  const renderTile = (
    item: TrayFileItem,
    options: { isDirectory?: boolean; label?: string } = {}
  ): JSX.Element => {
    const isDirectory = options.isDirectory ?? false;
    const label = options.label ?? item.trayRelativePath;

    return (
      <div
        className="artifact-tray__tile"
        draggable
        key={item.relativePath}
        onDragStart={(event) => {
          if (!notePath) {
            return;
          }

          event.dataTransfer.effectAllowed = "copy";
          event.dataTransfer.setData(
            TRAY_ARTIFACT_DRAG_MIME,
            JSON.stringify({
              sourceNotePath: notePath,
              sourceRelativePath: item.relativePath
            })
          );
          event.dataTransfer.setData("text/plain", `/${item.relativePath}`);
        }}
        title={`/${item.relativePath}\nExplorer へ drag & drop で昇格（copy）`}
      >
        <button
          className="artifact-tray__tile-body"
          onClick={() => {
            if (isDirectory) {
              onRevealInFileManager(item.relativePath);
            } else {
              onOpenFile(item.relativePath);
            }
          }}
          type="button"
        >
          <TrayTileThumbnail
            isDirectory={isDirectory}
            name={item.name}
            relativePath={item.relativePath}
          />
          <span className="artifact-tray__tile-name">{isDirectory ? `${label}/` : label}</span>
        </button>
        <div className="artifact-tray__tile-actions">
          <button
            className="artifact-tray__file-action"
            onClick={() => {
              void startPromote(item);
            }}
            title="workspace へ昇格（copy して managed data 登録）"
            type="button"
          >
            ↑
          </button>
          {!isDirectory ? (
            <button
              className="artifact-tray__file-action"
              onClick={() => {
                copyEmbedMarkdown(item);
              }}
              title="embed 用 Markdown をコピー"
              type="button"
            >
              {copiedPath === item.relativePath ? "済" : "!["}
            </button>
          ) : null}
        </div>
      </div>
    );
  };

  return (
    <div className="artifact-tray">
      {promoteState ? (
        <div className="artifact-tray__promote">
          <div className="artifact-tray__promote-destination" title={promoteState.sourceRelativePath}>
            → /{promoteState.destinationDirectoryPath}/
          </div>
          <input
            autoFocus
            className="artifact-tray__promote-name"
            onChange={(event) => {
              setPromoteState((current) =>
                current ? { ...current, name: event.target.value } : current
              );
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                void confirmPromote();
              } else if (event.key === "Escape") {
                setPromoteState(null);
              }
            }}
            spellCheck={false}
            type="text"
            value={promoteState.name}
          />
          <div className="artifact-tray__promote-actions">
            <button
              className="artifact-tray__file-action"
              disabled={promoteBusy}
              onClick={() => {
                void confirmPromote();
              }}
              type="button"
            >
              {promoteBusy ? "..." : "昇格"}
            </button>
            <button
              className="artifact-tray__file-action"
              disabled={promoteBusy}
              onClick={() => {
                setPromoteState(null);
              }}
              type="button"
            >
              取消
            </button>
          </div>
        </div>
      ) : null}

      {promoteMessage ? (
        <p className="artifact-tray__promote-message">{promoteMessage}</p>
      ) : null}
      {rootFiles.length > 0 ? (
        <section className="artifact-tray__section">
          <div className="artifact-tray__section-header">
            <strong>ファイル</strong>
            <span>{rootFiles.length}</span>
          </div>
          <div className="artifact-tray__grid">
            {rootFiles.map((item) => renderTile(item, { label: item.name }))}
          </div>
        </section>
      ) : null}

      <section className="artifact-tray__section">
        <div className="artifact-tray__section-header">
          <strong>Runs</strong>
          <span>{runSections.length}</span>
        </div>

        {runSections.length === 0 ? (
          <p className="artifact-tray__placeholder">
            まだ実行結果がありません。ブロックを実行すると、生成物がここに並びます。
          </p>
        ) : (
          runSections.map((section) => {
            const isExpanded = expandedRunIds.has(section.runId)
              ? !defaultExpanded(section.runId, latestRunId)
              : defaultExpanded(section.runId, latestRunId);
            const record = section.record;

            return (
              <div className="artifact-tray__run" key={section.runId}>
                <button
                  className="artifact-tray__run-header"
                  onClick={() => {
                    setExpandedRunIds((current) => {
                      const next = new Set(current);

                      if (next.has(section.runId)) {
                        next.delete(section.runId);
                      } else {
                        next.add(section.runId);
                      }

                      return next;
                    });
                  }}
                  type="button"
                >
                  <span className="artifact-tray__run-caret">{isExpanded ? "▾" : "▸"}</span>
                  <span
                    className={`artifact-tray__run-status artifact-tray__run-status--${
                      record?.status ?? "unknown"
                    }`}
                  >
                    {record?.status === "error" ? "×" : record ? "✓" : "・"}
                  </span>
                  <strong className="artifact-tray__run-id">{section.runId}</strong>
                  {record ? (
                    <span className="artifact-tray__run-meta">
                      {record.blockId} · {formatRunTimestamp(record.finishedAt)}
                    </span>
                  ) : null}
                </button>

                {isExpanded ? (
                  <div className="artifact-tray__run-body">
                    {section.directories.length === 0 && section.files.length === 0 ? (
                      <p className="artifact-tray__placeholder">（ファイルなし）</p>
                    ) : (
                      <div className="artifact-tray__grid">
                        {section.directories.map((item) =>
                          renderTile(item, {
                            isDirectory: true,
                            label: stripRunPrefix(item.trayRelativePath, section.runId)
                          })
                        )}
                        {section.files.map((item) =>
                          renderTile(item, {
                            label: stripRunPrefix(item.trayRelativePath, section.runId)
                          })
                        )}
                      </div>
                    )}
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </section>
    </div>
  );
}

function defaultExpanded(runId: string, latestRunId: string | null): boolean {
  return runId === latestRunId;
}

function toTrayFileItem(entry: WorkspaceEntry, noteFolderPath: string): TrayFileItem {
  const normalizedFolderPrefix = `${noteFolderPath.replace(/\\/gu, "/")}/`;
  const normalizedPath = entry.relativePath.replace(/\\/gu, "/");
  const trayRelativePath = normalizedPath.startsWith(normalizedFolderPrefix)
    ? normalizedPath.slice(normalizedFolderPrefix.length)
    : entry.name;

  return {
    name: entry.name,
    relativePath: normalizedPath,
    trayRelativePath
  };
}

function collectFilesRecursively(entry: WorkspaceEntry, noteFolderPath: string): TrayFileItem[] {
  const files: TrayFileItem[] = [];
  const stack: WorkspaceEntry[] = [entry];

  while (stack.length > 0) {
    const current = stack.pop();

    if (!current) {
      continue;
    }

    if (current.kind === "file") {
      files.push(toTrayFileItem(current, noteFolderPath));
      continue;
    }

    for (const child of current.children ?? []) {
      stack.push(child);
    }
  }

  return files.sort((left, right) =>
    left.trayRelativePath.localeCompare(right.trayRelativePath, "ja")
  );
}

function findEntryByRelativePath(
  entries: WorkspaceEntry[],
  relativePath: string
): WorkspaceEntry | null {
  const normalizedTarget = relativePath.replace(/\\/gu, "/").toLowerCase();
  const stack = [...entries];

  while (stack.length > 0) {
    const current = stack.pop();

    if (!current) {
      continue;
    }

    const normalizedCurrent = current.relativePath.replace(/\\/gu, "/").toLowerCase();

    if (normalizedCurrent === normalizedTarget) {
      return current;
    }

    if (
      current.kind === "directory" &&
      normalizedTarget.startsWith(`${normalizedCurrent}/`)
    ) {
      stack.push(...(current.children ?? []));
    }
  }

  return null;
}

function stripRunPrefix(trayRelativePath: string, runId: string): string {
  const prefix = `${NOTE_RUNS_DIRECTORY}/${runId}/`;
  return trayRelativePath.startsWith(prefix)
    ? trayRelativePath.slice(prefix.length)
    : trayRelativePath;
}

function TrayTileThumbnail({
  isDirectory,
  name,
  relativePath
}: {
  isDirectory: boolean;
  name: string;
  relativePath: string;
}): JSX.Element {
  const extension = name.includes(".") ? `.${name.split(".").pop()?.toLowerCase() ?? ""}` : "";
  const isImage = TRAY_IMAGE_EXTENSIONS.has(extension);
  const [thumbnailUrl, setThumbnailUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!isImage) {
      setThumbnailUrl(null);
      return;
    }

    let cancelled = false;

    window.integralNotes
      .resolveWorkspaceFileUrl(relativePath)
      .then((url) => {
        if (!cancelled) {
          setThumbnailUrl(url);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setThumbnailUrl(null);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [isImage, relativePath]);

  if (isDirectory) {
    return <span className="artifact-tray__thumb artifact-tray__thumb--folder">📁</span>;
  }

  if (isImage && thumbnailUrl) {
    return (
      <img
        alt=""
        className="artifact-tray__thumb artifact-tray__thumb--image"
        draggable={false}
        src={thumbnailUrl}
      />
    );
  }

  return (
    <span className="artifact-tray__thumb artifact-tray__thumb--ext">
      {extension ? extension.slice(1).toUpperCase() : "FILE"}
    </span>
  );
}

function formatRunTimestamp(value: string): string {
  const parsed = new Date(value);

  if (Number.isNaN(parsed.getTime())) {
    return value;
  }

  const pad = (item: number): string => item.toString().padStart(2, "0");
  return `${pad(parsed.getMonth() + 1)}/${pad(parsed.getDate())} ${pad(parsed.getHours())}:${pad(
    parsed.getMinutes()
  )}`;
}
