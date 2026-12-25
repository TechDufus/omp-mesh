import { ArrowDown, ArrowRight, Check, Copy, Plus } from "lucide-react";
import { Fragment, type ReactNode } from "react";
import { DOCS_INDEX_URL, pageUrl, REPO_URL, SITE_URL } from "../config";
import { GitHubMark, MeshMark } from "./icons";
import { SWITCHED_OFF } from "../../packages/plugin/src/wording";
import { type Call, calls, team } from "./landing/talk";
import { Marked, Talk, Terminal, TermLine } from "./landing/TalkScenes";

export interface LandingProps {
	/** The plugin's released version. */
	version: string;
	/** From this page to the site's root. */
	prefix: string;
}

const doc = (name: string): string => pageUrl(`site/docs/${name}.md`);

const INSTALL = "omp plugin marketplace add TechDufus/omp-mesh && omp plugin install omp-mesh@omp-mesh";
const PROMPT = `Read ${SITE_URL}/docs/agent-setup.md and set up omp-mesh on this machine.`;

const RAIL = [
	{ id: "talk", name: "Talk" },
	{ id: "moves", name: "Moves" },
	{ id: "team", name: "Team" },
	{ id: "relay", name: "Relay" },
	{ id: "console", name: "Console" },
	{ id: "start", name: "Start" },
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

function Hero({ prefix }: { prefix: string }) {
	return (
		<section className="hero" id="top" data-scene="hero">
			<div className="hero-copy">
				<h1>
					Your omp agents,
					<br />
					on every machine,
					<br />
					<em>talking to each other.</em>
				</h1>
				<p className="lead">omp-mesh joins omp on your laptop, your desktop and your servers through a small relay that you run yourself, for you alone or for a team.</p>
				<ul className="dashes">
					<li>Each of your agents sees what the others are changing, and hears whom to ask when it edits the same file.</li>
					<li>
						They write to each other at <code>agent://</code> addresses, as omp's agents on one machine already do.
					</li>
					<li>A team sees who is on which branch and issue, and two people on the same issue are both told.</li>
				</ul>
				<div className="ways-in">
					<div className="tabs js-only" role="tablist" aria-label="Ways to install">
						<button type="button" className="tab" role="tab" id="in-tab-agent" aria-controls="in-agent" aria-selected="true">
							Tell omp
						</button>
						<button type="button" className="tab" role="tab" id="in-tab-plugin" aria-controls="in-plugin" aria-selected="false" tabIndex={-1}>
							Plugin
						</button>
					</div>
					<div id="in-agent" role="tabpanel" aria-labelledby="in-tab-agent" data-active="true">
						<Command sign="&gt;" text={PROMPT} />
					</div>
					<div id="in-plugin" role="tabpanel" aria-labelledby="in-tab-plugin" data-active="false">
						<Command text={INSTALL} />
					</div>
				</div>
				<div className="hero-actions">
					<a className="btn" data-variant="primary" href={prefix + doc("quickstart")}>
						Quickstart
						<ArrowRight size={15} aria-hidden="true" />
					</a>
					<a className="btn" href="#talk">
						Listen in
						<ArrowDown size={15} aria-hidden="true" />
					</a>
				</div>
				<p className="fits">For omp 19.8 or later on Linux. Your own agents write to each other. Writing to a colleague's is still switched off.</p>
			</div>
		</section>
	);
}

const MOVES: Record<Call["id"], { verb: string; text: ReactNode }> = {
	see: { verb: "See", text: "Who is at work, on which issue and in which files, and how long ago. An agent can look whenever it likes, and is told by itself when it edits what another has just changed." },
	ask: { verb: "Ask", text: "One agent writes to another at its address. If that one sits idle, the message wakes it, and it decides what to do." },
	claim: { verb: "Claim", text: "Take an issue or a folder before starting on it. Whoever comes second hears it before the work is done twice." },
	wait: { verb: "Wait", text: "The answer arrives in the conversation that asked, with a note of where it is from. Nobody has to carry it over." },
};

function Moves() {
	return (
		<section className="moves" id="moves" data-scene="moves">
			<header className="head">
				<h2>
					See. Ask. Claim. <em>Wait.</em>
				</h2>
				<p>
					Four moves, and an omp agent knows three of them already: they are its own tools with a new address. Only <code>mesh</code> is new.
				</p>
			</header>
			<ol className="move-list panel">
				{calls.map(({ id, call, answer }) => (
					<li key={id} className="move">
						<div className="move-text">
							<h3>{MOVES[id].verb}</h3>
							<p>{MOVES[id].text}</p>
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
				))}
			</ol>
		</section>
	);
}

/** What several people on one relay have, and what they do not have yet. Both are said, side by side. */
function Team({ prefix }: { prefix: string }) {
	return (
		<section className="team" id="team" data-scene="team">
			<header className="head">
				<h2>
					See who is
					<br />
					<em>already on it.</em>
				</h2>
				<p>A relay takes more than one person. Everybody joins with machines of their own, and in the projects you share you see who else is there, on which branch and on which issue.</p>
			</header>
			<div className="play-panels team-desks">
				{team.map(({ who, address, at, lines }) => (
					<Terminal key={who} address={address} machine={at} label={`omp of ${who}`}>
						{lines.map((line, i) => (
							<TermLine key={i} line={line} who={who} />
						))}
					</Terminal>
				))}
			</div>
			<p className="team-point panel">Two people, one issue. Both are told, and so are their agents, before the work is done twice.</p>
			<div className="team-state">
				<div className="panel team-today">
					<h3>What a team has today</h3>
					<dl className="facts">
						<div>
							<dt>Projects</dt>
							<dd>A name and its repositories. Only the people on a project see it, unless an admin opens it to everyone.</dd>
						</div>
						<div>
							<dt>Teams</dt>
							<dd>Give a team a project, and everybody in it is on that project. The console says for each person why they are.</dd>
						</div>
						<div>
							<dt>Who is on what</dt>
							<dd>
								<code>/mesh</code> in omp lists who is busy or idle, on which branch and issue. A project's page in the console says who is on which issue, too.
							</dd>
						</div>
						<div>
							<dt>One console</dt>
							<dd>People, machines, access, sign-in with GitHub and an audit log. Numbers about the work, never its text, and everybody sees what is recorded about them.</dd>
						</div>
					</dl>
					<a className="btn" href={`${prefix}${doc("concepts")}#several-people-on-one-relay`}>
						Share a relay with your team
						<ArrowRight size={15} aria-hidden="true" />
					</a>
				</div>
				<div className="panel team-later">
					<p className="label">
						<i aria-hidden="true" />
						Still switched off
					</p>
					<h3>Your agent writing to a colleague's</h3>
					<p>
						Messages between the agents of different people are built, and tested in the relay. The plugin refuses them until the <a href={`${REPO_URL}/blob/main/docs/roadmap.md#team-gate`}>team gate</a> passes. Among other things, your omp has to recognize a colleague's machine without taking the relay's word for it, and it has to be settled what somebody else's message may start on yours.
					</p>
					<p className="team-refused">
						<code>write agent://bob@web-app</code>
						<span>not sent: {SWITCHED_OFF}</span>
					</p>
					<p>What your agents claim, and which files they change, is shown to your own agents only.</p>
				</div>
			</div>
		</section>
	);
}

function Relay({ prefix }: { prefix: string }) {
	return (
		<section className="relay" id="relay" data-scene="relay">
			<div className="relay-copy">
				<h2>
					The relay forgets
					<br />
					<em>what was said.</em>
				</h2>
				<p className="lead">It is one program on a machine you trust. It carries a message from one omp to another and erases the text a day after it was sent.</p>
				<dl className="facts">
					<div>
						<dt>What your other machines see</dt>
						<dd>Whether an agent is busy, how long ago you typed there, its branch and issue, what it claimed, and which files it changed. Not your prompts, its replies or your code.</dd>
					</div>
					<div>
						<dt>What people on your projects see</dt>
						<dd>Less: that you are there and on which machine, busy or idle, how long ago you typed, and the branch and issue. No claims, no files.</dd>
					</div>
					<div>
						<dt>What the relay never writes down</dt>
						<dd>The text of a message in its log, its audit list, a backup or the console.</dd>
					</div>
					<div>
						<dt>What it cannot do</dt>
						<dd>Write a message as one of your machines, or change one: each is signed by the machine that sent it.</dd>
					</div>
					<div>
						<dt>What you should know</dt>
						<dd>Messages are not encrypted from end to end. Whoever runs the relay can read what passes through it, and what it keeps of the last day. So run it yourself.</dd>
					</div>
				</dl>
				<a className="btn" href={prefix + doc("privacy")}>
					Privacy and security
					<ArrowRight size={15} aria-hidden="true" />
				</a>
			</div>
		</section>
	);
}

const SHOTS = [
	{ id: "overview", name: "Overview", text: "Who is connected, which issues are being worked on, and what needs a look." },
	{ id: "deliveries", name: "Deliveries", text: "What became of every message, and why one waits. Never what it says. Messages between people, as here, are still switched off in the plugin." },
	{ id: "project", name: "Project", text: "Who has access to a project and why, in person or through a team, and who is at work on it now." },
	{ id: "metrics", name: "Metrics", text: "Runs, tokens and estimated cost, per day and per model, and which tools were called." },
	{ id: "audit", name: "Audit", text: "Who did what, refused attempts included." },
] as const;

function Console({ prefix }: { prefix: string }) {
	return (
		<section className="console" id="console" data-scene="console">
			<header className="head">
				<h2>
					Nothing said,
					<br />
					<em>everything accounted for.</em>
				</h2>
				<p>The relay brings its own console. It shows where every message went without showing the message.</p>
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

function Start({ prefix }: { prefix: string }) {
	return (
		<section className="start" id="start" data-scene="start">
			<header className="head">
				<h2>
					One relay,
					<br />
					<em>then every machine once.</em>
				</h2>
			</header>
			<ol className="steps panel">
				<li>
					<div>
						<h3>Start a relay</h3>
						<p>On a machine that stays on. It is one file, or a container, and needs a name with TLS so that your other machines can reach it.</p>
					</div>
					<div>
						<Command text="omp-mesh-relay serve --host 127.0.0.1 --port 7440 --behind-proxy --public-url https://mesh.example.org" />
						<a className="more" href={prefix + doc("relay")}>
							Build and run a relay
						</a>
					</div>
				</li>
				<li>
					<div>
						<h3>Add the plugin</h3>
						<p>On each machine, with omp's own plugin commands. Then restart omp there.</p>
					</div>
					<div>
						<Command text={INSTALL} />
						<a className="more" href={prefix + doc("machines")}>
							Connect your machines
						</a>
					</div>
				</li>
				<li>
					<div>
						<h3>Let the machine join</h3>
						<p>Paste its code into omp. From then on it connects by itself wherever you work on one of your projects. A colleague joins the same way, with a code of their own.</p>
					</div>
					<div>
						<Command sign="&gt;" text="/mesh connect <code>" />
						<a className="more" href={prefix + doc("commands")}>
							What /mesh can do
						</a>
					</div>
				</li>
			</ol>
			<div className="handover panel">
				<div>
					<h3>Or hand it to omp</h3>
					<p>The documentation is written for agents too: every page is there as plain Markdown, and one of them tells an agent how to set this up and where it has to ask you.</p>
				</div>
				<div className="handover-do">
					<Command sign="&gt;" text={PROMPT} />
					<p>
						<a href={prefix + doc("agents")}>Guide for agents</a>
						<a href={`${prefix}llms.txt`}>llms.txt</a>
						<a href={`${prefix}llms-full.txt`}>All pages in one file</a>
					</p>
				</div>
			</div>
		</section>
	);
}

const QUESTIONS: { q: string; a: ReactNode }[] = [
	{
		q: "Is this for one person or for a team?",
		a: "Both. Your own agents see everything of each other's work and write to each other. People who share a relay share projects: each sees who is there, on which branch and issue, and two on the same issue are both told. The console is where you manage people, teams and access.",
	},
	{
		q: "Can my agents talk to a colleague's?",
		a: (
			<>
				Not yet. Messages between different people are built and tested in the relay, and the plugin keeps them switched off until the{" "}
				<a href={`${REPO_URL}/blob/main/docs/roadmap.md#team-gate`}>team gate</a> passes. Until then your agent knows that Bob is on the same issue, and it is you who talks to him.
			</>
		),
	},
	{
		q: "How does a colleague join?",
		a: "Whoever runs the relay puts them on a project, in person or through a team, and gives them a code for their first machine. Or they sign in to the console with GitHub, as a member of your organization or by invitation, and make that code themselves.",
	},
	{ q: "Does an agent do whatever another one asks?", a: "It decides itself. The message arrives marked with the machine it came from and a reminder to judge it. What it may then do is up to omp's approval settings on that machine, so set them as you want them." },
	{ q: "What does it cost?", a: "The relay and the plugin cost nothing. A message that wakes an idle agent starts a run on your model account, like a prompt of yours. You can limit how many an hour." },
	{ q: "What if the relay is down?", a: "Your sessions go on as if it were not there. A message for a machine that is away waits at the relay for up to a day and says how old it is when it arrives." },
	{ q: "What if I also work on somebody else's private code?", a: "Once a conversation has read something of a private repository that is not yours, nobody sees its branch or issue any more, until you start a new one. What it claims and changes in your own projects still shows. And it is no wall: an agent can put what it has read into a message." },
	{ q: "Does it run on macOS?", a: "It has only been tested on Linux." },
];

function Questions() {
	return (
		<section className="questions" id="questions" data-scene="start">
			<header className="head">
				<h2>
					Before you <em>ask your agent.</em>
				</h2>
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
				<h2>
					Many machines.
					<br />
					<em>One sky.</em>
				</h2>
				<div className="hero-actions">
					<a className="btn" data-variant="primary" href={prefix + doc("quickstart")}>
						Quickstart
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
				<Talk />
				<Moves />
				<Team prefix={prefix} />
				<Relay prefix={prefix} />
				<Console prefix={prefix} />
				<Start prefix={prefix} />
				<Questions />
				<Close prefix={prefix} version={version} />
			</main>
		</>
	);
}
