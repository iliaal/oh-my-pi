import * as path from "node:path";
import { generateEmbeddedExtension } from "../../browser-relay/scripts/build-extension";

/** The module builds replace; null on disk. */
const PLACEHOLDER = path.resolve(import.meta.dir, "../src/tools/browser/relay/embedded-extension.ts");
const EMBEDDED_ZST = path.resolve(import.meta.dir, "../src/tools/browser/relay/extension.generated.json.zst");

let generated: Promise<string> | undefined;

/**
 * Bun.build `files` that compile the omp extension into a binary or bundle as a
 * zstd-compressed file asset loaded lazily on demand, avoiding startup bytecode
 * and heap retention when browser relay is unused.
 */
export async function embeddedRelayExtensionFiles(): Promise<Record<string, string | Uint8Array>> {
	generated ??= generateEmbeddedExtension();
	const compressed = await Bun.zstdCompress(Buffer.from(await generated, "utf8"), { level: 19 });
	return {
		[EMBEDDED_ZST]: compressed,
		[PLACEHOLDER]:
			'import zstPath from "./extension.generated.json.zst" with { type: "file" };\n' +
			"export const embeddedRelayExtensionZstPath: string | null = zstPath;\n",
	};
}
