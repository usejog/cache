import { Transform } from "node:stream";

const BLOCK_SIZE = 512;
const MAX_METADATA_BYTES = 1024 * 1024;
const ZERO_BLOCK = Buffer.alloc(BLOCK_SIZE);

function readTarString(block, offset, length) {
  const slice = block.subarray(offset, offset + length);
  const nul = slice.indexOf(0);
  const end = nul === -1 ? slice.length : nul;
  return slice.subarray(0, end).toString("utf8");
}

function readBufferString(buffer) {
  const nul = buffer.indexOf(0);
  return buffer.subarray(0, nul === -1 ? buffer.length : nul).toString("utf8");
}

function parseTarNumber(block, offset, length, field) {
  const first = block[offset];
  if ((first & 0x80) !== 0) {
    if (first === 0xff) {
      throw new Error(`Invalid negative tar ${field} field`);
    }
    let value = BigInt(first & 0x7f);
    for (let i = 1; i < length; i += 1) {
      value = (value << 8n) | BigInt(block[offset + i]);
    }
    return value;
  }
  const raw = block.subarray(offset, offset + length);
  const nul = raw.indexOf(0);
  const text = raw
    .subarray(0, nul === -1 ? raw.length : nul)
    .toString("ascii")
    .trim();
  if (text.length === 0) return 0n;
  if (!/^[0-7]+$/.test(text)) {
    throw new Error(`Invalid tar ${field} field`);
  }
  return BigInt(`0o${text}`);
}

function paddedSize(size) {
  const remainder = size % 512n;
  return remainder === 0n ? size : size + (512n - remainder);
}

function validateMemberPath(raw, label = "member") {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new Error(`Cache archive ${label} path must not be empty`);
  }
  if (raw.includes("\0")) {
    throw new Error(`Cache archive ${label} path contains a NUL byte`);
  }
  if (raw.startsWith("/")) {
    throw new Error(`Cache archive ${label} path must be relative: ${JSON.stringify(raw)}`);
  }
  if (/^[A-Za-z]:[\\/]/.test(raw)) {
    throw new Error(`Cache archive ${label} path must be relative: ${JSON.stringify(raw)}`);
  }
  const parts = [];
  for (const part of raw.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      throw new Error(`Cache archive ${label} path contains '..': ${JSON.stringify(raw)}`);
    }
    parts.push(part);
  }
  return parts.length === 0 ? "." : parts.join("/");
}

function assertNoSymlinkTraversal(normalizedPath, symlinkPaths) {
  const parts = normalizedPath.split("/");
  for (let i = 1; i <= parts.length; i += 1) {
    const prefix = parts.slice(0, i).join("/");
    if (symlinkPaths.has(prefix)) {
      throw new Error(`Cache archive member '${normalizedPath}' would extract through symlink '${prefix}'`);
    }
  }
}

function readTarPrefix(block) {
  if (block[262] !== 0) return "";
  const version = block.subarray(263, 265).toString("ascii");
  if (version !== "00") return "";
  return readTarString(block, 345, 155);
}

function parsePaxPayload(buffer) {
  const records = new Map();
  let offset = 0;
  while (offset < buffer.length) {
    const space = buffer.indexOf(0x20, offset);
    if (space === -1) throw new Error("Malformed PAX extended header record");
    const lengthText = buffer.subarray(offset, space).toString("ascii");
    if (!/^[1-9][0-9]*$/.test(lengthText)) {
      throw new Error("Malformed PAX extended header record length");
    }
    const length = Number(lengthText);
    if (
      !Number.isSafeInteger(length) ||
      length < space - offset + 3 ||
      offset + length > buffer.length ||
      buffer[offset + length - 1] !== 0x0a
    ) {
      throw new Error("Malformed PAX extended header record bounds");
    }
    const rawBody = buffer.subarray(space + 1, offset + length - 1);
    const separator = rawBody.indexOf(0x3d);
    if (separator <= 0) throw new Error("Malformed PAX extended header key/value");
    const key = rawBody.subarray(0, separator).toString("utf8");
    const valueBytes = rawBody.subarray(separator + 1);
    if (key.includes("\0")) {
      throw new Error("Invalid NUL byte in PAX extended header key");
    }
    if (key === "path" || key === "linkpath" || key === "size") {
      if (valueBytes.includes(0)) {
        throw new Error("Invalid NUL byte in PAX extended header path");
      }
      records.set(key, valueBytes.toString("utf8"));
    } else {
      records.set(key, "");
    }
    offset += length;
  }
  return records;
}

