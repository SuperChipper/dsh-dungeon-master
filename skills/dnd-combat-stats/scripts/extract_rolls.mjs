#!/usr/bin/env node
/**
 * Decompresses multi-frame .jsonl.zstd DSH session logs and extracts deduplicated
 * D&D tool outputs (dnd_check, dnd_initiative, dnd_apply, dnd_move, dnd_roll).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

const zstdDecompressSync = zlib.zstdDecompressSync;
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const DND_TOOLS = new Set(["dnd_check", "dnd_initiative", "dnd_apply", "dnd_move", "dnd_roll"]);

function decompressAllFrames(raw) {
  const offsets = [];
  let idx = 0;
  while ((idx = raw.indexOf(MAGIC, idx)) !== -1) {
    offsets.push(idx);
    idx += 4;
  }
  const parts = [];
  let i = 0;
  while (i < offsets.length) {
    const start = offsets[i];
    let j = i + 1;
    let ok = false;
    while (j <= offsets.length) {
      const end = j < offsets.length ? offsets[j] : raw.length;
      try {
        parts.push(zstdDecompressSync(raw.subarray(start, end)));
        i = j;
        ok = true;
        break;
      } catch {
        j++;
      }
    }
    if (!ok) i++;
  }
  return Buffer.concat(parts).toString("utf8");
}

function resolveSessionRoots(explicitRoot) {
  if (explicitRoot && fs.existsSync(explicitRoot)) return [explicitRoot];
  const sessionsBase = path.join(os.homedir(), ".dsh", "sessions");
  if (!fs.existsSync(sessionsBase)) return [];
  const cwdSlug = `--${process.cwd().replace(/[:\\/]+/g, "-").replace(/^-+|-+$/g, "")}--`;
  const cwdCandidate = path.join(sessionsBase, cwdSlug);
  if (fs.existsSync(cwdCandidate)) return [cwdCandidate];
  return fs
    .readdirSync(sessionsBase, { withFileTypes: true })
    .filter(d => d.isDirectory())
    .map(d => path.join(sessionsBase, d.name));
}

const sessRoots = resolveSessionRoots(process.argv[2]);
const outPath = process.argv[3] || path.join(process.cwd(), "tmp", "dice-stats", "dnd_tool_calls.json");

const records = [];
const seen = new Set();

for (const sessRoot of sessRoots) {
  const subDirs = fs.existsSync(sessRoot)
    ? fs.readdirSync(sessRoot, { withFileTypes: true }).filter(d => d.isDirectory())
    : [];

  for (const sd of subDirs) {
    const sdPath = path.join(sessRoot, sd.name);
    const files = fs.readdirSync(sdPath).filter(f => f.endsWith(".v4.jsonl.zstd") || f.endsWith(".jsonl.zstd"));
    const target = files.find(f => f.endsWith(".v4.jsonl.zstd")) ?? files[0];
    if (!target) continue;
    let text = "";
    try {
      text = decompressAllFrames(fs.readFileSync(path.join(sdPath, target)));
    } catch {
      continue;
    }
    if (
      !text.includes("dnd_check") &&
      !text.includes("dnd_initiative") &&
      !text.includes("dnd_apply") &&
      !text.includes("dnd_move") &&
      !text.includes("dnd_roll")
    ) {
      continue;
    }

    const directCalls = new Map();
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const ev = JSON.parse(line);
        if (ev.type === "tool/call" && ev.data && DND_TOOLS.has(ev.data.name)) {
          let parsedArgs = {};
          try {
            parsedArgs = typeof ev.data.arguments === "string" ? JSON.parse(ev.data.arguments) : (ev.data.arguments ?? {});
          } catch {}
          directCalls.set(ev.data.callId, { name: ev.data.name, args: parsedArgs });
        } else if (ev.type === "tool/ptc-dispatch" && ev.data && DND_TOOLS.has(ev.data.name) && !ev.data.isError) {
          const rawCid = String(ev.data.subCallId ?? ev.seq);
          const contentArr = Array.isArray(ev.data.content) ? ev.data.content : [];
          const outText = contentArr.map(c => c?.text ?? "").join("\n");
          if (!outText) continue;
          const dedupKey = `${rawCid}::${outText}`;
          if (seen.has(dedupKey)) continue;
          seen.add(dedupKey);
          records.push({
            session: sd.name,
            time: ev.time ?? 0,
            callId: rawCid,
            tool: ev.data.name,
            args: ev.data.arguments ?? {},
            text: outText,
          });
        } else if (ev.type === "tool/result" && ev.data) {
          const callId = ev.data.message?.toolCallId ?? ev.data.callId;
          const dc = callId ? directCalls.get(callId) : undefined;
          if (dc && !ev.data.isError) {
            const contentArr = Array.isArray(ev.data.message?.content) ? ev.data.message.content : [];
            const outText = contentArr.map(c => c?.text ?? "").join("\n");
            if (!outText) continue;
            const dedupKey = `${callId}::${outText}`;
            if (seen.has(dedupKey)) continue;
            seen.add(dedupKey);
            records.push({
              session: sd.name,
              time: ev.time ?? 0,
              callId: String(callId),
              tool: dc.name,
              args: dc.args,
              text: outText,
            });
          }
        }
      } catch {}
    }
  }
}

records.sort((a, b) => a.time - b.time);
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(records, null, 2), "utf8");
console.log(JSON.stringify({ extractedToolCalls: records.length, outPath }));
