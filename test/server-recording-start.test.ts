import { expect, test } from "@playwright/test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Mobilecli } from "../src/mobilecli";
import { createMcpServer } from "../src/server";

test("reserves the device while recording starts and releases it after failure", async () => {
	const tmpdir = os.tmpdir;
	const dir = fs.mkdtempSync(path.join(tmpdir(), "pending-recording-"));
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
		os.tmpdir = () => dir;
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
		os.tmpdir = tmpdir;
		startup.emit("fail");
		Mobilecli.prototype.executeCommand = execute;
		Mobilecli.prototype.startScreenRecording = record;
		await client.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

for (const batch of [false, true]) {
	test(`cancelling a pending ${batch ? "batch" : "direct"} start releases the recorder for retry`, async () => {
		const execute = Mobilecli.prototype.executeCommand;
		const spawn = Mobilecli.prototype.spawnCommand;
		const tmpdir = os.tmpdir;
		const dir = fs.mkdtempSync(path.join(tmpdir(), "recording-retry-"));
		const output = path.join(dir, "out.mp4");
		fs.writeFileSync(output, "previous");
		const child = new ChildProcess();
		const retry = new ChildProcess();
		const started = new EventEmitter();
		const commands: string[] = [];
		Mobilecli.prototype.executeCommand = args => {
			commands.push(args[0]);
			return args[0] === "--version" ? "mobilecli version 1.0.30"
				: JSON.stringify({ status: "ok", data: { devices: [{ id: "one", platform: "android", type: "emulator" }] } });
		};
		const files: string[] = [];
		Mobilecli.prototype.spawnCommand = args => {
			files.push(args[args.indexOf("--output") + 1]);
			const recorder = files.length === 1 ? child : retry;
			Object.assign(recorder, { stdout: new PassThrough(), stderr: new PassThrough() });
			recorder.kill = signal => {
				recorder.emit("exit", null, signal);
				return true;
			};
			started.emit("spawn");
			return recorder;
		};

		const server = createMcpServer();
		const client = new Client({ name: "cancel-start", version: "1.0" });
		const [ct, st] = InMemoryTransport.createLinkedPair();
		const start = { name: "mobile_start_screen_recording", arguments: { device: "one", output } };
		const steps = [start, { name: "mobile_list_available_devices", arguments: {} }];
		const request = batch ? { name: "mobile_batch_commands", arguments: { device: "one", steps, stopOnError: false } } : start;
		try {
			os.tmpdir = () => dir;
			await server.connect(st);
			await client.connect(ct);
			const controller = new AbortController();
			const pending = once(started, "spawn");
			const call = client.callTool(request, { signal: controller.signal });
			await pending;
			const signals: string[] = [];
			child.on("exit", (_code, signal) => signals.push(signal));
			controller.abort();
			await expect(call).rejects.toThrow();
			await client.ping();
			expect(signals).toEqual(["SIGINT"]);
			expect(commands).toEqual(["--version", "devices"]);
			expect(fs.readFileSync(output, "utf8")).toBe("previous");
			const next = once(started, "spawn");
			const result = client.callTool(start);
			await next;
			retry.stderr!.emit("data", Buffer.from("Screen recording has started\n"));
			expect((await result).content).toMatchObject([{ text: expect.stringContaining("Screen recording started") }]);
			// The daemon can finish writing the cancelled capture after a retry.
			fs.writeFileSync(files[1], "retry");
			retry.emit("exit", 0);
			retry.emit("close", 0);
			expect(fs.readFileSync(output, "utf8")).toBe("retry");
			fs.writeFileSync(files[0], "late");
			child.emit("close", null);
			expect(fs.readFileSync(output, "utf8")).toBe("retry");
		} finally {
			os.tmpdir = tmpdir;
			child.emit("exit", 1);
			retry.emit("exit", 0);
			Mobilecli.prototype.executeCommand = execute;
			Mobilecli.prototype.spawnCommand = spawn;
			await client.close();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
}
