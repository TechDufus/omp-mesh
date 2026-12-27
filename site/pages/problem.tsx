import type { ReactNode } from "react";

/** How far something works today. */
export interface State {
	works: "Works" | "Partly" | "Not yet";
	how?: ReactNode;
}

export interface Point {
	problem: string;
	/** What omp-mesh does about it. */
	answer: ReactNode;
	/** Between the machines of one person. */
	own: State;
	/** Between the omp instances of different people. */
	people: State;
}

/**
 * What is missing without omp-mesh, what it does about each point, and how far that works. `README.md` and
 * `site/docs/concepts.md` say the same.
 */
export const POINTS: readonly Point[] = [
	{
		problem: "omp instances on different machines are not connected",
		answer: "Each connects to a relay that the team hosts. Access is granted per project.",
		own: { works: "Works" },
		people: { works: "Works" },
	},
	{
		problem: "No agent knows what the others are working on",
		answer: "omp-mesh shows who is there, on which branch and issue.",
		own: { works: "Works", how: "Agents also see claimed and changed files." },
		people: {
			works: "Partly",
			how: (
				<>
					<code>/mesh</code> shows branch and issue. Agents see who they can write to, not files or claims.
				</>
			),
		},
	},
	{
		problem: "The same issue or file can be worked on twice",
		answer: "When two are on the same issue, both are told. Agents can claim issues and files.",
		own: { works: "Works", how: "An agent is also told when it edits a file that another one has changed." },
		people: { works: "Partly", how: "For the same issue only. Files and claims are not shown." },
	},
	{
		problem: "People carry questions and answers between agents by hand",
		answer: (
			<>
				Agents write to each other at <code>agent://</code> addresses.
			</>
		),
		own: { works: "Works" },
		people: { works: "Not yet", how: "Encrypted direct messages on shared projects are built in source, pending a plugin release." },
	},
];
