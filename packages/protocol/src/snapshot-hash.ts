import { sha256Hex } from "./sha256.ts";

/**
 * SHA-256 of `bytes` as a 64-char lowercase hex string. Used to seal
 * snapshot filenames so a corrupted stored body (bit rot, a hand edit)
 * is never consumed as truth: the filename embeds the hash; readers
 * recompute on load and reject any mismatch. A crashed PUT leaves no
 * object at all, since `Storage` puts are all-or-nothing.
 *
 * Distinct from {@link versionFromContent} (the legacy 32-hex content-key
 * scheme) — snapshot bodies are larger and longer-lived;
 * 256-bit collision resistance matters here.
 */
export const snapshotHash = (bytes: Uint8Array): Promise<string> => sha256Hex(bytes);
