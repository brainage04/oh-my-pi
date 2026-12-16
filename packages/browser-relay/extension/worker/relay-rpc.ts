/**
 * Runs the relay's RPCs against `chrome.debugger`, `chrome.tabs`, tab groups, downloads and the page overlay.
 */
import type { RelayRpcRequest } from "../../../coding-agent/src/tools/browser/relay/protocol";
import { pastForeignFrames } from "../foreign-frames";
import { attachTab, detachTab, sendToTab } from "./attachments";
import { enqueueGroupOp, groupRelayTabs, isNonEmpty } from "./groups";
import { relayOverlay } from "./overlay-host";
import type { RelayLink } from "./relay";
import { allowAutomaticDownloads, downloadForTab, nameDownload, setDownloadNaming } from "./relay-events";
import { focusTab, navigateTab, removeTab, snapshot } from "./tabs";

/** Run one relay RPC; `origin` is the link epoch it came in on, which alone can carry its answer. */
export async function runRelayRpc(request: RelayRpcRequest, origin: RelayLink): Promise<unknown> {
	switch (request.op) {
		case "attach": {
			const attach = () => chrome.debugger.attach({ tabId: request.tabId }, "1.3");
			await attachTab(
				request.tabId,
				origin,
				request.clearForeignFrames ? () => pastForeignFrames(request.tabId, attach) : attach,
			);
			return {};
		}
		case "detach":
			await detachTab(request.tabId, origin);
			return {};
		case "send": {
			const send = () =>
				chrome.debugger.sendCommand(
					request.sessionId ? { tabId: request.tabId, sessionId: request.sessionId } : { tabId: request.tabId },
					request.method,
					request.params,
				);
			const run = () => (request.clearForeignFrames ? pastForeignFrames(request.tabId, send) : send());
			if (request.sessionId) return await run();
			return await sendToTab(request.tabId, origin, request.method, request.params, run);
		}
		case "createTab": {
			const mute = request.audio !== true;
			const blank = request.url === "about:blank" || request.url.startsWith("about:blank#");
			const url = mute && !blank ? "about:blank" : request.url;
			const tab = await chrome.tabs.create({ url, active: request.active ?? true });
			if (tab.id === undefined) throw new Error("created tab has no id");
			try {
				let current = tab;
				if (mute) {
					const muted = await chrome.tabs.update(tab.id, { muted: true });
					if (!muted?.mutedInfo?.muted) throw new Error("Chrome did not confirm tab mute");
					current = muted;
					if (origin.open && !blank) {
						const navigated = await chrome.tabs.update(tab.id, { url: request.url });
						if (!navigated?.mutedInfo?.muted) throw new Error("Chrome lost tab mute during navigation");
						current = navigated;
					}
				}
				if (!origin.open) throw new Error("Relay disconnected while creating tab");
				const snap = snapshot(current);
				if (!snap) throw new Error("created tab has no id");
				if (!snap.url && current.pendingUrl) snap.url = current.pendingUrl;
				return mute ? { tab: snap, muted: true } : { tab: snap };
			} catch (error) {
				await removeTab(tab.id);
				throw error;
			}
		}
		case "removeTab":
			await removeTab(request.tabId);
			return {};
		case "activateTab":
			await focusTab(request.tabId);
			return {};
		case "navigateTab":
			return { tab: await navigateTab(request.tabId, request.action, request.url, request.timeoutMs) };
		case "group":
			return await enqueueGroupOp(() => groupRelayTabs(request.tabIds, request.title, request.color));
		case "ungroup": {
			const { tabIds } = request;
			if (isNonEmpty(tabIds)) await enqueueGroupOp(() => chrome.tabs.ungroup(tabIds).catch(() => {}));
			return {};
		}
		case "allowDownloads":
			return await allowAutomaticDownloads(request.url);
		case "nameDownloads":
			setDownloadNaming(request.active);
			return {};
		case "nameDownload":
			nameDownload(request.downloadId, request.filename);
			return {};
		case "download":
			return await downloadForTab(request.tabId, request.url);
		case "overlay":
			return await relayOverlay(request.tabId, request.action);
	}
}
