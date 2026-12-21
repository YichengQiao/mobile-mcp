import { expect, test } from "@playwright/test";

import { AndroidRobot } from "../src/android";

test("legacy Android keeps visible empty EditTexts when the dump omits hints", async () => {
	const robot = new AndroidRobot("test");
	robot.adb = () => Buffer.from(`<?xml version="1.0"?>
		<hierarchy>
			<node class="android.widget.FrameLayout" bounds="[0,0][720,1200]">
				<node class="android.widget.EditText" text="" content-desc="" resource-id="" checkable="false" bounds="[35,218][685,309]" />
				<node class="android.widget.EditText" hint="City" bounds="[35,309][685,400]" />
				<node class="android.widget.EditText" bounds="[0,0][0,0]" />
				<node class="android.widget.TextView" text="" bounds="[35,400][685,491]" />
			</node>
		</hierarchy>`);

	const elements = await robot.getElementsOnScreen();
	expect(elements).toHaveLength(2);
	expect(elements[0]).toMatchObject({
		type: "android.widget.EditText", label: "", text: "",
		rect: { x: 35, y: 218, width: 650, height: 91 },
	});
	expect(elements[1].label).toBe("City");
});
