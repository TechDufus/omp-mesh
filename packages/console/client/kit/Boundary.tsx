// An error while drawing one part leaves the rest of the page. React offers this only as a class.
import { Component, type ReactNode } from "react";
import { Failed } from "./states";

interface Props {
	children: ReactNode;
	/** What is drawn from: another value tries again. */
	of?: unknown;
}

interface State {
	failed: boolean;
	of: unknown;
}

export class Boundary extends Component<Props, State> {
	state: State = { failed: false, of: this.props.of };

	static getDerivedStateFromError(): Partial<State> {
		return { failed: true };
	}

	static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
		return props.of === state.of ? null : { failed: false, of: props.of };
	}

	render(): ReactNode {
		if (!this.state.failed) return this.props.children;
		return (
			<Failed
				message="This part could not be shown: the relay answered something this console does not expect. Reload the page; if it stays, the two are not the same version."
				retry={() => this.setState({ failed: false })}
			/>
		);
	}
}
