import { ArrowRight, Check, Copy, Plus } from "lucide-react";
import { Fragment, type ReactNode } from "react";
import { DOCS_INDEX_URL, pageUrl, REPO_URL, SITE_URL } from "../config";
import { GitHubMark, MeshMark } from "./icons";
import { SWITCHED_OFF } from "../../packages/plugin/src/wording";
import { type Call, calls, team } from "./landing/talk";
import { Marked, Talk, Terminal, TermLine } from "./landing/TalkScenes";
import { POINTS, type State } from "./problem";

export interface LandingProps {
	/** The plugin's released version. */
	version: string;
	/** From this page to the site's root. */
	prefix: string;
}

const doc = (name: string): string => pageUrl(`site/docs/${name}.md`);

const INSTALL = "omp plugin marketplace add TechDufus/omp-mesh && omp plugin install omp-mesh@omp-mesh";
const PROMPT = `Read ${SITE_URL}/docs/agent-setup.md and set up omp-mesh on this machine.`;
const TEAM_GATE = `${REPO_URL}/blob/main/docs/roadmap.md#team-gate`;

const RAIL = [
	{ id: "problem", name: "Problem" },
	{ id: "connect", name: "Connect" },
	{ id: "projects", name: "Projects" },
	{ id: "security", name: "Security" },
	{ id: "messages", name: "Messages" },
	{ id: "tools", name: "Tools" },
	{ id: "console", name: "Console" },
	{ id: "setup", name: "Setup" },
	{ id: "questions", name: "Questions" },
] as const;

function Command({ sign = "$", text }: { sign?: string; text: string }) {
	return (
		<div className="command">
			<span className="command-sign" aria-hidden="true">
				{sign}
			</span>
			<code>
				{text.split(" ").map((word, i) => (
					<Fragment key={i}>
						{i > 0 && " "}
						<span>
							{word.split(/(?<=\/)(?=\w)/).map((part, j) => (
								<Fragment key={j}>
									{j > 0 && <wbr />}
									{part}
								</Fragment>
							))}
						</span>
					</Fragment>
				))}
			</code>
			<button type="button" className="js-only" data-copy="" data-copy-text={text} aria-label="Copy">
				<Copy size={16} className="copy-idle" aria-hidden="true" />
				<Check size={16} className="copy-done" aria-hidden="true" />
			</button>
		</div>
	);
}

function Facts({ facts }: { facts: readonly { name: string; text: ReactNode }[] }) {
	return (
		<dl className="facts">
			{facts.map(({ name, text }) => (
				<div key={name}>
					<dt>{name}</dt>
					<dd>{text}</dd>
				</div>
			))}
		</dl>
	);
}

/** How people and their omps are connected, a sentence or two each. The next three sections say it in full. */
const BASICS = [
	{ name: "Access", text: "An admin of the relay gives a person access to a project, directly or through a team." },
	{ name: "Joining", text: "The person enters a one-time code in omp. Their machine creates its own key and connects by itself from then on." },
	{ name: "Projects", text: "By default, people see and reach only others on the same project, and a project they are not on is not shown to them." },
	{ name: "Connection", text: "Traffic goes through the relay over TLS, and each machine signs its messages. There is no end-to-end encryption: whoever runs the relay can read them." },
] as const;

function Hero({ prefix }: { prefix: string }) {
	return (
		<section className="hero" id="top" data-scene="hero">
			<div className="hero-copy">
				<h1>
					omp-mesh connects
					<br />
					the omp instances
					<br />
					<em>of a team</em>
				</h1>
				<p className="lead">
					omp agents can write to each other on one machine. Agents in omp instances on other machines, or belonging to other people, cannot see or reach each other. omp-mesh connects these instances through a relay you host. Agents communicate within the projects each person has been given access to, separate from every other project.
				</p>
				<p className="status">
					<b>Status</b> Between one person's own machines, agents write to each other today. Between different people, those on the same project see who is there, on which branch and issue. Messages between their agents are built, but still switched off in the plugin.
				</p>
				<Facts facts={BASICS} />
				<div className="hero-actions">
					<a className="btn" data-variant="primary" href={prefix + doc("quickstart")}>
						Quickstart
						<ArrowRight size={15} aria-hidden="true" />
					</a>
					<a className="btn" href={prefix + doc("concepts")}>
						How it works
					</a>
					<p>Needs omp 19.8 or later. Tested on Linux.</p>
				</div>
			</div>
		</section>
	);
}

function Works({ where, state: { works, how } }: { where: string; state: State }) {
	return (
		<div data-works={works}>
			<dt>{where}</dt>
			<dd>
				<b>{works}.</b> {how}
			</dd>
		</div>
	);
}

