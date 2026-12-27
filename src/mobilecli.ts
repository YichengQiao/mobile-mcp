import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, sep } from "node:path";
import { execFile, spawn, ChildProcess } from "node:child_process";
import { ActionableError } from "./robot";

export interface MobilecliCrashEntry {
	processName: string;
	timestamp: string;
	id: string;
}

export interface MobilecliCrashesListResponse {
	status: "ok";
	data: MobilecliCrashEntry[];
}

export interface MobilecliCrashGetResponse {
	status: "ok";
	data: {
		content: string;
		id: string;
	};
}

export interface MobilecliAgentStatusResponse {
	status: "ok" | "fail";
	data: {
		message: string;
	};
}

export interface MobilecliDevicesOptions {
	includeOffline?: boolean;
	platform?: "ios" | "android";
	type?: "real" | "emulator" | "simulator";
}

export interface MobilecliRemoteAllocateOptions {
	platform: "ios" | "android";
	name?: string;
	version?: string[];
	type?: "real";
	wait?: boolean;
	timeoutSeconds?: number;
}

export interface MobilecliDeviceProvider {
	type: string; // e.g. "mobilefleet" for remote devices
	allocationId?: string;
}

export interface MobilecliDevice {
	id: string;
	name: string;
	platform: "android" | "ios";
	type: "real" | "emulator" | "simulator";
	version: string;
	state: "online" | "offline";
	provider?: MobilecliDeviceProvider;
}

export interface MobilecliDevicesResponse {
	status: "ok";
	data: {
		devices: MobilecliDevice[];
	};
}

const READ_TIMEOUT_MS = 30000;
const COMMAND_TIMEOUT_MS = 180000;
export const INSTALL_TIMEOUT_MS = 300000;

// A cached MobileDevice can serve concurrent tools. Never store a caller's
// cancellation signal on the shared device or its Mobilecli instance.
export const commandSignal = new AsyncLocalStorage<AbortSignal>();

export class MobilecliTimeoutError extends ActionableError {
	constructor(timeoutMs: number) {
		super(`mobilecli timed out after ${timeoutMs / 1000}s. Check the device state before retrying.`);
	}
}

const MAX_BUFFER_SIZE = 1024 * 1024 * 8;
const DEFAULT_ALLOCATE_TIMEOUT_SECONDS = 900; // matches mobilecli's own "remote allocate --wait" default

export class Mobilecli {
	private path: string | null = null;

	constructor() { }

	private getPath(): string {
		if (!this.path) {
			this.path = Mobilecli.getMobilecliPath();
		}
		return this.path;
	}

	public async executeCommand(args: string[], timeoutMs = COMMAND_TIMEOUT_MS): Promise<string> {
		const output = await this.executeCommandBuffer(args, timeoutMs);
		return output.toString("utf8").trim();
	}

	public spawnCommand(args: string[], captureOutput = false): ChildProcess {
		commandSignal.getStore()?.throwIfAborted();
		const binaryPath = this.getPath();
		return spawn(binaryPath, args, {
			stdio: ["ignore", captureOutput ? "pipe" : "ignore", captureOutput ? "pipe" : "ignore"],
		});
	}

	public executeCommandBuffer(args: string[], timeoutMs = READ_TIMEOUT_MS): Promise<Buffer> {
		return new Promise((resolve, reject) => {
			const signal = commandSignal.getStore();
			signal?.throwIfAborted();
			const child = execFile(this.getPath(), args, {
				encoding: "buffer",
				maxBuffer: MAX_BUFFER_SIZE,
				windowsHide: true,
			}, (error, stdout) => {
				cleanup();
				if (error) {
					// agent status can return usable JSON with a non-zero exit code.
					reject(Object.assign(error, { stdout }));
				} else {
					resolve(stdout);
				}
			});
			child.stdin?.end();

			// A child can handle SIGTERM for another minute, or exit while a
			// descendant holds its output pipes. Neither should delay the caller.
			const stop = (reason: unknown) => {
				cleanup();
				reject(reason);
				child.stdout?.destroy();
				child.stderr?.destroy();
				if (child.exitCode !== null || child.signalCode !== null) {
					return;
				}

				child.kill("SIGTERM");
				const force = setTimeout(() => child.kill("SIGKILL"), 1000);
				force.unref();
				child.once("exit", () => clearTimeout(force));
			};

			const onAbort = () => stop(signal?.reason);
			const deadline = setTimeout(() => stop(new MobilecliTimeoutError(timeoutMs)), timeoutMs);
			const cleanup = () => {
				clearTimeout(deadline);
				signal?.removeEventListener("abort", onAbort);
			};
			signal?.addEventListener("abort", onAbort, { once: true });
		});
	}

