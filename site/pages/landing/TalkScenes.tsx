import { ChevronLeft, ChevronRight, Pause, Play } from "lucide-react";
import type { ReactNode } from "react";
import { type Line, type Machine, type Scene, scenes } from "./talk";

/** Every machine's conversation in the demonstration is the first one there. */
const addressOf = (machine: Machine): string => `alice@${machine}.1`;

/** Text with `code` in it, as the plugin writes it. */
export function Marked({ text }: { text: string }): ReactNode {
	return text.split("`").map((part, i) => (i % 2 === 1 ? <code key={i}>{part}</code> : part));
}

function tagOf({ kind, text }: Line, who: string): string {
	if (kind === "person") return who;
	if (kind === "agent") return "omp";
	if (kind === "notice") return "mesh";
	if (kind === "call") return text.split(" ", 1)[0] ?? "";
	return kind === "message" && text.startsWith("> ") ? "mail" : "";
}

/** `who` types in that omp. */
export function TermLine({ line, step, who = "alice" }: { line: Line; step?: number; who?: string }) {
	const text = line.kind === "call" ? line.text.slice(line.text.indexOf(" ") + 1 || line.text.length) : line.text;
	const kind = line.kind === "message" && !line.text.startsWith("> ") ? "note" : line.kind;
	return (
		<li data-step={step} data-kind={kind}>
			<span className="term-tag">{tagOf(line, who)}</span>
			<span className="term-text">
				<Marked text={text} />
			</span>
		</li>
	);
}

/** One conversation of omp, in the colour of its world. One that `scrolls` can be reached by keyboard. */
export function Terminal({ address, machine, label, scrolls, children }: { address: string; machine: Machine; label: string; scrolls?: boolean; children: ReactNode }) {
	return (
		<article className="panel term" data-from={machine} aria-label={label}>
			<div className="panel-name">
				<i className="pixel" aria-hidden="true" />
				{address}
			</div>
			<ol className="term-lines" tabIndex={scrolls ? 0 : undefined}>
				{children}
			</ol>
		</article>
	);
}

function PlayedScene({ scene, first }: { scene: Scene; first: boolean }) {
	const machines = [...new Set(scene.steps.map(step => step.at))].sort((a, b) => ["laptop", "server", "desk"].indexOf(a) - ["laptop", "server", "desk"].indexOf(b));
	return (
		<div className="play" id={`talk-${scene.id}`} role="tabpanel" aria-labelledby={`talk-tab-${scene.id}`} data-play={scene.id} data-active={first ? "true" : "false"}>
			<div className="play-panels" data-count={machines.length}>
				{machines.map(machine => (
					<Terminal key={machine} address={addressOf(machine)} machine={machine} label={`omp on the ${machine}`} scrolls>
						{scene.steps.flatMap((step, n) => (step.at === machine ? step.lines.map((line, i) => <TermLine key={`${n}.${i}`} line={line} step={n} />) : []))}
					</Terminal>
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
		<section className="talk" id="messages" data-scene="talk">
			<header className="head">
				<h2>Messages between one person's machines</h2>
				<p>This works today. Alice has omp open on a laptop, a desktop and a server. What she and her agents say is invented; the plugin's lines are its real output.</p>
			</header>
			<div className="tabs js-only" role="tablist" aria-label="Scenes">
				{scenes.map((scene, i) => (
					<button key={scene.id} type="button" className="tab" role="tab" id={`talk-tab-${scene.id}`} aria-controls={`talk-${scene.id}`} aria-selected={i === 0} tabIndex={i === 0 ? 0 : -1}>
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
