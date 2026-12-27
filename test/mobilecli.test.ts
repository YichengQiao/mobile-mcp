import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, expect } from "@playwright/test";
import { Mobilecli } from "../src/mobilecli";
import { ActionableError } from "../src/robot";

type ExecuteCommandCall = {
	args: string[];
};

function createMockMobilecli(mockResponse: string): { mobilecli: Mobilecli; calls: ExecuteCommandCall[] } {
	const mobilecli = new Mobilecli();
	const calls: ExecuteCommandCall[] = [];

	mobilecli.executeCommand = async function(args: string[]): Promise<string> {
		calls.push({ args });
		return mockResponse;
	};

	return { mobilecli, calls };
}

async function withMobilecliPath(mobilecliPath: string, fn: () => void | Promise<void>): Promise<void> {
	const previous = process.env.MOBILECLI_PATH;
	process.env.MOBILECLI_PATH = mobilecliPath;
	try {
		await fn();
	} finally {
		if (previous === undefined) {
			delete process.env.MOBILECLI_PATH;
		} else {
			process.env.MOBILECLI_PATH = previous;
		}

	}
}

test.describe("mobilecli", () => {

	const mobilecli = new Mobilecli();

	test.describe("crashesGet", () => {

		function createMockCrashes(): { mobilecli: Mobilecli; calls: string[][] } {
			const mobilecli = new Mobilecli();
			const calls: string[][] = [];
			mobilecli.executeCommandBuffer = async function(args: string[]): Promise<Buffer> {
				calls.push(args);
				return Buffer.from(JSON.stringify({ status: "ok", data: {} }));
			};

			return { mobilecli, calls };
		}

		test("should reject an id that mobilecli would parse as an option", async () => {
			const { mobilecli, calls } = createMockCrashes();

			await expect(mobilecli.crashesGet("test-device", "--help")).rejects.toThrow(ActionableError);
			expect(calls).toEqual([]);
		});

		test("should pass an id with spaces and inner hyphens through unchanged", async () => {
			const { mobilecli, calls } = createMockCrashes();
			await mobilecli.crashesGet("test-device", "My App-2026-12-10-101500.ips");

			expect(calls).toEqual([["device", "crashes", "get", "My App-2026-12-10-101500.ips", "--device", "test-device"]]);
		});
	});

	test.describe("getVersion", () => {
		test("should return a version string", async () => {
			const version = await mobilecli.getVersion();
			expect(version.length).toBeGreaterThan(0);
			expect(version).not.toContain("failed");
		});

		test("should return version in correct format", async () => {
			const version = await mobilecli.getVersion();
			// Version should be in format like "0.0.45" or similar
			const versionPattern = /^\d+\.\d+\.\d+/;
			expect(version, `Version "${version}" should match pattern X.Y.Z`).toMatch(versionPattern);
		});

		test("should return failed when MOBILECLI_PATH points to invalid location", async () => {
			await withMobilecliPath("/tmp", async () => {
				const mobilecli = new Mobilecli();
				const version = await mobilecli.getVersion();
				expect(version, `Expected version to include "failed" but got: ${version}`).toContain("failed");
			});
		});

		test("should call executeCommand with --version argument", async () => {
			const { mobilecli, calls } = createMockMobilecli("mobilecli version 1.0.0");
			const version = await mobilecli.getVersion();

			expect(calls.length).toBe(1);
			expect(calls[0].args).toEqual(["--version"]);
			expect(version).toBe("1.0.0");
		});
	});

	test.describe("getMobilecliPath", () => {
		test("should find the binary through mobilewright in a pnpm layout", async () => {
			const platform = process.platform === "win32" ? "windows" : process.platform;
			const arch = process.arch === "arm64" ? "arm64" : "amd64";
			const scopedPackage = `mobilecli-${platform}-${arch}`;
			const binaryName = `${scopedPackage}${process.platform === "win32" ? ".exe" : ""}`;

			const root = realpathSync(mkdtempSync(join(tmpdir(), "mobilecli-pnpm-")));
			const store = join(root, "node_modules", ".pnpm");
			const writeFile = (path: string, content: string) => {
				mkdirSync(dirname(path), { recursive: true });
				writeFileSync(path, content);
			};
			const link = (target: string, path: string) => {
				mkdirSync(dirname(path), { recursive: true });
				symlinkSync(join(store, target), path, "junction");
			};
			const esmPackage = (dir: string, name: string) => {
				writeFile(join(store, dir, "package.json"), JSON.stringify({ name, type: "module", exports: { ".": { default: "./dist/index.js" } } }));
				writeFile(join(store, dir, "dist", "index.js"), "");
			};

			const mcp = "@mobilenext+mobile-mcp@1.0.0/node_modules";
			const mobilewright = "mobilewright@0.0.63/node_modules";
			const driver = "@mobilewright+driver-mobilecli@0.0.63/node_modules";
			const mobilecli = "mobilecli@1.0.17/node_modules";
			const binaryPackage = `@mobilenext+${scopedPackage}@1.0.17/node_modules/@mobilenext/${scopedPackage}`;

			try {
				writeFile(join(store, mcp, "@mobilenext", "mobile-mcp", "lib", "mobilecli.js"), "");
				link(`${mobilewright}/mobilewright`, join(store, mcp, "mobilewright"));
				esmPackage(`${mobilewright}/mobilewright`, "mobilewright");
				link(`${driver}/@mobilewright/driver-mobilecli`, join(store, mobilewright, "@mobilewright", "driver-mobilecli"));
				esmPackage(`${driver}/@mobilewright/driver-mobilecli`, "@mobilewright/driver-mobilecli");
				link(`${mobilecli}/mobilecli`, join(store, driver, "mobilecli"));
				writeFile(join(store, mobilecli, "mobilecli", "package.json"), JSON.stringify({ name: "mobilecli" }));
				link(binaryPackage, join(store, mobilecli, "@mobilenext", scopedPackage));
				writeFile(join(store, binaryPackage, "package.json"), JSON.stringify({ name: `@mobilenext/${scopedPackage}` }));
				writeFile(join(store, binaryPackage, binaryName), "");

				const currentPath = join(store, mcp, "@mobilenext", "mobile-mcp", "lib", "mobilecli.js");
				// an empty MOBILECLI_PATH counts as unset, so a developer's own override cannot win here
				await withMobilecliPath("", () => {
					expect((Mobilecli as any).getMobilecliPath(currentPath)).toBe(join(store, binaryPackage, binaryName));
				});
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});
	});

	test.describe("getDevices", () => {
		const mockDevicesResponse = JSON.stringify({
			status: "ok",
			data: {
				devices: [
					{
						id: "device1",
						name: "Test Device",
						platform: "ios",
						type: "simulator",
						version: "17.0"
					}
				]
			}
		});

		test("should call executeCommand with devices argument when no options", async () => {
			const { mobilecli, calls } = createMockMobilecli(mockDevicesResponse);
			await mobilecli.getDevices();

			expect(calls.length).toBe(1);
			expect(calls[0].args).toEqual(["devices"]);
		});

		test("should call executeCommand with platform filter", async () => {
			const { mobilecli, calls } = createMockMobilecli(mockDevicesResponse);
			await mobilecli.getDevices({ platform: "ios" });

			expect(calls.length).toBe(1);
			expect(calls[0].args).toEqual(["devices", "--platform", "ios"]);
		});

		test("should call executeCommand with type filter", async () => {
			const { mobilecli, calls } = createMockMobilecli(mockDevicesResponse);
			await mobilecli.getDevices({ type: "simulator" });

			expect(calls.length).toBe(1);
			expect(calls[0].args).toEqual(["devices", "--type", "simulator"]);
		});

		test("should call executeCommand with includeOffline flag", async () => {
			const { mobilecli, calls } = createMockMobilecli(mockDevicesResponse);
			await mobilecli.getDevices({ includeOffline: true });

			expect(calls.length).toBe(1);
			expect(calls[0].args).toEqual(["devices", "--include-offline"]);
		});

		test("should call executeCommand with combined options", async () => {
			const { mobilecli, calls } = createMockMobilecli(mockDevicesResponse);
			await mobilecli.getDevices({
				platform: "android",
				type: "emulator",
				includeOffline: true
			});

			expect(calls.length).toBe(1);
			expect(calls[0].args).toEqual(["devices", "--include-offline", "--platform", "android", "--type", "emulator"]);
		});
	});

	test.describe("remoteListDevices", () => {
		test("should call executeCommand with remote list-devices", async () => {
			const { mobilecli, calls } = createMockMobilecli("{}");

			await mobilecli.remoteListDevices();

			expect(calls).toEqual([{ args: ["remote", "list-devices"] }]);
		});
	});

	test.describe("executeCommand", () => {
		test("the event loop runs while a command is pending", async () => {
			await withMobilecliPath(process.execPath, async () => {
				let ticked = false;
				setImmediate(() => { ticked = true; });
				const result = await new Mobilecli().executeCommand(["-e", "setTimeout(() => console.log('done'), 150)"]);
				expect(result).toBe("done");
				expect(ticked).toBe(true);
			});
		});

		test("a timeout keeps the payload private and allows the next call", async () => {
			await withMobilecliPath(process.execPath, async () => {
				const cli = new Mobilecli();
				const stalled = cli.executeCommand(["-e", "process.on('SIGTERM', () => {}); setTimeout(() => {}, 5000)", "private-text"], 500);
				await expect(stalled).rejects.toThrow("mobilecli timed out after 0.5s. Check the device state before retrying.");
				expect(await cli.executeCommand(["-e", "console.log('ready')"])).toBe("ready");
			});
		});

		test("a descendant holding stdout open cannot extend the deadline", async () => {
			test.skip(process.platform === "win32", "POSIX pipe inheritance");
			await withMobilecliPath(process.execPath, async () => {
				const script = "require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 2000)'], { stdio: 'inherit' }).unref()";
				await expect(new Mobilecli().executeCommand(["-e", script], 500)).rejects.toThrow("timed out");
			});
		});

		test("should return output larger than node's default 1MB maxBuffer", async () => {
			// run node itself as the "mobilecli" binary so the test works on every platform
			const outputSize = 2 * 1024 * 1024;
			await withMobilecliPath(process.execPath, async () => {
				const mobilecli = new Mobilecli();
				const output = await mobilecli.executeCommand(["-e", `process.stdout.write("a".repeat(${outputSize}))`]);
				expect(output.length).toBe(outputSize);
			});
		});
	});

	test.describe("agentStatus", () => {
		test("uses the discovery deadline for status and keeps the longer install deadline", async () => {
			const cli = new Mobilecli();
			const calls: [string, number | undefined][] = [];
			cli.executeCommand = async (args, timeoutMs) => {
				calls.push([args[1], timeoutMs]);
				return JSON.stringify({ status: "ok", data: { message: "installed" } });
			};

			await cli.agentStatus("SIM-ID");
			await cli.agentInstall("SIM-ID");
			expect(calls).toEqual([["status", 30000], ["install", 300000]]);
		});

		test("should return fail status when agent is not installed and mobilecli exits non-zero", async () => {
			const mobilecli = new Mobilecli();
			const notInstalledResponse = JSON.stringify({ status: "fail", data: { message: "Agent is not installed on the device" } });
			mobilecli.executeCommand = async function(): Promise<string> {
				throw Object.assign(new Error("Command failed"), { status: 1, stdout: notInstalledResponse });
			};

			const status = await mobilecli.agentStatus("SIM-ID");

			expect(status.status).toBe("fail");
		});
	});
});
