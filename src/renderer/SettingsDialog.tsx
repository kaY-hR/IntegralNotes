import { useEffect, useRef, useState } from "react";

import {
  DEFAULT_ANALYSIS_RESULT_DIRECTORY,
  DEFAULT_DATA_REGISTRATION_DIRECTORY,
  DEFAULT_LINK_PICKER_RANKING,
  DEFAULT_USER_ID,
  type AppSettings
} from "../shared/appSettings";
import {
  DEFAULT_AI_CHAT_SYSTEM_PROMPTS,
  type AiChatStatus,
  type AiChatSystemPrompts
} from "../shared/aiChat";

type SettingsPage = "aichat" | "general" | "prompt";
type SettingsEntryPage = Exclude<SettingsPage, "prompt">;

const PAGE_TITLES: Record<SettingsPage, string> = {
  aichat: "AI Chat",
  general: "一般",
  prompt: "System prompt"
};

interface SettingsDialogProps {
  initialPage?: SettingsEntryPage;
  onAppSettingsSaved?: (settings: AppSettings) => void;
  onClose: () => void;
  onStatusChange?: (status: AiChatStatus) => void;
}

export function SettingsDialog({
  initialPage = "general",
  onAppSettingsSaved,
  onClose,
  onStatusChange
}: SettingsDialogProps): JSX.Element {
  const [page, setPage] = useState<SettingsPage>(initialPage);
  const [backStack, setBackStack] = useState<SettingsPage[]>([]);
  const [forwardStack, setForwardStack] = useState<SettingsPage[]>([]);

  const [appSettings, setAppSettings] = useState<AppSettings | null>(null);
  const [status, setStatus] = useState<AiChatStatus | null>(null);
  const [statusSyncKey, setStatusSyncKey] = useState(0);

  const [pending, setPending] = useState(false);
  const [refreshingModels, setRefreshingModels] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);

  const [dataDirInput, setDataDirInput] = useState(DEFAULT_DATA_REGISTRATION_DIRECTORY);
  const [resultDirInput, setResultDirInput] = useState(DEFAULT_ANALYSIS_RESULT_DIRECTORY);
  const [userIdInput, setUserIdInput] = useState(DEFAULT_USER_ID);
  const [normalExtInput, setNormalExtInput] = useState(
    formatExtensionPriorityInput(DEFAULT_LINK_PICKER_RANKING.normalLinkExtensions)
  );
  const [embedExtInput, setEmbedExtInput] = useState(
    formatExtensionPriorityInput(DEFAULT_LINK_PICKER_RANKING.embedLinkExtensions)
  );

  const [apiKeyInput, setApiKeyInput] = useState("");
  const [modelIdInput, setModelIdInput] = useState("");
  const [shellPathInput, setShellPathInput] = useState("");
  const [promptInputs, setPromptInputs] = useState<AiChatSystemPrompts>(
    DEFAULT_AI_CHAT_SYSTEM_PROMPTS
  );

  const bodyRef = useRef<HTMLDivElement | null>(null);

  const adoptStatus = (nextStatus: AiChatStatus, resyncInputs: boolean): void => {
    setStatus(nextStatus);
    onStatusChange?.(nextStatus);

    if (resyncInputs) {
      setStatusSyncKey((current) => current + 1);
    }
  };

  useEffect(() => {
    let cancelled = false;

    const loadAppSettingsSnapshot = async (): Promise<void> => {
      try {
        const nextSettings = await window.integralNotes.getAppSettings();

        if (!cancelled) {
          setAppSettings(nextSettings);
        }
      } catch (error) {
        if (!cancelled) {
          setErrorMessage(toErrorMessage(error));
        }
      }
    };

    const loadAiStatus = async (): Promise<void> => {
      try {
        const nextStatus = await window.integralNotes.getAiChatStatus();

        if (!cancelled) {
          setStatus(nextStatus);
          onStatusChange?.(nextStatus);
          setStatusSyncKey((current) => current + 1);
        }
      } catch (error) {
        if (!cancelled) {
          setErrorMessage(toErrorMessage(error));
        }
      }
    };

    void loadAppSettingsSnapshot();
    void loadAiStatus();

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!appSettings) {
      return;
    }

    setDataDirInput(appSettings.dataRegistrationDirectory);
    setResultDirInput(appSettings.analysisResultDirectory);
    setUserIdInput(appSettings.userId);
    setNormalExtInput(formatExtensionPriorityInput(appSettings.linkPickerRanking.normalLinkExtensions));
    setEmbedExtInput(formatExtensionPriorityInput(appSettings.linkPickerRanking.embedLinkExtensions));
  }, [appSettings]);

  useEffect(() => {
    if (!status) {
      return;
    }

    setModelIdInput(status.selectedModelId ?? status.availableModels[0]?.id ?? "");
    setShellPathInput(status.shellExecutablePath ?? "");
    setPromptInputs(status.systemPrompts);
    // statusSyncKey はロード/保存時のみ増える。モデル一覧の更新では入力を保持する。
  }, [statusSyncKey]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        onClose();
      }
    };

    window.addEventListener("keydown", handleKeyDown);

    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [onClose]);

  useEffect(() => {
    bodyRef.current?.scrollTo({ top: 0 });
  }, [page]);

  const goToPage = (nextPage: SettingsPage): void => {
    if (nextPage === page) {
      return;
    }

    setBackStack((current) => [...current, page]);
    setForwardStack([]);
    setPage(nextPage);
  };

  const goBack = (): void => {
    setBackStack((current) => {
      if (current.length === 0) {
        return current;
      }

      const previousPage = current[current.length - 1] as SettingsPage;
      setForwardStack((forward) => [...forward, page]);
      setPage(previousPage);
      return current.slice(0, -1);
    });
  };

  const goForward = (): void => {
    setForwardStack((current) => {
      if (current.length === 0) {
        return current;
      }

      const nextPage = current[current.length - 1] as SettingsPage;
      setBackStack((back) => [...back, page]);
      setPage(nextPage);
      return current.slice(0, -1);
    });
  };

  const appDirty =
    appSettings !== null &&
    (dataDirInput !== appSettings.dataRegistrationDirectory ||
      resultDirInput !== appSettings.analysisResultDirectory ||
      userIdInput !== appSettings.userId ||
      normalExtInput !==
        formatExtensionPriorityInput(appSettings.linkPickerRanking.normalLinkExtensions) ||
      embedExtInput !==
        formatExtensionPriorityInput(appSettings.linkPickerRanking.embedLinkExtensions));

  const aiDirty =
    status !== null &&
    (apiKeyInput.trim().length > 0 ||
      modelIdInput !== (status.selectedModelId ?? status.availableModels[0]?.id ?? "") ||
      shellPathInput !== (status.shellExecutablePath ?? "") ||
      promptInputs.chatPanel !== status.systemPrompts.chatPanel);

  const dirty = appDirty || aiDirty;
  const promptIsValid = promptInputs.chatPanel.trim().length > 0;

  const handleSave = async (): Promise<void> => {
    setPending(true);
    setErrorMessage(null);

    try {
      if (appDirty) {
        const nextSettings = await window.integralNotes.saveAppSettings({
          analysisResultDirectory: resultDirInput,
          dataRegistrationDirectory: dataDirInput,
          linkPickerRanking: {
            embedLinkExtensions: parseExtensionPriorityInput(embedExtInput),
            normalLinkExtensions: parseExtensionPriorityInput(normalExtInput)
          },
          userId: userIdInput
        });

        setAppSettings(nextSettings);
        onAppSettingsSaved?.(nextSettings);
      }

      if (aiDirty) {
        const nextStatus = await window.integralNotes.saveAiChatSettings({
          apiKey: apiKeyInput.trim().length > 0 ? apiKeyInput.trim() : undefined,
          modelId: modelIdInput || null,
          shellExecutablePath: shellPathInput.trim().length > 0 ? shellPathInput.trim() : null,
          systemPrompts: promptInputs
        });

        setApiKeyInput("");
        adoptStatus(nextStatus, true);
      }
    } catch (error) {
      setErrorMessage(toErrorMessage(error));
    } finally {
      setPending(false);
    }
  };

  const handleDiscard = (): void => {
    setErrorMessage(null);
    setApiKeyInput("");

    if (appSettings) {
      setDataDirInput(appSettings.dataRegistrationDirectory);
      setResultDirInput(appSettings.analysisResultDirectory);
      setUserIdInput(appSettings.userId);
      setNormalExtInput(
        formatExtensionPriorityInput(appSettings.linkPickerRanking.normalLinkExtensions)
      );
      setEmbedExtInput(
        formatExtensionPriorityInput(appSettings.linkPickerRanking.embedLinkExtensions)
      );
    }

    if (status) {
      setModelIdInput(status.selectedModelId ?? status.availableModels[0]?.id ?? "");
      setShellPathInput(status.shellExecutablePath ?? "");
      setPromptInputs(status.systemPrompts);
    }
  };

  const handleRefreshModels = async (): Promise<void> => {
    setRefreshingModels(true);
    setErrorMessage(null);

    try {
      const nextStatus = await window.integralNotes.refreshAiChatModels();
      adoptStatus(nextStatus, false);

      if (!nextStatus.availableModels.some((model) => model.id === modelIdInput)) {
        setModelIdInput(nextStatus.selectedModelId ?? nextStatus.availableModels[0]?.id ?? "");
      }
    } catch (error) {
      setErrorMessage(toErrorMessage(error));
    } finally {
      setRefreshingModels(false);
    }
  };

  const handleClearApiKey = async (): Promise<void> => {
    setPending(true);
    setErrorMessage(null);

    try {
      const nextStatus = await window.integralNotes.clearAiChatApiKey();
      setApiKeyInput("");
      adoptStatus(nextStatus, true);
    } catch (error) {
      setErrorMessage(toErrorMessage(error));
    } finally {
      setPending(false);
    }
  };

  const promptPreview = promptInputs.chatPanel.trim().split("\n")[0] ?? "";
  const navPage: SettingsEntryPage = page === "prompt" ? "aichat" : page;

  return (
    <div className="dialog-backdrop" onClick={onClose}>
      <div
        className="dialog-card settings-dialog"
        onClick={(event) => {
          event.stopPropagation();
        }}
      >
        <aside className="settings-dialog__nav">
          <p className="settings-dialog__nav-group">ワークスペース</p>
          <button
            className={`settings-dialog__nav-item${navPage === "general" ? " settings-dialog__nav-item--active" : ""}`}
            onClick={() => {
              goToPage("general");
            }}
            type="button"
          >
            <GeneralIcon />
            一般
          </button>

          <p className="settings-dialog__nav-group">AI</p>
          <button
            className={`settings-dialog__nav-item${navPage === "aichat" ? " settings-dialog__nav-item--active" : ""}`}
            onClick={() => {
              goToPage("aichat");
            }}
            type="button"
          >
            <ChatIcon />
            AI Chat
          </button>
        </aside>

        <div className="settings-dialog__main">
          <header className="settings-dialog__head">
            <button
              aria-label="戻る"
              className="settings-dialog__head-button"
              disabled={backStack.length === 0}
              onClick={goBack}
              title="戻る"
              type="button"
            >
              <ChevronLeftIcon />
            </button>
            <button
              aria-label="進む"
              className="settings-dialog__head-button"
              disabled={forwardStack.length === 0}
              onClick={goForward}
              title="進む"
              type="button"
            >
              <ChevronRightIcon />
            </button>
            <span className="settings-dialog__head-divider" />
            <span className="settings-dialog__title">{PAGE_TITLES[page]}</span>
            <button
              aria-label="閉じる"
              className="settings-dialog__head-button settings-dialog__head-button--close"
              onClick={onClose}
              title="閉じる"
              type="button"
            >
              <CloseIcon />
            </button>
          </header>

          <div className="settings-dialog__body" ref={bodyRef}>
            {errorMessage ? <div className="dialog-error">{errorMessage}</div> : null}

            {page === "general" ? (
              <>
                <section className="settings-sec">
                  <div className="settings-sec__head">
                    <h3 className="settings-sec__title">保存先</h3>
                  </div>
                  <p className="settings-sec__desc">いずれも workspace 内の相対パスです。</p>

                  <div className="settings-row">
                    <span className="settings-row__label">
                      データ登録フォルダ
                      <InfoTip tip="外部ファイルやフォルダを managed file として取り込むときの配置先です。" />
                    </span>
                    <span className="settings-row__end">
                      <input
                        className="settings-input settings-input--md"
                        disabled={pending}
                        onChange={(event) => {
                          setDataDirInput(event.target.value);
                        }}
                        placeholder={DEFAULT_DATA_REGISTRATION_DIRECTORY}
                        spellCheck={false}
                        type="text"
                        value={dataDirInput}
                      />
                    </span>
                  </div>

                  <div className="settings-row">
                    <span className="settings-row__label">
                      解析結果フォルダ
                      <InfoTip tip="解析出力（.idts）の既定の保存先 root です。" />
                    </span>
                    <span className="settings-row__end">
                      <input
                        className="settings-input settings-input--md"
                        disabled={pending}
                        onChange={(event) => {
                          setResultDirInput(event.target.value);
                        }}
                        placeholder={DEFAULT_ANALYSIS_RESULT_DIRECTORY}
                        spellCheck={false}
                        type="text"
                        value={resultDirInput}
                      />
                    </span>
                  </div>
                </section>

                <section className="settings-sec">
                  <div className="settings-sec__head">
                    <h3 className="settings-sec__title">ユーザー</h3>
                  </div>

                  <div className="settings-row">
                    <span className="settings-row__label">
                      ユーザーID
                      <InfoTip tip="AI が datatype 名に名前空間を付けるときの既定 prefix です。" />
                    </span>
                    <span className="settings-row__end">
                      <input
                        className="settings-input settings-input--sm"
                        disabled={pending}
                        onChange={(event) => {
                          setUserIdInput(event.target.value);
                        }}
                        placeholder="例: shimadzu"
                        spellCheck={false}
                        type="text"
                        value={userIdInput}
                      />
                    </span>
                  </div>
                </section>

                <div className={`settings-fold${advancedOpen ? " settings-fold--open" : ""}`}>
                  <button
                    aria-expanded={advancedOpen}
                    className="settings-fold__head"
                    onClick={() => {
                      setAdvancedOpen((current) => !current);
                    }}
                    type="button"
                  >
                    <FoldChevronIcon />
                    詳細設定
                  </button>

                  {advancedOpen ? (
                    <div className="settings-fold__body">
                      <div className="settings-row">
                        <span className="settings-row__label">
                          通常リンクの優先拡張子
                          <InfoTip tip="link picker で候補の順位が同点のとき、左に書いた拡張子から優先します。" />
                        </span>
                        <span className="settings-row__end">
                          <input
                            className="settings-input settings-input--md"
                            disabled={pending}
                            onChange={(event) => {
                              setNormalExtInput(event.target.value);
                            }}
                            placeholder="例: .md, .csv, .py"
                            spellCheck={false}
                            type="text"
                            value={normalExtInput}
                          />
                        </span>
                      </div>

                      <div className="settings-row">
                        <span className="settings-row__label">
                          埋め込みリンクの優先拡張子
                          <InfoTip tip="埋め込み表示のとき候補の上位に出す拡張子です。" />
                        </span>
                        <span className="settings-row__end">
                          <input
                            className="settings-input settings-input--md"
                            disabled={pending}
                            onChange={(event) => {
                              setEmbedExtInput(event.target.value);
                            }}
                            placeholder="例: .png, .svg, .html"
                            spellCheck={false}
                            type="text"
                            value={embedExtInput}
                          />
                        </span>
                      </div>
                    </div>
                  ) : null}
                </div>
              </>
            ) : null}

            {page === "aichat" ? (
              <>
                <section className="settings-sec">
                  <div className="settings-sec__head">
                    <h3 className="settings-sec__title">接続</h3>
                  </div>

                  {status && !status.runtimeAuthConfigured ? (
                    <p className="settings-warning">
                      Runtime 認証が未設定です。下の詳細情報を確認してください。
                    </p>
                  ) : null}

                  <div className="settings-row">
                    <span className="settings-row__label">
                      AI Gateway APIキー
                      <InfoTip tip="AI Gateway 経由で接続する場合のみ必要です。" />
                    </span>
                    <span className="settings-row__end">
                      <input
                        className="settings-input settings-input--md"
                        disabled={pending}
                        onChange={(event) => {
                          setApiKeyInput(event.target.value);
                        }}
                        placeholder={
                          status?.apiKeyConfigured ? "保存済み（変更する場合のみ入力）" : "未設定"
                        }
                        type="password"
                        value={apiKeyInput}
                      />
                      {status?.apiKeyConfigured ? (
                        <button
                          className="button button--ghost button--danger"
                          disabled={pending}
                          onClick={() => {
                            void handleClearApiKey();
                          }}
                          type="button"
                        >
                          削除
                        </button>
                      ) : null}
                    </span>
                  </div>

                  <div className="settings-row">
                    <span className="settings-row__label">モデル</span>
                    <span className="settings-row__end">
                      <select
                        className="settings-input settings-input--md"
                        disabled={pending}
                        onChange={(event) => {
                          setModelIdInput(event.target.value);
                        }}
                        value={modelIdInput}
                      >
                        {status?.availableModels.map((model) => (
                          <option key={model.id} value={model.id}>
                            {model.id}
                            {typeof model.contextWindow === "number"
                              ? ` (${formatContextWindow(model.contextWindow)})`
                              : ""}
                          </option>
                        )) ?? <option value="">モデルを読み込み中</option>}
                      </select>
                      <button
                        aria-label="モデル一覧を更新"
                        className="settings-iconbtn"
                        disabled={refreshingModels || pending}
                        onClick={() => {
                          void handleRefreshModels();
                        }}
                        title="モデル一覧を更新"
                        type="button"
                      >
                        <RefreshIcon spinning={refreshingModels} />
                      </button>
                    </span>
                  </div>

                  <div className="settings-row">
                    <span className="settings-row__label">
                      PowerShell
                      <InfoTip tip="runShellCommand ツールがこの実行ファイルを -NoProfile -NonInteractive 付きで使用します。" />
                    </span>
                    <span className="settings-row__end">
                      <input
                        className="settings-input settings-input--md"
                        disabled={pending}
                        onChange={(event) => {
                          setShellPathInput(event.target.value);
                        }}
                        placeholder="自動（pwsh を優先）"
                        spellCheck={false}
                        type="text"
                        value={shellPathInput}
                      />
                    </span>
                  </div>
                </section>

                <section className="settings-sec">
                  <div className="settings-sec__head">
                    <h3 className="settings-sec__title">プロンプト</h3>
                  </div>
                  <p className="settings-sec__desc">
                    Inline Action のプロンプトは各アクション側で管理します。
                  </p>

                  <div
                    className="settings-row settings-row--click"
                    onClick={() => {
                      goToPage("prompt");
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        goToPage("prompt");
                      }
                    }}
                    role="button"
                    tabIndex={0}
                  >
                    <span className="settings-row__label">Chat パネル system prompt</span>
                    <span className="settings-row__end">
                      <span className="settings-row__value">{promptPreview}</span>
                      <RowChevronIcon />
                    </span>
                  </div>
                </section>

                <div className={`settings-fold${diagnosticsOpen ? " settings-fold--open" : ""}`}>
                  <button
                    aria-expanded={diagnosticsOpen}
                    className="settings-fold__head"
                    onClick={() => {
                      setDiagnosticsOpen((current) => !current);
                    }}
                    type="button"
                  >
                    <FoldChevronIcon />
                    詳細情報
                  </button>

                  {diagnosticsOpen ? (
                    <div className="settings-fold__body">
                      <div className="settings-notes">
                        <p>
                          {status?.catalogRefreshedAt
                            ? `モデルカタログ更新: ${formatCatalogTime(status.catalogRefreshedAt)}（${status.modelCatalogSource === "live" ? "live" : "fallback"}）`
                            : "モデルカタログは未取得です。"}
                        </p>
                        {status?.notes.map((note) => <p key={note}>{note}</p>) ?? null}
                      </div>
                    </div>
                  ) : null}
                </div>
              </>
            ) : null}

            {page === "prompt" ? (
              <section className="settings-sec">
                <div className="settings-sec__head">
                  <h3 className="settings-sec__title">Chat パネル system prompt</h3>
                  <button
                    className="button button--ghost"
                    disabled={pending}
                    onClick={() => {
                      setPromptInputs((current) => ({
                        ...current,
                        chatPanel:
                          status?.defaultSystemPrompts.chatPanel ??
                          DEFAULT_AI_CHAT_SYSTEM_PROMPTS.chatPanel
                      }));
                    }}
                    type="button"
                  >
                    既定に戻す
                  </button>
                </div>

                {!promptIsValid ? (
                  <p className="settings-warning">system prompt は空にできません。</p>
                ) : null}

                <textarea
                  className="settings-textarea"
                  disabled={pending}
                  onChange={(event) => {
                    setPromptInputs((current) => ({
                      ...current,
                      chatPanel: event.target.value
                    }));
                  }}
                  spellCheck={false}
                  value={promptInputs.chatPanel}
                />
              </section>
            ) : null}
          </div>

          <div className={`settings-dirty${dirty ? " settings-dirty--on" : ""}`}>
            <span>保存されていない変更があります</span>
            <span className="settings-dirty__actions">
              <button
                className="button button--ghost"
                disabled={pending}
                onClick={handleDiscard}
                type="button"
              >
                破棄
              </button>
              <button
                className="button button--primary"
                disabled={pending || !promptIsValid}
                onClick={() => {
                  void handleSave();
                }}
                type="button"
              >
                {pending ? "保存中…" : "保存"}
              </button>
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}

