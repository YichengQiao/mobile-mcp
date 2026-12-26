import { expect, test } from "@playwright/test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { Mobilecli } from "../src/mobilecli";
import { createMcpServer } from "../src/server";

// no device is attached under this id, so a call that passes argument checks fails on the device lookup
const MISSING_DEVICE = "no-such-device";

const createConnectedClient = async (): Promise<Client> => {
	process.env.MOBILEMCP_DISABLE_TELEMETRY = "1";
	const server = createMcpServer();
	const client = new Client({ name: "swipe-test", version: "1.0.0" });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	await client.connect(clientTransport);
	return client;
};

const swipe = async (args: Record<string, unknown>): Promise<string> => {
	const client = await createConnectedClient();
	const result: any = await client.callTool({ name: "mobile_swipe_on_screen", arguments: { device: MISSING_DEVICE, direction: "up", ...args } });
	return result.content[0].text;
};

const reachedTheDeviceLookup = (text: string): boolean => text.includes(`Device "${MISSING_DEVICE}" not found`);

test("rejects a swipe that gives x without y", async () => {
	const text = await swipe({ x: 100 });

	expect(text).toContain("Provide both x and y");
	expect(reachedTheDeviceLookup(text)).toBe(false);
});

test("rejects a swipe that gives y without x", async () => {
	const text = await swipe({ y: 620 });

	expect(text).toContain("Provide both x and y");
	expect(reachedTheDeviceLookup(text)).toBe(false);
});

test("accepts a swipe that gives both x and y", async () => {
	expect(reachedTheDeviceLookup(await swipe({ x: 100, y: 620 }))).toBe(true);
});

test("accepts a swipe that gives neither x nor y", async () => {
	expect(reachedTheDeviceLookup(await swipe({}))).toBe(true);
});

test("honors the requested distance around the screen center", async () => {
	const execute = Mobilecli.prototype.executeCommand;
	const swipes: string[] = [];
	const info = { platform: "android", type: "real", screenSize: { width: 720, height: 1520 } };
	Mobilecli.prototype.executeCommand = args => {
		switch (args[0]) {
			case "--version": return "mobilecli version 1.0.29";
			case "devices": return JSON.stringify({ status: "ok", data: { devices: [{ id: "phone", platform: "android", type: "real" }] } });
			case "device": return JSON.stringify({ data: { device: info, orientation: "landscape" } });
			case "io":
				expect(args[1]).toBe("swipe");
				swipes.push(args[2]);
				return "";
			default: throw new Error(`Unexpected command: ${args.join(" ")}`);
		}
	};

	const env = process.env;
	process.env = { ...env, MOBILEMCP_LEGACY_ROBOT: "0" };
	let client: Client | undefined;
	try {
		client = await createConnectedClient();
		const call = (direction: string, args: Record<string, unknown> = {}) => client!.callTool({
			name: "mobile_swipe_on_screen", arguments: { device: "phone", direction, ...args }
		});
		await call("left", { distance: 60 });
		await call("up", { distance: 121 });
		await call("right", { distance: "75" });
		await call("down", { distance: 1 });
		await call("down", { distance: 89.6 });
		await call("left");
		await call("left", { x: 360, y: 760, distance: 60 });
		expect(swipes).toEqual([
			"390,760,330,760",
			"360,820,360,699",
			"322,760,397,760",
			"360,759,360,760",
			"360,715,360,805",
			"560,760,160,760",
			"360,760,300,760",
		]);
		expect((await call("right", { distance: 720 })).isError).toBe(true);
		info.screenSize.width = 0;
		expect((await call("up", { distance: 100 })).isError).toBe(true);
		expect(swipes).toHaveLength(7);

		// The requested distance fits only in the foreground app's landscape orientation.
		info.platform = "ios";
		info.screenSize = { width: 393, height: 852 };
		await call("left", { distance: 600 });
		expect(swipes[7]).toBe("726,196,126,196");
		expect((await call("down", { distance: 393 })).isError).toBe(true);
		expect(swipes).toHaveLength(8);
	} finally {
		Mobilecli.prototype.executeCommand = execute;
		process.env = env;
		await client?.close();
	}
});