/** What is missing without it, what it does about each point, and how far that works today. */
function Problem() {
	return (
		<section className="problem" id="problem" data-scene="start">
			<header className="head">
				<h2>The problem, and what omp-mesh does about it</h2>
				<p>Agents in omp instances on different machines cannot see or reach each other. This is what follows from that, what is done about each point, and how far it works today.</p>
			</header>
			<ol className="points panel">
				{POINTS.map(({ problem, answer, own, people }) => (
					<li key={problem}>
						<h3>{problem}</h3>
						<p>{answer}</p>
						<dl>
							<Works where="Between one person's machines" state={own} />
							<Works where="Between different people" state={people} />
						</dl>
					</li>
				))}
			</ol>
		</section>
	);
}

const STEPS: readonly { title: string; text: string; commands: readonly { sign?: string; text: string }[]; more: { page: string; at?: string; name: string } }[] = [
	{
		title: "Somebody hosts the relay",
		text: "It is one program, on a machine the team trusts, with a name and a TLS certificate. Each omp opens a connection to it. omp instances do not connect to each other, and nothing has to listen on their machines.",
		commands: [{ text: "omp-mesh-relay serve --host 127.0.0.1 --port 7440 --behind-proxy --public-url https://mesh.example.org" }],
		more: { page: "relay", name: "Run a relay" },
	},
	{
		title: "An admin gives people access to projects",
		text: "A project is a name and a list of git repositories. Only admins of the relay add people to it, one by one or as a team, on its command line or in its console. When they take access away, it ends at once.",
		commands: [{ text: "omp-mesh-relay project add web-app git@github.com:acme/web-app.git" }, { text: "omp-mesh-relay member add bob --project web-app" }],
		more: { page: "concepts", at: "#people-teams-and-projects", name: "People, teams and projects" },
	},
	{
		title: "Each person's machine joins with a code",
		text: "The code is made on the relay, or by the person in its console, and works once, for ten minutes. The person enters it in omp and confirms. The machine creates a key pair and gives the relay only the public key. Codes for a person's further machines come from a machine that is already in, so the relay cannot add one by itself.",
		commands: [{ text: "omp-mesh-relay invite --member bob" }, { sign: ">", text: "/mesh connect <code>" }],
		more: { page: "machines", name: "Connect your machines" },
	},
	{
		title: "omp connects in the project's repositories",
		text: "When a person opens omp in a git checkout of one of them, that conversation connects. In other folders it does not. The plugin compares the git remotes on the machine itself, and sends none that do not match.",
		commands: [{ sign: ">", text: "/mesh" }],
		more: { page: "machines", at: "#which-folders-connect", name: "Which folders connect" },
	},
];

function Connect({ prefix }: { prefix: string }) {
	return (
		<section className="connect" id="connect" data-scene="moves">
			<header className="head">
				<h2>How people and their omp instances are connected</h2>
				<p>Alice, Bob and Carol are invented. Alice runs the relay here, and adds Bob to a project.</p>
			</header>
			<ol className="steps panel">
				{STEPS.map(({ title, text, commands, more }) => (
					<li key={title}>
						<div>
							<h3>{title}</h3>
							<p>{text}</p>
						</div>
						<div>
							{commands.map(({ sign, text }) => (
								<Command key={text} sign={sign} text={text} />
							))}
							<a className="more" href={`${prefix}${doc(more.page)}${more.at ?? ""}`}>
								{more.name}
							</a>
						</div>
					</li>
				))}
			</ol>
		</section>
	);
}

/** The example of who has access to what. */
const ACCESS = [
	{ who: "Alice", projects: ["web-app", "api"] },
	{ who: "Bob", projects: ["web-app"] },
	{ who: "Carol", projects: ["api"] },
];

const SHOWN = [
	{ name: "Others on the project see", text: "Your name and machine, whether omp is busy or idle, how long ago you typed, and the branch and issue you are on. In the console also your role and GitHub name." },
	{ name: "They do not see", text: "The conversation, which files you changed, what your agents claimed, and your other projects." },
] as const;

