import { watch, type FSWatcher } from "node:fs";
import path from "node:path";

export interface WorkspaceFileWatcherEvent {
  hasStructuralChange: boolean;
  relativePaths: string[];
}

const FLUSH_DELAY_MS = 250;
const IGNORED_TOP_LEVEL_SEGMENTS = new Set([".git"]);
const STRUCTURAL_SYNC_IGNORED_TOP_LEVEL_SEGMENTS = new Set([".git", ".storage"]);

/**
 * Watches the workspace root and reports file changes regardless of who wrote
 * them (AI tools, git, external editors, the app itself). Consumers decide how
 * to reconcile the change with in-memory state.
 */
export class WorkspaceFileWatcher {
  private watcher: FSWatcher | null = null;
  private watchedRootPath: string | null = null;
  private flushTimer: NodeJS.Timeout | null = null;
  private readonly pendingRelativePaths = new Set<string>();
  private pendingStructuralChange = false;

  constructor(private readonly onEvent: (event: WorkspaceFileWatcherEvent) => void) {}

  start(rootPath: string | undefined | null): void {
    const nextRootPath = rootPath ? path.resolve(rootPath) : null;

    if (this.watcher && this.watchedRootPath === nextRootPath) {
      return;
    }

    this.stop();

    if (!nextRootPath) {
      return;
    }

    try {
      this.watcher = watch(
        nextRootPath,
        { persistent: false, recursive: true },
        (eventType, filename) => {
          this.handleRawEvent(eventType, filename);
        }
      );
      this.watcher.on("error", (error) => {
        console.warn(`[WorkspaceFileWatcher] watcher error: ${String(error)}`);
      });
      this.watchedRootPath = nextRootPath;
    } catch (error) {
      console.warn(`[WorkspaceFileWatcher] failed to watch ${nextRootPath}: ${String(error)}`);
      this.watcher = null;
      this.watchedRootPath = null;
    }
  }

  stop(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }

    this.pendingRelativePaths.clear();
    this.pendingStructuralChange = false;

    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }

    this.watchedRootPath = null;
  }

  private handleRawEvent(eventType: string, filename: string | Buffer | null): void {
    if (typeof filename !== "string" || filename.length === 0) {
      return;
    }

    const relativePath = filename.split(path.sep).join("/");
    const topLevelSegment = relativePath.split("/", 1)[0];

    if (IGNORED_TOP_LEVEL_SEGMENTS.has(topLevelSegment)) {
      return;
    }

    this.pendingRelativePaths.add(relativePath);

    if (
      eventType === "rename" &&
      !STRUCTURAL_SYNC_IGNORED_TOP_LEVEL_SEGMENTS.has(topLevelSegment)
    ) {
      this.pendingStructuralChange = true;
    }

    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flush();
      }, FLUSH_DELAY_MS);
    }
  }

  private flush(): void {
    this.flushTimer = null;

    const relativePaths = Array.from(this.pendingRelativePaths);
    const hasStructuralChange = this.pendingStructuralChange;

    this.pendingRelativePaths.clear();
    this.pendingStructuralChange = false;

    if (relativePaths.length === 0) {
      return;
    }

    this.onEvent({ hasStructuralChange, relativePaths });
  }
}
