import { useEffect, useMemo, useState } from "react";

import type { IntegralBlockRunRecord } from "../shared/integral";
import type { WorkspaceEntry } from "../shared/workspace";

const NOTE_RUNS_DIRECTORY = "runs";
const STORAGE_NOTES_PREFIX = ".storage/notes";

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
  files: TrayFileItem[];
  record: IntegralBlockRunRecord | null;
  runDirectoryPath: string;
  runId: string;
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
        files: collectFilesRecursively(runEntry, noteFolderPath),
        record: recordByRunId.get(runEntry.name) ?? null,
        runDirectoryPath: runEntry.relativePath,
        runId: runEntry.name
      });
    }

    for (const record of runRecords) {
      if (!sections.has(record.runId)) {
        sections.set(record.runId, {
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

  const renderFileRow = (item: TrayFileItem): JSX.Element => (
    <div className="artifact-tray__file" key={item.relativePath}>
      <button
        className="artifact-tray__file-open"
        onClick={() => {
          onOpenFile(item.relativePath);
        }}
        title={`/${item.relativePath}`}
        type="button"
      >
        {item.trayRelativePath}
      </button>
      <div className="artifact-tray__file-actions">
        <button
          className="artifact-tray__file-action"
          onClick={() => {
            copyEmbedMarkdown(item);
          }}
          title="embed 用 Markdown をコピー"
          type="button"
        >
          {copiedPath === item.relativePath ? "済" : "![]"}
        </button>
        <button
          className="artifact-tray__file-action"
          onClick={() => {
            onRevealInFileManager(item.relativePath);
          }}
          title="エクスプローラで表示"
          type="button"
        >
          📁
        </button>
      </div>
    </div>
  );

  return (
    <div className="artifact-tray">
      {rootFiles.length > 0 ? (
        <section className="artifact-tray__section">
          <div className="artifact-tray__section-header">
            <strong>ファイル</strong>
            <span>{rootFiles.length}</span>
          </div>
          {rootFiles.map(renderFileRow)}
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
                    {section.files.length > 0 ? (
                      section.files.map(renderFileRow)
                    ) : (
                      <p className="artifact-tray__placeholder">（ファイルなし）</p>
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