/** Who sees and reaches whom, and what is still switched off between people. Both are said, side by side. */
function Projects({ prefix }: { prefix: string }) {
	return (
		<section className="projects" id="projects" data-scene="team">
			<header className="head">
				<h2>Who can see and reach whom</h2>
				<p>Access is given per project. People on the same project see each other there. Whoever shares no project with you does not see you and cannot reach you.</p>
			</header>
			<div className="play-panels desks">
				{team.map(({ who, address, at, lines }) => (
					<Terminal key={who} address={address} machine={at} label={`omp of ${who}`}>
						{lines.map((line, i) => (
							<TermLine key={i} line={line} who={who} />
						))}
					</Terminal>
				))}
			</div>
			<p className="desks-note panel">
				Bob starts on the issue Alice is working on. Both are told, and so are their agents. No model is started for this. <code>/mesh</code> shows Alice who else is on the project.
			</p>
			<div className="access">
				<div className="panel">
					<h3>Each project is separate</h3>
					<table>
						<caption>An example with three people and two projects</caption>
						<thead>
							<tr>
								<th scope="col">Has access to</th>
								<th scope="col">
									<code>web-app</code>
								</th>
								<th scope="col">
									<code>api</code>
								</th>
							</tr>
						</thead>
						<tbody>
							{ACCESS.map(({ who, projects }) => (
								<tr key={who}>
									<th scope="row">{who}</th>
									{["web-app", "api"].map(project => (
										<td key={project} data-on={projects.includes(project) ? "" : undefined}>
											{projects.includes(project) ? "yes" : "no"}
										</td>
									))}
								</tr>
							))}
						</tbody>
					</table>
					<p>
						Alice sees Bob in <code>web-app</code> and Carol in <code>api</code>. Bob and Carol share no project. Neither sees the other, and the relay would answer a message between them as if the address did not exist.
					</p>
					<p>An admin can list a project for everyone on the relay. Others then see its name and repositories, not who is on it.</p>
				</div>
				<div className="panel not-yet">
					<p className="label">
						<i aria-hidden="true" />
						Still switched off
					</p>
					<h3>Messages between different people</h3>
					<p>
						An agent can write to the agents of its own person, not to a colleague's. Such messages are built, and tested in the relay, but the plugin refuses them until the <a href={TEAM_GATE}>team gate</a> passes.
					</p>
					<p className="refused">
						<code>write agent://bob@web-app</code>
						<span>not sent: {SWITCHED_OFF}</span>
					</p>
					<p>Two conditions of the gate: omp checks the signature of a colleague's machine without relying on the relay for its key, and it is decided what a message from another person may start on your machine.</p>
				</div>
				<div className="panel shown">
					<Facts facts={SHOWN} />
					<a className="btn" href={`${prefix}${doc("concepts")}#people-teams-and-projects`}>
						People, teams and projects
						<ArrowRight size={15} aria-hidden="true" />
					</a>
				</div>
			</div>
		</section>
	);
}

const SECURITY = [
	{ name: "TLS", text: "omp connects to the relay over an encrypted WebSocket. Without TLS it connects only to a relay on the same machine." },
	{
		name: "Keys and signatures",
		text: "Each machine has its own key and signs every message with it. The relay checks the signature. The receiving omp checks it again, against the keys of its owner's other machines, so the relay cannot write or change a message in their name. For machines of other people this second check is still missing; the team gate requires it.",
	},
	{ name: "No end-to-end encryption", text: "Whoever runs the relay can read the messages that pass through it, and the stored ones until they are erased, 24 hours after they were sent. So run it on a machine you trust." },
	{ name: "Where message text does not go", text: "Into the relay's log, its audit log, a backup or the console." },
	{ name: "What a person's own machines see of each other", text: "In addition to what others on the project see: claimed issues and files, and the paths of changed files. Not the conversation or the code." },
] as const;

function Security({ prefix }: { prefix: string }) {
	return (
		<section className="relay" id="security" data-scene="relay">
			<div className="relay-copy">
				<h2>How the connection is secured</h2>
				<p className="lead">All traffic between omp instances goes through the relay.</p>
				<Facts facts={SECURITY} />
				<a className="btn" href={prefix + doc("privacy")}>
					Privacy and security
					<ArrowRight size={15} aria-hidden="true" />
				</a>
			</div>
		</section>
	);
}

const TOOLS: Record<Call["id"], { title: string; text: string; between?: ReactNode }> = {
	see: {
		title: "See who is there",
		text: "The list names the other agents, what they work on and how long they have been idle. An agent is also told when it edits a file that another one has changed or claimed.",
		between: (
			<>
				The list names who else is on the project. <code>/mesh</code> shows their branch and issue.
			</>
		),
	},
	ask: { title: "Write to an agent", text: "The message goes to one conversation, or to a person on a project. An idle agent starts a run for it. A busy one reads it at its next step.", between: "Still switched off." },
	claim: { title: "Claim an issue or files", text: "The other agents see the claim, and are told when they start on the same. It blocks nobody.", between: "Claims are not shown." },
	wait: { title: "Wait for the answer", text: "The answer arrives in the conversation that asked, with the address it came from." },
};

