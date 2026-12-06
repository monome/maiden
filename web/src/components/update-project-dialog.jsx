import React, { Component } from 'react';

import ModalContent from '../modal-content';

const SYSTEM_RESTART_RECOMMENDATION = 'Run SYSTEM > RESTART to ensure engine changes take effect';

class UpdateProjectDialog extends Component {
  inform = (message, supporting) => (
    <ModalContent
      message={message}
      supporting={supporting}
      buttonAction={this.props.onDismiss}
      confirmOnly
    />
  );

  handleChoice = (choice) => {
    const { name, projectUrl, updateProject, showModal, onDismiss, onUpdated } = this.props;
    if (choice !== 'ok') {
      onDismiss();
      return;
    }

    updateProject(
      projectUrl,
      name,
      (success) => {
        if (success.updated) {
          if (onUpdated) {
            onUpdated(success);
          }
          showModal(
            this.inform(`Updated project: "${name}"`, SYSTEM_RESTART_RECOMMENDATION),
          );
        } else {
          showModal(
            this.inform(
              'No updates',
              `The latest version of "${name}" is already installed`,
            ),
          );
        }
      },
      (failure) => {
        showModal(this.inform(`Updating project "${name}" failed`, failure.error));
      },
    );
  };

  render() {
    const { name } = this.props;
    return (
      <ModalContent
        message={`Update project "${name}"?`}
        supporting="Local modifications will be overwritten"
        buttonAction={this.handleChoice}
      />
    );
  }
}

export default UpdateProjectDialog;
