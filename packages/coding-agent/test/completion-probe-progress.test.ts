import { expect, it, vi } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { startCompletionProbe } from "../src/task/completion-probe";
import { assistantMessage, useSessionHarness } from "./helpers/agent-session-9";

const harness = useSessionHarness();

it("skips one unchanged estimate, then checks again and follows changed work until cancellation", async () => {
	const stages: string[] = [];
	let stage = "building";
	const provider = createMockModel({ handler: () => ({ content: [JSON.stringify({ pct: 45, stage })] }) });
	const { session, agent } = harness.create({ sideStreamFn: provider.stream });
	const controller = new AbortController();
	agent.state.isStreaming = true;
	vi.useFakeTimers();
	try {
		startCompletionProbe({
			session: () => session,
			signal: controller.signal,
			onEstimate: result => stages.push(result.stage ?? "missing"),
		});
		async function tick(minutes: number) {
			vi.advanceTimersByTime(minutes * 60000);
			await setImmediate();
		}
		await tick(2);
		expect(stages).toEqual(["building"]);
		await tick(5);
		expect(stages).toEqual(["building"]);
		await tick(10);
		expect(stages).toEqual(["building", "building"]);
		stage = "testing";
		session.sessionManager.appendMessage({ role: "user", content: "run tests", timestamp: Date.now() });
		await tick(30);
		stage = "writing";
		agent.state.streamMessage = assistantMessage(agent.state.model, [
			{ type: "toolCall", id: "call", name: "write", arguments: {} },
		]);
		await tick(60);
		agent.state.streamMessage = null;
		stage = "reviewing";
		await tick(60);
		expect(provider.calls).toHaveLength(5);
		controller.abort();
		await tick(60);
		expect(stages).toEqual(["building", "building", "testing", "writing", "reviewing"]);
	} finally {
		controller.abort();
		agent.state.isStreaming = false;
		vi.useRealTimers();
	}
});
