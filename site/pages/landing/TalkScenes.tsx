import { ChevronLeft, ChevronRight, Pause, Play } from "lucide-react";
import type { ReactNode } from "react";
import { type Line, type Machine, type Scene, scenes } from "./talk";

/** Every machine's conversation in the demonstration is the first one there. */
const addressOf = (machine: Machine): string => `alice@${machine}.1`;

/** Text with `code` in it, as the plugin writes it. */
export function Marked({ text }: { text: string }): ReactNode {
	return text.split("`").map((part, i) => (i % 2 === 1 ? <code key={i}>{part}</code> : part));
}

function tagOf({ kind, text }: Line): string {
	if (kind === "person") return "alice";
	if (kind === "agent") return "omp";
	if (kind === "call") return text.split(" ", 1)[0] ?? "";
	return kind === "message" && text.startsWith("> ") ? "mail" : "";
}

function TermLine({ line, step }: { line: Line; step: number }) {
	const text = line.kind === "call" ? line.text.slice(line.text.indexOf(" ") + 1 || line.text.length) : line.text;
	const kind = line.kind === "message" && !line.text.startsWith("> ") ? "note" : line.kind;
	return (
		<li data-step={step} data-kind={kind}>
			<span className="term-tag">{tagOf(line)}</span>
			<span className="term-text">
				<Marked text={text} />
			</span>
		</li>
	);
}

function Terminal({ scene, machine }: { scene: Scene; machine: Machine }) {
	return (
		<article className="panel term" data-from={machine} data-at={machine} aria-label={`omp on the ${machine}`}>
			<div className="panel-name">
				<i className="pixel" aria-hidden="true" />
				{addressOf(machine)}
			</div>
			<ol className="term-lines">{scene.steps.flatMap((step, n) => (step.at === machine ? step.lines.map((line, i) => <TermLine key={`${n}.${i}`} line={line} step={n} />) : []))}</ol>
		</article>
	);
}

function PlayedScene({ scene, first }: { scene: Scene; first: boolean }) {
	const machines = [...new Set(scene.steps.map(step => step.at))].sort((a, b) => ["laptop", "server", "desk"].indexOf(a) - ["laptop", "server", "desk"].indexOf(b));
	return (
		<div className="play" id={`talk-${scene.id}`} role="tabpanel" aria-labelledby={`talk-tab-${scene.id}`} data-play={scene.id} data-active={first ? "true" : "false"}>
			<div className="play-panels" data-count={machines.length}>
				{machines.map(machine => (
					<Terminal key={machine} scene={scene} machine={machine} />
				))}
			</div>
			<div className="play-foot">
				<ol className="play-captions">
					{scene.steps.map((step, n) => (
						<li key={n} data-step={n} data-from={step.at} data-to={step.to}>
							{step.caption}
						</li>
					))}
				</ol>
				<div className="play-controls js-only">
					<button type="button" className="btn" data-variant="quiet" data-icon="" data-play-back="" aria-label="Previous step">
						<ChevronLeft size={16} aria-hidden="true" />
					</button>
					<button type="button" className="btn" data-variant="quiet" data-icon="" data-play-toggle="" aria-label="Pause">
						<Pause size={15} className="play-pause" aria-hidden="true" />
						<Play size={15} className="play-start" aria-hidden="true" />
					</button>
					<button type="button" className="btn" data-variant="quiet" data-icon="" data-play-on="" aria-label="Next step">
						<ChevronRight size={16} aria-hidden="true" />
					</button>
					<span className="play-ticks" aria-hidden="true">
						{scene.steps.map((step, n) => (
							<i key={n} data-step={n} data-from={step.at} />
						))}
					</span>
				</div>
			</div>
		</div>
	);
}

export function Talk() {
	return (
		<section className="talk" id="talk" data-scene="talk">
			<header className="head">
				<h2>
					They work it out
					<br />
					<em>between themselves.</em>
				</h2>
				<p>Alice and her shop are invented. What omp-mesh says is not: every such line is produced by the released plugin.</p>
			</header>
			<div className="tabs js-only" role="tablist" aria-label="Scenes">
				{scenes.map((scene, i) => (
					<button key={scene.id} type="button" className="tab" role="tab" id={`talk-tab-${scene.id}`} aria-controls={`talk-${scene.id}`} aria-selected={i === 0} tabIndex={i === 0 ? 0 : -1} data-tab={scene.id}>
						{scene.title}
					</button>
				))}
			</div>
			{scenes.map((scene, i) => (
				<PlayedScene key={scene.id} scene={scene} first={i === 0} />
			))}
		</section>
	);
}
