import { Component, type ReactNode } from "react";

interface Props {
  fallback: ReactNode;
  children?: ReactNode;
}

interface State {
  failed: boolean;
}

// 只包住排名走势图：chunk 加载失败时局部降级，不把异常冒到页面根。
export class RankTrendErrorBoundary extends Component<Props, State> {
  state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}
