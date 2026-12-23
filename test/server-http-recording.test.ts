import { expect, test } from "@playwright/test";
import { ChildProcess, spawn } from "node:child_process";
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
			devices: [{ id: DEVICE_ID, name: "Pixel", platform: "android", type: "emulator", version: "16", state: "online" }],
		},
	});

	// a long-running stand-in for "mobilecli screenrecord" that exits on SIGINT
	Mobilecli.prototype.spawnCommand = args => {
		fs.writeFileSync(args[args.indexOf("--output") + 1], recording);
		const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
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
