import http from "http";
import fs from "fs";
import path from "path";

const args = process.argv.slice(2);
const dirIndex = args.indexOf("--dir");
const portIndex = args.indexOf("--port");

if (dirIndex === -1 || portIndex === -1) {
  process.stderr.write("Usage: node test-server.js --dir <path> --port <port>\n");
  process.exit(1);
}

const dir = path.resolve(args[dirIndex + 1]);
const port = parseInt(args[portIndex + 1], 10);

const MIME = {
  ".html": "text/html",
  ".css": "text/css",
  ".js": "application/javascript",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

http
  .createServer((req, res) => {
    const urlPath = req.url === "/" ? "/index.html" : req.url;
    const filePath = path.join(dir, urlPath);

    if (!filePath.startsWith(dir)) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }

    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("Not found");
        return;
      }
      const ext = path.extname(filePath);
      res.writeHead(200, { "Content-Type": MIME[ext] ?? "application/octet-stream" });
      res.end(data);
    });
  })
  .listen(port);
