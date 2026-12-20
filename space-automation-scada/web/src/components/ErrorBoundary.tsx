import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props {
  children: ReactNode;
  /** Shown in the card title, e.g. "Pump House HMI" or "Process mimic". */
  area?: string;
  /** Changing this value clears a caught error (e.g. switching project). */
  resetKey?: unknown;
}

interface State {
  error: Error | null;
}

/** Catches render / effect errors below it and shows a readable card instead of a blank screen. */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: unknown): State {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    // Message and component stack only: no props, state or tokens are logged.
    console.error('[SpaceIoT SCADA HMI]', error instanceof Error ? error.message : String(error), info.componentStack ?? '');
  }

  componentDidUpdate(prev: Props): void {
    if (this.state.error && prev.resetKey !== this.props.resetKey) this.setState({ error: null });
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="error-card" role="alert" data-testid="error-boundary">
        <div className="error-card-title">⚠ {this.props.area ?? 'This view'} hit an unexpected error</div>
        <div className="error-card-msg mono">{error.name}: {error.message}</div>
        <p className="muted small">
          The rest of the SpaceIoT SCADA HMI keeps running. Supervision is read-only, so no command was sent.
          Try again, or reload the page. If this keeps happening, copy the message above into a bug report.
        </p>
        <div className="row gap">
          <button className="btn btn-primary" onClick={() => this.setState({ error: null })}>Try again</button>
          <button className="btn" onClick={() => window.location.reload()}>Reload page</button>
        </div>
      </div>
    );
  }
}
