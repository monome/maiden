import React from 'react';
import IconButton from './icon-button';
import { ICONS } from './svg-icons';
import './modal-content.css';

export const formatBytes = (value) => {
  const n = Math.max(0, Number(value) || 0);
  if (n < 1024) {
    return `${Math.round(n)} B`;
  }
  if (n < 1024 * 1024) {
    return `${(n / 1024).toFixed(1)} KB`;
  }
  if (n < 1024 * 1024 * 1024) {
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
};

const ModalProgress = (props) => {
  const cancelButton = (
    <IconButton
      key="cancel"
      action={() => props.buttonAction('cancel')}
      tooltipMessage="cancel"
      tooltipPosition="top"
      icon={ICONS.cross}
      color="hsl(0, 0%, 59%)"
      size="24"
    />
  );

  const buttons = [cancelButton];
  const hasProgress =
    props.bytesTotal != null && props.bytesTotal >= 0 && props.bytesLoaded != null;
  const ratio = hasProgress
    ? Math.max(0, Math.min(1, props.bytesTotal === 0 ? 1 : props.bytesLoaded / props.bytesTotal))
    : 0;
  const percent = Math.round(ratio * 100);

  return (
    <div className="modal-content">
      <div className="message-container">
        <span className="message">{props.message}</span>
        <p />
        <span className="supporting">{props.supporting}</span>
        <p />
        {hasProgress ? (
          <div className="modal-progress-meter">
            <div
              className="modal-progress-track"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={percent}
              aria-label="upload progress"
            >
              <div className="modal-progress-fill" style={{ width: `${percent}%` }} />
            </div>
            <span className="modal-progress-bytes">
              {formatBytes(props.bytesLoaded)} / {formatBytes(props.bytesTotal)}
            </span>
          </div>
        ) : null}
        <p />
      </div>
      {props.children}
      <div className="button-container">{buttons}</div>
    </div>
  );
};

export default ModalProgress;