/**
 * Streaming validator placed between decompression and `tar -x`.
 *
 * Rejects unsafe or malformed archive members (absolute paths, `..`
 * components, writes through archive symlinks, escaping hardlinks, special
 * files, sparse entries, bad checksums, and malformed PAX/GNU metadata)
 * before the next vulnerable header reaches the host tar implementation.
 */
export function createTarValidator() {
  const symlinkPaths = new Set();
  let pending = { longName: null, longLink: null, paxPath: null, paxLinkPath: null, paxSize: null };
  let state = "header";
  let headerBuffer = Buffer.alloc(0);
  let dataRemaining = 0n;
  let meta = null;

  const resetPending = () => {
    pending = { longName: null, longLink: null, paxPath: null, paxLinkPath: null, paxSize: null };
  };

  const applyMetadata = (kind, payload) => {
    if (kind === "L") {
      pending.longName = readBufferString(payload);
      return;
    }
    if (kind === "K") {
      pending.longLink = readBufferString(payload);
      return;
    }
    const records = parsePaxPayload(payload);
    const sparseKey = Array.from(records.keys()).find((key) => key.startsWith("GNU.sparse."));
    if (sparseKey) {
      throw new Error(`Unsupported sparse PAX metadata '${sparseKey}'`);
    }
    if (kind === "g") {
      for (const key of ["path", "linkpath", "size"]) {
        if (records.has(key)) {
          throw new Error(`Unsupported global PAX override '${key}'`);
        }
      }
      return;
    }
    if (records.has("path")) pending.paxPath = records.get("path");
    if (records.has("linkpath")) pending.paxLinkPath = records.get("linkpath");
    if (records.has("size")) {
      const rawSize = records.get("size");
      if (!/^[0-9]+$/.test(rawSize)) {
        throw new Error("Invalid PAX size override");
      }
      pending.paxSize = BigInt(rawSize);
    }
  };

  const processHeader = (stream, block) => {
    if (block.equals(ZERO_BLOCK)) {
      state = "trailer";
      stream.push(block);
      return;
    }

    const storedChecksum = parseTarNumber(block, 148, 8, "checksum");
    let computedChecksum = 0n;
    for (let i = 0; i < BLOCK_SIZE; i += 1) {
      const byte = i >= 148 && i < 156 ? 0x20 : block[i];
      computedChecksum += BigInt(byte);
    }
    if (storedChecksum !== computedChecksum) {
      throw new Error("Invalid tar header checksum");
    }

    const headerSize = parseTarNumber(block, 124, 12, "size");
    const typeByte = block[156];
    const type = typeByte === 0 ? "0" : String.fromCharCode(typeByte);

    if (type === "x" || type === "g" || type === "L" || type === "K") {
      if (headerSize > BigInt(MAX_METADATA_BYTES)) {
        throw new Error(`Tar metadata entry is too large (${headerSize.toString()} bytes)`);
      }
      stream.push(block);
      if (headerSize === 0n) {
        applyMetadata(type, Buffer.alloc(0));
        state = "header";
        return;
      }
      meta = {
        kind: type,
        payloadSize: Number(headerSize),
        payloadRemaining: Number(headerSize),
        totalRemaining: Number(paddedSize(headerSize)),
        chunks: [],
      };
      state = "meta";
      return;
    }

    const rawName = readTarString(block, 0, 100);
    const prefix = readTarPrefix(block);
    const headerName = prefix ? `${prefix}/${rawName}` : rawName;
    const effectiveName = pending.paxPath ?? pending.longName ?? headerName;
    const normalizedPath = validateMemberPath(effectiveName);
    const linkRaw = pending.paxLinkPath ?? pending.longLink ?? readTarString(block, 157, 100);
    const effectiveSize = pending.paxSize ?? headerSize;

    assertNoSymlinkTraversal(normalizedPath, symlinkPaths);

    if (type === "0" || type === " " || type === "7") {
      if (normalizedPath === ".") {
        throw new Error("Cache archive file member path must not resolve to '.'");
      }
    } else if (type === "5") {
      // Directory entries (including '.') are safe after path validation.
    } else if (type === "2") {
      if (normalizedPath === ".") {
        throw new Error("Cache archive symlink member path must not resolve to '.'");
      }
      if (linkRaw.length === 0 || linkRaw.includes("\0")) {
        throw new Error(`Invalid symlink target for '${normalizedPath}'`);
      }
      symlinkPaths.add(normalizedPath);
    } else if (type === "1") {
      if (normalizedPath === ".") {
        throw new Error("Cache archive hardlink member path must not resolve to '.'");
      }
      const target = validateMemberPath(linkRaw, "hardlink target");
      if (target === ".") {
        throw new Error(`Invalid hardlink target for '${normalizedPath}'`);
      }
      assertNoSymlinkTraversal(target, symlinkPaths);
    } else if (type === "3" || type === "4" || type === "6") {
      throw new Error(`Unsafe tar member type '${type}' for '${normalizedPath}'`);
    } else if (type === "S") {
      throw new Error(`Unsupported sparse tar member '${normalizedPath}'`);
    } else {
      throw new Error(`Unsupported tar member type '${type}' for '${normalizedPath}'`);
    }

    if (type !== "0" && type !== " " && type !== "7" && effectiveSize !== 0n) {
      throw new Error(`Tar member type '${type}' for '${normalizedPath}' must not carry file data`);
    }

    resetPending();
    stream.push(block);
    if (effectiveSize > 0n) {
      dataRemaining = paddedSize(effectiveSize);
      state = "data";
    } else {
      state = "header";
    }
  };

  const processChunk = (stream, chunk) => {
    let offset = 0;
    while (offset < chunk.length) {
      if (state === "header") {
        const need = BLOCK_SIZE - headerBuffer.length;
        const take = Math.min(need, chunk.length - offset);
        if (headerBuffer.length === 0 && take === BLOCK_SIZE) {
          const block = chunk.subarray(offset, offset + take);
          offset += take;
          processHeader(stream, block);
        } else {
          const piece = chunk.subarray(offset, offset + take);
          headerBuffer =
            headerBuffer.length === 0 ? Buffer.from(piece) : Buffer.concat([headerBuffer, piece]);
          offset += take;
          if (headerBuffer.length === BLOCK_SIZE) {
            const block = headerBuffer;
            headerBuffer = Buffer.alloc(0);
            processHeader(stream, block);
          }
        }
      } else if (state === "data") {
        const available = chunk.length - offset;
        const take = dataRemaining > BigInt(available) ? available : Number(dataRemaining);
        stream.push(chunk.subarray(offset, offset + take));
        offset += take;
        dataRemaining -= BigInt(take);
        if (dataRemaining === 0n) state = "header";
      } else if (state === "meta") {
        const available = chunk.length - offset;
        const take = Math.min(available, meta.totalRemaining);
        const piece = chunk.subarray(offset, offset + take);
        stream.push(piece);
        if (meta.payloadRemaining > 0) {
          const payloadTake = Math.min(take, meta.payloadRemaining);
          meta.chunks.push(Buffer.from(piece.subarray(0, payloadTake)));
          meta.payloadRemaining -= payloadTake;
        }
        meta.totalRemaining -= take;
        offset += take;
        if (meta.totalRemaining === 0) {
          const { kind, chunks } = meta;
          meta = null;
          applyMetadata(kind, Buffer.concat(chunks));
          state = "header";
        }
      } else {
        for (let i = offset; i < chunk.length; i += 1) {
          if (chunk[i] !== 0) {
            throw new Error("Unexpected data after tar end marker");
          }
        }
        stream.push(chunk.subarray(offset));
        offset = chunk.length;
      }
    }
  };

  return new Transform({
    transform(chunk, encoding, callback) {
      try {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
        processChunk(this, buffer);
        callback();
      } catch (err) {
        callback(err);
      }
    },
    flush(callback) {
      try {
        if (state === "header" && headerBuffer.length > 0) {
          throw new Error("Truncated tar header in cache archive");
        }
        if (state === "data" && dataRemaining > 0n) {
          throw new Error("Truncated tar member data in cache archive");
        }
        if (state === "meta") {
          throw new Error("Truncated tar metadata in cache archive");
        }
        callback();
      } catch (err) {
        callback(err);
      }
    },
  });
}
