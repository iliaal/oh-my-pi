import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { embeddedAddonFiles } from "../scripts/embed-native";
import packageJson from "../package.json" with { type: "json" };
import {
	type EmbeddedAddon,
	type EmbeddedAddonFile,
	embeddedAddonPath,
	embeddedAddonTargetFilename,
	extractEmbeddedAddons,
	pruneStaleEmbeddedAddons,
} from "../native/loader-state.js";

describe("native addon embedding", () => {
	for (const [label, contents] of [
		["a longer release stamp that starts with the expected version", `binaryPI_NATIVES_VERSION_STAMP:18.1.10\0\0`],
		["a longer legacy sentinel export that starts with the expected version", "binary__piNativesV18_1_10\0"],
		["an unstamped addon", `binaryPI_NATIVES_VERSION_STAMP:${"\0".repeat(39)}`],
	] as const) {
		it(`rejects ${label}`, async () => {
			const nativeDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-natives-embed-"));
			try {
				await Bun.write(path.join(nativeDir, "pi_natives.win32-arm64.node"), contents);

				await expect(
					embeddedAddonFiles({ platform: "win32", arch: "arm64", nativeDir, version: "18.1.1" }),
				).rejects.toThrow("does not carry the @oh-my-pi/pi-natives@18.1.1 version stamp");
			} finally {
				await fs.rm(nativeDir, { recursive: true, force: true });
			}
		});
	}

	it("embeds identical addon bytes identically", async () => {
		const nativeDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-natives-embed-"));
		try {
			const stamp = "PI_NATIVES_VERSION_STAMP:18.1.1\0";
			await Bun.write(path.join(nativeDir, "pi_natives.linux-x64-modern.node"), `modern ${stamp}`.repeat(64));
			await Bun.write(path.join(nativeDir, "pi_natives.linux-x64-baseline.node"), `baseline ${stamp}`.repeat(64));
			const first = await embeddedAddonFiles({ platform: "linux", arch: "x64", nativeDir, version: "18.1.1" });
			// Distinct mtimes must not leak into the embedded bytes.
			await fs.utimes(path.join(nativeDir, "pi_natives.linux-x64-modern.node"), 1, 1);
			const second = await embeddedAddonFiles({ platform: "linux", arch: "x64", nativeDir, version: "18.1.1" });

			expect(Object.keys(first).map(key => path.basename(key))).toEqual([
				"pi_natives.linux-x64-modern.node.zst",
				"pi_natives.linux-x64-baseline.node.zst",
				"embedded-addon.js",
			]);
			expect(second).toEqual(first);
		} finally {
			await fs.rm(nativeDir, { recursive: true, force: true });
		}
	});

	it("emits a manifest whose zstd frames extract to an immutable content-addressed path", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-natives-embed-"));
		const nativeDir = path.join(root, "native");
		const outDir = path.join(root, "out");
		const cacheDir = path.join(root, "cache");
		// A pre-stamp addon whose legacy sentinel matches the version (the loader accepts it).
		const addon = "binary__piNativesV18_1_1\0";
		try {
			await Bun.write(path.join(nativeDir, "pi_natives.win32-arm64.node"), addon);
			await fs.mkdir(cacheDir);
			const files = await embeddedAddonFiles({ platform: "win32", arch: "arm64", nativeDir, version: "18.1.1" });
			for (const filePath in files) {
				await Bun.write(path.join(outDir, path.basename(filePath)), files[filePath]);
			}

			// Dynamic: the manifest under test is generated into a per-test temp dir.
			const { embeddedAddon }: { embeddedAddon: EmbeddedAddon } = await import(
				path.join(outDir, "embedded-addon.js")
			);
			expect(embeddedAddon.platformTag).toBe("win32-arm64");
			expect(embeddedAddon.version).toBe("18.1.1");
			const expectedSha256 = new Bun.CryptoHasher("sha256").update(addon).digest("hex");
			expect(embeddedAddon.files).toEqual([
				{
					variant: "default",
					filename: "pi_natives.win32-arm64.node",
					size: addon.length,
					sha256: expectedSha256,
					hash: Bun.hash.xxHash64(addon).toString(16).padStart(16, "0"),
					zstdPath: path.join(await fs.realpath(outDir), "pi_natives.win32-arm64.node.zst"),
				},
			]);

			const expectedTargetFilename = `pi_natives.win32-arm64.${expectedSha256.slice(0, 16)}.node`;
			expect(embeddedAddonTargetFilename(embeddedAddon.files[0])).toBe(expectedTargetFilename);
			const targetPath = path.join(cacheDir, expectedTargetFilename);

			expect(extractEmbeddedAddons({ files: embeddedAddon.files, targetDir: cacheDir })).toEqual([targetPath]);
			expect(await Bun.file(targetPath).text()).toBe(addon);
			expect(await fs.readdir(cacheDir)).toEqual([expectedTargetFilename]);

			// Second extraction is a fast-path no-op: preserves inode and does not recompute SHA-256.
			const firstStat = await fs.lstat(targetPath, { bigint: true });
			const OriginalCryptoHasher = Bun.CryptoHasher;
			let hashCalls = 0;
			class CountingCryptoHasher extends OriginalCryptoHasher {
				constructor(...args: ConstructorParameters<typeof OriginalCryptoHasher>) {
					hashCalls += 1;
					super(...args);
				}
			}
			Bun.CryptoHasher = CountingCryptoHasher;
			try {
				expect(extractEmbeddedAddons({ files: embeddedAddon.files, targetDir: cacheDir })).toEqual([]);
				expect(hashCalls).toBe(0);
			} finally {
				Bun.CryptoHasher = OriginalCryptoHasher;
			}
			expect((await fs.lstat(targetPath, { bigint: true })).ino).toBe(firstStat.ino);

			// A wrong-sized corrupt entry at the digest path is atomically replaced via a new inode.
			await Bun.write(targetPath, "short");
			const corruptStat = await fs.lstat(targetPath, { bigint: true });
			expect(extractEmbeddedAddons({ files: embeddedAddon.files, targetDir: cacheDir })).toEqual([targetPath]);
			expect(await Bun.file(targetPath).text()).toBe(addon);
			expect((await fs.lstat(targetPath, { bigint: true })).ino).not.toBe(corruptStat.ino);

			// Corrupt embedded payload fails checksum verification before publishing anything.
			const corruptCache = path.join(root, "corrupt-cache");
			await fs.mkdir(corruptCache);
			const badZstd = path.join(root, "bad.zst");
			await Bun.write(badZstd, Bun.zstdCompressSync(Buffer.from("X".repeat(addon.length))));
			expect(() =>
				extractEmbeddedAddons({
					files: [{ ...embeddedAddon.files[0], zstdPath: badZstd }],
					targetDir: corruptCache,
				}),
			).toThrow("Embedded addon checksum mismatch");
			expect(await fs.readdir(corruptCache)).toEqual([]);

			// Invalid sha256 values (including "" and null) and traversal filenames ("." / "..") are rejected.
			for (const badSha of ["", null, "not-hex", "0".repeat(63)] as unknown[]) {
				expect(() =>
					extractEmbeddedAddons({
						files: [{ ...embeddedAddon.files[0], sha256: badSha as string }],
						targetDir: corruptCache,
					}),
				).toThrow("Invalid embedded addon sha256");
			}
			for (const badName of [".", "..", "sub/addon.node", ""] as const) {
				expect(() =>
					extractEmbeddedAddons({
						files: [{ ...embeddedAddon.files[0], filename: badName, sha256: undefined }],
						targetDir: corruptCache,
					}),
				).toThrow("Unsafe embedded addon filename");
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("publishes two different same-version builds concurrently without clobbering or re-extracting", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-natives-concurrent-"));
		const cacheDir = path.join(root, "cache");
		// Equal byte length and identical release version, different build contents.
		const addonA = "build-AAAA__piNativesV18_1_1\0";
		const addonB = "build-BBBB__piNativesV18_1_1\0";
		expect(addonA.length).toBe(addonB.length);
		try {
			await fs.mkdir(cacheDir);
			const buildManifest = async (label: string, bytes: string) => {
				const nativeDir = path.join(root, `native-${label}`);
				const outDir = path.join(root, `out-${label}`);
				await Bun.write(path.join(nativeDir, "pi_natives.linux-x64-modern.node"), bytes);
				const files = await embeddedAddonFiles({ platform: "linux", arch: "x64", nativeDir, version: "18.1.1" });
				for (const filePath in files) {
					await Bun.write(path.join(outDir, path.basename(filePath)), files[filePath]);
				}
				const mod = (await import(path.join(outDir, "embedded-addon.js"))) as { embeddedAddon: EmbeddedAddon };
				return mod.embeddedAddon.files[0];
			};

			const fileA = await buildManifest("a", addonA);
			const fileB = await buildManifest("b", addonB);
			const targetA = path.join(cacheDir, embeddedAddonTargetFilename(fileA));
			const targetB = path.join(cacheDir, embeddedAddonTargetFilename(fileB));
			expect(targetA).not.toBe(targetB);

			// 1. Deterministic interleaving: build B extracts inside build A's publish step.
			const realLinkSync = fsSync.linkSync;
			let injectedB = false;
			const linkSpy = vi.spyOn(fsSync, "linkSync").mockImplementation((existingPath, newPath) => {
				realLinkSync(existingPath, newPath);
				if (!injectedB && String(newPath) === targetA) {
					injectedB = true;
					expect(extractEmbeddedAddons({ files: [fileB], targetDir: cacheDir })).toEqual([targetB]);
				}
			});
			try {
				expect(extractEmbeddedAddons({ files: [fileA], targetDir: cacheDir })).toEqual([targetA]);
			} finally {
				linkSpy.mockRestore();
			}
			expect(injectedB).toBe(true);
			expect(await Bun.file(targetA).text()).toBe(addonA);
			expect(await Bun.file(targetB).text()).toBe(addonB);
			const statA = await fs.lstat(targetA, { bigint: true });
			const statB = await fs.lstat(targetB, { bigint: true });
			// Switching A -> B -> A never re-extracts or rewrites either published inode.
			expect(extractEmbeddedAddons({ files: [fileA], targetDir: cacheDir })).toEqual([]);
			expect(extractEmbeddedAddons({ files: [fileB], targetDir: cacheDir })).toEqual([]);
			expect(extractEmbeddedAddons({ files: [fileA], targetDir: cacheDir })).toEqual([]);
			expect((await fs.lstat(targetA, { bigint: true })).ino).toBe(statA.ino);
			expect((await fs.lstat(targetB, { bigint: true })).ino).toBe(statB.ino);

			// 2. Real multi-process concurrent extraction into a fresh shared cache directory.
			const mpCache = path.join(root, "mp-cache");
			await fs.mkdir(mpCache);
			const loaderPath = path.join(import.meta.dir, "../native/loader-state.js");
			const workerScript = path.join(root, "extract-worker.ts");
			await Bun.write(
				workerScript,
				`import { extractEmbeddedAddons } from ${JSON.stringify(loaderPath)};\n` +
					`const payload = JSON.parse(process.argv[2]);\n` +
					`const written = extractEmbeddedAddons(payload);\n` +
					`process.stdout.write(JSON.stringify({ written }));\n`,
			);
			const runConcurrentWave = async () => {
				const payloads = [
					{ files: [fileA], targetDir: mpCache },
					{ files: [fileB], targetDir: mpCache },
					{ files: [fileA], targetDir: mpCache },
					{ files: [fileB], targetDir: mpCache },
				];
				const procs = payloads.map(p =>
					Bun.spawn([process.execPath, workerScript, JSON.stringify(p)], {
						stdout: "pipe",
						stderr: "pipe",
					}),
				);
				return Promise.all(
					procs.map(async proc => {
						const [code, stdout, stderr] = await Promise.all([
							proc.exited,
							new Response(proc.stdout).text(),
							new Response(proc.stderr).text(),
						]);
						expect(code, stderr).toBe(0);
						return JSON.parse(stdout) as { written: string[] };
					}),
				);
			};

			const mpTargetA = path.join(mpCache, embeddedAddonTargetFilename(fileA));
			const mpTargetB = path.join(mpCache, embeddedAddonTargetFilename(fileB));
			const wave1 = await runConcurrentWave();
			// Exactly one writer publishes each digest when linkSync create-exclusive succeeds.
			expect(wave1.filter(r => r.written.includes(mpTargetA)).length).toBeGreaterThanOrEqual(1);
			expect(wave1.filter(r => r.written.includes(mpTargetB)).length).toBeGreaterThanOrEqual(1);
			expect((await fs.readdir(mpCache)).sort()).toEqual(
				[embeddedAddonTargetFilename(fileA), embeddedAddonTargetFilename(fileB)].sort(),
			);
			expect(await Bun.file(mpTargetA).text()).toBe(addonA);
			expect(await Bun.file(mpTargetB).text()).toBe(addonB);
			const mpStatA = await fs.lstat(mpTargetA, { bigint: true });
			const mpStatB = await fs.lstat(mpTargetB, { bigint: true });

			// Second concurrent wave is a complete no-op and preserves both inodes.
			const wave2 = await runConcurrentWave();
			for (const res of wave2) expect(res.written).toEqual([]);
			expect((await fs.lstat(mpTargetA, { bigint: true })).ino).toBe(mpStatA.ino);
			expect((await fs.lstat(mpTargetB, { bigint: true })).ino).toBe(mpStatB.ino);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("never rewrites an already-published digest path when same-digest writers race", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-natives-eexist-"));
		const nativeDir = path.join(root, "native");
		const outDir = path.join(root, "out");
		const cacheDir = path.join(root, "cache");
		const addon = "same-digest__piNativesV18_1_1\0";
		try {
			await Bun.write(path.join(nativeDir, "pi_natives.linux-x64-modern.node"), addon);
			await fs.mkdir(cacheDir);
			const files = await embeddedAddonFiles({ platform: "linux", arch: "x64", nativeDir, version: "18.1.1" });
			for (const filePath in files) {
				await Bun.write(path.join(outDir, path.basename(filePath)), files[filePath]);
			}
			const { embeddedAddon }: { embeddedAddon: EmbeddedAddon } = await import(
				path.join(outDir, "embedded-addon.js")
			);
			const file = embeddedAddon.files[0];
			const targetFilename = embeddedAddonTargetFilename(file);
			const targetPath = path.join(cacheDir, targetFilename);

			// Simulate a peer process winning publication right before our linkSync runs.
			const realLinkSync = fsSync.linkSync;
			let peerIno: bigint | null = null;
			const linkSpy = vi.spyOn(fsSync, "linkSync").mockImplementation((existingPath, newPath) => {
				if (String(newPath) === targetPath && peerIno === null) {
					const peerTemp = path.join(cacheDir, "peer.tmp");
					fsSync.writeFileSync(peerTemp, addon, { mode: 0o755 });
					realLinkSync(peerTemp, targetPath);
					fsSync.unlinkSync(peerTemp);
					peerIno = fsSync.lstatSync(targetPath, { bigint: true }).ino;
				}
				realLinkSync(existingPath, newPath);
			});
			try {
				expect(extractEmbeddedAddons({ files: [file], targetDir: cacheDir })).toEqual([]);
			} finally {
				linkSpy.mockRestore();
			}
			expect(peerIno).not.toBeNull();
			expect((await fs.lstat(targetPath, { bigint: true })).ino).toBe(peerIno!);
			expect(await Bun.file(targetPath).text()).toBe(addon);
			expect(await fs.readdir(cacheDir)).toEqual([targetFilename]);

			// Concurrent mismatch healing: targetPath starts corrupt, a peer heals it before our renameSync runs.
			await fs.rm(targetPath);
			await Bun.write(targetPath, "short");
			let healedIno: bigint | null = null;
			const realRenameSync = fsSync.renameSync;
			const healLinkSpy = vi.spyOn(fsSync, "linkSync").mockImplementation((existingPath, newPath) => {
				if (String(newPath) === targetPath && healedIno === null) {
					const peerTemp = path.join(cacheDir, "peer-heal.tmp");
					fsSync.writeFileSync(peerTemp, addon, { mode: 0o755 });
					realRenameSync(peerTemp, targetPath);
					healedIno = fsSync.lstatSync(targetPath, { bigint: true }).ino;
				}
				realLinkSync(existingPath, newPath);
			});
			try {
				expect(extractEmbeddedAddons({ files: [file], targetDir: cacheDir })).toEqual([]);
			} finally {
				healLinkSpy.mockRestore();
			}
			expect(healedIno).not.toBeNull();
			expect((await fs.lstat(targetPath, { bigint: true })).ino).toBe(healedIno!);

			// Non-hardlink filesystem + Windows locked-file EBUSY on renameSync when peer already published.
			await fs.rm(targetPath);
			const noLinkSpy = vi.spyOn(fsSync, "linkSync").mockImplementation(() => {
				const err = Object.assign(new Error("EXDEV"), { code: "EXDEV" });
				throw err;
			});
			let lockedPeerIno: bigint | null = null;
			const lockedRenameSpy = vi.spyOn(fsSync, "renameSync").mockImplementation((_from, to) => {
				if (String(to) === targetPath && lockedPeerIno === null) {
					const peerTemp = path.join(cacheDir, "peer-win.tmp");
					fsSync.writeFileSync(peerTemp, addon, { mode: 0o755 });
					realRenameSync(peerTemp, targetPath);
					lockedPeerIno = fsSync.lstatSync(targetPath, { bigint: true }).ino;
					throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
				}
				realRenameSync(_from, to);
			});
			try {
				expect(extractEmbeddedAddons({ files: [file], targetDir: cacheDir })).toEqual([]);
			} finally {
				noLinkSpy.mockRestore();
				lockedRenameSpy.mockRestore();
			}
			expect(lockedPeerIno).not.toBeNull();
			expect((await fs.lstat(targetPath, { bigint: true })).ino).toBe(lockedPeerIno!);
			expect(await fs.readdir(cacheDir)).toEqual([targetFilename]);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it.skipIf(process.arch !== "x64")("extracts only the selected addon until the loader tries a fallback", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-natives-first-run-"));
		const nativeDir = path.join(root, "native");
		const manifestDir = path.join(import.meta.dir, "../native");
		const tag = `${process.platform}-${process.arch}`;
		try {
			const variantContents = new Map<string, string>();
			for (const variant of ["modern", "baseline"]) {
				const content = `fake ${variant} PI_NATIVES_VERSION_STAMP:${packageJson.version}\0`;
				variantContents.set(variant, content);
				await Bun.write(path.join(nativeDir, `pi_natives.${tag}-${variant}.node`), content);
			}
			const embedded = await embeddedAddonFiles({
				platform: process.platform,
				arch: process.arch,
				nativeDir,
				version: packageJson.version,
			});
			const files: Record<string, string | Uint8Array> = {};
			for (const file in embedded) files[path.join(manifestDir, path.basename(file))] = embedded[file];

			const entry = path.join(root, "entry.ts");
			await Bun.write(
				entry,
				`import { loadNative } from ${JSON.stringify(path.join(manifestDir, "loader-state.js"))};\ntry { loadNative(); } catch {}\n`,
			);
			const binary = path.join(root, process.platform === "win32" ? "probe.exe" : "probe");
			const build = await Bun.build({
				entrypoints: [entry],
				root: path.resolve(import.meta.dir, "../../.."),
				target: "bun",
				format: "esm",
				files,
				compile: { outfile: binary, autoloadBunfig: false, autoloadDotenv: false },
			});
			expect(build.success).toBe(true);

			const expectedName = (variant: "modern" | "baseline") => {
				const sha256 = new Bun.CryptoHasher("sha256").update(variantContents.get(variant)!).digest("hex");
				return embeddedAddonTargetFilename({ filename: `pi_natives.${tag}-${variant}.node`, sha256 });
			};

			for (const variant of ["baseline", "modern"] as const) {
				const cache = path.join(root, variant);
				const child = Bun.spawn([binary], {
					env: { ...process.env, PI_NATIVES_DIR: cache, PI_NATIVE_VARIANT: variant },
					stdout: "ignore",
					stderr: "ignore",
				});
				expect(await child.exited).toBe(0);
				const extracted = (await fs.readdir(path.join(cache, packageJson.version), { recursive: true }))
					.filter(file => file.endsWith(".node"))
					.sort();
				expect(extracted).toEqual(
					(variant === "modern"
						? [expectedName("modern"), expectedName("baseline")]
						: [expectedName("baseline")]
					).sort(),
				);
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("allows an old un-digested build and a new digest-keyed build of the same version to start concurrently", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-natives-coexist-"));
		const manifestDir = path.join(import.meta.dir, "../native");
		const tag = `${process.platform}-${process.arch}`;
		const variant = process.arch === "x64" ? "baseline" : "default";
		const baseFilename = process.arch === "x64" ? `pi_natives.${tag}-baseline.node` : `pi_natives.${tag}.node`;
		const oldBytes = `old-build-AAAA PI_NATIVES_VERSION_STAMP:${packageJson.version}\0`;
		const newBytes = `new-build-BBBB PI_NATIVES_VERSION_STAMP:${packageJson.version}\0`;
		expect(oldBytes.length).toBe(newBytes.length);
		try {
			const buildBinary = async (label: string, addonBytes: string, legacyNoSha: boolean) => {
				const nativeDir = path.join(root, `native-${label}`);
				await Bun.write(path.join(nativeDir, baseFilename), addonBytes);
				const embedded = await embeddedAddonFiles({
					platform: process.platform,
					arch: process.arch,
					nativeDir,
					version: packageJson.version,
				});
				const files: Record<string, string | Uint8Array> = {};
				for (const file in embedded) {
					const base = path.basename(file);
					if (legacyNoSha && base === "embedded-addon.js") {
						// Earlier, unkeyed manifests carried neither build digest.
						const text = (embedded[file] as string).replace(/,\s*(?:sha256|hash):\s*"[^"]+"/g, "");
						expect(text).not.toContain("sha256");
						files[path.join(manifestDir, base)] = text;
					} else {
						files[path.join(manifestDir, base)] = embedded[file];
					}
				}
				const entry = path.join(root, `entry-${label}.ts`);
				await Bun.write(
					entry,
					`import { loadNative } from ${JSON.stringify(path.join(manifestDir, "loader-state.js"))};\n` +
						`try { loadNative(); } catch (err) { process.stdout.write(err instanceof Error ? err.message : String(err)); }\n`,
				);
				const binary = path.join(root, process.platform === "win32" ? `${label}.exe` : label);
				const build = await Bun.build({
					entrypoints: [entry],
					root: path.resolve(import.meta.dir, "../../.."),
					target: "bun",
					format: "esm",
					files,
					compile: { outfile: binary, autoloadBunfig: false, autoloadDotenv: false },
				});
				expect(build.success).toBe(true);
				return binary;
			};

			const oldBin = await buildBinary("old", oldBytes, true);
			const newBin = await buildBinary("new", newBytes, false);
			const cache = path.join(root, "shared-cache");
			const versionDir = path.join(cache, packageJson.version);
			const newSha = new Bun.CryptoHasher("sha256").update(newBytes).digest("hex");
			const newFilename = embeddedAddonTargetFilename({ filename: baseFilename, sha256: newSha });
			const oldPath = path.join(versionDir, baseFilename);
			const newPath = path.join(versionDir, newFilename);
			expect(newFilename).not.toBe(baseFilename);

			const spawnPair = async () => {
				const env = {
					...process.env,
					PI_NATIVES_DIR: cache,
					...(variant === "baseline" ? { PI_NATIVE_VARIANT: "baseline" } : {}),
				};
				const oldProc = Bun.spawn([oldBin], { env, stdout: "pipe", stderr: "pipe" });
				const newProc = Bun.spawn([newBin], { env, stdout: "pipe", stderr: "pipe" });
				const [oldCode, oldOut, newCode, newOut] = await Promise.all([
					oldProc.exited,
					new Response(oldProc.stdout).text(),
					newProc.exited,
					new Response(newProc.stdout).text(),
				]);
				expect(oldCode).toBe(0);
				expect(newCode).toBe(0);
				return { oldOut, newOut };
			};

			const triedLines = (out: string) => out.split("\n").filter(line => line.startsWith("- "));

			// First concurrent launch extracts both side by side without interfering.
			const first = await spawnPair();
			const firstOldTried = triedLines(first.oldOut);
			const firstNewTried = triedLines(first.newOut);
			expect(firstOldTried[0]).toStartWith(`- ${oldPath}:`);
			// Digest-keyed build tries only its own immutable path, never the coexisting legacy un-digested addon.
			expect(firstNewTried).toHaveLength(1);
			expect(firstNewTried[0]).toStartWith(`- ${newPath}:`);
			expect((await fs.readdir(versionDir)).sort()).toEqual([baseFilename, newFilename].sort());
			expect(await Bun.file(oldPath).text()).toBe(oldBytes);
			expect(await Bun.file(newPath).text()).toBe(newBytes);

			const oldStat = await fs.lstat(oldPath, { bigint: true });
			const newStat = await fs.lstat(newPath, { bigint: true });

			// Second concurrent launch preserves both published inodes with zero re-extraction.
			const second = await spawnPair();
			expect(triedLines(second.oldOut)[0]).toStartWith(`- ${oldPath}:`);
			expect(triedLines(second.newOut)).toHaveLength(1);
			expect(triedLines(second.newOut)[0]).toStartWith(`- ${newPath}:`);
			expect((await fs.lstat(oldPath, { bigint: true })).ino).toBe(oldStat.ino);
			expect((await fs.lstat(newPath, { bigint: true })).ino).toBe(newStat.ino);
			expect(await Bun.file(oldPath).text()).toBe(oldBytes);
			expect(await Bun.file(newPath).text()).toBe(newBytes);

			// A pre-populated digest addon in a read-only versionedDir remains usable even if utimes fails.
			if (process.platform !== "win32") {
				await fs.chmod(versionDir, 0o555);
				try {
					const roProc = Bun.spawn([newBin], {
						env: {
							...process.env,
							PI_NATIVES_DIR: cache,
							...(variant === "baseline" ? { PI_NATIVE_VARIANT: "baseline" } : {}),
						},
						stdout: "pipe",
						stderr: "pipe",
					});
					const [roCode, roOut] = await Promise.all([roProc.exited, new Response(roProc.stdout).text()]);
					expect(roCode).toBe(0);
					expect(triedLines(roOut)).toHaveLength(1);
					expect(triedLines(roOut)[0]).toStartWith(`- ${newPath}:`);
				} finally {
					await fs.chmod(versionDir, 0o755);
				}
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});

describe("embedded addon extraction", () => {
	let testDir: string;

	afterEach(async () => {
		vi.restoreAllMocks();
		if (testDir) await fs.rm(testDir, { recursive: true, force: true });
	});

	async function embeddedFile(
		variant: EmbeddedAddonFile["variant"],
		filename: string,
		hash: string,
		content: string,
	): Promise<EmbeddedAddonFile> {
		const zstdPath = path.join(testDir, `${hash}-${filename}.zst`);
		await Bun.write(zstdPath, Bun.zstdCompressSync(Buffer.from(content)));
		return { variant, filename, size: Buffer.byteLength(content), hash, zstdPath };
	}

	it("extracts every bundled variant to its build's path and skips builds already extracted", async () => {
		testDir = await fs.mkdtemp(path.join(os.tmpdir(), "natives-embedded-zstd-"));
		const files = [
			await embeddedFile("modern", "pi_natives.linux-x64-modern.node", "aa01", "modern native addon"),
			await embeddedFile("baseline", "pi_natives.linux-x64-baseline.node", "bb02", "baseline native addon"),
		];

		const written = extractEmbeddedAddons({ files, targetDir: testDir });
		expect(written.sort()).toEqual(files.map(file => embeddedAddonPath(testDir, file)).sort());
		expect(await Bun.file(embeddedAddonPath(testDir, files[0])).text()).toBe("modern native addon");
		expect(await Bun.file(embeddedAddonPath(testDir, files[1])).text()).toBe("baseline native addon");

		expect(extractEmbeddedAddons({ files, targetDir: testDir })).toEqual([]);
	});

	it("keeps same-size builds of one version apart, so neither ever loads the other's addon", async () => {
		// Two builds of one version whose addons have identical sizes: what a
		// rebuild routinely produces, and what a shared cache path could not
		// tell apart, however the two extractions interleaved.
		testDir = await fs.mkdtemp(path.join(os.tmpdir(), "natives-embedded-builds-"));
		const filename = "pi_natives.win32-x64-baseline.node";
		const buildA = await embeddedFile("baseline", filename, "aaaa", "addon from build A");
		const buildB = await embeddedFile("baseline", filename, "bbbb", "addon from build B");

		extractEmbeddedAddons({ files: [buildA], targetDir: testDir });
		extractEmbeddedAddons({ files: [buildB], targetDir: testDir });
		// Build A starting again finds its own copy untouched by B.
		expect(extractEmbeddedAddons({ files: [buildA], targetDir: testDir })).toEqual([]);
		expect(await Bun.file(embeddedAddonPath(testDir, buildA)).text()).toBe("addon from build A");
		expect(await Bun.file(embeddedAddonPath(testDir, buildB)).text()).toBe("addon from build B");
	});

	it("replaces an interrupted extraction instead of trusting it", async () => {
		testDir = await fs.mkdtemp(path.join(os.tmpdir(), "natives-embedded-partial-"));
		const file = await embeddedFile("default", "pi_natives.linux-arm64.node", "c0de", "complete addon");
		const targetPath = embeddedAddonPath(testDir, file);
		// A truncated copy at the build's own path, plus a temp file left by a
		// process that died before its rename.
		await Bun.write(targetPath, "complete");
		await Bun.write(`${targetPath}.tmp.1.1`, "complete addon");

		expect(extractEmbeddedAddons({ files: [file], targetDir: testDir })).toEqual([targetPath]);
		expect(await Bun.file(targetPath).text()).toBe("complete addon");
	});

	it("accepts the same build published by another process first", async () => {
		// On Windows the rename fails when a concurrent process has already
		// published and loaded the same build; its copy is this build's bytes.
		testDir = await fs.mkdtemp(path.join(os.tmpdir(), "natives-embedded-race-"));
		const file = await embeddedFile("default", "pi_natives.win32-x64.node", "d00d", "shared addon");
		const targetPath = embeddedAddonPath(testDir, file);
		vi.spyOn(fsSync, "renameSync").mockImplementation(() => {
			fsSync.writeFileSync(targetPath, "shared addon");
			throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
		});

		expect(extractEmbeddedAddons({ files: [file], targetDir: testDir })).toEqual([]);
		expect(await Bun.file(targetPath).text()).toBe("shared addon");
	});

	it("uses an addon already extracted into a version directory it cannot touch, and fails only when extraction is needed", async () => {
		// Read-only natives dir (container image, immutable system) pre-provisioned with this build's addon.
		testDir = await fs.mkdtemp(path.join(os.tmpdir(), "natives-embedded-readonly-"));
		const present = await embeddedFile("modern", "pi_natives.linux-x64-modern.node", "f00d", "provisioned addon");
		const missing = await embeddedFile("baseline", "pi_natives.linux-x64-baseline.node", "beef", "baseline addon");
		extractEmbeddedAddons({ files: [present], targetDir: testDir });
		vi.spyOn(fsSync, "utimesSync").mockImplementation(() => {
			throw Object.assign(new Error(`EROFS: read-only file system, utime '${testDir}'`), { code: "EROFS" });
		});

		expect(extractEmbeddedAddons({ files: [present], targetDir: testDir })).toEqual([]);
		expect(() => extractEmbeddedAddons({ files: [missing], targetDir: testDir })).toThrow("EROFS");
		expect(await fs.exists(embeddedAddonPath(testDir, missing))).toBe(false);
	});

	it("rejects a zstd frame whose size disagrees with the manifest", async () => {
		testDir = await fs.mkdtemp(path.join(os.tmpdir(), "natives-embedded-zstd-"));
		const file = { ...(await embeddedFile("default", "pi_natives.linux-arm64.node", "e1", "addon")), size: 6 };

		expect(() => extractEmbeddedAddons({ files: [file], targetDir: testDir })).toThrow(
			"Embedded addon size mismatch for pi_natives.linux-arm64.node: expected 6, got 5",
		);
		expect(await fs.exists(embeddedAddonPath(testDir, file))).toBe(false);
	});

	it("prunes other builds' extractions and leaves everything else in the version directory", async () => {
		testDir = await fs.mkdtemp(path.join(os.tmpdir(), "natives-embedded-prune-"));
		const current = await embeddedFile("baseline", "pi_natives.win32-x64-baseline.node", "aaaa", "current");
		const older = await embeddedFile("baseline", "pi_natives.win32-x64-baseline.node", "bbbb", "older");
		extractEmbeddedAddons({ files: [current, older], targetDir: testDir });
		// Unhashed files belong to node_modules staging, not to extraction.
		const staged = path.join(testDir, "pi_natives.win32-x64-baseline.node");
		await Bun.write(staged, "staged");

		expect(pruneStaleEmbeddedAddons({ targetDir: testDir, keepHashes: ["aaaa"] })).toEqual([
			path.dirname(embeddedAddonPath(testDir, older)),
		]);
		expect(await fs.exists(embeddedAddonPath(testDir, current))).toBe(true);
		expect(await fs.exists(staged)).toBe(true);
	});
});
