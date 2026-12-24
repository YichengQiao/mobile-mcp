import { test, expect } from "@playwright/test";
import { AndroidRobot } from "../src/android";
import { MobileDevice } from "../src/mobile-device";

const web = "android.webkit.WebView";
const empty = { type: web, ref: "@e1" };
const full = { type: web, ref: "@e2", children: [{ type: "android.view.View", ref: "@e3", identifier: "terms" }] };
const frame = (child: object) => ({ type: "android.widget.FrameLayout", children: [child] });

const mockDevice = (...responses: object[]) => {
	const device = new MobileDevice("test-device");
	const calls: string[][] = [];
	(device as any).mobilecli.executeCommand = (args: string[]) => {
		calls.push(args);
		return JSON.stringify({ status: "ok", data: responses.shift() });
	};
	return { device, calls };
};

test("use only refs from the second dump when a nested WebView starts empty", async () => {
	const { device, calls } = mockDevice({ elements: [frame(empty)] }, { elements: [frame(full)] });
	const elements = await device.getElementsOnScreen();
	expect(elements.map(e => e.ref)).toEqual([undefined, "@e2", "@e3"]);
	expect(elements[2].identifier).toBe("terms");
	expect(calls).toHaveLength(2);
	expect(calls[1]).toEqual(calls[0]);
});

test("a genuinely empty WebView gets at most one retry per listing", async () => {
	const { device, calls } = mockDevice({ elements: [{ ...empty, children: [] }] }, { elements: [empty] });
	expect(await device.getElementsOnScreen()).toMatchObject([{ ref: "@e1" }]);
	expect(calls).toHaveLength(2);
});

test("skip the second dump for populated WebViews, native views and iOS", async () => {
	for (const node of [full, { type: "android.widget.TextView" }, { type: "XCUIElementTypeWebView" }]) {
		const { device, calls } = mockDevice({ elements: [frame(node)] });
		await device.getElementsOnScreen();
		expect(calls).toHaveLength(1);
	}
});

test("retry a raw Android WebView without losing the platform hierarchy", async () => {
	const next = { hierarchy: [{ class: web, children: [{ "resource-id": "terms" }] }] };
	const { device, calls } = mockDevice(
		{ rawData: JSON.stringify({ hierarchy: [{ class: web, children: null }] }) },
		{ rawData: JSON.stringify(next) }
	);
	expect(await device.getRawUIHierarchy()).toEqual(next);
	expect(calls).toEqual(Array(2).fill(["dump", "ui", "--format", "raw", "--full", "--device", "test-device"]));
});

test("legacy Android checks WebView children before filtering unlabeled nodes", async () => {
	const robot = new AndroidRobot("test-device");
	let count = 0;
	robot.adb = () => {
		const link = ++count === 1 ? "" : '<node class="android.view.View" resource-id="terms" bounds="[0,0][30,40]"/>';
		return Buffer.from(`<?xml version="1.0"?><hierarchy><node class="android.widget.FrameLayout"><node class="${web}">${link}</node></node></hierarchy>`);
	};
	expect(await robot.getElementsOnScreen()).toMatchObject([{ identifier: "terms" }]);
	expect(count).toBe(2);
});

test("legacy Android only dumps a native screen once", async () => {
	const robot = new AndroidRobot("test-device");
	let count = 0;
	robot.adb = () => {
		count++;
		return Buffer.from('<?xml version="1.0"?><hierarchy><node class="android.widget.TextView" text="Hello" bounds="[0,0][30,40]"/></hierarchy>');
	};
	expect(await robot.getElementsOnScreen()).toMatchObject([{ text: "Hello" }]);
	expect(count).toBe(1);
});
