import thirdPartyNotices from "./thirdPartyNotices.txt?raw";

interface ThirdPartyNoticesDialogProps {
  onClose: () => void;
}

export function ThirdPartyNoticesDialog({
  onClose
}: ThirdPartyNoticesDialogProps): JSX.Element {
  return (
    <div className="dialog-backdrop" onClick={onClose}>
      <div
        className="dialog-card dialog-card--third-party-notices"
        onClick={(event) => {
          event.stopPropagation();
        }}
      >
        <div className="dialog-card__header">
          <h2>ライセンス表示</h2>
          <p>Third-party notices</p>
        </div>

        <div className="dialog-card__body dialog-card__body--third-party-notices">
          <pre className="third-party-notices-dialog__content">{thirdPartyNotices}</pre>
          <div className="dialog-actions">
            <button className="button button--primary" onClick={onClose} type="button">
              閉じる
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
