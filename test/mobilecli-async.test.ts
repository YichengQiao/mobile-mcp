import { test, expect } from "@playwright/test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { Mobilecli, MobilecliTimeoutError } from "../src/mobilecli";
import { createMcpServer } from "../src/server";

const withPendingLookup = async (run: (client: Client, started: Promise<void>, release: () => void, calls: string[]) => Promise<void>, fail = false) => {
	const previous = Mobilecli.prototype.executeCommand;
	const server = createMcpServer();
	const client = new Client({ name: "lookup-test", version: "1" });
	const [ct, st] = InMemoryTransport.createLinkedPair();
	let release!: () => void;
	let started!: () => void;
	const firstLookup = new Promise<void>(resolve => { started = resolve; });
	const stalled = new Promise<void>(resolve => { release = resolve; });
	const calls: string[] = [];
	Mobilecli.prototype.executeCommand = async args => {
		calls.push(args[0]);
		if (args[0] === "--version") {
			return "mobilecli version 1.0.29";
		}

		if (args[0] === "devices") {
			if (calls.filter(command => command === "devices").length === 1) {
				started();
				await stalled;
				if (fail) {
					throw new MobilecliTimeoutError(30000);
				}
			}

			const devices = ["a", "b"].map(id => ({ id, platform: "android", state: "online" }));
			return JSON.stringify({ status: "ok", data: { devices } });
		}

		if (args[0] === "device" && args[1] === "info") {
			return JSON.stringify({ data: { device: { screenSize: { width: 720, height: 1520 } } } });
		}

		throw new Error("Unexpected command");
	};

	try {
		await server.connect(st);
		await client.connect(ct);
		await run(client, firstLookup, release, calls);
	} finally {
		release();
		Mobilecli.prototype.executeCommand = previous;
		await client.close();
		await server.close();
	}
};

test("share a pending lookup per device and retry it after failure", async () => {
	await withPendingLookup(async (client, firstLookup, release, calls) => {
		const size = (device: string) => client.callTool({ name: "mobile_get_screen_size", arguments: { device } });
		const first = size("a");
		await firstLookup;
		const second = size("a");
		const other = await size("b");
		expect(other.content).toEqual([{ type: "text", text: "Screen size is 720x1520 pixels" }]);
		expect(calls.filter(command => command === "devices").length).toBe(2);
		release();
		for (const result of await Promise.all([first, second])) {
			expect(result.isError).toBe(true);
			expect(result.content).toEqual([{ type: "text", text: "mobilecli timed out after 30s. Check the device state before retrying." }]);
		}

		expect((await size("a")).content).toEqual(other.content);
		expect(calls.filter(command => command === "devices").length).toBe(3);
	}, true);
});

test("cancelling a tap during discovery leaves the other caller active", async () => {
	await withPendingLookup(async (client, firstLookup, release, calls) => {
		const controller = new AbortController();
		const tap = client.callTool({
			name: "mobile_click_on_screen_at_coordinates", arguments: { device: "a", x: 12, y: 34 },
		}, { signal: controller.signal });
		await firstLookup;
		const size = client.callTool({ name: "mobile_get_screen_size", arguments: { device: "a" } });
		await client.ping();
		controller.abort();
		await expect(tap).rejects.toThrow();
		await client.ping();
		release();
		expect((await size).content).toEqual([{ type: "text", text: "Screen size is 720x1520 pixels" }]);
		expect(calls).toEqual(["--version", "devices", "device"]);
	});
});
