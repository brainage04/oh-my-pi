export async function createTaskTab(url: string | undefined): Promise<chrome.tabs.Tab> {
	return await chrome.tabs.create({ url, active: false });
}

export function installTaskWindowCleanup(): void {}
