import streamDeck, { action, DialAction, DialDownEvent, DialRotateEvent, TouchTapEvent } from "@elgato/streamdeck";

import { hub, STATUS_TEXT } from "../hub";
import { PlayerChoice } from "../jellyfin";
import { BaseSettings, Instance, JellyfinAction } from "./base";
import { COLORS, GLYPHS } from "./look";

type Settings = BaseSettings;
type State = {
	/** The entry you've turned to but not pressed yet ("" = Automatic). */
	highlight?: string;
	browsedAt?: number;
	flash?: { text: string; until: number };
};

/** One stop on the dial: Automatic, or a player. */
type Entry = { deviceId: string; choice: PlayerChoice | null };

const AUTOMATIC = "";
const BROWSE_MS = 10_000; // turn without pressing, and after 10s the strip goes back to the player in use
const FLASH_MS = 2000;
const MESSAGE_MS = 5000; // how long the Identify message stays on the player's screen
const ACTIVITY = ["Idle", "Paused", "Playing"];

/** Names of players seen since the plugin started, so a saved player that goes offline keeps its name. */
const lastNames = new Map<string, string>();
const log = streamDeck.logger.createScope("Switch player");

/** The player every control follows unless it's pinned to its own. "" = automatic. */
const inUse = () => hub.global.defaultDeviceId ?? AUTOMATIC;

/**
 * Choose which player the deck controls, without opening a settings page.
 * Turn: step through Automatic and every player. Press: control the one shown.
 * Tap the strip: pop up a message on the one shown, so you can see which device it is.
 * Hold the strip: back to Automatic.
 *
 * Pressing changes the shared Default player, the same setting as in the settings page, so the
 * dial and the page can never disagree. Controls pinned to their own player stay pinned.
 */
@action({ UUID: "com.jere.jellyfin-remote.players" })
export class PlayersDial extends JellyfinAction<Settings> {
	protected readonly need = "control" as const;

	/** Turning only moves the highlight. Nothing changes until you press, so spinning past a player is harmless. */
	override async onDialRotate(ev: DialRotateEvent<Settings>): Promise<void> {
		const inst = this.instances.get(ev.action.id);
		if (!inst) return;
		if (hub.serverStatus !== "ok") return void (await inst.action.showAlert());
		const entries = this.entries();
		const at = entries.findIndex((e) => e.deviceId === this.shownId(inst, entries));
		const next = Math.max(0, Math.min(entries.length - 1, at + ev.payload.ticks)); // stops at the ends
		Object.assign(inst.state, { highlight: entries[next].deviceId, browsedAt: Date.now(), flash: undefined });
		await this.render(inst);
	}

	override async onDialDown(ev: DialDownEvent<Settings>): Promise<void> {
		const inst = this.instances.get(ev.action.id);
		if (!inst) return;
		if (hub.serverStatus !== "ok") return void (await inst.action.showAlert());
		const target = this.shownId(inst, this.entries());
		const message = target === inUse() ? "Already in use" : target === AUTOMATIC ? "Automatic" : "Switched";
		await this.use(inst, target, message);
	}

	override async onTouchTap(ev: TouchTapEvent<Settings>): Promise<void> {
		const inst = this.instances.get(ev.action.id);
		if (!inst) return;
		if (hub.serverStatus !== "ok") return void (await inst.action.showAlert());
		if (ev.payload.hold) await this.use(inst, AUTOMATIC, "Automatic");
		else await this.identify(inst);
	}

	/** Make this player the shared default, and say so on the strip. */
	private async use(inst: Instance<Settings>, deviceId: string, message: string): Promise<void> {
		Object.assign(inst.state, { highlight: undefined, flash: { text: message, until: Date.now() + FLASH_MS } });
		if (deviceId === inUse()) return void (await this.render(inst));
		try {
			await hub.setDefaultPlayer(deviceId); // redraws every control, this one included
			log.info(`Default player is now ${deviceId ? (lastNames.get(deviceId) ?? deviceId) : "automatic"}.`);
		} catch (err) {
			log.warn(`Couldn't save the default player: ${(err as Error).message}`);
			await inst.action.showAlert();
		}
	}

