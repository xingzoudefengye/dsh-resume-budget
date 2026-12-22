/**
 * Resume input budget: before a restored session re-sends its whole history,
 * check the projection and compact first when it is over the ceiling.
 *
 * Resuming is the one moment where the harness knows the entire history is
 * about to be paid for again. The official pressure policy already compacts
 * when a turn crosses a share of the window, but it measures *after* a step is
 * under way, so a session restored at 300k tokens sends that 300k once before
 * anything reacts. This policy moves that single decision forward to the first
 * step of the resumed session and makes it a configurable ceiling rather than
 * a share of the model window.
 *
 * The compaction runs through `compactIfNeeded(agent, "context-overflow", …)`
 * rather than `compactNow`. `compactNow` is the explicit idle-session entry
 * behind `/compact`: it wraps its work in `agent.runMaintenance`, which refuses
 * to start while the agent is mid-turn — exactly the state at `agent/pre-step`,
 * where it fails with "manual compaction requires an idle agent with no waking
 * queued work". The overflow trigger is the branch the official pressure policy
 * itself uses at this seam: it prunes tool results, selects the compactable
 * range, and compacts it through the same `compactRegion` path, without
 * re-testing a window-relative threshold that would override this policy's own
 * ceiling.
 *
 * It is deliberately one-shot and non-fatal: the check is spent once a
 * compaction succeeds (or once the projection is under the ceiling), a failure
 * leaves it pending so the next step retries instead of sending the expensive
 * history anyway, and no failure ever breaks the turn.
 *
 * @module dsh-resume-budget
 */

import z from "@deepseek-ai/schemastery";
import {
	DEFAULT_IDLE_COMPACT_AFTER_MS,
	DEFAULT_RESUME_INPUT_TOKENS,
	normaliseIdleAfterMs,
	shouldCompactAfterIdle,
	shouldCompactOnResume
} from "./decision.js";

/** Loader row identity. */
export const name = "resume-budget";

/** The compaction seam and the meter that prices the projection. */
export const inject = ["compaction", "tokenMeter"];

/** Row configuration. */
export const Config = z.object({
	thresholdTokens: z.number().step(1).min(0).default(DEFAULT_RESUME_INPUT_TOKENS),
	idleCompactAfterMs: z.number().step(1).min(0).default(DEFAULT_IDLE_COMPACT_AFTER_MS),
	compactOnModelSwitch: z.boolean().default(true)
});

/** One session's position in the check's lifecycle. */
const PENDING = "pending";
const SETTLED = "settled";

/**
 * Whether this session object began with a restored prefix in this process.
 *
 * A session created fresh starts its live log at zero; a restored (or forked)
 * one starts after a stored prefix, which is exactly the state whose first
 * request re-sends history. This is an in-process fact, so it also means the
 * check runs once per process rather than once per session lifetime.
 *
 * @param session - the live session.
 * @returns `true` when the session was restored or forked here.
 */
export function isRestored(session) {
	const live = Number(session?.firstLiveSeq ?? 0);
	const lifecycle = Number(session?.firstLifecycleSeq ?? 0);
	return live > 0 || lifecycle > 0;
}

/**
 * Milliseconds between the previous turn's `turn/end` and the current turn's `turn/start`.
 * Only complete turns count, so a fresh session without finished history returns null.
 * @param session - live or restored session.
 * @returns gap in milliseconds, or null when there is no previous finished turn.
 */
export function idleGapMs(session) {
	const events = typeof session?.snapshotEvents === "function" ? session.snapshotEvents() : undefined;
	if (!Array.isArray(events) || events.length === 0) return null;
	let turnStartTime;
	let lastEndTime;
	for (let index = events.length - 1; index >= 0; index -= 1) {
		const event = events[index];
		if (turnStartTime === undefined && event?.type === "turn/start" && Number.isFinite(event.time)) turnStartTime = event.time;
		if (lastEndTime === undefined && event?.type === "turn/end" && Number.isFinite(event.time)) lastEndTime = event.time;
		if (turnStartTime !== undefined && lastEndTime !== undefined) break;
	}
	if (turnStartTime === undefined || lastEndTime === undefined || turnStartTime < lastEndTime) return null;
	return turnStartTime - lastEndTime;
}

/**
 * Whether this step's selected provider/model differs from the last recorded request route.
 * @param session - live session.
 * @param modelSelection - the step's fixed selection.
 * @returns true only when both routes are complete and provider or model differs.
 */
export function isModelSwitch(session, modelSelection) {
	const previous = typeof session?.requestHeader === "function" ? session.requestHeader()?.config : undefined;
	if (typeof previous?.provider !== "string" || typeof previous?.model !== "string") return false;
	if (typeof modelSelection?.provider !== "string" || typeof modelSelection?.model !== "string") return false;
	return previous.provider !== modelSelection.provider || previous.model !== modelSelection.model;
}

/**
 * Whether a successful compaction was recorded after the last request header.
 * @param session - live session.
 * @returns true when history was already compacted for the upcoming request.
 */
export function compactedSinceLastRequest(session) {
	const events = typeof session?.snapshotEvents === "function" ? session.snapshotEvents() : undefined;
	if (!Array.isArray(events) || events.length === 0) return false;
	let lastRequest = -1;
	let lastCompaction = -1;
	for (let index = 0; index < events.length; index += 1) {
		const type = events[index]?.type;
		if (type === "request/header") lastRequest = index;
		else if (type === "compaction/summary") lastCompaction = index;
	}
	return lastCompaction > lastRequest;
}

