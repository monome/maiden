import React, { Component } from 'react';

// Show an image from an already-fetched Blob. Parent should pass
// key={resource} so switching files remounts a fresh <img>.
class ImagePreview extends Component {
  constructor(props) {
    super(props);
    this.state = { objectUrl: null };
  }

  componentDidMount() {
    this.syncObjectUrl(null);
  }

  componentWillUnmount() {
    this.revoke(this.state.objectUrl);
  }

  revoke(url) {
    if (url) {
      URL.revokeObjectURL(url);
    }
  }

  syncObjectUrl(previousUrl) {
    this.revoke(previousUrl);
    const { blob } = this.props;
    const objectUrl = blob ? URL.createObjectURL(blob) : null;
    this.setState({ objectUrl });
  }

  render() {
    const { objectUrl } = this.state;
    if (!objectUrl) {
      return null;
    }
    return <img className="image-preview" src={objectUrl} alt={this.props.alt || ''} />;
  }
}

export default ImagePreview;
