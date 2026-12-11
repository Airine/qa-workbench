import {Component, type ReactNode} from 'react';
import {AlertCircle} from 'lucide-react';
import {Button} from '@/components/ui/button';

export default class RouteErrorBoundary extends Component<{children: ReactNode; inLibrary: boolean}> {
  state = {failed: false};

  static getDerivedStateFromError() {
    return {failed: true};
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return <section role="alert" className="home-empty">
      <AlertCircle aria-hidden="true"/>
      <h1 className="text-lg font-semibold">Unable to display this page</h1>
      <div className="flex flex-wrap justify-center gap-2">
        <Button size="sm" onClick={() => window.location.reload()}>Reload page</Button>
        {!this.props.inLibrary && <Button asChild size="sm" variant="outline"><a href="#/scenarios">Return to library</a></Button>}
      </div>
    </section>;
  }
}
