import { Component, type ReactNode } from "react"

interface GuardProps {
  children: ReactNode
  // What stands here after an error.
  fallback: ReactNode
}

// Keeps an error to the part of the window that it happens in. Without it, React removes the whole page.
export class Guard extends Component<GuardProps, { failed: boolean }> {
  override state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  override render() {
    return this.state.failed ? this.props.fallback : this.props.children
  }
}
