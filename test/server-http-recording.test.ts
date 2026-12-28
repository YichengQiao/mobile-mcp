import { expect, test } from "@playwright/test";
import { ChildProcess, spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { createMcpHandler } from "@modelcontextprotocol/server";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createHttpServerFactory } from "../src/server";
import { Mobilecli } from "../src/mobilecli";

const DEVICE_ID = "emulator-5554";

const createConnectedClient = async (factory: ReturnType<typeof createHttpServerFactory>) => {
	const server = factory();
	const client = new Client({ name: "recording-test", version: "1.0.0" });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	await client.connect(clientTransport);
	clients.push(client);
	return client;
};

const callTool = async (client: Client, name: string, args: Record<string, unknown>): Promise<string> => {
	const result: any = await client.callTool({ name, arguments: args });
	return result.content[0].text;
};

const original = {
	getVersion: Mobilecli.prototype.getVersion,
	getDevices: Mobilecli.prototype.getDevices,
	spawnCommand: Mobilecli.prototype.spawnCommand,
};

// Two minimal MP4 boxes stand in for the file produced by mobilecli.
const recording = Buffer.from("000000096d6f6f7658000000096d64617458", "hex");
const clients: Client[] = [];
const children: ChildProcess[] = [];
let ready: Promise<unknown>;
let outputDir: string;
let savedTelemetryEnv: string | undefined;

test.beforeEach(() => {
	outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "http-recording-"));
	savedTelemetryEnv = process.env.MOBILEMCP_DISABLE_TELEMETRY;
	process.env.MOBILEMCP_DISABLE_TELEMETRY = "1";

	Mobilecli.prototype.getVersion = () => "mobilecli version 0.0.0";
	Mobilecli.prototype.getDevices = () => ({
		status: "ok",
		data: {
			devices: [DEVICE_ID, "emulator-5556"].map(id => ({ id, name: "Pixel", platform: "android", type: "emulator", version: "16", state: "online" })),
		},
	});

	// a long-running stand-in for "mobilecli screenrecord" that exits on SIGINT
	Mobilecli.prototype.spawnCommand = args => {
		fs.writeFileSync(args[args.indexOf("--output") + 1], recording);
		// On POSIX the CLI handles SIGINT and exits successfully after saving.
		const child = spawn(process.execPath, ["-e", `
			process.once("SIGINT", () => process.exit(0));
			process.send("ready");
			setTimeout(() => process.exit(1), 60000);
		`], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
		ready = once(child, "message");
		children.push(child);
		return child;
	};
});

test.afterEach(async () => {
	// a failed assertion or stop call must not leave the stand-in running
	for (const child of children.splice(0)) {
		if (child.exitCode === null && child.signalCode === null) {
			child.kill("SIGKILL");
		}
	}

	Object.assign(Mobilecli.prototype, original);
	await Promise.all(clients.splice(0).map(client => client.close()));
	fs.rmSync(outputDir, { recursive: true, force: true });
	if (savedTelemetryEnv === undefined) {
		delete process.env.MOBILEMCP_DISABLE_TELEMETRY;
	} else {
		process.env.MOBILEMCP_DISABLE_TELEMETRY = savedTelemetryEnv;
	}
});

test("stops a recording that was started from another server instance", async () => {
	// --listen mode creates a new server for every http request
	const listener = createHttpServerFactory();
	const startClient = await createConnectedClient(listener);
	const stopClient = await createConnectedClient(listener);
	const other = await createConnectedClient(createHttpServerFactory());
	const output = path.join(outputDir, "capture.mp4");

	const started = await callTool(startClient, "mobile_start_screen_recording", { device: DEVICE_ID, output });
	expect(started).toContain(output);
	const recordingChild = children[children.length - 1];
	await ready;

	const unrelated = await callTool(other, "mobile_stop_screen_recording", { device: DEVICE_ID });
	expect(unrelated).toContain("No active recording found");

	const stopped = await callTool(stopClient, "mobile_stop_screen_recording", { device: DEVICE_ID });
	expect(stopped).not.toContain("No active recording found");
	expect(stopped).toContain("Recording stopped. File:");
	expect(stopped).toContain(output);
	expect(fs.readFileSync(output)).toEqual(recording);
	// stop must end the recording process, not only forget it
	expect(recordingChild.exitCode !== null || recordingChild.signalCode !== null).toBe(true);

	const again = await callTool(stopClient, "mobile_stop_screen_recording", { device: DEVICE_ID });
	expect(again).toContain("No active recording found");
});

test("separate HTTP requests reserve both the device and the output until stop finishes", async () => {
	const handler = createMcpHandler(createHttpServerFactory());
	const call = async (name: string, args: object) => {
		const res = await handler.fetch(new Request("http://localhost/mcp", {
			method: "POST",
			headers: { "Content-Type": "application/json", "Accept": "application/json, text/event-stream" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
		}));
		expect(res.status).toBe(200);
		return res.text();
	};

	const other = "emulator-5556";
	const output = path.join(outputDir, "capture.mp4");
	const another = path.join(outputDir, "other.mp4");
	const start = (device: string, file: string) => call("mobile_start_screen_recording", { device, output: file });
	const stop = (device: string) => call("mobile_stop_screen_recording", { device });
	const first = new EventEmitter();
	const stopping = once(first, "exit");
	let spawned = 0;
	Mobilecli.prototype.spawnCommand = args => {
		const child = spawned++ === 0 ? first : new EventEmitter();
		fs.writeFileSync(args[args.indexOf("--output") + 1], recording);
		return Object.assign(child, {
			kill: () => {
				child.emit("exit", 0);
				if (child !== first) {
					child.emit("close", 0);
				}
				return true;
			},
		}) as ChildProcess;
	};

	expect(await start(DEVICE_ID, output)).toContain("Screen recording started");
	const pending = stop(DEVICE_ID);
	// A missing cross-request recording would return immediately without an exit.
	expect(await Promise.race([stopping, pending])).toEqual([0]);
	try {
		expect(await start(DEVICE_ID, another)).toContain("still stopping");
		expect(await start(other, output)).toContain("still using");
		expect(await start(other, another)).toContain("Screen recording started");
		expect(await stop(other)).toContain("Recording stopped. File:");
		expect(fs.readFileSync(another)).toEqual(recording);
		expect(fs.existsSync(output)).toBe(false);
	} finally {
		first.emit("close", 0);
	}
	expect(await pending).toContain("Recording stopped. File:");
	expect(fs.readFileSync(output)).toEqual(recording);
	expect(await start(DEVICE_ID, output)).toContain("Screen recording started");
	expect(await stop(DEVICE_ID)).toContain("Recording stopped. File:");
	expect(spawned).toBe(3);
});
