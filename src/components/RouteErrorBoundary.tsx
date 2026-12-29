import { Component, type ErrorInfo, type ReactNode } from "react";
import { clearChunkReloadFlag } from "../lib/lazyWithReload";

type Props = { children: ReactNode; onReload?: () => void };
type State = { hasError: boolean };

export class RouteErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false };

  static getDerivedStateFromError(): State {
    return { hasError: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("route render failed", error, info);
  }

  private handleReload = (): void => {
    clearChunkReloadFlag();
    if (this.props.onReload) this.props.onReload();
    else window.location.reload();
  };

  render(): ReactNode {
    if (this.state.hasError) {
      return (
        <div className="container">
          <p className="hint">页面加载失败，请刷新重试</p>
          <button type="button" className="btn" onClick={this.handleReload}>
            刷新
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