function InfoTip({ tip }: { tip: string }): JSX.Element {
  return (
    <span className="settings-tip" data-tip={tip} tabIndex={0}>
      <svg aria-hidden="true" viewBox="0 0 16 16">
        <circle cx="8" cy="8" r="6" />
        <path d="M8 7.4V11" />
        <path d="M8 5v.1" />
      </svg>
    </span>
  );
}

function GeneralIcon(): JSX.Element {
  return (
    <svg aria-hidden="true" className="settings-dialog__nav-icon" viewBox="0 0 16 16">
      <path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" />
      <circle cx="10" cy="4.5" r="1.6" />
      <circle cx="5.5" cy="8" r="1.6" />
      <circle cx="10.5" cy="11.5" r="1.6" />
    </svg>
  );
}

function ChatIcon(): JSX.Element {
  return (
    <svg aria-hidden="true" className="settings-dialog__nav-icon" viewBox="0 0 16 16">
      <path d="M2.5 3.5h11v7H8L5 13.2V10.5H2.5z" />
    </svg>
  );
}

function ChevronLeftIcon(): JSX.Element {
  return (
    <svg aria-hidden="true" className="settings-dialog__head-icon" viewBox="0 0 16 16">
      <path d="M10 3L5 8l5 5" />
    </svg>
  );
}