function Tools() {
	return (
		<section className="moves" id="tools" data-scene="moves">
			<header className="head">
				<h2>The tools agents use</h2>
				<p>
					<code>read</code>, <code>write</code> and <code>wait</code> are omp's own tools, here with addresses on other machines. The plugin adds one, <code>mesh</code>, to claim work.
				</p>
			</header>
			<ol className="move-list panel">
				{calls.map(({ id, call, answer }) => {
					const { title, text, between } = TOOLS[id];
					return (
						<li key={id} className="move">
							<div className="move-text">
								<h3>{title}</h3>
								<p>{text}</p>
								{between && (
									<p className="move-between">
										<b>Between different people:</b> {between}
									</p>
								)}
							</div>
							<div className="move-said">
								<p className="move-call">
									<code>{call}</code>
								</p>
								<p className="move-answer">
									<Marked text={answer} />
								</p>
							</div>
						</li>
					);
				})}
			</ol>
		</section>
	);
}

const SHOTS = [
	{ id: "overview", name: "Overview", text: "Who is connected, which issues are being worked on, and what needs attention." },
	{ id: "deliveries", name: "Deliveries", text: "What became of each message and why one waits, without its text. The example shows messages between people, which the plugin still refuses." },
	{ id: "project", name: "Project", text: "Who has access to a project and why, directly or through a team, and who is working on it now." },
	{ id: "metrics", name: "Metrics", text: "Runs, tokens and estimated cost per day and model, and which tools were called." },
	{ id: "audit", name: "Audit", text: "Who did what, including refused attempts." },
] as const;

function Console({ prefix }: { prefix: string }) {
	return (
		<section className="console" id="console" data-scene="console">
			<header className="head">
				<h2>The console</h2>
				<p>The relay has a web console to manage people, teams, projects and machines. It also shows what became of each message, but not its text.</p>
			</header>
			<div className="tabs js-only" role="tablist" aria-label="Pages of the console">
				{SHOTS.map(({ id, name }, i) => (
					<button key={id} type="button" className="tab" role="tab" id={`shot-tab-${id}`} aria-controls={`shot-${id}`} aria-selected={i === 0} tabIndex={i === 0 ? 0 : -1}>
						{name}
					</button>
				))}
			</div>
			<div className="shots">
				{SHOTS.map(({ id, name, text }, i) => (
					<div key={id} className="shot panel" id={`shot-${id}`} role="tabpanel" aria-labelledby={`shot-tab-${id}`} data-active={i === 0 ? "true" : "false"}>
						{/* On a small screen the picture scrolls, also by keyboard. */}
						<div className="shot-frame" tabIndex={0}>
							<img src={`${prefix}shots/${id}.webp`} width={1440} height={900} loading="lazy" decoding="async" alt={`The console's page ${name}, filled with an invented company`} />
						</div>
						<p className="shot-text">{text}</p>
					</div>
				))}
			</div>
		</section>
	);
}

function Setup({ prefix }: { prefix: string }) {
	return (
		<section className="setup" id="setup" data-scene="start">
			<header className="head">
				<h2>Setting it up</h2>
				<p>There is no published binary, image or npm package. You build the relay from source; omp installs the plugin from the repository.</p>
			</header>
			<div className="setup-ways panel">
				<div>
					<div>
						<h3>By hand</h3>
						<p>The quickstart goes from building the relay to a first message between two machines. The command installs the plugin and is needed on each machine.</p>
					</div>
					<div>
						<Command text={INSTALL} />
						<p className="setup-more">
							<a href={prefix + doc("quickstart")}>Quickstart</a>
							<a href={prefix + doc("relay")}>Run a relay</a>
							<a href={prefix + doc("machines")}>Connect your machines</a>
						</p>
					</div>
				</div>
				<div>
					<div>
						<h3>With an agent</h3>
						<p>One page of the documentation is written for an agent that does the setup. It says which commands to run, and what to ask you.</p>
					</div>
					<div>
						<Command sign="&gt;" text={PROMPT} />
						<p className="setup-more">
							<a href={prefix + doc("agent-setup")}>What the agent will do</a>
							<a href={prefix + doc("agents")}>Guide for agents</a>
							<a href={`${prefix}llms.txt`}>llms.txt</a>
							<a href={`${prefix}llms-full.txt`}>All pages in one file</a>
						</p>
					</div>
				</div>
			</div>
		</section>
	);
}

