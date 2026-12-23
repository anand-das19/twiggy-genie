import { readFileSync } from "node:fs";
import { inflateRawSync } from "node:zlib";

const maxArchiveBytes = 10 * 1024 * 1024;
const maxEntryBytes = 5 * 1024 * 1024;
const endOfCentralDirSig = 0x06054b50;
const centralDirSig = 0x02014b50;
const localHeaderSig = 0x04034b50;

/** Reads named JSON entries from a standard ZIP archive without external dependencies. */
export function readZipJsonEntries<T extends Record<string, unknown>>(
  archivePath: string,
  entryNames: readonly (keyof T & string)[],
): T {
  const buffer = readFileSync(archivePath);
  if (buffer.byteLength > maxArchiveBytes) {
    throw new Error(`Archive ${archivePath} exceeds 10 MiB.`);
  }

  let eocdOffset = -1;
  const minOffset = Math.max(0, buffer.byteLength - 65_557);
  for (let offset = buffer.byteLength - 22; offset >= minOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) === endOfCentralDirSig) {
      eocdOffset = offset;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error(`Invalid ZIP archive: ${archivePath}.`);
  }

  const entryCount = buffer.readUInt16LE(eocdOffset + 10);
  let cursor = buffer.readUInt32LE(eocdOffset + 16);
  const wanted = new Set<string>(entryNames);
  const result: Record<string, unknown> = {};

  for (let index = 0; index < entryCount && wanted.size > 0; index += 1) {
    if (buffer.readUInt32LE(cursor) !== centralDirSig) {
      throw new Error(`Corrupt central directory in ${archivePath}.`);
    }
    const compression = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.toString("utf8", cursor + 46, cursor + 46 + nameLen);
    cursor += 46 + nameLen + extraLen + commentLen;

    if (!wanted.has(name)) continue;
    if (uncompressedSize > maxEntryBytes) {
      throw new Error(`ZIP entry ${name} exceeds 5 MiB.`);
    }
    if (buffer.readUInt32LE(localOffset) !== localHeaderSig) {
      throw new Error(`Corrupt local header for ${name}.`);
    }
    const localNameLen = buffer.readUInt16LE(localOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize);

    let payload: Buffer;
    if (compression === 0) {
      payload = compressed;
    } else if (compression === 8) {
      payload = inflateRawSync(compressed);
    } else {
      throw new Error(`Unsupported ZIP compression (${compression}) for ${name}.`);
    }
    result[name] = JSON.parse(payload.toString("utf8"));
    wanted.delete(name);
  }

  if (wanted.size > 0) {
    throw new Error(`Missing ZIP entries in ${archivePath}: ${[...wanted].join(", ")}.`);
  }
  return result as T;
}
