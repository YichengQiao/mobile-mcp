import { mkdtempSync, readFileSync, rmSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MobileDevice } from "../src/mobile-device";
import { test, expect } from "@playwright/test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { commandSignal, Mobilecli, MobilecliTimeoutError } from "../src/mobilecli";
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

test("aborting one HTTP request leaves a concurrent request with the same JSON-RPC id active", async () => {
	const handler = createMcpHandler(() => createMcpServer());
	// Match toNodeHandler(req, res, req.body). Without parsedBody the SDK
	// clones the Request before routing and tests a different abort path.
	const list = (signal?: AbortSignal) => {
		const parsedBody = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "mobile_list_available_devices", arguments: {} } };
		const request = new Request("http://localhost/mcp", {
			method: "POST",
			headers: { "Content-Type": "application/json", "Accept": "application/json, text/event-stream" },
			body: JSON.stringify(parsedBody),
			signal,
		});

		return handler.fetch(request, { parsedBody });
	};

	const previous = Mobilecli.prototype.executeCommand;
	const signals: AbortSignal[] = [];
	let release!: () => void;
	const pending = new Promise<void>(resolve => { release = resolve; });
	Mobilecli.prototype.executeCommand = async args => {
		if (args[0] === "--version") {
			return "mobilecli version 1.0.29";
		}

		const signal = commandSignal.getStore();
		if (!signal) {
			throw new Error("Missing request signal");
		}

		signals.push(signal);
		await pending;
		signal.throwIfAborted();
		return JSON.stringify({ status: "ok", data: { devices: [{ id: "still-online", platform: "android", state: "online" }] } });
	};

	try {
		const controller = new AbortController();
		// The transport can close the first response without a result.
		const first = Promise.allSettled([list(controller.signal).then(response => response.text())]);
		await expect.poll(() => signals.length).toBe(1);
		const second = list();
		await expect.poll(() => signals.length).toBe(2);
		controller.abort();
		await expect.poll(() => signals.map(signal => signal.aborted)).toEqual([true, false]);
		release();
		const response = await second;
		expect(response.status).toBe(200);
		expect(await response.text()).toContain("still-online");
		await first;
	} finally {
		release();
		Mobilecli.prototype.executeCommand = previous;
	}
});

test("a cancelled screenshot cannot overwrite a later save to the same file", async () => {
	await withPendingLookup(async (client, _lookup, releaseLookup) => {
		releaseLookup();
		const dir = mkdtempSync(join(tmpdir(), "screenshot-save-"));
		const saveTo = join(dir, "screen.png");
		const original = MobileDevice.prototype.getScreenshot;
		let started!: () => void;
		let finish!: () => void;
		const pending = new Promise<void>(resolve => { started = resolve; });
		const capture = new Promise<void>(resolve => { finish = resolve; });
		let first = true;
		MobileDevice.prototype.getScreenshot = async () => {
			if (first) {
				first = false;
				started();
				// A backend can still deliver a frame after the client has cancelled.
				await capture;
				return Buffer.from("older");
			}

			return Buffer.from("newer");
		};

		try {
			const controller = new AbortController();
			const request = { name: "mobile_save_screenshot", arguments: { device: "a", saveTo } };
			const older = client.callTool(request, { signal: controller.signal });
			await pending;
			controller.abort();
			await expect(older).rejects.toThrow();

			const newer = await client.callTool(request);
			expect(newer.isError).toBeFalsy();
			expect(readFileSync(saveTo, "utf8")).toBe("newer");
			finish();
			await client.ping();
			expect(readFileSync(saveTo, "utf8")).toBe("newer");
		} finally {
			finish();
			MobileDevice.prototype.getScreenshot = original;
			rmSync(saveTo, { force: true });
			rmdirSync(dir);
		}
	});
});