	/** Pop up a message on the player shown, so you can tell which "Chrome" is which. */
	private async identify(inst: Instance<Settings>): Promise<void> {
		const entries = this.entries();
		const id = this.shownId(inst, entries);
		const choice = this.choiceFor(id, entries);
		if (!hub.client || !choice?.canMessage) return void (await inst.action.showAlert());
		const text =
			id === inUse()
				? `Stream Deck is controlling this player (${choice.name}).`
				: `This is ${choice.name}. Press the Switch player dial to control it.`;
		try {
			await hub.client.sendMessage(choice.sessionId, "Jellyfin Remote", text, MESSAGE_MS);
			const st = inst.state as State;
			st.flash = { text: "Message sent", until: Date.now() + FLASH_MS };
			if (st.highlight !== undefined) st.browsedAt = Date.now(); // stay on it while you look at the screen
			await this.render(inst);
		} catch (err) {
			log.warn(`Identify failed: ${(err as Error).message}`);
			await inst.action.showAlert();
		}
	}

	/** Automatic first, then every player. A saved default that has gone offline stays listed, so you can see why nothing responds. */
	private entries(): Entry[] {
		const choices = hub.choices();
		for (const c of choices) lastNames.set(c.deviceId, c.name);
		const entries: Entry[] = [{ deviceId: AUTOMATIC, choice: null }, ...choices.map((c) => ({ deviceId: c.deviceId, choice: c }))];
		const saved = inUse();
		if (saved && !choices.some((c) => c.deviceId === saved)) entries.splice(1, 0, { deviceId: saved, choice: null });
		return entries;
	}

	/** What the strip shows: the entry you've turned to, or the one in use if you haven't turned lately. */
	private shownId(inst: Instance<Settings>, entries: Entry[]): string {
		const st = inst.state as State;
		const browsing = st.highlight !== undefined && Date.now() - (st.browsedAt ?? 0) < BROWSE_MS;
		return browsing && entries.some((e) => e.deviceId === st.highlight) ? st.highlight! : inUse();
	}

	/** The player behind an entry. For Automatic, that's whichever player automatic mode would pick right now. */
	private choiceFor(id: string, entries: Entry[]): PlayerChoice | null {
		const target = id === AUTOMATIC ? hub.resolveTarget(AUTOMATIC, this.need).player?.deviceId : id;
		return entries.find((e) => e.deviceId && e.deviceId === target)?.choice ?? null;
	}

	protected async render(inst: Instance<Settings>): Promise<void> {
		const dial = inst.action as DialAction<Settings>;
		const status = hub.serverStatus;
		if (status !== "ok") {
			await dial.setFeedback({ glyph: GLYPHS.players, top: "Switch player", name: STATUS_TEXT[status], detail: "" });
			return;
		}

		const st = inst.state as State;
		const entries = this.entries();
		const id = this.shownId(inst, entries);
		const choice = this.choiceFor(id, entries);
		const active = id === inUse();
		const isAuto = id === AUTOMATIC;
		const offline = !isAuto && !choice;

		// Top line: whose player it is, and whether it's the one in use (or where it is in the list).
		const who = isAuto ? "Automatic" : choice?.user || "Player";
		const position = `${entries.findIndex((e) => e.deviceId === id)} of ${entries.length - 1}`;
		const top = offline ? "In use" : active ? `${who} · in use` : isAuto ? who : `${who} · ${position}`;
		// Middle line: the player. For Automatic, the player it's picking right now.
		const name = choice?.name ?? (isAuto ? "No player" : (lastNames.get(id) ?? "Saved player"));
		// Bottom line: what's on (a title alone means it's playing), or what just happened.
		const flashing = st.flash && Date.now() < st.flash.until;
		const doing = !choice ? "" : !choice.title ? ACTIVITY[choice.activity] : choice.activity === 1 ? `Paused · ${choice.title}` : choice.title;
		const detail = flashing ? st.flash!.text : offline ? "Not connected" : isAuto && !choice ? "Nothing to control" : doing;

		await dial.setFeedback({
			glyph: offline ? GLYPHS.tvOff : active ? GLYPHS.inUse : GLYPHS.players,
			top: { value: top, color: active ? COLORS.inUse : COLORS.hint },
			name,
			detail: { value: detail, color: flashing ? COLORS.text : COLORS.hint },
		});
	}
}
