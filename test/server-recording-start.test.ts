import { expect, test } from "@playwright/test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Mobilecli } from "../src/mobilecli";
import { createMcpServer } from "../src/server";

test("reserves the device while recording starts and releases it after failure", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pending-recording-"));
	const execute = Mobilecli.prototype.executeCommand;
	const record = Mobilecli.prototype.startScreenRecording;
	const startup = new EventEmitter();
	let attempts = 0;
	Mobilecli.prototype.executeCommand = args => args[0] === "--version" ? "mobilecli version 1.0.29"
		: JSON.stringify({ status: "ok", data: { devices: ["one", "two"].map(id => ({ id, platform: "android", type: "emulator" })) } });
	Mobilecli.prototype.startScreenRecording = async () => {
		if (++attempts === 1) {
			startup.emit("starting");
			await once(startup, "fail");
			throw new Error("recorder unavailable");
		}
		return new ChildProcess();
	};

	const server = createMcpServer();
	const client = new Client({ name: "recording-test", version: "1.0" });
	const [ct, st] = InMemoryTransport.createLinkedPair();
	const start = (device: string, file: string) => client.callTool({
		name: "mobile_start_screen_recording", arguments: { device, output: path.join(dir, file) }
	});
	try {
		await server.connect(st);
		await client.connect(ct);
		const entered = once(startup, "starting");
		const first = start("one", "first.mp4");
		await entered;
		const duplicate = await start("one", "second.mp4");
		const other = await start("two", "other.mp4");
		startup.emit("fail");
		expect(other.isError).toBeFalsy();
		expect((await first).isError).toBe(true);
		expect(duplicate.content).toEqual([expect.objectContaining({ text: expect.stringContaining("already starting") })]);
		expect(attempts).toBe(2);
		expect((await start("one", "first.mp4")).isError).toBeFalsy();
		expect(attempts).toBe(3);
	} finally {
		startup.emit("fail");
		Mobilecli.prototype.executeCommand = execute;
		Mobilecli.prototype.startScreenRecording = record;
		await client.close();
		await server.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
