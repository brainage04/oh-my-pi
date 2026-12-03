import { describe, expect, it } from "bun:test";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { MessageCreateParams } from "@oh-my-pi/pi-ai/providers/anthropic-wire";
import type { FetchImpl, Message, Model, ProviderSessionState } from "@oh-my-pi/pi-ai/types";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { withOfficialAnthropicEndpoint } from "../../ai/test/helpers";
import { useSessionHarness } from "./helpers/agent-session-9";
import { getTestModel } from "./helpers/model-fixtures";

const FOOTPRINT = 10_000;
const SYSTEM_PROMPT = ["The system prompt remains unchanged."];
const TURNS = 3;
const RESET_TURN = TURNS - 1;
const MODEL = getTestModel("anthropic", model => model.api === "anthropic-messages") as Model<"anthropic-messages">;
const h = useSessionHarness({ anthropic: "test-key" });

describe("Anthropic inherited system-prompt evidence", () => {
	withOfficialAnthropicEndpoint();

	it("does not invent a prompt change across API-key thread create, continue and create", async () => {
		const { session } = h.create({ model: MODEL });
		const sent: MessageCreateParams[] = [];
		const messages: Message[] = [];
		const providerSessionState = new Map<string, ProviderSessionState>();
		const fetch: FetchImpl = async (_input, init) => {
			const body = JSON.parse(requestBodyText(init) ?? "{}") as MessageCreateParams;
			const warm = sent.length === 0;
			sent.push(body);
			const usage = {
				input_tokens: 0,
				cache_read_input_tokens: warm ? FOOTPRINT : 0,
				cache_creation_input_tokens: warm ? 0 : FOOTPRINT,
				output_tokens: 1,
			};
			const events = [
				{ type: "message_start", message: { id: `msg_${sent.length}`, usage: { ...usage, output_tokens: 0 } } },
				{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
				{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "reply" } },
				{ type: "content_block_stop", index: 0 },
				{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage },
				{ type: "message_stop" },
			];
			return new Response(
				`${events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}`).join("\n\n")}\n\n`,
				{ headers: { "Content-Type": "text/event-stream" } },
			);
		};
		for (let turn = 0; turn < TURNS; turn++) {
			if (turn === RESET_TURN) providerSessionState.clear();
			messages.push({ role: "user", content: `turn ${turn}`, timestamp: turn });
			const reply = await streamAnthropic(
				MODEL,
				{ systemPrompt: SYSTEM_PROMPT, messages },
				{
					apiKey: "sk-ant-api03-test",
					sessionId: "cache-marker-thread-test",
					statefulResponses: true,
					providerSessionState,
					fetch,
					onRequestPayload: payload => session.recordProviderRequestCacheState(SYSTEM_PROMPT, payload, MODEL),
				},
			).result();
			expect(reply.errorMessage).toBeUndefined();
			expect(reply.stopReason).toBe("stop");
			messages.push(reply);
			session.sessionManager.appendMessage(reply);
			expect(session.sessionManager.getCacheMissReason(reply)).toBeUndefined();
		}
		expect(sent.map(request => request.thread?.type)).toEqual(["create", "continue", "create"]);
		expect(sent[1].system).toBeUndefined();
		expect(sent[0].system).toEqual(sent[2].system);
	});
});