function ChevronRightIcon(): JSX.Element {
  return (
    <svg aria-hidden="true" className="settings-dialog__head-icon" viewBox="0 0 16 16">
      <path d="M6 3l5 5-5 5" />
    </svg>
  );
}

function CloseIcon(): JSX.Element {
  return (
    <svg aria-hidden="true" className="settings-dialog__head-icon" viewBox="0 0 16 16">
      <path d="M4 4l8 8M12 4l-8 8" />
    </svg>
  );
}

function RowChevronIcon(): JSX.Element {
  return (
    <svg aria-hidden="true" className="settings-row__chevron" viewBox="0 0 16 16">
      <path d="M6 3.5L11 8l-5 4.5" />
    </svg>
  );
}

function FoldChevronIcon(): JSX.Element {
  return (
    <svg aria-hidden="true" className="settings-fold__chevron" viewBox="0 0 16 16">
      <path d="M6 3.5L11 8l-5 4.5" />
    </svg>
  );
}

function RefreshIcon({ spinning }: { spinning: boolean }): JSX.Element {
  return (
    <svg
      aria-hidden="true"
      className={`settings-iconbtn__icon${spinning ? " settings-iconbtn__icon--spinning" : ""}`}
      viewBox="0 0 16 16"
    >
      <path d="M13.2 8A5.2 5.2 0 1 1 11.6 4.2" />
      <path d="M13.4 2.4v2.5h-2.5" />
    </svg>
  );
}

function formatCatalogTime(value: string): string {
  const date = new Date(value);

  if (Number.isNaN(date.valueOf())) {
    return value;
  }

  return date.toLocaleString();
}

function formatContextWindow(contextWindow: number): string {
  if (contextWindow >= 1000) {
    return `${Math.round(contextWindow / 1000)}k`;
  }

  return String(contextWindow);
}

function formatExtensionPriorityInput(extensions: readonly string[]): string {
  return extensions.join(", ");
}

function parseExtensionPriorityInput(value: string): string[] {
  return value
    .split(/[,\s]+/u)
    .map((extension) => extension.trim())
    .filter(Boolean);
}

function toErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}