	private static getMobilecliPath(currentPath: string = __filename): string {
		if (process.env.MOBILECLI_PATH) {
			return process.env.MOBILECLI_PATH;
		}

		const platform = process.platform;
		const arch = process.arch;

		const normalizedPlatform = platform === "win32" ? "windows" : platform;
		const normalizedArch = arch === "arm64" ? "arm64" : "amd64";
		const ext = platform === "win32" ? ".exe" : "";
		const scopedPackage = `mobilecli-${normalizedPlatform}-${normalizedArch}`;
		const binaryName = `${scopedPackage}${ext}`;

		const resolvedPath = Mobilecli.resolveFromDependencies(currentPath, scopedPackage, binaryName);
		if (resolvedPath) {
			return resolvedPath;
		}

		const nodeModulesRoots: string[] = [];

		// Check if mobile-mcp is installed as a package
		const pathParts = currentPath.split(sep);
		const lastNodeModulesIndex = pathParts.lastIndexOf("node_modules");

		if (lastNodeModulesIndex !== -1) {
			// We're inside node_modules, go to the last node_modules in the path
			nodeModulesRoots.push(pathParts.slice(0, lastNodeModulesIndex + 1).join(sep));
		}

		// Not in node_modules, look one directory up from current script
		nodeModulesRoots.push(join(dirname(dirname(currentPath)), "node_modules"));

		for (const root of nodeModulesRoots) {
			// mobilecli <= 1.0.6 shipped the binary in its own bin directory
			const legacyPath = join(root, "mobilecli", "bin", binaryName);
			if (existsSync(legacyPath)) {
				return legacyPath;
			}

			// mobilecli >= 1.0.7 ships per-platform binaries in scoped packages
			const scopedPath = join(root, "@mobilenext", scopedPackage, binaryName);
			if (existsSync(scopedPath)) {
				return scopedPath;
			}

		}

		throw new Error(`Could not find mobilecli binary for platform: ${platform}`);
	}

	// mobilecli comes in through mobilewright -> @mobilewright/driver-mobilecli, so with
	// an isolated layout (pnpm) it is not next to us in node_modules. Walk the same
	// dependency chain node would. mobilewright and the driver do not export their
	// package.json, so resolve their entry points instead.
	private static resolveFromDependencies(currentPath: string, scopedPackage: string, binaryName: string): string | null {
		try {
			const mobilewright = createRequire(currentPath).resolve("mobilewright");
			const driver = createRequire(mobilewright).resolve("@mobilewright/driver-mobilecli");
			const mobilecli = createRequire(driver).resolve("mobilecli/package.json");
			const platformPackage = createRequire(mobilecli).resolve(`@mobilenext/${scopedPackage}/package.json`);
			const binaryPath = join(dirname(platformPackage), binaryName);
			if (existsSync(binaryPath)) {
				return binaryPath;
			}
		} catch {
			// fall back to looking in node_modules directly
		}

		return null;
	}

	async getVersion(): Promise<string> {
		try {
			const output = await this.executeCommand(["--version"], READ_TIMEOUT_MS);
			if (output.startsWith("mobilecli version ")) {
				return output.substring("mobilecli version ".length);
			}

			return "failed";
		} catch (error: any) {
			if (error instanceof MobilecliTimeoutError) {
				throw error;
			}

			return "failed " + error.message;
		}
	}

