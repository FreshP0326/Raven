import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

export const noteLimit = 1024 * 1024;
export function noteVersion(data: Buffer) { return createHash("sha256").update(data).digest("hex"); }

export async function readNote(path: string) {
  if ((await stat(path)).size > noteLimit) throw new Error("笔记超过 1 MiB，请使用外部编辑器");
  const data = await readFile(path);
  if (data.includes(0)) throw new Error("仅支持 UTF-8 纯文本");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
  return { text, version: noteVersion(data) };
}

export interface NoteStorage {
  read(id: string): Promise<{ text: string; version: string }>;
  save(id: string, version: string, data: Buffer): Promise<void>;
}

export function registerNotes(app: FastifyInstance,
  requireAdmin: (request: FastifyRequest, reply: FastifyReply) => Promise<boolean>,
  storage: (profileId: string) => NoteStorage | undefined) {
  app.route<{ Params: { id: string }; Querystring: { profileId: string }; Body: { text?: unknown; version?: unknown } }>({
    method: ["GET", "PUT"], url: "/api/admin/notes/:id", bodyLimit: 6 * noteLimit + 1024,
    async handler(request, reply) {
      if (!await requireAdmin(request, reply)) return;
      const { id } = request.params;
      const store = storage(request.query.profileId);
      if (!store || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) return reply.code(409).send({ error: "素材库或笔记已变化" });
      reply.header("Cache-Control", "no-store");
      try {
        if (request.method === "GET") return await store.read(id);
        const { text, version } = request.body ?? {};
        if (typeof text !== "string" || !text.trim() || text.includes("\0") || Buffer.byteLength(text) > noteLimit ||
            typeof version !== "string" || !/^[0-9a-f]{64}$/.test(version)) throw new Error("笔记须为 1 MiB 以内的非空文本");
        const data = Buffer.from(text);
        await store.save(id, version, data);
        return { version: noteVersion(data) };
      } catch (error) {
        const message = error instanceof Error && /^[\u4e00-\u9fff]/.test(error.message) ? error.message : "无法读写笔记，请检查文件与 UTF-8 编码";
        return reply.code(409).send({ error: message });
      }
    },
  });
}
