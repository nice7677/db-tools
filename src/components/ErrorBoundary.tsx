import { Component, ReactNode } from "react";

/** Keeps one broken panel from blanking the whole window. */
export class ErrorBoundary extends Component<{ children: ReactNode; label: string }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div style={{ padding: 16, color: "var(--error)" }}>
        <b>{this.props.label} failed to render.</b>
        <div className="mono muted" style={{ fontSize: 12, margin: "8px 0", whiteSpace: "pre-wrap" }}>{String(this.state.error.message)}</div>
        <button className="btn" onClick={() => this.setState({ error: null })}>Retry</button>
      </div>
    );
  }
}
