import { randomInt } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:net";

// Windows can assign ports such as 10080 that the Fetch standard blocks.
export async function listenForFetch(server: Server): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      server.listen(randomInt(49152, 65536), "127.0.0.1");
      await once(server, "listening");
      return;
    } catch (error) {
      if (attempt >= 9 || !(error instanceof Error) || !("code" in error) ||
          (error.code !== "EADDRINUSE" && error.code !== "EACCES")) throw error;
    }
  }
}
