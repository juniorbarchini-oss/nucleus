import React from 'react';
import { Banner } from './Ui.jsx';

export class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidUpdate(prevProps) {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  render() {
    if (this.state.error) {
      return (
        <Banner
          tone="bad"
          title="Something went wrong on this page"
          action={(
            <button type="button" className="btn sm" onClick={() => window.location.reload()}>
              Reload
            </button>
          )}
        >
          Try another page or reload.
        </Banner>
      );
    }
    return this.props.children;
  }
}