	spawnRemoteLogin(): ChildProcess {
		commandSignal.getStore()?.throwIfAborted();
		const binaryPath = this.getPath();
		return spawn(binaryPath, ["auth", "login", "--provider", "mobilenext"], {
			stdio: ["ignore", "pipe", "pipe"],
		});
	}

	async remoteListDevices(): Promise<string> {
		return this.executeCommand(["remote", "list-devices"]);
	}

	async remoteAllocate(options: MobilecliRemoteAllocateOptions): Promise<string> {
		const args = ["remote", "allocate", "--platform", options.platform];

		if (options.name) {
			args.push("--name", options.name);
		}

		for (const version of options.version ?? []) {
			args.push("--version", version);
		}

		if (options.type) {
			args.push("--type", options.type);
		}

		if (options.wait) {
			args.push("--wait");
		}

		if (options.timeoutSeconds !== undefined) {
			args.push("--timeout", String(options.timeoutSeconds));
		}

		// only "--wait" makes this call block for as long as mobilecli's own allocation timeout
		const execTimeoutMs = options.wait
			? (options.timeoutSeconds ?? DEFAULT_ALLOCATE_TIMEOUT_SECONDS) * 1000 + 5000
			: undefined;

		return this.executeCommand(args, execTimeoutMs);
	}

	async remoteRelease(deviceId: string): Promise<string> {
		return this.executeCommand(["remote", "release", "--device", deviceId]);
	}

	async crashesList(deviceId: string): Promise<MobilecliCrashesListResponse> {
		const output = await this.executeCommand(["device", "crashes", "list", "--device", deviceId]);
		return JSON.parse(output) as MobilecliCrashesListResponse;
	}

	async crashesGet(deviceId: string, id: string): Promise<MobilecliCrashGetResponse> {
		// mobilecli would parse an id such as "--help" as an option
		if (id.startsWith("-")) {
			throw new ActionableError(`Invalid crash report id: "${id}"`);
		}

		const output = await this.executeCommandBuffer(["device", "crashes", "get", id, "--device", deviceId]);
		return JSON.parse(output.toString().trim()) as MobilecliCrashGetResponse;
	}

	async agentStatus(deviceId: string): Promise<MobilecliAgentStatusResponse> {
		try {
			const output = await this.executeCommand(["agent", "status", "--device", deviceId], READ_TIMEOUT_MS);
			return JSON.parse(output) as MobilecliAgentStatusResponse;
		} catch (error: any) {
			// mobilecli exits 1 when the agent is missing, but still prints the json status
			if (!error.stdout?.length) {
				throw error;
			}

			return JSON.parse(error.stdout.toString()) as MobilecliAgentStatusResponse;
		}
	}

	async agentInstall(deviceId: string): Promise<void> {
		await this.executeCommand(["agent", "install", "--device", deviceId], INSTALL_TIMEOUT_MS);
	}

	async getDevices(options?: MobilecliDevicesOptions): Promise<MobilecliDevicesResponse> {
		const args = ["devices"];

		if (options) {
			if (options.includeOffline) {
				args.push("--include-offline");
			}

			if (options.platform) {
				if (options.platform !== "ios" && options.platform !== "android") {
					throw new Error(`Invalid platform: ${options.platform}. Must be "ios" or "android"`);
				}

				args.push("--platform", options.platform);
			}

			if (options.type) {
				if (options.type !== "real" && options.type !== "emulator" && options.type !== "simulator") {
					throw new Error(`Invalid type: ${options.type}. Must be "real", "emulator", or "simulator"`);
				}

				args.push("--type", options.type);
			}
		}

		const mobilecliOutput = await this.executeCommand(args, READ_TIMEOUT_MS);
		return JSON.parse(mobilecliOutput) as MobilecliDevicesResponse;
	}
}