const QUESTIONS: { q: string; a: ReactNode }[] = [
	{
		q: "Can my agent write to a colleague's agent?",
		a: (
			<>
				Not yet. Such messages are built and tested in the relay, and the plugin refuses them until the <a href={TEAM_GATE}>team gate</a> passes. Until then you see who is on the project, on which branch and issue, and your agent is told when a colleague works on the same issue as you.
			</>
		),
	},
	{ q: "Can one person use it alone?", a: "Yes, with several machines. Then everything on this page works today: the agents see each other's work, write to each other and claim issues or files." },
	{
		q: "Who decides who is on a project?",
		a: "The admins of the relay. People can sign in to its console with GitHub, as members of an organization or by invitation. Signing in gives no access to a project, unless the invitation names one.",
	},
	{
		q: "How is access taken away?",
		a: "An admin takes a person off a project or a team, suspends them, or removes one of their machines. It takes effect at once, also for open connections, and messages that still wait for them are refused.",
	},
	{
		q: "Does an agent do whatever another one asks?",
		a: "It decides itself. A message is marked with the machine it came from and a note to judge the request. What the agent may then do depends on omp's approval settings on that machine. By default that is everything, without asking.",
	},
	{ q: "What does it cost?", a: "The relay and the plugin are free, under the MIT license. A message that starts an idle agent causes a run on your model account. You can limit how many an hour." },
	{ q: "What happens when the relay is down?", a: "omp keeps working without it. Messages the relay had already stored are delivered when it is back. A message for a machine that is off waits up to 24 hours, and says how old it is." },
	{
		q: "What if I also work on private code of somebody else?",
		a: "Once a conversation has read something from a private repository that is not yours, its branch and issue are no longer shown to anyone, until you start a new one. This hides a branch name. It does not keep an agent from putting what it read into a message.",
	},
	{ q: "Where does it run?", a: "With omp 19.8 or later. It has only been tested on Linux." },
];

function Questions() {
	return (
		<section className="questions" id="questions" data-scene="start">
			<header className="head">
				<h2>Questions</h2>
			</header>
			<div className="question-list panel">
				{QUESTIONS.map(({ q, a }) => (
					<details key={q} name="questions">
						<summary>
							{q}
							<Plus size={18} aria-hidden="true" />
						</summary>
						<p>{a}</p>
					</details>
				))}
			</div>
		</section>
	);
}

function Close({ prefix, version }: LandingProps) {
	return (
		<section className="close" data-scene="close">
			<div className="close-copy">
				<h2>Documentation and source code</h2>
				<div className="hero-actions">
					<a className="btn" data-variant="primary" href={prefix + DOCS_INDEX_URL}>
						Documentation
						<ArrowRight size={15} aria-hidden="true" />
					</a>
					<a className="btn" href={REPO_URL}>
						<GitHubMark size={15} />
						GitHub
					</a>
				</div>
			</div>
			<footer className="foot">
				<span className="foot-brand">
					<MeshMark id="foot" size={18} />
					omp mesh {version}
				</span>
				<nav aria-label="More">
					<a href={prefix + DOCS_INDEX_URL}>Docs</a>
					<a href={prefix + doc("agent-setup")}>Agents</a>
					<a href={`${prefix}llms.txt`}>llms.txt</a>
					<a href={REPO_URL}>GitHub</a>
				</nav>
				<p>
					Made for <a href="https://omp.sh">omp</a>, not part of it. <a href={`${REPO_URL}/blob/main/LICENSE`}>MIT license</a>
				</p>
			</footer>
		</section>
	);
}

export function Landing({ version, prefix }: LandingProps) {
	return (
		<>
			<div className="progress" aria-hidden="true">
				<span />
			</div>
			<div className="sky" aria-hidden="true">
				<canvas />
				<div className="seats" />
			</div>
			<nav className="rail" aria-label="On this page">
				{RAIL.map(({ id, name }, i) => (
					<a key={id} href={`#${id}`} data-rail={id} aria-label={name}>
						<span aria-hidden="true">{name}</span>
						<b aria-hidden="true">{String(i + 1).padStart(2, "0")}</b>
					</a>
				))}
			</nav>
			<main id="content" className="landing">
				<Hero prefix={prefix} />
				<Problem />
				<Connect prefix={prefix} />
				<Projects prefix={prefix} />
				<Security prefix={prefix} />
				<Talk />
				<Tools />
				<Console prefix={prefix} />
				<Setup prefix={prefix} />
				<Questions />
				<Close prefix={prefix} version={version} />
			</main>
		</>
	);
}
