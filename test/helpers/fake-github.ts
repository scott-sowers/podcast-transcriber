import http from "node:http";
import { AddressInfo } from "node:net";

export type FakeGithub = {
  url: string;
  files: Map<string, string>;
  requestedPaths: string[];
  close(): Promise<void>;
};

/** Just enough of the GitHub contents API for GithubStore.getText. */
export async function startFakeGithub(owner: string, repo: string): Promise<FakeGithub> {
  const files = new Map<string, string>();
  const requestedPaths: string[] = [];
  const prefix = `/repos/${owner}/${repo}/contents/`;

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://x").pathname;
    if (!pathname.startsWith(prefix)) {
      res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ message: "Not Found" }));
      return;
    }
    const filePath = decodeURIComponent(pathname.slice(prefix.length));
    requestedPaths.push(filePath);
    const content = files.get(filePath);
    if (content === undefined) {
      res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ message: "Not Found" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        type: "file",
        path: filePath,
        name: filePath.split("/").pop(),
        encoding: "base64",
        content: Buffer.from(content, "utf8").toString("base64")
      })
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    files,
    requestedPaths,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}
