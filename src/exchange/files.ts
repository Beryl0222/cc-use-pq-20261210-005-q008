import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, open, realpath, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { fields, list, integer, id, obj, distinct } from "../rights/check.js";
import { read, type Source } from "./delivery.js";
import { readHandover, type Handover } from "./handover.js";

export async function readJSON(path: string, limit=16*1024*1024) {
  const file = await open(path,constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const previous = await file.stat({bigint:true});
    if (!previous.isFile() || previous.size>BigInt(limit)) throw new Error("expected bounded JSON "+path);
    const all: Buffer[] = [];
    let length=0;
    for await (const fragment of file.createReadStream({autoClose:false})) {
      all.push(fragment as Buffer);
      length += fragment.length;
      if (length>limit) throw new Error("JSON exceeds its limit");
    }
    const after=await file.stat({bigint:true});
    if (BigInt(length)!==previous.size || previous.size!==after.size ||
       previous.mtimeNs!==after.mtimeNs || previous.ctimeNs!==after.ctimeNs) {
      throw new Error("JSON file changed while being read");
    }
    return JSON.parse(new TextDecoder("utf8",{fatal:true}).decode(Buffer.concat(all))) as unknown;
  } finally {
    await file.close();
  }
}

function inputPath(path: unknown) {
  if (typeof path !== "string" || path.includes("\0") || isAbsolute(path) ||
    path.split(/[\\/]/).some(part => !part || part === "." || part === "..")) {
    throw new Error("source path must be relative to the manifest");
  }
  return path;
}

export function manifest(raw: unknown) {
  const data = obj(raw, "manifest");
  fields(data, ["sources"], "manifest");
  const files = list(data.sources, "sources", 1, 48, value => {
    const row = obj(value, "source file");
    fields(row, ["label", "file", "handover"], "source file");
    return { label: id(row.label, "source label"), file: inputPath(row.file),
      ...(row.handover === undefined ? {} : { handover: inputPath(row.handover) }) };
  });
  distinct(files.map(row => row.label), "source label");
  return files;
}

async function inside(directory: string, name: string) {
  const location = await realpath(join(directory, name));
  const checked = relative(directory, location);
  if (!checked || checked === ".." || checked.startsWith("../") || isAbsolute(checked)) {
    throw new Error("source resolved outside the manifest directory");
  }
  return location;
}

export async function loadExchange(path: string, size: unknown) {
  const width = integer(size, "read size", 1, 1024 * 1024);
  const files = manifest(await readJSON(path, 96 * 1024));
  const directory = await realpath(dirname(path));
  const sources: Source[] = [];
  const handovers = new Map<string, Handover>();
  let bytes = 0;
  for (const item of files) {
    const location = await inside(directory, item.file);
    const loaded = await read(item.label, location, width);
    bytes += loaded.length;
    if (bytes > 80 * 1024 * 1024) throw new Error("sources exceed the aggregate limit");
    if (item.handover) {
      const notice = await inside(directory, item.handover);
      if (notice === location) throw new Error("handover and delivery must be separate files");
      handovers.set(item.label, readHandover(await readJSON(notice, 1024 * 1024), item.label));
    }
    sources.push(loaded);
  }
  return { sources, handovers };
}

export async function publish(path: string,value: unknown) {
  const temporary=join(dirname(path),"."+basename(path)+"."+randomUUID());
  const file=await open(temporary,"wx",0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(value,null,2)+"\n");
      await file.sync();
    } finally {
      await file.close();
    }
    await link(temporary,path);
  } finally {
    await unlink(temporary);
  }
}
