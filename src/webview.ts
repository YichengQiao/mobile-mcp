// Android can expose a WebView before its accessibility descendants are ready.
// Inspect the tree before flattening it. mobilecli uses children, whereas
// UiAutomator XML uses node (a single object or an array of siblings).
export const hasEmptyAndroidWebView = (tree: unknown): boolean => {
	if (Array.isArray(tree)) {
		return tree.some(hasEmptyAndroidWebView);
	}

	if (!tree || typeof tree !== "object") {
		return false;
	}

	const node = tree as Record<string, unknown>;
	const children = node.children ?? node.node ?? node.hierarchy;
	if (!children || (Array.isArray(children) && children.length === 0)) {
		return (node.type ?? node.class) === "android.webkit.WebView";
	}

	return hasEmptyAndroidWebView(children);
};
