import { test, expect } from "@playwright/test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { Mobilecli, MobilecliTimeoutError } from "../src/mobilecli";
import { createMcpServer } from "../src/server";

test("share a pending lookup per device and retry it after failure", async () => {
	const previous = Mobilecli.prototype.executeCommand;
	const server = createMcpServer();
	const client = new Client({ name: "lookup-test", version: "1" });
	const [ct, st] = InMemoryTransport.createLinkedPair();
	let release!: () => void;
	let started!: () => void;
	const firstLookup = new Promise<void>(resolve => { started = resolve; });
	const stalled = new Promise<void>(resolve => { release = resolve; });
	let lookups = 0;
	Mobilecli.prototype.executeCommand = async args => {
		if (args[0] === "--version") {
			return "mobilecli version 1.0.29";
		}

		if (args[0] === "devices") {
			if (++lookups === 1) {
				started();
				await stalled;
				throw new MobilecliTimeoutError(30000);
			}

			const devices = ["a", "b"].map(id => ({ id, platform: "android", state: "online" }));
			return JSON.stringify({ status: "ok", data: { devices } });
		}

		if (args[0] === "device" && args[1] === "info") {
			return JSON.stringify({ data: { device: { screenSize: { width: 720, height: 1520 } } } });
		}

		throw new Error("Unexpected command");
	};

	const size = (device: string) => client.callTool({ name: "mobile_get_screen_size", arguments: { device } });

	try {
		await server.connect(st);
		await client.connect(ct);
		const first = size("a");
		await firstLookup;
		const second = size("a");
		const other = await size("b");
		expect(other.content).toEqual([{ type: "text", text: "Screen size is 720x1520 pixels" }]);
		expect(lookups).toBe(2);
		release();
		for (const result of await Promise.all([first, second])) {
			expect(result.isError).toBe(true);
			expect(result.content).toEqual([{ type: "text", text: "mobilecli timed out after 30s. Check the device state before retrying." }]);
		}

		expect((await size("a")).content).toEqual(other.content);
		expect(lookups).toBe(3);
	} finally {
		release();
		Mobilecli.prototype.executeCommand = previous;
		await client.close();
		await server.close();
	}
});
