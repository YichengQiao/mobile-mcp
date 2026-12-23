import { expect, test } from "@playwright/test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { createMcpServer } from "../src/server";
import { Mobilecli } from "../src/mobilecli";
import { MobileDevice } from "../src/mobile-device";

test("reports the absolute files written for relative saveTo and output paths", async ({}, testInfo) => {
	const device = "output-test";
	const dir = fs.realpathSync.native(testInfo.outputPath());
	const relative = (file: string) => path.relative(process.cwd(), path.join(dir, file));
	const cli = Mobilecli.prototype;
	const { executeCommand, executeCommandBuffer, spawnCommand } = cli;
	const { getLogs } = MobileDevice.prototype;
	const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
	const video = Buffer.from("\x00\x00\x00\x09moovX\x00\x00\x00\x09mdatX");
	process.env.MOBILEMCP_DISABLE_TELEMETRY = "1";
	const client = new Client({ name: "output-path-test", version: "1" });
	const call = async (name: string, args = {}) => {
		const result: any = await client.callTool({ name, arguments: { device, ...args } });
		expect(result.isError).toBeFalsy();
		return result.content[0].text;
	};

	try {
		cli.executeCommand = args => args[0] === "--version" ? "mobilecli version 1.0.29"
			: JSON.stringify({ status: "ok", data: { devices: [{ id: device, platform: "android", type: "emulator" }] } });
		cli.executeCommandBuffer = () => png;
		MobileDevice.prototype.getLogs = async () => "one line";
		cli.spawnCommand = args => {
			fs.writeFileSync(args[args.indexOf("--output") + 1], video);
			const child = new EventEmitter() as ChildProcess;
			child.kill = () => {
				setImmediate(() => {
					Object.assign(child, { exitCode: 0 });
					child.emit("exit", 0);
					child.emit("close", 0);
				});
				return true;
			};
			return child;
		};

		const [c, s] = InMemoryTransport.createLinkedPair();
		await createMcpServer().connect(s);
		await client.connect(c);
		const screenshot = await call("mobile_save_screenshot", { saveTo: relative("shot.png") });
		const logs = await call("mobile_get_device_logs", { saveTo: relative("device.log") });
		const start = await call("mobile_start_screen_recording", { output: relative("capture.mp4") });
		const stop = await call("mobile_stop_screen_recording");

		expect.soft(screenshot).toContain(path.join(dir, "shot.png"));
		expect.soft(logs).toContain(path.join(dir, "device.log"));
		expect.soft(start).toContain(path.join(dir, "capture.mp4"));
		expect.soft(stop).toContain(`Recording stopped. File: ${path.join(dir, "capture.mp4")}`);
		expect(fs.readFileSync(path.join(dir, "shot.png"))).toEqual(png);
		expect(fs.readFileSync(path.join(dir, "device.log"), "utf8")).toBe("one line\n");
		expect(fs.readFileSync(path.join(dir, "capture.mp4"))).toEqual(video);
	} finally {
		Object.assign(cli, { executeCommand, executeCommandBuffer, spawnCommand });
		MobileDevice.prototype.getLogs = getLogs;
		await client.close();
	}
});