/**
 * Run this step's compaction checks: the one-shot restored-session budget and the per-turn idle gap.
 *
 * @param ctx - plugin context carrying the compaction seam and the meter.
 * @param agent - the agent whose step is about to assemble a request.
 * @param signal - the turn's cancellation.
 * @param settings - `{ thresholdTokens, idleCompactAfterMs }`.
 * @param phases - per-session lifecycle map owned by {@link apply}.
 * @param idleChecked - per-session checked turn keys owned by {@link apply}.
 * @param turn - current turn number from the pre-step payload.
 * @param modelSelection - the step's fixed model selection; a provider/model change triggers once.
 */
async function checkPreStep(ctx, agent, signal, settings, phases, idleChecked, turn, modelSelection) {
	const session = agent.session;
	const id = String(session.id);
	let phase = phases.get(id);
	if (phase === undefined) {
		phase = isRestored(session) ? PENDING : SETTLED;
		phases.set(id, phase);
	}

	let resume = null;
	if (phase === PENDING) {
		const measurement = ctx.tokenMeter.measure(session);
		const verdict = shouldCompactOnResume({ pending: true, estimatedInputTokens: measurement.totalTokens }, settings);
		if (verdict.compact) resume = verdict;
		else phases.set(id, SETTLED);
	}

	// 每个回合只判一次空闲间隔，避免压缩后同回合后续 step 重复触发。
	let idle = null;
	const turnKey = String(turn ?? "");
	let checked = idleChecked.get(id);
	if (checked === undefined) {
		checked = new Set();
		idleChecked.set(id, checked);
	}
	if (!checked.has(turnKey)) {
		checked.add(turnKey);
		const verdict = shouldCompactAfterIdle({ elapsedMs: idleGapMs(session) }, { idleAfterMs: settings.idleCompactAfterMs });
		if (verdict.compact) idle = verdict;
	}
	// 切换 provider/model 无条件压一次；模型换 reasoningEffort 不算切换。
	let modelSwitch = null;
	if (settings.compactOnModelSwitch && isModelSwitch(session, modelSelection) && !compactedSinceLastRequest(session)) {
		modelSwitch = { provider: modelSelection.provider, model: modelSelection.model };
	}
	if (resume === null && idle === null && modelSwitch === null) return;

	const result = await ctx.compaction.compactIfNeeded(agent, "context-overflow", signal);
	// A cancelled compaction changed nothing, so the check stays pending and
	// the next step re-decides rather than treating cancellation as consent.
	if (signal.aborted) return;
	if (resume !== null) {
		phases.set(id, SETTLED);
		if (result === null) {
			ctx.logger.info(`resume budget: projected ${resume.estimatedInputTokens} tokens exceeds ${resume.thresholdTokens}, but there was no compactable history`);
		} else {
			ctx.logger.info(`resume budget: compacted ${result.shadowedSeqs.length} history items (~${result.shadowedTokenCount} tokens) before the first request of a resumed session (projected ${resume.estimatedInputTokens}, threshold ${resume.thresholdTokens})`);
		}
	}
	if (idle !== null) {
		const minutes = Math.round(idle.elapsedMs / 60_000);
		if (result === null) {
			ctx.logger.info(`resume budget: idle for ${minutes} minutes, but there was no compactable history`);
		} else {
			ctx.logger.info(`resume budget: idle for ${minutes} minutes, compacted ${result.shadowedSeqs.length} history items (~${result.shadowedTokenCount} tokens) before the next request`);
		}
	}
	if (modelSwitch !== null) {
		if (result === null) {
			ctx.logger.info(`resume budget: model switch to ${modelSwitch.provider}/${modelSwitch.model}, but there was no compactable history`);
		} else {
			ctx.logger.info(`resume budget: model switch to ${modelSwitch.provider}/${modelSwitch.model}, compacted ${result.shadowedSeqs.length} history items (~${result.shadowedTokenCount} tokens) before the next request`);
		}
	}
}

/**
 * Install the resume check.
 *
 * The hook runs before `next()` so the request assembled for this very step
 * sees the compacted surface, and it swallows its own failures: a policy that
 * could fail a turn would be worse than the cost it is trying to avoid.
 *
 * @param ctx - owning cordis context.
 * @param config - row configuration.
 */
export function apply(ctx, config = {}) {
	const settings = {
		thresholdTokens: config.thresholdTokens ?? DEFAULT_RESUME_INPUT_TOKENS,
		idleCompactAfterMs: normaliseIdleAfterMs(config.idleCompactAfterMs),
		compactOnModelSwitch: config.compactOnModelSwitch ?? true
	};
	const phases = new Map();
	const idleChecked = new Map();
	ctx.effect(() => () => {
		phases.clear();
		idleChecked.clear();
	});
	ctx.on("session/disposed", (session) => {
		const id = String(session.id);
		phases.delete(id);
		idleChecked.delete(id);
	});
	ctx.on("agent/pre-step", async ({ agent, signal, turn, modelSelection }, next) => {
		if (!signal.aborted) {
			try {
				await checkPreStep(ctx, agent, signal, settings, phases, idleChecked, turn, modelSelection);
			} catch (error) {
				idleChecked.get(String(agent.session.id))?.delete(String(turn ?? ""));
				const message = error instanceof Error ? error.message : String(error);
				ctx.logger.warn(`resume budget: ${message}; continuing the turn`);
			}
		}
		return next();
	});
}
